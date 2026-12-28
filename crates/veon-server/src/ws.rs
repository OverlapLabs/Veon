use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{broadcast, mpsc};
use tracing::{debug, warn};
use veon_protocol::{
    ClientCapability, DeviceId, HelloAckPayload, PROTOCOL_VERSION, ParticipantId, RoomId,
    WsEnvelope, WsEvent,
};

use crate::actor::{RoomActorHandle, SnapshotQuery};
use crate::auth::AuthenticatedUser;
use crate::error::ServerError;
use crate::http::AppState;
use crate::repo::DeviceRecord;

const OUTBOUND_QUEUE_CAPACITY: usize = 256;

struct SessionContext {
    user: AuthenticatedUser,
    device_id: DeviceId,
    capabilities: Vec<ClientCapability>,
    subscribed_rooms: HashMap<RoomId, tokio::task::JoinHandle<()>>,
}

pub async fn handle_socket(socket: WebSocket, state: Arc<AppState>) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<WsEnvelope>(OUTBOUND_QUEUE_CAPACITY);

    let writer = tokio::spawn(async move {
        while let Some(envelope) = out_rx.recv().await {
            if let Ok(text) = serde_json::to_string(&envelope)
                && ws_tx.send(Message::Text(text.into())).await.is_err()
            {
                break;
            }
        }
    });
    let mut session: Option<SessionContext> = None;

    while let Some(Ok(msg)) = ws_rx.next().await {
        let text = match msg {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };

        let envelope: WsEnvelope = match serde_json::from_str(&text) {
            Ok(env) => env,
            Err(err) => {
                let payload = ServerError::InvalidPayload(format!("invalid json frame: {err}"))
                    .to_protocol_payload(None);
                let _ = out_tx.send(WsEnvelope::new(WsEvent::Error(payload))).await;
                continue;
            }
        };

        if envelope.v != PROTOCOL_VERSION {
            let payload = ServerError::VersionMismatch {
                expected: PROTOCOL_VERSION,
                got: envelope.v,
            }
            .to_protocol_payload(Some(envelope.id));
            let _ = out_tx.send(WsEnvelope::new(WsEvent::Error(payload))).await;
            break;
        }

        if let Err(err) = dispatch_event(&state, &mut session, &out_tx, envelope.event).await {
            let payload = err.to_protocol_payload(Some(envelope.id));
            let _ = out_tx.send(WsEnvelope::new(WsEvent::Error(payload))).await;
        }
    }

    if let Some(mut ctx) = session {
        for (_, forwarder) in ctx.subscribed_rooms.drain() {
            forwarder.abort();
        }
        if ctx.capabilities.contains(&ClientCapability::Bridge) {
            state
                .rooms
                .unregister_bridge_connection(ctx.device_id)
                .await;
        }
        debug!(device_id = %ctx.device_id, "websocket session disconnected");
    }

    writer.abort();
}

async fn dispatch_event(
    state: &Arc<AppState>,
    session: &mut Option<SessionContext>,
    out_tx: &mpsc::Sender<WsEnvelope>,
    event: WsEvent,
) -> Result<(), ServerError> {
    if let WsEvent::Ping { timestamp_ms } = event {
        let _ = out_tx
            .send(WsEnvelope::new(WsEvent::Pong { timestamp_ms }))
            .await;
        return Ok(());
    }
    if let WsEvent::Hello(hello) = event {
        return handle_hello(state, session, out_tx, hello).await;
    }
    let ctx = session.as_mut().ok_or_else(|| {
        ServerError::Unauthorized("send 'hello' handshake before room operations".to_owned())
    })?;

    match event {
        WsEvent::RoomSubscribe(sub) => subscribe_room(state, ctx, out_tx, sub).await?,
        WsEvent::RoomUnsubscribe(unsub) => {
            if let Some(prev) = ctx.subscribed_rooms.remove(&unsub.room_id) {
                prev.abort();
            }
        }
        WsEvent::MessageSend(p) => {
            let (room, sender_id) =
                require_human_in_room(state, p.room_id, ctx.user.user_id).await?;
            room.send_human_message_with_reply(
                sender_id,
                p.content,
                p.mentions,
                p.attachments,
                p.reply_to_seq,
            )
            .await?;
        }
        WsEvent::AlignStart(p) => {
            require_human_in_room(state, p.room_id, ctx.user.user_id)
                .await?
                .0
                .start_alignment()
                .await?;
        }
        WsEvent::AlignContinue(p) => {
            require_human_in_room(state, p.room_id, ctx.user.user_id)
                .await?
                .0
                .continue_alignment(p.extra_turns)
                .await?;
        }
        WsEvent::TurnStop(p) => {
            require_human_in_room(state, p.room_id, ctx.user.user_id)
                .await?
                .0
                .manual_stop_target(p.participant_id, p.turn_run_id)
                .await?;
        }
        other => dispatch_bridge_or_decision_event(state, ctx, other).await?,
    }

    Ok(())
}

async fn dispatch_bridge_or_decision_event(
    state: &Arc<AppState>,
    ctx: &SessionContext,
    event: WsEvent,
) -> Result<(), ServerError> {
    match event {
        WsEvent::TurnStatus(payload) => {
            require_owned_bridge_agent(state, payload.room_id, payload.participant_id, ctx)
                .await?
                .relay_turn_status(payload)
                .await?;
        }
        WsEvent::TurnDelta(payload) => {
            require_owned_bridge_agent(state, payload.room_id, payload.participant_id, ctx)
                .await?
                .relay_turn_delta(payload)
                .await?;
        }
        WsEvent::TurnDone(payload) => {
            require_owned_bridge_agent(state, payload.room_id, payload.participant_id, ctx)
                .await?
                .complete_turn(payload)
                .await?;
        }
        WsEvent::TurnFailed(payload) => {
            require_owned_bridge_agent(state, payload.room_id, payload.participant_id, ctx)
                .await?
                .fail_turn(payload)
                .await?;
        }
        WsEvent::DecisionCreate(payload) => {
            let (room, _) = require_human_in_room(state, payload.room_id, ctx.user.user_id).await?;
            let decision = room
                .create_decision(
                    ctx.user.user_id,
                    payload.content,
                    payload.source_message_ids,
                )
                .await?;
            if let Some(id) = room.access_meta().await?.room.project_id {
                crate::project_refresh::decision(state, id, &decision).await;
            }
        }
        WsEvent::DecisionAck(payload) => {
            require_owned_bridge_agent(state, payload.room_id, payload.participant_id, ctx)
                .await?
                .report_decision_ack(payload)
                .await?;
        }
        _ => {
            return Err(ServerError::InvalidPayload(
                "event type is server-to-client only".to_owned(),
            ));
        }
    }
    Ok(())
}

async fn handle_hello(
    state: &Arc<AppState>,
    session: &mut Option<SessionContext>,
    out_tx: &mpsc::Sender<WsEnvelope>,
    hello: veon_protocol::HelloPayload,
) -> Result<(), ServerError> {
    let user = state.auth.authenticate_token(&hello.token).await?;
    let repo = state.rooms.repository();
    repo.upsert_user(&user, state.auth.mode()).await?;
    repo.upsert_device(&DeviceRecord {
        id: hello.device_id,
        user_id: user.user_id,
        hostname: hello.hostname,
        os: hello.os,
        capabilities: hello.capabilities.clone(),
    })
    .await?;
    if hello.capabilities.contains(&ClientCapability::Bridge) {
        state.rooms.register_bridge_connection(hello.device_id);
    }
    if let Some(prev) = session.take()
        && prev.capabilities.contains(&ClientCapability::Bridge)
    {
        state
            .rooms
            .unregister_bridge_connection(prev.device_id)
            .await;
    }
    let ack = HelloAckPayload {
        user_id: user.user_id,
        display_name: user.display_name.clone(),
        device_id: hello.device_id,
        server_time: Utc::now(),
    };
    *session = Some(SessionContext {
        user,
        device_id: hello.device_id,
        capabilities: hello.capabilities,
        subscribed_rooms: HashMap::new(),
    });
    let _ = out_tx.send(WsEnvelope::new(WsEvent::HelloAck(ack))).await;
    Ok(())
}

async fn subscribe_room(
    state: &Arc<AppState>,
    ctx: &mut SessionContext,
    out_tx: &mpsc::Sender<WsEnvelope>,
    sub: veon_protocol::RoomSubscribePayload,
) -> Result<(), ServerError> {
    let room_id = sub.room_id;
    let room = require_room(state, room_id).await?;
    let member =
        resolve_human_participant(&room.access_meta().await?.participants, ctx.user.user_id)?;
    if ctx.capabilities.contains(&ClientCapability::Bridge) {
        room.device_connected(ctx.user.user_id, ctx.device_id).await;
    }
    let mut rx = room.subscribe();
    let snapshot = room
        .snapshot_query(SnapshotQuery {
            inbox_for: Some(member),
            after_seq: sub.last_seq,
            limit: sub.message_limit.map(|n| n as usize),
            ..Default::default()
        })
        .await?;
    let _ = out_tx
        .send(WsEnvelope::new(WsEvent::RoomSnapshot(snapshot)))
        .await;
    if let Some(prev) = ctx.subscribed_rooms.remove(&room_id) {
        prev.abort();
    }
    let forward_tx = out_tx.clone();
    let handle = tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(env) => {
                    if forward_tx.send(env).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    warn!(skipped, "ws subscriber lagged behind room broadcast");
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
    ctx.subscribed_rooms.insert(room_id, handle);
    Ok(())
}

async fn require_room(
    state: &Arc<AppState>,
    room_id: RoomId,
) -> Result<RoomActorHandle, ServerError> {
    state
        .rooms
        .get_room(room_id)
        .await?
        .ok_or_else(|| ServerError::NotFound(format!("room {room_id} not found")))
}

async fn require_human_in_room(
    state: &Arc<AppState>,
    room_id: RoomId,
    user_id: veon_protocol::UserId,
) -> Result<(RoomActorHandle, ParticipantId), ServerError> {
    let room = require_room(state, room_id).await?;
    let participant_id =
        resolve_human_participant(&room.access_meta().await?.participants, user_id)?;
    Ok((room, participant_id))
}

async fn require_owned_bridge_agent(
    state: &Arc<AppState>,
    room_id: RoomId,
    participant_id: ParticipantId,
    ctx: &SessionContext,
) -> Result<RoomActorHandle, ServerError> {
    if !ctx.capabilities.contains(&ClientCapability::Bridge) {
        return Err(ServerError::Forbidden(
            "bridge capability is required for agent turn and decision ack events".to_owned(),
        ));
    }
    let room = require_room(state, room_id).await?;
    let participant = room
        .access_meta()
        .await?
        .participants
        .into_iter()
        .find(|p| p.id == participant_id)
        .ok_or_else(|| ServerError::NotFound(format!("participant {participant_id} not found")))?;
    if participant.kind != veon_protocol::ParticipantKind::Agent {
        return Err(ServerError::InvalidPayload(
            "target participant must be an agent".to_owned(),
        ));
    }
    if participant.owner_user_id != ctx.user.user_id
        || participant
            .device_id
            .is_some_and(|dev| dev != ctx.device_id)
    {
        return Err(ServerError::Forbidden(
            "bridge session does not own this mounted agent".to_owned(),
        ));
    }
    Ok(room)
}

fn resolve_human_participant(
    participants: &[veon_protocol::ParticipantSummary],
    user_id: veon_protocol::UserId,
) -> Result<ParticipantId, ServerError> {
    participants
        .iter()
        .find(|p| p.kind == veon_protocol::ParticipantKind::Human && p.owner_user_id == user_id)
        .map(|p| p.id)
        .ok_or_else(|| {
            ServerError::Forbidden("user is not a human participant in this room".to_owned())
        })
}
