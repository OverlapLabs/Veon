mod bindings;
mod client;
mod executor;
mod local_handoff;
mod types;

pub use client::BridgeClient;
pub use types::{BridgeConnectionConfig, BridgeConnectionStatus, LocalParticipantBinding};

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use async_trait::async_trait;
    use chrono::Utc;
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio_tungstenite::accept_async;
    use tokio_tungstenite::tungstenite::Message;
    use tokio_util::sync::CancellationToken;
    use veon_protocol::{
        AdapterCapabilityMode, AdapterKind, DecisionAckStatus, DecisionId, DecisionSyncPayload,
        HelloAckPayload, ParticipantId, RoomId, SessionAttachMode, TurnAbortPayload,
        TurnAbortReason, TurnRunId, TurnStartPayload, UserId, WsEnvelope, WsEvent,
    };

    use super::*;
    use crate::adapter::{AgentAdapter, LocalTurnEvent, SessionDelivery, WriteBackOutcome};
    use crate::error::BridgeError;
    use crate::session::{DiscoveredSession, RefreshMechanism};
    use crate::state::LocalStateStore;
    use crate::transport::types::send_raw_envelope;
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
                session_delivery: SessionDelivery::Manual,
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
                runtime_session_ref: None,
                attach_mode: SessionAttachMode::ForkNewSession,
                model: None,
                reasoning_effort: None,
                round_index,
                round_limit: 2,
                trigger_seq: None,
                code_contexts: Vec::new(),
                discussion_messages: Vec::new(),
                read_only: true,
                ..Default::default()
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
            status: veon_protocol::DecisionStatus::Confirmed,
            ..Default::default()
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
                assert_eq!(a.detail.as_deref(), Some("veon:file"));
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
        state.set_room_auto_writeback(room_id, true)?;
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
        let mut ui_events = client.subscribe_events();
        client
            .register_binding(LocalParticipantBinding {
                room_id,
                participant_id,
                workspace_root: workspace.clone(),
                adapter,
            })
            .await;

        client
            .run_once(&[room_id], CancellationToken::new())
            .await?;
        server_task.await??;

        assert!(ui_events.try_recv().is_ok());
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
                .join("current.md")
                .exists()
        );
        Ok(())
    }

    #[tokio::test]
    async fn decision_requires_trust_and_a_workspace_before_reporting_file_delivery()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let state = LocalStateStore::open(dir.path().join("bridge.db"))?;
        let client = BridgeClient::new(
            BridgeConnectionConfig::new("ws://localhost", "dev:lin"),
            state.clone(),
        );
        let payload = DecisionSyncPayload {
            status: veon_protocol::DecisionStatus::Confirmed,
            content: "Terms".to_owned(),
            ..Default::default()
        };
        client
            .owned_participants
            .write()
            .await
            .insert((payload.room_id, payload.participant_id));
        let (tx, mut rx) = mpsc::channel(2);
        executor::handle_decision_sync(&client, payload.clone(), tx.clone()).await;
        assert!(rx.try_recv().is_err());
        state.set_room_auto_writeback(payload.room_id, true)?;
        executor::handle_decision_sync(&client, payload, tx).await;
        let WsEvent::DecisionAck(ack) = rx.try_recv()?.event else {
            return Err("missing receipt".into());
        };
        assert_eq!(ack.status, DecisionAckStatus::Failed);
        assert_eq!(ack.detail.as_deref(), Some("veon:no-workspace"));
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
            let _ = rx.next().await;

            let _ = send_raw_envelope(
                &mut tx,
                &WsEnvelope::new(WsEvent::TurnStart(TurnStartPayload {
                    turn_run_id,
                    room_id,
                    participant_id,
                    local_session_ref: None,
                    runtime_session_ref: None,
                    attach_mode: SessionAttachMode::ForkNewSession,
                    model: None,
                    reasoning_effort: None,
                    round_index: 1,
                    round_limit: 2,
                    trigger_seq: None,
                    code_contexts: Vec::new(),
                    discussion_messages: Vec::new(),
                    read_only: true,
                    ..Default::default()
                })),
            )
            .await;

            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = send_raw_envelope(
                &mut tx,
                &WsEnvelope::new(WsEvent::TurnAbort(TurnAbortPayload {
                    turn_run_id,
                    room_id,
                    participant_id,
                    reason: TurnAbortReason::ManualStop,
                    detail: None,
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

    #[tokio::test]
    async fn ws_client_supports_dynamic_subscribe_send_and_unsubscribe()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let room_id = RoomId::new();

        let server_task = tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return Vec::new();
            };
            let Ok(ws) = accept_async(stream).await else {
                return Vec::new();
            };
            let (mut tx, mut rx) = ws.split();
            let mut seen = Vec::new();
            while let Some(Ok(Message::Text(txt))) = rx.next().await {
                if let Ok(env) = serde_json::from_str::<WsEnvelope>(&txt) {
                    match env.event {
                        WsEvent::Hello(h) => {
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
                        WsEvent::RoomSubscribe(sub) => {
                            seen.push(format!("sub:{}", sub.room_id));
                        }
                        WsEvent::MessageSend(msg) => {
                            seen.push(format!("msg:{}", msg.content));
                        }
                        WsEvent::RoomUnsubscribe(unsub) => {
                            seen.push(format!("unsub:{}", unsub.room_id));
                            let _ = tx.send(Message::Close(None)).await;
                            break;
                        }
                        _ => {}
                    }
                }
            }
            seen
        });

        let temp_dir = tempfile::tempdir()?;
        let state = LocalStateStore::open(temp_dir.path().join("bridge.db"))?;
        let client = BridgeClient::new(
            BridgeConnectionConfig::new(format!("ws://{addr}"), "dev:linxi"),
            state,
        );
        let mut status_rx = client.subscribe_status();
        let shutdown = CancellationToken::new();
        let runner = {
            let c = client.clone();
            let s = shutdown.clone();
            tokio::spawn(async move { c.run_once(&[], s).await })
        };

        while !matches!(
            *status_rx.borrow(),
            BridgeConnectionStatus::Connected { .. }
        ) {
            status_rx.changed().await?;
        }
        client.subscribe_room(room_id, None).await?;
        client
            .send_event(WsEvent::MessageSend(veon_protocol::MessageSendPayload {
                room_id,
                content: "hello desktop".to_owned(),
                mentions: Vec::new(),
                attachments: Vec::new(),
            }))
            .await?;
        client.unsubscribe_room(room_id).await?;

        runner.await??;
        let seen = server_task.await?;
        assert_eq!(
            seen,
            vec![
                format!("sub:{room_id}"),
                "msg:hello desktop".to_owned(),
                format!("unsub:{room_id}"),
            ]
        );
        Ok(())
    }

    #[tokio::test]
    async fn restores_persisted_bindings_across_bridge_restart()
    -> Result<(), Box<dyn std::error::Error>> {
        let temp_dir = tempfile::tempdir()?;
        let db_path = temp_dir.path().join("bridge.db");
        let room_id = RoomId::new();
        let participant_id = ParticipantId::new();

        let adapter = Arc::new(FakeAdapter {
            seen_refs: Arc::new(Mutex::new(Vec::new())),
            sleep_ms: 0,
            was_cancelled: Arc::new(AtomicBool::new(false)),
        });

        let client_before = BridgeClient::new(
            BridgeConnectionConfig::new("ws://127.0.0.1:1", "dev:lin"),
            LocalStateStore::open(db_path.clone())?,
        );
        client_before
            .register_binding(LocalParticipantBinding {
                room_id,
                participant_id,
                workspace_root: temp_dir.path().to_path_buf(),
                adapter: adapter.clone(),
            })
            .await;

        let mut registry = crate::registry::AdapterRegistry::new();
        registry.register(adapter);

        let client_after = BridgeClient::new(
            BridgeConnectionConfig::new("ws://127.0.0.1:1", "dev:lin"),
            LocalStateStore::open(db_path)?,
        );
        let restored = client_after
            .restore_bindings_from_registry(&registry)
            .await?;
        assert_eq!(restored, 1);
        assert!(
            client_after
                .is_owned_participant(room_id, participant_id)
                .await
        );

        client_after
            .unregister_binding(room_id, participant_id)
            .await;
        assert!(
            !client_after
                .is_owned_participant(room_id, participant_id)
                .await
        );
        let client_final = BridgeClient::new(
            BridgeConnectionConfig::new("ws://127.0.0.1:1", "dev:lin"),
            LocalStateStore::open(temp_dir.path().join("bridge.db"))?,
        );
        assert_eq!(
            client_final
                .restore_bindings_from_registry(&registry)
                .await?,
            0
        );
        Ok(())
    }

    type ObservedTurn = (SessionAttachMode, Option<String>, Option<String>);

    struct SessionBoundBeforeAbortAdapter {
        observed_turns: Arc<Mutex<Vec<ObservedTurn>>>,
    }

    #[async_trait]
    impl AgentAdapter for SessionBoundBeforeAbortAdapter {
        fn kind(&self) -> AdapterKind {
            AdapterKind::Codex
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
            let turn_index = if let Ok(mut guard) = self.observed_turns.lock() {
                guard.push((
                    request.attach_mode,
                    request.local_session_ref.clone(),
                    request.runtime_session_ref.clone(),
                ));
                guard.len()
            } else {
                0
            };

            if turn_index == 1 {
                let _ = events_tx
                    .send(LocalTurnEvent::SessionBound {
                        session_id: "codex-fork-77".to_owned(),
                    })
                    .await;
                cancel.cancelled().await;
                return Err(BridgeError::Cancelled("aborted mid-turn".to_owned()));
            }

            let _ = events_tx
                .send(LocalTurnEvent::Done {
                    content: "Resumed same runtime fork.".to_owned(),
                    referenced_files: Vec::new(),
                    session_id: Some("codex-fork-77".to_owned()),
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
                session_delivery: SessionDelivery::Manual,
                refresh_applied: RefreshMechanism::WorkspaceFileAndMcp,
                note: "ok".to_owned(),
            })
        }
    }

    async fn drive_abort_then_resume_mock_server(
        listener: TcpListener,
        room_id: RoomId,
        participant_id: ParticipantId,
    ) {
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
        let _ = rx.next().await;

        let turn_1 = TurnRunId::new();
        let _ = send_raw_envelope(
            &mut tx,
            &WsEnvelope::new(WsEvent::TurnStart(TurnStartPayload {
                turn_run_id: turn_1,
                room_id,
                participant_id,
                local_session_ref: Some("codex-gui-orig".to_owned()),
                runtime_session_ref: None,
                attach_mode: SessionAttachMode::ForkNewSession,
                model: None,
                reasoning_effort: None,
                round_index: 1,
                round_limit: 2,
                trigger_seq: None,
                code_contexts: Vec::new(),
                discussion_messages: Vec::new(),
                read_only: true,
                ..Default::default()
            })),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        let _ = send_raw_envelope(
            &mut tx,
            &WsEnvelope::new(WsEvent::TurnAbort(TurnAbortPayload {
                turn_run_id: turn_1,
                room_id,
                participant_id,
                reason: TurnAbortReason::ManualStop,
                detail: None,
            })),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(40)).await;

        let _ = send_raw_envelope(
            &mut tx,
            &WsEnvelope::new(WsEvent::TurnStart(TurnStartPayload {
                turn_run_id: TurnRunId::new(),
                room_id,
                participant_id,
                local_session_ref: Some("codex-gui-orig".to_owned()),
                runtime_session_ref: None,
                attach_mode: SessionAttachMode::ForkNewSession,
                model: None,
                reasoning_effort: None,
                round_index: 1,
                round_limit: 2,
                trigger_seq: None,
                code_contexts: Vec::new(),
                discussion_messages: Vec::new(),
                read_only: true,
                ..Default::default()
            })),
        )
        .await;
        while let Some(Ok(Message::Text(txt))) = rx.next().await {
            if let Ok(WsEnvelope {
                event: WsEvent::TurnDone(_),
                ..
            }) = serde_json::from_str::<WsEnvelope>(&txt)
            {
                break;
            }
        }
        let _ = tx.send(Message::Close(None)).await;
    }

    #[tokio::test]
    async fn aborted_turn_preserves_session_bound_runtime_id_for_next_turn()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let room_id = RoomId::new();
        let participant_id = ParticipantId::new();
        let server_task = tokio::spawn(drive_abort_then_resume_mock_server(
            listener,
            room_id,
            participant_id,
        ));

        let temp_dir = tempfile::tempdir()?;
        let state = LocalStateStore::open(temp_dir.path().join("bridge.db"))?;
        let observed = Arc::new(Mutex::new(Vec::new()));
        let adapter = Arc::new(SessionBoundBeforeAbortAdapter {
            observed_turns: Arc::clone(&observed),
        });
        let client = BridgeClient::new(
            BridgeConnectionConfig::new(format!("ws://{addr}"), "dev:lin"),
            state.clone(),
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

        let recorded = observed.lock().map_err(|_| "mutex poisoned")?.clone();
        assert_eq!(
            recorded,
            vec![
                (
                    SessionAttachMode::ForkNewSession,
                    Some("codex-gui-orig".to_owned()),
                    None,
                ),
                (
                    SessionAttachMode::ContinueInPlace,
                    Some("codex-fork-77".to_owned()),
                    Some("codex-fork-77".to_owned()),
                ),
            ]
        );
        assert_eq!(
            state
                .get_runtime_session_id(room_id, participant_id)?
                .as_deref(),
            Some("codex-fork-77")
        );
        Ok(())
    }
}
