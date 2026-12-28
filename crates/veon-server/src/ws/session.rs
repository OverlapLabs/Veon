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
