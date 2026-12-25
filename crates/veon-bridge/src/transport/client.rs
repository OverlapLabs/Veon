use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{RwLock, broadcast, mpsc};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};
use veon_protocol::{
    ClientCapability, HelloPayload, ParticipantId, RoomId, RoomSubscribePayload, TurnRunId,
    WsEnvelope, WsEvent,
};

use crate::adapter::AgentAdapter;
use crate::error::BridgeError;
use crate::state::LocalStateStore;
use crate::transport::executor::{handle_decision_sync, spawn_turn_execution};

const OUTBOUND_CAPACITY: usize = 256;
const EVENT_BROADCAST_CAPACITY: usize = 512;
const MAX_RECONNECT_BACKOFF: Duration = Duration::from_secs(30);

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

#[derive(Clone)]
pub struct LocalParticipantBinding {
    pub room_id: RoomId,
    pub participant_id: ParticipantId,
    pub workspace_root: PathBuf,
    pub adapter: Arc<dyn AgentAdapter>,
}

/// Unified outbound WebSocket client shared by `veon-daemon` and the future Tauri desktop shell.
///
/// Desktop UI consumers can subscribe to incoming `WsEnvelope` frames via `subscribe_events()`
/// without coupling to transport internals.
#[derive(Clone)]
pub struct BridgeClient {
    config: BridgeConnectionConfig,
    pub(super) state: LocalStateStore,
    pub(super) bindings: Arc<RwLock<HashMap<(RoomId, ParticipantId), LocalParticipantBinding>>>,
    pub(super) active_turns: Arc<Mutex<HashMap<TurnRunId, CancellationToken>>>,
    incoming_tx: broadcast::Sender<WsEnvelope>,
}

impl BridgeClient {
    pub fn new(config: BridgeConnectionConfig, state: LocalStateStore) -> Self {
        let (incoming_tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        Self {
            config,
            state,
            bindings: Arc::new(RwLock::new(HashMap::new())),
            active_turns: Arc::new(Mutex::new(HashMap::new())),
            incoming_tx,
        }
    }

    /// Subscribes to live incoming `WsEnvelope` frames (for Tauri UI or logging observers).
    pub fn subscribe_events(&self) -> broadcast::Receiver<WsEnvelope> {
        self.incoming_tx.subscribe()
    }

    pub async fn register_binding(&self, binding: LocalParticipantBinding) {
        self.bindings
            .write()
            .await
            .insert((binding.room_id, binding.participant_id), binding);
    }

    /// Runs continuously with exponential backoff reconnect until `shutdown` is cancelled.
    pub async fn run_with_reconnect(
        &self,
        subscribed_rooms: Vec<RoomId>,
        shutdown: CancellationToken,
    ) {
        let mut backoff = self
            .config
            .reconnect_base_delay
            .max(Duration::from_millis(200));

        loop {
            if shutdown.is_cancelled() {
                break;
            }
            match self.run_once(&subscribed_rooms, shutdown.clone()).await {
                Ok(()) => {
                    if shutdown.is_cancelled() {
                        break;
                    }
                    backoff = self.config.reconnect_base_delay;
                    warn!(?backoff, "websocket closed cleanly; scheduling reconnect");
                }
                Err(err) => {
                    warn!(error = %err, ?backoff, "websocket session ended; scheduling reconnect");
                }
            }

            tokio::select! {
                () = shutdown.cancelled() => break,
                () = tokio::time::sleep(backoff) => {}
            }
            backoff = (backoff * 2).min(MAX_RECONNECT_BACKOFF);
        }
    }

    /// Connects once, performs `Hello` handshake, subscribes to rooms, and pumps events until close.
    pub async fn run_once(
        &self,
        subscribed_rooms: &[RoomId],
        shutdown: CancellationToken,
    ) -> Result<(), BridgeError> {
        let device_id = self.state.get_or_create_device_id()?;
        let (ws_stream, _) = connect_async(&self.config.server_ws_url)
            .await
            .map_err(|err| BridgeError::Internal(format!("ws connect failed: {err}")))?;

        let (mut ws_tx, mut ws_rx) = ws_stream.split();
        let hello = WsEnvelope::new(WsEvent::Hello(HelloPayload {
            token: self.config.token.clone(),
            device_id,
            hostname: self.config.hostname.clone(),
            os: std::env::consts::OS.to_owned(),
            capabilities: self.config.capabilities.clone(),
        }));
        send_raw_envelope(&mut ws_tx, &hello).await?;

        let ack_env = read_next_envelope(&mut ws_rx).await?.ok_or_else(|| {
            BridgeError::Internal("server closed connection before hello_ack".into())
        })?;
        match ack_env.event {
            WsEvent::HelloAck(ack) => {
                info!(
                    user_id = %ack.user_id,
                    device_id = %ack.device_id,
                    "connected to veon-server"
                );
            }
            WsEvent::Error(err) => {
                return Err(BridgeError::Internal(format!(
                    "handshake rejected ({:?}): {}",
                    err.code, err.message
                )));
            }
            other => {
                return Err(BridgeError::Internal(format!(
                    "unexpected event before hello_ack: {other:?}"
                )));
            }
        }

        let (out_tx, mut out_rx) = mpsc::channel::<WsEnvelope>(OUTBOUND_CAPACITY);
        for &room_id in subscribed_rooms {
            let last_seq = self.state.get_room_cursor(room_id)?;
            let _ = out_tx
                .send(WsEnvelope::new(WsEvent::RoomSubscribe(
                    RoomSubscribePayload { room_id, last_seq },
                )))
                .await;
        }

        let writer = tokio::spawn(async move {
            while let Some(env) = out_rx.recv().await {
                if send_raw_envelope(&mut ws_tx, &env).await.is_err() {
                    break;
                }
            }
        });

        let mut heartbeat = tokio::time::interval(self.config.heartbeat_interval);
        heartbeat.tick().await;

        let loop_res = loop {
            tokio::select! {
                () = shutdown.cancelled() => break Ok(()),
                _ = heartbeat.tick() => {
                    let ping = WsEnvelope::new(WsEvent::Ping {
                        timestamp_ms: Utc::now().timestamp_millis(),
                    });
                    if out_tx.send(ping).await.is_err() {
                        break Err(BridgeError::Internal("ws outbound channel closed".to_owned()));
                    }
                }
                incoming = read_next_envelope(&mut ws_rx) => {
                    match incoming {
                        Ok(Some(env)) => {
                            let _ = self.incoming_tx.send(env.clone());
                            self.handle_incoming_event(env.event, &out_tx).await;
                        }
                        Ok(None) => break Ok(()),
                        Err(err) => break Err(err),
                    }
                }
            }
        };

        self.cancel_all_active_turns();
        writer.abort();
        loop_res
    }

    async fn handle_incoming_event(&self, event: WsEvent, out_tx: &mpsc::Sender<WsEnvelope>) {
        match event {
            WsEvent::Ping { timestamp_ms } => {
                let _ = out_tx
                    .send(WsEnvelope::new(WsEvent::Pong { timestamp_ms }))
                    .await;
            }
            WsEvent::RoomSnapshot(snapshot) => {
                if let Some(max_seq) = snapshot.messages.iter().map(|m| m.seq).max() {
                    let _ = self.state.update_room_cursor(snapshot.room.id, max_seq);
                }
            }
            WsEvent::MessageCreated(msg) => {
                let _ = self.state.update_room_cursor(msg.room_id, msg.seq);
            }
            WsEvent::TurnStart(payload) => {
                spawn_turn_execution(self, payload, out_tx.clone()).await;
            }
            WsEvent::TurnAbort(abort) => {
                self.cancel_turn(abort.turn_run_id);
            }
            WsEvent::DecisionSync(payload) => {
                handle_decision_sync(self, payload, out_tx.clone()).await;
            }
            WsEvent::Error(err) => {
                warn!(code = ?err.code, message = %err.message, "received protocol error");
            }
            other => {
                debug!(event = ?other, "ignoring non-actionable ws event in bridge");
            }
        }
    }

    fn cancel_turn(&self, turn_run_id: TurnRunId) {
        if let Ok(mut guard) = self.active_turns.lock()
            && let Some(token) = guard.remove(&turn_run_id)
        {
            token.cancel();
        }
    }

    fn cancel_all_active_turns(&self) {
        if let Ok(mut guard) = self.active_turns.lock() {
            for (_, token) in guard.drain() {
                token.cancel();
            }
        }
    }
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

async fn read_next_envelope<S>(stream: &mut S) -> Result<Option<WsEnvelope>, BridgeError>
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
