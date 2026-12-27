use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(test)]
pub(super) mod tests;

use chrono::Utc;
use futures_util::StreamExt;
use tokio::sync::{RwLock, broadcast, mpsc, watch};
use tokio_tungstenite::connect_async;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};
use veon_protocol::{
    DeviceId, HelloPayload, ParticipantId, RoomId, RoomSubscribePayload, RoomUnsubscribePayload,
    TurnRunId, WsEnvelope, WsEvent,
};

use crate::error::BridgeError;
use crate::state::LocalStateStore;
use crate::transport::automatic::LiveInvitations;
use crate::transport::executor::{handle_decision_sync, spawn_turn_execution};
use crate::transport::types::{
    BridgeConnectionConfig, BridgeConnectionStatus, LocalParticipantBinding, read_next_envelope,
    send_raw_envelope,
};

const OUTBOUND_CAPACITY: usize = 256;
const EVENT_BROADCAST_CAPACITY: usize = 512;
const MAX_RECONNECT_BACKOFF: Duration = Duration::from_secs(30);

/// Unified outbound WebSocket client shared by `veon-daemon` and the Tauri desktop shell.
///
/// Desktop UI consumers can subscribe to incoming `WsEnvelope` frames via `subscribe_events()`,
/// track connection health via `subscribe_status()`, dynamically join/leave room streams, and send
/// outbound client events (`MessageSend`, `AlignStart`, `TurnStop`, `DecisionCreate`, etc.).
#[derive(Clone)]
pub struct BridgeClient {
    config: BridgeConnectionConfig,
    pub(super) state: LocalStateStore,
    pub(super) bindings: Arc<RwLock<HashMap<(RoomId, ParticipantId), LocalParticipantBinding>>>,
    pub(super) owned_participants: Arc<RwLock<HashSet<(RoomId, ParticipantId)>>>,
    pub(super) active_turns: Arc<Mutex<HashMap<TurnRunId, CancellationToken>>>,
    pub(super) subscribed_rooms: Arc<RwLock<HashSet<RoomId>>>,
    pub(super) invitations: Arc<Mutex<LiveInvitations>>,
    outbound_tx: Arc<RwLock<Option<mpsc::Sender<WsEnvelope>>>>,
    incoming_tx: broadcast::Sender<WsEnvelope>,
    status_tx: watch::Sender<BridgeConnectionStatus>,
}

impl BridgeClient {
    pub fn new(config: BridgeConnectionConfig, state: LocalStateStore) -> Self {
        let (incoming_tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        let (status_tx, _) = watch::channel(BridgeConnectionStatus::Disconnected);
        Self {
            config,
            state,
            bindings: Arc::new(RwLock::new(HashMap::new())),
            owned_participants: Arc::new(RwLock::new(HashSet::new())),
            active_turns: Arc::new(Mutex::new(HashMap::new())),
            subscribed_rooms: Arc::new(RwLock::new(HashSet::new())),
            invitations: Arc::default(),
            outbound_tx: Arc::new(RwLock::new(None)),
            incoming_tx,
            status_tx,
        }
    }

    pub fn device_id(&self) -> Result<DeviceId, BridgeError> {
        self.state.get_or_create_device_id()
    }

    /// Subscribes to live incoming `WsEnvelope` frames (for Tauri UI or logging observers).
    pub fn subscribe_events(&self) -> broadcast::Receiver<WsEnvelope> {
        self.incoming_tx.subscribe()
    }

    pub fn connection_status(&self) -> BridgeConnectionStatus {
        self.status_tx.borrow().clone()
    }

    pub fn subscribe_status(&self) -> watch::Receiver<BridgeConnectionStatus> {
        self.status_tx.subscribe()
    }

    /// Sends an outbound protocol event over the active WebSocket connection.
    pub async fn send_event(&self, event: WsEvent) -> Result<(), BridgeError> {
        let tx = { self.outbound_tx.read().await.clone() }
            .ok_or_else(|| BridgeError::Internal("bridge websocket is not connected".to_owned()))?;
        tx.send(WsEnvelope::new(event))
            .await
            .map_err(|_| BridgeError::Internal("bridge outbound channel closed".to_owned()))
    }

    /// Subscribes to a room (and persists the subscription across automatic reconnects).
    pub async fn subscribe_room(
        &self,
        room_id: RoomId,
        last_seq: Option<i64>,
    ) -> Result<(), BridgeError> {
        self.subscribed_rooms.write().await.insert(room_id);
        let maybe_tx = { self.outbound_tx.read().await.clone() };
        if let Some(tx) = maybe_tx {
            tx.send(WsEnvelope::new(WsEvent::RoomSubscribe(
                RoomSubscribePayload { room_id, last_seq },
            )))
            .await
            .map_err(|_| BridgeError::Internal("bridge outbound channel closed".to_owned()))?;
        }
        Ok(())
    }

    /// Unsubscribes from a room and removes it from reconnect subscriptions.
    pub async fn unsubscribe_room(&self, room_id: RoomId) -> Result<(), BridgeError> {
        self.subscribed_rooms.write().await.remove(&room_id);
        let maybe_tx = { self.outbound_tx.read().await.clone() };
        if let Some(tx) = maybe_tx {
            tx.send(WsEnvelope::new(WsEvent::RoomUnsubscribe(
                RoomUnsubscribePayload { room_id },
            )))
            .await
            .map_err(|_| BridgeError::Internal("bridge outbound channel closed".to_owned()))?;
        }
        Ok(())
    }

    /// Runs continuously with exponential backoff reconnect until `shutdown` is cancelled.
    pub async fn run_with_reconnect(
        &self,
        subscribed_rooms: Vec<RoomId>,
        shutdown: CancellationToken,
    ) {
        {
            let mut guard = self.subscribed_rooms.write().await;
            for room_id in subscribed_rooms {
                guard.insert(room_id);
            }
        }
        let mut backoff = self
            .config
            .reconnect_base_delay
            .max(Duration::from_millis(200));

        loop {
            if shutdown.is_cancelled() {
                break;
            }
            match self.run_once(&[], shutdown.clone()).await {
                Ok(()) => {
                    if shutdown.is_cancelled() {
                        break;
                    }
                    backoff = self.config.reconnect_base_delay;
                    let _ = self.status_tx.send(BridgeConnectionStatus::Reconnecting {
                        error: "connection closed".to_owned(),
                    });
                    warn!(?backoff, "websocket closed cleanly; scheduling reconnect");
                }
                Err(err) => {
                    let _ = self.status_tx.send(BridgeConnectionStatus::Reconnecting {
                        error: err.to_string(),
                    });
                    warn!(error = %err, ?backoff, "websocket session ended; scheduling reconnect");
                }
            }

            tokio::select! {
                () = shutdown.cancelled() => break,
                () = tokio::time::sleep(backoff) => {}
            }
            backoff = (backoff * 2).min(MAX_RECONNECT_BACKOFF);
        }

        let _ = self.status_tx.send(BridgeConnectionStatus::Disconnected);
    }

    /// Connects once, performs `Hello` handshake, subscribes to rooms, and pumps events until close.
    pub async fn run_once(
        &self,
        subscribed_rooms: &[RoomId],
        shutdown: CancellationToken,
    ) -> Result<(), BridgeError> {
        {
            let mut guard = self.subscribed_rooms.write().await;
            for &room_id in subscribed_rooms {
                guard.insert(room_id);
            }
        }
        let _ = self.status_tx.send(BridgeConnectionStatus::Connecting);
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
                self.status_tx
                    .send_replace(BridgeConnectionStatus::Connected { ack });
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
        *self.outbound_tx.write().await = Some(out_tx.clone());

        let initial_rooms: Vec<RoomId> =
            self.subscribed_rooms.read().await.iter().copied().collect();
        for room_id in initial_rooms {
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

        *self.outbound_tx.write().await = None;
        self.status_tx
            .send_replace(BridgeConnectionStatus::Disconnected);
        if let Ok(mut invitations) = self.invitations.lock() {
            *invitations = LiveInvitations::default();
        }
        self.cancel_all_active_turns();
        writer.abort();
        loop_res
    }

    async fn handle_incoming_event(&self, event: WsEvent, out_tx: &mpsc::Sender<WsEnvelope>) {
        if let Ok(mut invitations) = self.invitations.lock() {
            invitations.observe(&event, &self.connection_status());
        }
        match event {
            WsEvent::Ping { timestamp_ms } => {
                let _ = out_tx
                    .send(WsEnvelope::new(WsEvent::Pong { timestamp_ms }))
                    .await;
            }
            WsEvent::RoomSnapshot(snapshot) => {
                self.sync_owned_participants(&snapshot.participants).await;
                if let Some(max_seq) = snapshot.messages.iter().map(|m| m.seq).max() {
                    let _ = self.state.update_room_cursor(snapshot.room.id, max_seq);
                }
                self.restore_trusted_projections(snapshot).await;
            }
            WsEvent::ParticipantUpdated(participant) => {
                self.sync_owned_participants(&[participant]).await;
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
                let client = self.clone();
                let relay = out_tx.clone();
                tokio::spawn(async move {
                    handle_decision_sync(&client, payload, relay).await;
                });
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
