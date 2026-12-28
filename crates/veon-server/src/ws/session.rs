use super::{AppState, ServerError, SessionContext};
use crate::repo::DeviceRecord;
use chrono::Utc;
use std::{collections::HashMap, sync::Arc};
use tokio::sync::mpsc;
use veon_protocol::{ClientCapability, HelloAckPayload, WsEnvelope, WsEvent};

pub(super) async fn handle_hello(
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
    state.rooms.register_user_connection(user.user_id);
    if hello.capabilities.contains(&ClientCapability::Bridge) {
        state.rooms.register_bridge_connection(hello.device_id);
    }
    if let Some(prev) = session.take() {
        prev.invitations.abort();
        for forwarder in prev.subscribed_rooms.values() {
            forwarder.abort();
        }
        state.rooms.unregister_user_connection(prev.user.user_id);
        if prev.capabilities.contains(&ClientCapability::Bridge) {
            state
                .rooms
                .unregister_bridge_connection(prev.device_id)
                .await;
        }
    }
    let ack = HelloAckPayload {
        user_id: user.user_id,
        display_name: user.display_name.clone(),
        device_id: hello.device_id,
        server_time: Utc::now(),
    };
    let mut changes = state.rooms.invitation_changes.subscribe();
    let mut calls = state.rooms.call_events.subscribe();
    let forward = out_tx.clone();
    let viewer = user.user_id;
    let invitations = tokio::spawn(async move {
        loop {
            let event = tokio::select! {
                res = changes.recv() => match res {
                    Ok(id) if id == viewer => WsEvent::RoomInvitationsChanged {},
                    Ok(_) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        WsEvent::RoomInvitationsChanged {}
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                },
                res = calls.recv() => match res {
                    Ok((id, payload)) if id == viewer => WsEvent::CallStateChanged(payload),
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                },
            };
            if forward.send(WsEnvelope::new(event)).await.is_err() {
                break;
            }
        }
    });
    *session = Some(SessionContext {
        invitations,
        user,
        device_id: hello.device_id,
        capabilities: hello.capabilities,
        subscribed_rooms: HashMap::new(),
    });
    let _ = out_tx.send(WsEnvelope::new(WsEvent::HelloAck(ack))).await;
    Ok(())
}
