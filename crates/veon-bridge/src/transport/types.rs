use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio_tungstenite::tungstenite::Message;
use veon_protocol::{ClientCapability, HelloAckPayload, ParticipantId, RoomId, WsEnvelope};

use crate::adapter::AgentAdapter;
use crate::error::BridgeError;

#[derive(Debug, Clone)]
pub struct BridgeConnectionConfig {
    pub server_ws_url: String,
    pub token: String,
    pub hostname: String,
    pub capabilities: Vec<ClientCapability>,
    pub heartbeat_interval: Duration,
    pub reconnect_base_delay: Duration,
}

impl BridgeConnectionConfig {
    pub fn new(server_ws_url: impl Into<String>, token: impl Into<String>) -> Self {
        let hostname = std::env::var("HOSTNAME")
            .or_else(|_| std::env::var("COMPUTERNAME"))
            .unwrap_or_else(|_| "veon-local".to_owned());
        Self {
            server_ws_url: server_ws_url.into(),
            token: token.into(),
            hostname,
            capabilities: vec![ClientCapability::Bridge],
            heartbeat_interval: Duration::from_secs(25),
            reconnect_base_delay: Duration::from_secs(1),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum BridgeConnectionStatus {
    Disconnected,
    Connecting,
    Connected { ack: HelloAckPayload },
    Reconnecting { error: String },
}

#[derive(Clone)]
pub struct LocalParticipantBinding {
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub workspace_root: PathBuf,
    pub adapter: Arc<dyn AgentAdapter>,
}

pub(super) async fn send_raw_envelope<S>(
    sink: &mut S,
    envelope: &WsEnvelope,
) -> Result<(), BridgeError>
where
    S: SinkExt<Message> + Unpin,
    S::Error: std::fmt::Display,
{
    let text = serde_json::to_string(envelope)?;
    sink.send(Message::Text(text.into()))
        .await
        .map_err(|err| BridgeError::Internal(format!("ws send failed: {err}")))
}

pub(super) async fn read_next_envelope<S>(stream: &mut S) -> Result<Option<WsEnvelope>, BridgeError>
where
    S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    while let Some(item) = stream.next().await {
        let msg = item.map_err(|err| BridgeError::Internal(format!("ws receive failed: {err}")))?;
        match msg {
            Message::Text(text) => {
                let env: WsEnvelope = serde_json::from_str(&text)?;
                return Ok(Some(env));
            }
            Message::Close(_) => return Ok(None),
            Message::Ping(_) | Message::Pong(_) | Message::Binary(_) | Message::Frame(_) => {}
        }
    }
    Ok(None)
}
