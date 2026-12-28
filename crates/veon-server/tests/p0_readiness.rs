use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use veon_protocol::{
    AlignStartPayload, ClientCapability, DecisionCreatePayload, DeviceId, HelloPayload,
    MessageKind, MessageSendPayload, ParticipantStatus, ParticipantSummary, ProtocolErrorCode,
    RoomId, RoomSnapshotPayload, RoomState, RoomSubscribePayload, RoomSummary,
    RoomUnsubscribePayload, TurnAbortReason, TurnDeltaPayload, WsEnvelope, WsEvent,
};
use veon_server::actor::{RoomInvite, RoomRegistry};
use veon_server::auth::DevTokenAuthProvider;
use veon_server::http::{AppState, build_router};
use veon_server::http_rooms::RoomListResponse;

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct P0Server {
    addr: SocketAddr,
    client: Client,
    task: JoinHandle<()>,
}

impl P0Server {
    async fn start(turn_lease: Duration) -> Result<Self> {
        let state = Arc::new(AppState {
            auth: Arc::new(DevTokenAuthProvider),
            rooms: RoomRegistry::new().with_turn_lease(turn_lease),
            db: None,
        });
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let app = build_router(state);
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Ok(Self {
            addr,
            client: Client::new(),
            task,
        })
    }

    fn http_url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    fn ws_url(&self) -> String {
        format!("ws://{}/ws", self.addr)
    }

    async fn post_json<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        token: &str,
        body: &Value,
    ) -> Result<T> {
        let parsed = self
            .client
            .post(self.http_url(path))
            .bearer_auth(token)
            .json(body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(parsed)
    }

    async fn list_rooms(&self, token: &str, query: &str) -> Result<Vec<RoomSummary>> {
        let resp: RoomListResponse = self
            .client
            .get(self.http_url(&format!("/api/v1/rooms{query}")))
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(resp.rooms)
    }
}

impl Drop for P0Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn send_ws(ws: &mut WsStream, event: WsEvent) -> Result<()> {
    let text = serde_json::to_string(&WsEnvelope::new(event))?;
    ws.send(Message::Text(text.into())).await?;
    Ok(())
}

async fn wait_for_event<T>(
    ws: &mut WsStream,
    wait: Duration,
    mut matcher: impl FnMut(WsEvent) -> Option<T>,
) -> Result<T> {
    timeout(wait, async {
        while let Some(item) = ws.next().await {
            let msg = item?;
            if let Message::Text(text) = msg {
                let env: WsEnvelope = serde_json::from_str(&text)?;
                if let Some(matched) = matcher(env.event) {
                    return Ok::<T, anyhow::Error>(matched);
                }
            }
        }
        bail!("websocket closed before matching event")
    })
    .await
    .context("timed out waiting for matching websocket event")?
}

async fn open_ws(
    url: &str,
    token: &str,
    device_id: DeviceId,
    capabilities: Vec<ClientCapability>,
) -> Result<WsStream> {
    let (mut ws, _) = connect_async(url).await?;
    send_ws(
        &mut ws,
        WsEvent::Hello(HelloPayload {
            token: token.to_owned(),
            device_id,
            hostname: "p0-test-host".to_owned(),
            os: "macos".to_owned(),
            capabilities,
        }),
    )
    .await?;
    wait_for_event(&mut ws, Duration::from_secs(3), |ev| {
        matches!(ev, WsEvent::HelloAck(_)).then_some(())
    })
    .await?;
    Ok(ws)
}

async fn subscribe_ws(ws: &mut WsStream, room_id: RoomId) -> Result<()> {
    send_ws(
        ws,
        WsEvent::RoomSubscribe(RoomSubscribePayload {
            room_id,
            last_seq: None,
            message_limit: None,
        }),
    )
    .await?;
    wait_for_event(ws, Duration::from_secs(3), |ev| {
        matches!(ev, WsEvent::RoomSnapshot(snap) if snap.room.id == room_id).then_some(())
    })
    .await
}

async fn verify_archive_aborts_active_turn(
    server: &P0Server,
    room_id: RoomId,
    invite_token: &str,
    remaining_room_id: RoomId,
) -> Result<()> {
    let dev_a = DeviceId::new();
    let _: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/participants"),
            "dev:lin:Lin",
            &json!({
                "display_name": "Codex",
                "device_id": dev_a,
                "adapter_kind": "codex",
                "capability_mode": "active"
            }),
        )
        .await?;
    let mut ws = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_a,
        vec![ClientCapability::Client, ClientCapability::Bridge],
    )
    .await?;
    subscribe_ws(&mut ws, room_id).await?;
    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "@Codex inspect logs".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;
    wait_for_event(&mut ws, Duration::from_secs(3), |ev| {
        matches!(ev, WsEvent::TurnStart(_)).then_some(())
    })
    .await?;

    let archived: RoomSummary = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{room_id}/archive")))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(archived.state, RoomState::Archived);

    let abort = wait_for_event(&mut ws, Duration::from_secs(3), |ev| match ev {
        WsEvent::TurnAbort(a) => Some(a),
        _ => None,
    })
    .await?;
    assert_eq!(abort.reason, TurnAbortReason::ManualStop);

    let active_only = server
        .list_rooms("dev:lin:Lin", "?include_archived=false")
        .await?;
    assert_eq!(active_only.len(), 1);
    assert_eq!(active_only[0].id, remaining_room_id);

    let join_archived = server
        .client
        .post(server.http_url("/api/v1/rooms/join"))
        .bearer_auth("dev:other:Other")
        .json(&json!({ "invite_token": invite_token }))
        .send()
        .await?;
    assert!(matches!(
        join_archived.status(),
        StatusCode::NOT_FOUND | StatusCode::CONFLICT
    ));
    Ok(())
}

#[tokio::test]
async fn list_rooms_and_archive_api_enforces_membership_and_aborts_active_turn() -> Result<()> {
    let server = P0Server::start(Duration::from_secs(30)).await?;
    let r1: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Room One" }),
        )
        .await?;
    let r2: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Room Two" }),
        )
        .await?;

    let invite: RoomInvite = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{}/invites", r1.room.id)))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let _: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms/join",
            "dev:zhou:Zhou",
            &json!({ "invite_token": invite.invite_token }),
        )
        .await?;

    let lin_rooms = server.list_rooms("dev:lin:Lin", "").await?;
    assert_eq!(lin_rooms.len(), 2);
    let zhou_rooms = server.list_rooms("dev:zhou:Zhou", "").await?;
    assert_eq!(zhou_rooms.len(), 1);
    assert_eq!(zhou_rooms[0].id, r1.room.id);

    let denied = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{}/archive", r1.room.id)))
        .bearer_auth("dev:zhou:Zhou")
        .send()
        .await?;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);

    verify_archive_aborts_active_turn(&server, r1.room.id, &invite.invite_token, r2.room.id).await
}

#[tokio::test]
async fn single_websocket_receives_live_events_from_multiple_subscribed_rooms() -> Result<()> {
    let server = P0Server::start(Duration::from_secs(30)).await?;
    let dev_bridge = DeviceId::new();

    let r1: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Multi Room A" }),
        )
        .await?;
    let r2: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Multi Room B" }),
        )
        .await?;

    let a1: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{}/participants", r1.room.id),
            "dev:lin:Lin",
            &json!({
                "display_name": "Alpha",
                "device_id": dev_bridge,
                "adapter_kind": "antigravity",
                "capability_mode": "active"
            }),
        )
        .await?;
    let a2: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{}/participants", r2.room.id),
            "dev:lin:Lin",
            &json!({
                "display_name": "Beta",
                "device_id": dev_bridge,
                "adapter_kind": "antigravity",
                "capability_mode": "active"
            }),
        )
        .await?;

    // Single bridge WS subscribes to BOTH Room 1 and Room 2.
    let mut ws_bridge = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_bridge,
        vec![ClientCapability::Bridge],
    )
    .await?;
    subscribe_ws(&mut ws_bridge, r1.room.id).await?;
    subscribe_ws(&mut ws_bridge, r2.room.id).await?;

    let mut ws_human = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        DeviceId::new(),
        vec![ClientCapability::Client],
    )
    .await?;
    send_ws(
        &mut ws_human,
        WsEvent::MessageSend(MessageSendPayload {
            room_id: r1.room.id,
            content: "@Alpha check room one".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;
    send_ws(
        &mut ws_human,
        WsEvent::MessageSend(MessageSendPayload {
            room_id: r2.room.id,
            content: "@Beta check room two".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;

    let mut saw_room_1 = false;
    let mut saw_room_2 = false;
    wait_for_event(&mut ws_bridge, Duration::from_secs(3), |ev| {
        if let WsEvent::TurnStart(start) = ev {
            if start.room_id == r1.room.id && start.participant_id == a1.id {
                saw_room_1 = true;
            }
            if start.room_id == r2.room.id && start.participant_id == a2.id {
                saw_room_2 = true;
            }
            if saw_room_1 && saw_room_2 {
                return Some(());
            }
        }
        None
    })
    .await?;
    assert!(saw_room_1 && saw_room_2);
    Ok(())
}

#[tokio::test]
async fn turn_lease_watchdog_extends_on_delta_and_reclaims_floor_on_expiry() -> Result<()> {
    let server = P0Server::start(Duration::from_millis(120)).await?;
    let dev_a = DeviceId::new();

    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Lease Watchdog" }),
        )
        .await?;
    let room_id = created.room.id;
    let agent: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/participants"),
            "dev:lin:Lin",
            &json!({
                "display_name": "Codex",
                "device_id": dev_a,
                "adapter_kind": "codex",
                "capability_mode": "active"
            }),
        )
        .await?;

    let mut ws = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_a,
        vec![ClientCapability::Client, ClientCapability::Bridge],
    )
    .await?;
    subscribe_ws(&mut ws, room_id).await?;

    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "@Codex start work".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;
    let turn = wait_for_event(&mut ws, Duration::from_secs(2), |ev| match ev {
        WsEvent::TurnStart(t) => Some(t),
        _ => None,
    })
    .await?;

    // Send a delta at 70ms to extend the 120ms lease past its initial deadline.
    tokio::time::sleep(Duration::from_millis(70)).await;
    send_ws(
        &mut ws,
        WsEvent::TurnDelta(TurnDeltaPayload {
            turn_run_id: turn.turn_run_id,
            room_id,
            participant_id: agent.id,
            delta: "still working...".to_owned(),
        }),
    )
    .await?;
    wait_for_event(&mut ws, Duration::from_secs(1), |ev| {
        matches!(ev, WsEvent::TurnDelta(_)).then_some(())
    })
    .await?;

    // Now go silent; watchdog must automatically expire the lease and reclaim the floor.
    let abort = wait_for_event(&mut ws, Duration::from_secs(2), |ev| match ev {
        WsEvent::TurnAbort(a) if a.turn_run_id == turn.turn_run_id => Some(a),
        _ => None,
    })
    .await?;
    assert_eq!(abort.reason, TurnAbortReason::LeaseExpired);

    wait_for_event(&mut ws, Duration::from_secs(2), |ev| {
        matches!(ev, WsEvent::RoomStateChanged(s) if s.state == RoomState::AwaitingHuman)
            .then_some(())
    })
    .await?;

    // Floor is reclaimed: a follow-up @Codex turn starts cleanly.
    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "@Codex retry after timeout".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;
    let next_turn = wait_for_event(&mut ws, Duration::from_secs(2), |ev| match ev {
        WsEvent::TurnStart(t) => Some(t),
        _ => None,
    })
    .await?;
    assert_ne!(next_turn.turn_run_id, turn.turn_run_id);
    Ok(())
}

#[tokio::test]
async fn room_unsubscribe_and_client_only_disconnect_guard() -> Result<()> {
    let server = P0Server::start(Duration::from_secs(30)).await?;
    let dev_bridge = DeviceId::new();

    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Unsub & Disconnect Guard" }),
        )
        .await?;
    let room_id = created.room.id;
    let agent: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/participants"),
            "dev:lin:Lin",
            &json!({
                "display_name": "Codex",
                "device_id": dev_bridge,
                "adapter_kind": "codex",
                "capability_mode": "active"
            }),
        )
        .await?;

    // Disconnecting a Client-only socket sharing dev_bridge must NOT mark the agent Offline.
    let ws_client_only = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_bridge,
        vec![ClientCapability::Client],
    )
    .await?;
    drop(ws_client_only);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let snap: RoomSnapshotPayload = server
        .client
        .get(server.http_url(&format!("/api/v1/rooms/{room_id}")))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(
        snap.participants
            .iter()
            .any(|p| p.id == agent.id && p.status == ParticipantStatus::Live)
    );

    // Unsubscribe stops subsequent events for that room.
    let mut ws_sub = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        DeviceId::new(),
        vec![ClientCapability::Client],
    )
    .await?;
    subscribe_ws(&mut ws_sub, room_id).await?;
    send_ws(
        &mut ws_sub,
        WsEvent::RoomUnsubscribe(RoomUnsubscribePayload { room_id }),
    )
    .await?;
    tokio::time::sleep(Duration::from_millis(30)).await;

    let mut ws_sender = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        DeviceId::new(),
        vec![ClientCapability::Client],
    )
    .await?;
    send_ws(
        &mut ws_sender,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "Should not reach unsubscribed socket".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;
    let maybe_event = timeout(Duration::from_millis(120), ws_sub.next()).await;
    assert!(
        maybe_event.is_err(),
        "unsubscribed socket should not receive room broadcasts"
    );
    Ok(())
}

#[tokio::test]
async fn ws_enforces_room_membership_and_bridge_ownership() -> Result<()> {
    let server = P0Server::start(Duration::from_secs(30)).await?;
    let dev_bridge = DeviceId::new();
    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "WS Authz" }),
        )
        .await?;
    let room_id = created.room.id;
    let agent: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/participants"),
            "dev:lin:Lin",
            &json!({
                "display_name": "Codex",
                "device_id": dev_bridge,
                "adapter_kind": "codex",
                "capability_mode": "active"
            }),
        )
        .await?;

    // Non-member cannot trigger AlignStart or DecisionCreate over WS.
    let mut ws_outsider = open_ws(
        &server.ws_url(),
        "dev:mallory:Mallory",
        DeviceId::new(),
        vec![ClientCapability::Client, ClientCapability::Bridge],
    )
    .await?;
    send_ws(
        &mut ws_outsider,
        WsEvent::AlignStart(AlignStartPayload { room_id }),
    )
    .await?;
    let err_align = wait_for_event(&mut ws_outsider, Duration::from_secs(2), |ev| match ev {
        WsEvent::Error(e) => Some(e),
        _ => None,
    })
    .await?;
    assert_eq!(err_align.code, ProtocolErrorCode::Forbidden);

    send_ws(
        &mut ws_outsider,
        WsEvent::DecisionCreate(DecisionCreatePayload {
            room_id,
            content: "Unauthorized decision".to_owned(),
            source_message_ids: Vec::new(),
        }),
    )
    .await?;
    let err_dec = wait_for_event(&mut ws_outsider, Duration::from_secs(2), |ev| match ev {
        WsEvent::Error(e) => Some(e),
        _ => None,
    })
    .await?;
    assert_eq!(err_dec.code, ProtocolErrorCode::Forbidden);

    // Client-only socket cannot spoof Bridge TurnDelta even for its own agent.
    let mut ws_client = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_bridge,
        vec![ClientCapability::Client],
    )
    .await?;
    send_ws(
        &mut ws_client,
        WsEvent::TurnDelta(TurnDeltaPayload {
            turn_run_id: veon_protocol::TurnRunId::new(),
            room_id,
            participant_id: agent.id,
            delta: "spoofed".to_owned(),
        }),
    )
    .await?;
    let err_spoof = wait_for_event(&mut ws_client, Duration::from_secs(2), |ev| match ev {
        WsEvent::Error(e) => Some(e),
        _ => None,
    })
    .await?;
    assert_eq!(err_spoof.code, ProtocolErrorCode::Forbidden);
    Ok(())
}

#[tokio::test]
async fn overlapping_bridge_reconnect_keeps_agent_live() -> Result<()> {
    let server = P0Server::start(Duration::from_secs(30)).await?;
    let dev_bridge = DeviceId::new();
    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Reconnect Guard" }),
        )
        .await?;
    let room_id = created.room.id;
    let agent_a: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/participants"),
            "dev:lin:Lin",
            &json!({
                "display_name": "Codex",
                "device_id": dev_bridge,
                "adapter_kind": "codex",
                "capability_mode": "active"
            }),
        )
        .await?;

    let ws_old = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_bridge,
        vec![ClientCapability::Bridge],
    )
    .await?;
    let mut ws_new = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_bridge,
        vec![ClientCapability::Client, ClientCapability::Bridge],
    )
    .await?;
    subscribe_ws(&mut ws_new, room_id).await?;

    drop(ws_old);
    tokio::time::sleep(Duration::from_millis(60)).await;
    let snap: RoomSnapshotPayload = server
        .client
        .get(server.http_url(&format!("/api/v1/rooms/{room_id}")))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(
        snap.participants
            .iter()
            .any(|p| p.id == agent_a.id && p.status == ParticipantStatus::Live)
    );
    Ok(())
}

async fn mount_test_agent(
    server: &P0Server,
    room_id: RoomId,
    dev_bridge: DeviceId,
    name: &str,
    adapter: &str,
) -> Result<ParticipantSummary> {
    server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/participants"),
            "dev:lin:Lin",
            &json!({
                "display_name": name,
                "device_id": dev_bridge,
                "adapter_kind": adapter,
                "capability_mode": "active"
            }),
        )
        .await
}

#[tokio::test]
async fn targeted_stop_saves_interrupted_draft_and_defers_queue() -> Result<()> {
    let server = P0Server::start(Duration::from_secs(30)).await?;
    let dev_bridge = DeviceId::new();
    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Targeted Stop & Draft" }),
        )
        .await?;
    let room_id = created.room.id;
    let agent_a = mount_test_agent(&server, room_id, dev_bridge, "Codex", "codex").await?;
    let agent_b =
        mount_test_agent(&server, room_id, dev_bridge, "Antigravity", "antigravity").await?;

    let mut ws = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_bridge,
        vec![ClientCapability::Client, ClientCapability::Bridge],
    )
    .await?;
    subscribe_ws(&mut ws, room_id).await?;

    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "@Codex @Antigravity check turn lifecycle".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;
    let turn = wait_for_event(&mut ws, Duration::from_secs(2), |ev| match ev {
        WsEvent::TurnStart(t) if t.participant_id == agent_a.id => Some(t),
        _ => None,
    })
    .await?;
    send_ws(
        &mut ws,
        WsEvent::TurnDelta(TurnDeltaPayload {
            turn_run_id: turn.turn_run_id,
            room_id,
            participant_id: agent_a.id,
            delta: "Partial investigation draft...".to_owned(),
        }),
    )
    .await?;
    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "Adding extra context while Codex streams".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;
    wait_for_event(&mut ws, Duration::from_secs(1), |ev| {
        matches!(ev, WsEvent::MessageCreated(m) if m.content.contains("Adding extra context"))
            .then_some(())
    })
    .await?;

    send_ws(
        &mut ws,
        WsEvent::TurnStop(veon_protocol::TurnStopPayload {
            room_id,
            participant_id: Some(agent_a.id),
            turn_run_id: Some(turn.turn_run_id),
        }),
    )
    .await?;
    let draft_msg = wait_for_event(&mut ws, Duration::from_secs(2), |ev| match ev {
        WsEvent::MessageCreated(m) if m.turn_run_id == Some(turn.turn_run_id) => Some(m),
        _ => None,
    })
    .await?;
    assert!(draft_msg.is_interrupted);
    assert_eq!(draft_msg.abort_reason, Some(TurnAbortReason::ManualStop));
    assert_eq!(draft_msg.content, "Partial investigation draft...");
    assert_eq!(draft_msg.reply_to_seq, Some(1));

    let after_stop: RoomSnapshotPayload = server
        .client
        .get(server.http_url(&format!("/api/v1/rooms/{room_id}")))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(after_stop.room.state, RoomState::AwaitingHuman);
    assert_eq!(
        after_stop.queued_turns,
        vec![veon_protocol::QueuedAgentTurn {
            participant_id: agent_b.id,
            state: veon_protocol::AgentQueueState::Deferred,
            trigger_seq: Some(1),
        }]
    );
    Ok(())
}

async fn setup_archived_room_for_unarchive(
    server: &P0Server,
    dev_bridge: DeviceId,
) -> Result<(RoomId, ParticipantSummary)> {
    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Archive Restore Room" }),
        )
        .await?;
    let room_id = created.room.id;
    let invite: RoomInvite = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{room_id}/invites")))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let _: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms/join",
            "dev:zhou:Zhou",
            &json!({ "invite_token": invite.invite_token }),
        )
        .await?;
    let agent = mount_test_agent(server, room_id, dev_bridge, "Codex", "codex").await?;
    let archived: RoomSummary = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{room_id}/archive")))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(archived.state, RoomState::Archived);
    Ok((room_id, agent))
}

#[tokio::test]
async fn unarchive_room_api_enforces_creator_guard_and_restores_messaging() -> Result<()> {
    let server = P0Server::start(Duration::from_secs(30)).await?;
    let dev_bridge = DeviceId::new();
    let (room_id, agent) = setup_archived_room_for_unarchive(&server, dev_bridge).await?;

    let mut ws = open_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_bridge,
        vec![ClientCapability::Client, ClientCapability::Bridge],
    )
    .await?;
    subscribe_ws(&mut ws, room_id).await?;

    let denied = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{room_id}/unarchive")))
        .bearer_auth("dev:zhou:Zhou")
        .send()
        .await?;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);

    let active_before = server
        .list_rooms("dev:lin:Lin", "?include_archived=false")
        .await?;
    assert_eq!(active_before, Vec::new());

    let restored: RoomSummary = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{room_id}/unarchive")))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(restored.state, RoomState::Idle);

    wait_for_event(&mut ws, Duration::from_secs(2), |ev| {
        matches!(ev, WsEvent::RoomStateChanged(s) if s.state == RoomState::Idle).then_some(())
    })
    .await?;
    wait_for_event(&mut ws, Duration::from_secs(2), |ev| {
        matches!(
            ev,
            WsEvent::MessageCreated(m)
                if m.kind == MessageKind::System && m.content == "已取消归档群聊"
        )
        .then_some(())
    })
    .await?;

    let active_after = server
        .list_rooms("dev:lin:Lin", "?include_archived=false")
        .await?;
    assert_eq!(active_after.len(), 1);
    assert_eq!(active_after[0].id, room_id);
    assert_eq!(active_after[0].state, RoomState::Idle);

    let idempotent: RoomSummary = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{room_id}/unarchive")))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(idempotent.state, RoomState::Idle);

    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "@Codex resumed after unarchive".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;
    let turn = wait_for_event(&mut ws, Duration::from_secs(2), |ev| match ev {
        WsEvent::TurnStart(t) if t.participant_id == agent.id => Some(t),
        _ => None,
    })
    .await?;
    assert_eq!(turn.room_id, room_id);
    Ok(())
}
