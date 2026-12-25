use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{RwLock, mpsc};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};
use veon_protocol::{
    ClientCapability, DecisionAckPayload, DecisionAckStatus, DecisionSyncPayload, HelloPayload,
    ParticipantId, RoomId, RoomSubscribePayload, SessionAttachMode, TurnAbortReason,
    TurnDeltaPayload, TurnDonePayload, TurnFailedPayload, TurnRunId, TurnStartPayload,
    TurnStatusPayload, WsEnvelope, WsEvent,
};

use crate::adapter::{AgentAdapter, LocalTurnEvent};
use crate::error::BridgeError;
use crate::state::LocalStateStore;

const OUTBOUND_CAPACITY: usize = 256;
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
/// Manages:
/// - Authenticated `Hello` handshake with a persistent `DeviceId` from `LocalStateStore`.
/// - Incremental room catch-up (`last_seq`) and heartbeats.
/// - Autonomous read-only turn execution (`TurnStart`), live streaming (`TurnStatus` / `TurnDelta`),
///   forked runtime session persistence, instant cancellation (`TurnAbort`), and `DecisionSync` acks.
#[derive(Clone)]
pub struct BridgeClient {
    config: BridgeConnectionConfig,
    state: LocalStateStore,
    bindings: Arc<RwLock<HashMap<(RoomId, ParticipantId), LocalParticipantBinding>>>,
    active_turns: Arc<Mutex<HashMap<TurnRunId, CancellationToken>>>,
}

impl BridgeClient {
    pub fn new(config: BridgeConnectionConfig, state: LocalStateStore) -> Self {
        Self {
            config,
            state,
            bindings: Arc::new(RwLock::new(HashMap::new())),
            active_turns: Arc::new(Mutex::new(HashMap::new())),
        }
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

        // Wait for HelloAck before subscribing to rooms.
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
                        Ok(Some(env)) => self.handle_incoming_event(env.event, &out_tx).await,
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
                self.spawn_turn_execution(payload, out_tx.clone()).await;
            }
            WsEvent::TurnAbort(abort) => {
                self.cancel_turn(abort.turn_run_id);
            }
            WsEvent::DecisionSync(payload) => {
                self.handle_decision_sync(payload, out_tx.clone()).await;
            }
            WsEvent::Error(err) => {
                warn!(code = ?err.code, message = %err.message, "received protocol error");
            }
            other => {
                debug!(event = ?other, "ignoring non-actionable ws event in bridge");
            }
        }
    }

    async fn spawn_turn_execution(
        &self,
        mut payload: TurnStartPayload,
        out_tx: mpsc::Sender<WsEnvelope>,
    ) {
        let key = (payload.room_id, payload.participant_id);
        let binding = { self.bindings.read().await.get(&key).cloned() };
        let Some(binding) = binding else {
            // TurnStart is broadcast to the room; ignore turns belonging to other devices.
            return;
        };

        // If this room+participant already created a forked/shadow runtime session on an earlier
        // turn, resume that runtime session seamlessly so context stays hot across turns.
        if let Ok(Some(saved_runtime_id)) = self
            .state
            .get_runtime_session_id(payload.room_id, payload.participant_id)
        {
            payload.local_session_ref = Some(saved_runtime_id);
            payload.attach_mode = SessionAttachMode::ContinueInPlace;
        }

        let turn_run_id = payload.turn_run_id;
        let room_id = payload.room_id;
        let participant_id = payload.participant_id;
        let cancel = CancellationToken::new();

        if let Ok(mut guard) = self.active_turns.lock() {
            guard.insert(turn_run_id, cancel.clone());
        }

        let active_turns = Arc::clone(&self.active_turns);
        let state = self.state.clone();

        tokio::spawn(async move {
            let (ev_tx, ev_rx) = mpsc::channel::<LocalTurnEvent>(64);
            let forwarder = tokio::spawn(forward_turn_events(
                ev_rx,
                out_tx.clone(),
                state,
                turn_run_id,
                room_id,
                participant_id,
            ));

            let run_result = binding
                .adapter
                .run_read_only_turn(&payload, &binding.workspace_root, ev_tx, cancel)
                .await;
            let _ = forwarder.await;

            if let Ok(mut guard) = active_turns.lock() {
                guard.remove(&turn_run_id);
            }

            if let Err(err) = run_result {
                report_turn_error(&out_tx, turn_run_id, room_id, participant_id, err).await;
            }
        });
    }

    async fn handle_decision_sync(
        &self,
        payload: DecisionSyncPayload,
        out_tx: mpsc::Sender<WsEnvelope>,
    ) {
        let key = (payload.room_id, payload.participant_id);
        let binding = { self.bindings.read().await.get(&key).cloned() };
        let Some(binding) = binding else {
            return;
        };

        let ack = match binding
            .adapter
            .write_back_decision(&binding.workspace_root, &payload)
            .await
        {
            Ok(outcome) => DecisionAckPayload {
                decision_id: payload.decision_id,
                room_id: payload.room_id,
                participant_id: payload.participant_id,
                status: DecisionAckStatus::Delivered,
                detail: Some(format!(
                    "{} ({})",
                    outcome.decision_file.display(),
                    outcome.note
                )),
            },
            Err(err) => DecisionAckPayload {
                decision_id: payload.decision_id,
                room_id: payload.room_id,
                participant_id: payload.participant_id,
                status: DecisionAckStatus::Failed,
                detail: Some(err.to_string()),
            },
        };

        let _ = out_tx
            .send(WsEnvelope::new(WsEvent::DecisionAck(ack)))
            .await;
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

async fn forward_turn_events(
    mut ev_rx: mpsc::Receiver<LocalTurnEvent>,
    relay_out: mpsc::Sender<WsEnvelope>,
    relay_state: LocalStateStore,
    turn_run_id: TurnRunId,
    room_id: RoomId,
    participant_id: ParticipantId,
) {
    while let Some(ev) = ev_rx.recv().await {
        match ev {
            LocalTurnEvent::Status {
                status_text,
                active_file,
            } => {
                let _ = relay_out
                    .send(WsEnvelope::new(WsEvent::TurnStatus(TurnStatusPayload {
                        turn_run_id,
                        room_id,
                        participant_id,
                        status_text,
                        active_file,
                    })))
                    .await;
            }
            LocalTurnEvent::Delta { text } => {
                let _ = relay_out
                    .send(WsEnvelope::new(WsEvent::TurnDelta(TurnDeltaPayload {
                        turn_run_id,
                        room_id,
                        participant_id,
                        delta: text,
                    })))
                    .await;
            }
            LocalTurnEvent::Done {
                content,
                referenced_files,
                session_id,
            } => {
                if let Some(sid) = session_id.as_deref() {
                    let _ = relay_state.set_runtime_session_id(room_id, participant_id, sid);
                }
                let _ = relay_out
                    .send(WsEnvelope::new(WsEvent::TurnDone(TurnDonePayload {
                        turn_run_id,
                        room_id,
                        participant_id,
                        content,
                        referenced_files,
                        mentions: Vec::new(),
                    })))
                    .await;
            }
            LocalTurnEvent::NeedsReview { findings, .. } => {
                let _ = relay_out
                    .send(WsEnvelope::new(WsEvent::TurnFailed(TurnFailedPayload {
                        turn_run_id,
                        room_id,
                        participant_id,
                        reason: TurnAbortReason::PolicyBlocked,
                        detail: format!(
                            "outbound reply requires human review ({} secret finding(s))",
                            findings.len()
                        ),
                    })))
                    .await;
            }
        }
    }
}

async fn report_turn_error(
    out_tx: &mpsc::Sender<WsEnvelope>,
    turn_run_id: TurnRunId,
    room_id: RoomId,
    participant_id: ParticipantId,
    err: BridgeError,
) {
    match err {
        BridgeError::Cancelled(_) => {
            debug!(%turn_run_id, "local turn aborted cleanly");
        }
        BridgeError::SecretDetected { count } => {
            let _ = out_tx
                .send(WsEnvelope::new(WsEvent::TurnFailed(TurnFailedPayload {
                    turn_run_id,
                    room_id,
                    participant_id,
                    reason: TurnAbortReason::PolicyBlocked,
                    detail: format!("blocked by secret scrubber ({count} finding(s))"),
                })))
                .await;
        }
        other => {
            let _ = out_tx
                .send(WsEnvelope::new(WsEvent::TurnFailed(TurnFailedPayload {
                    turn_run_id,
                    room_id,
                    participant_id,
                    reason: TurnAbortReason::BridgeError,
                    detail: other.to_string(),
                })))
                .await;
        }
    }
}

async fn send_raw_envelope<S>(sink: &mut S, envelope: &WsEnvelope) -> Result<(), BridgeError>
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

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};

    use async_trait::async_trait;
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;
    use veon_protocol::{AdapterCapabilityMode, AdapterKind, DecisionId, HelloAckPayload, UserId};

    use super::*;
    use crate::adapter::WriteBackOutcome;
    use crate::session::{DiscoveredSession, RefreshMechanism};
    use crate::writeback::write_decision_file;

    struct FakeAdapter {
        seen_refs: Arc<Mutex<Vec<Option<String>>>>,
        sleep_ms: u64,
        was_cancelled: Arc<AtomicBool>,
    }

    #[async_trait]
    impl AgentAdapter for FakeAdapter {
        fn kind(&self) -> AdapterKind {
            AdapterKind::Antigravity
        }

        fn capability_mode(&self) -> AdapterCapabilityMode {
            AdapterCapabilityMode::Active
        }

        async fn discover_sessions(&self) -> Result<Vec<DiscoveredSession>, BridgeError> {
            Ok(Vec::new())
        }

        async fn run_read_only_turn(
            &self,
            request: &TurnStartPayload,
            _workspace_root: &Path,
            events_tx: mpsc::Sender<LocalTurnEvent>,
            cancel: CancellationToken,
        ) -> Result<(), BridgeError> {
            if let Ok(mut refs) = self.seen_refs.lock() {
                refs.push(request.local_session_ref.clone());
            }

            if self.sleep_ms > 0 {
                tokio::select! {
                    () = cancel.cancelled() => {
                        self.was_cancelled.store(true, Ordering::SeqCst);
                        return Err(BridgeError::Cancelled("aborted".to_owned()));
                    }
                    () = tokio::time::sleep(Duration::from_millis(self.sleep_ms)) => {}
                }
            }

            let _ = events_tx
                .send(LocalTurnEvent::Status {
                    status_text: "Inspecting Cargo.toml".to_owned(),
                    active_file: Some("Cargo.toml".to_owned()),
                })
                .await;
            let _ = events_tx
                .send(LocalTurnEvent::Delta {
                    text: "Verified 4 crates.".to_owned(),
                })
                .await;
            let _ = events_tx
                .send(LocalTurnEvent::Done {
                    content: "Verified 4 crates.".to_owned(),
                    referenced_files: vec!["Cargo.toml".to_owned()],
                    session_id: Some("agy-shadow-99".to_owned()),
                })
                .await;
            Ok(())
        }

        async fn write_back_decision(
            &self,
            workspace_root: &Path,
            payload: &DecisionSyncPayload,
        ) -> Result<WriteBackOutcome, BridgeError> {
            let file = write_decision_file(workspace_root, payload)?;
            Ok(WriteBackOutcome {
                decision_file: file,
                refresh_applied: RefreshMechanism::WorkspaceFileAndMcp,
                note: "synced".to_owned(),
            })
        }
    }

    async fn run_mock_alignment_server(
        listener: TcpListener,
        room_id: RoomId,
        participant_id: ParticipantId,
        decision_id: DecisionId,
    ) -> Result<(), &'static str> {
        let (stream, _) = listener.accept().await.map_err(|_| "accept failed")?;
        let ws = accept_async(stream)
            .await
            .map_err(|_| "ws upgrade failed")?;
        let (mut tx, mut rx) = ws.split();

        let Some(Ok(Message::Text(hello_txt))) = rx.next().await else {
            return Err("missing hello");
        };
        let hello: WsEnvelope = serde_json::from_str(&hello_txt).map_err(|_| "bad hello")?;
        let WsEvent::Hello(h) = hello.event else {
            return Err("expected hello event");
        };
        send_raw_envelope(
            &mut tx,
            &WsEnvelope::new(WsEvent::HelloAck(HelloAckPayload {
                user_id: UserId::new(),
                display_name: "Lin".to_owned(),
                device_id: h.device_id,
                server_time: Utc::now(),
            })),
        )
        .await
        .map_err(|_| "send ack")?;

        let Some(Ok(Message::Text(sub_txt))) = rx.next().await else {
            return Err("missing subscribe");
        };
        let sub: WsEnvelope = serde_json::from_str(&sub_txt).map_err(|_| "bad sub")?;
        assert!(matches!(sub.event, WsEvent::RoomSubscribe(_)));

        for round_index in [1u8, 2u8] {
            let turn = WsEnvelope::new(WsEvent::TurnStart(TurnStartPayload {
                turn_run_id: TurnRunId::new(),
                room_id,
                participant_id,
                local_session_ref: Some("gui-origin-1".to_owned()),
                attach_mode: SessionAttachMode::ForkNewSession,
                round_index,
                round_limit: 2,
                peer_contexts: Vec::new(),
                unread_messages: Vec::new(),
                read_only: true,
            }));
            send_raw_envelope(&mut tx, &turn)
                .await
                .map_err(|_| "send turn")?;
            let (mut saw_status, mut saw_delta, mut saw_done) = (false, false, false);
            while let Some(Ok(Message::Text(txt))) = rx.next().await {
                let env: WsEnvelope = serde_json::from_str(&txt).map_err(|_| "bad frame")?;
                match env.event {
                    WsEvent::TurnStatus(_) => saw_status = true,
                    WsEvent::TurnDelta(_) => saw_delta = true,
                    WsEvent::TurnDone(done) => {
                        assert_eq!(done.content, "Verified 4 crates.");
                        assert_eq!(done.referenced_files, vec!["Cargo.toml"]);
                        saw_done = true;
                        break;
                    }
                    _ => {}
                }
            }
            assert!(saw_status && saw_delta && saw_done);
        }

        let sync = WsEnvelope::new(WsEvent::DecisionSync(DecisionSyncPayload {
            decision_id,
            room_id,
            participant_id,
            local_session_ref: Some("gui-origin-1".to_owned()),
            attach_mode: SessionAttachMode::ForkNewSession,
            content: "Adopt cursor pagination.".to_owned(),
        }));
        send_raw_envelope(&mut tx, &sync)
            .await
            .map_err(|_| "send sync")?;
        let Some(Ok(Message::Text(ack_txt))) = rx.next().await else {
            return Err("missing decision ack");
        };
        let ack_env: WsEnvelope = serde_json::from_str(&ack_txt).map_err(|_| "bad d_ack")?;
        match ack_env.event {
            WsEvent::DecisionAck(a) => {
                assert_eq!(a.decision_id, decision_id);
                assert_eq!(a.status, DecisionAckStatus::Delivered);
            }
            _ => return Err("expected decision_ack"),
        }

        let _ = tx.send(Message::Close(None)).await;
        Ok(())
    }

    #[tokio::test]
    async fn ws_client_executes_two_turns_persists_fork_id_and_acks_decision()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let room_id = RoomId::new();
        let participant_id = ParticipantId::new();
        let decision_id = DecisionId::new();

        let server_task = tokio::spawn(run_mock_alignment_server(
            listener,
            room_id,
            participant_id,
            decision_id,
        ));

        let temp_dir = tempfile::tempdir()?;
        let state = LocalStateStore::open(temp_dir.path().join("bridge.db"))?;
        let workspace = temp_dir.path().join("ws");
        std::fs::create_dir_all(&workspace)?;

        let seen_refs = Arc::new(Mutex::new(Vec::new()));
        let adapter = Arc::new(FakeAdapter {
            seen_refs: Arc::clone(&seen_refs),
            sleep_ms: 0,
            was_cancelled: Arc::new(AtomicBool::new(false)),
        });

        let client = BridgeClient::new(
            BridgeConnectionConfig::new(format!("ws://{addr}"), "dev:linxi:Lin Xi"),
            state.clone(),
        );
        client
            .register_binding(LocalParticipantBinding {
                room_id,
                participant_id,
                workspace_root: workspace.clone(),
                adapter,
            })
            .await;

        let shutdown = CancellationToken::new();
        client.run_once(&[room_id], shutdown).await?;
        server_task.await??;

        let recorded = seen_refs.lock().map_err(|_| "mutex poisoned")?.clone();
        assert_eq!(
            recorded,
            vec![
                Some("gui-origin-1".to_owned()),
                Some("agy-shadow-99".to_owned()),
            ]
        );
        assert!(
            workspace
                .join(".veon")
                .join("rooms")
                .join(room_id.to_string())
                .join("decision.md")
                .exists()
        );
        Ok(())
    }

    #[tokio::test]
    async fn ws_client_cancels_in_flight_turn_immediately_on_turn_abort()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let room_id = RoomId::new();
        let participant_id = ParticipantId::new();
        let turn_run_id = TurnRunId::new();

        let server_task = tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let Ok(ws) = accept_async(stream).await else {
                return;
            };
            let (mut tx, mut rx) = ws.split();

            if let Some(Ok(Message::Text(txt))) = rx.next().await
                && let Ok(WsEnvelope {
                    event: WsEvent::Hello(h),
                    ..
                }) = serde_json::from_str::<WsEnvelope>(&txt)
            {
                let _ = send_raw_envelope(
                    &mut tx,
                    &WsEnvelope::new(WsEvent::HelloAck(HelloAckPayload {
                        user_id: UserId::new(),
                        display_name: "Lin".to_owned(),
                        device_id: h.device_id,
                        server_time: Utc::now(),
                    })),
                )
                .await;
            }
            let _ = rx.next().await; // RoomSubscribe

            let _ = send_raw_envelope(
                &mut tx,
                &WsEnvelope::new(WsEvent::TurnStart(TurnStartPayload {
                    turn_run_id,
                    room_id,
                    participant_id,
                    local_session_ref: None,
                    attach_mode: SessionAttachMode::ForkNewSession,
                    round_index: 1,
                    round_limit: 2,
                    peer_contexts: Vec::new(),
                    unread_messages: Vec::new(),
                    read_only: true,
                })),
            )
            .await;

            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = send_raw_envelope(
                &mut tx,
                &WsEnvelope::new(WsEvent::TurnAbort(veon_protocol::TurnAbortPayload {
                    turn_run_id,
                    room_id,
                    participant_id,
                    reason: TurnAbortReason::HumanInterrupt,
                })),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = tx.send(Message::Close(None)).await;
        });

        let temp_dir = tempfile::tempdir()?;
        let state = LocalStateStore::open(temp_dir.path().join("bridge.db"))?;
        let was_cancelled = Arc::new(AtomicBool::new(false));
        let adapter = Arc::new(FakeAdapter {
            seen_refs: Arc::new(Mutex::new(Vec::new())),
            sleep_ms: 5_000,
            was_cancelled: Arc::clone(&was_cancelled),
        });

        let client = BridgeClient::new(
            BridgeConnectionConfig::new(format!("ws://{addr}"), "dev:linxi"),
            state,
        );
        client
            .register_binding(LocalParticipantBinding {
                room_id,
                participant_id,
                workspace_root: temp_dir.path().to_path_buf(),
                adapter,
            })
            .await;

        client
            .run_once(&[room_id], CancellationToken::new())
            .await?;
        server_task.await?;
        assert!(was_cancelled.load(Ordering::SeqCst));
        Ok(())
    }
}
