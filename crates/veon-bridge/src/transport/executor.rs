use std::sync::Arc;

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};
use veon_protocol::{
    DecisionAckPayload, DecisionAckStatus, DecisionSyncPayload, ParticipantId, RoomId,
    SessionAttachMode, TurnAbortReason, TurnDeltaPayload, TurnDonePayload, TurnFailedPayload,
    TurnRunId, TurnStartPayload, TurnStatusPayload, WsEnvelope, WsEvent,
};

use crate::adapter::LocalTurnEvent;
use crate::error::BridgeError;
use crate::state::LocalStateStore;
use crate::transport::client::BridgeClient;

pub(super) async fn spawn_turn_execution(
    client: &BridgeClient,
    mut payload: TurnStartPayload,
    out_tx: mpsc::Sender<WsEnvelope>,
) {
    let key = (payload.room_id, payload.participant_id);
    let binding = { client.bindings.read().await.get(&key).cloned() };
    let Some(binding) = binding else {
        if client
            .is_owned_participant(payload.room_id, payload.participant_id)
            .await
        {
            warn!(
                room_id = %payload.room_id,
                participant_id = %payload.participant_id,
                turn_run_id = %payload.turn_run_id,
                "owned participant missing local workspace binding; failing turn immediately"
            );
            report_turn_error(
                &out_tx,
                payload.turn_run_id,
                payload.room_id,
                payload.participant_id,
                BridgeError::Internal(
                    "local workspace binding missing on this device; re-mount the agent session in this room".to_owned(),
                ),
            )
            .await;
        }
        return;
    };

    // Resume the previously created forked/shadow runtime session across subsequent turns.
    if let Ok(Some(saved_runtime_id)) = client
        .state
        .get_runtime_session_id(payload.room_id, payload.participant_id)
    {
        payload.runtime_session_ref = Some(saved_runtime_id.clone());
        payload.local_session_ref = Some(saved_runtime_id);
        payload.attach_mode = SessionAttachMode::ContinueInPlace;
    }

    let turn_run_id = payload.turn_run_id;
    let room_id = payload.room_id;
    let participant_id = payload.participant_id;
    let cancel = CancellationToken::new();

    if let Ok(mut guard) = client.active_turns.lock() {
        guard.insert(turn_run_id, cancel.clone());
    }

    let active_turns = Arc::clone(&client.active_turns);
    let state = client.state.clone();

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

pub(super) async fn handle_decision_sync(
    client: &BridgeClient,
    payload: DecisionSyncPayload,
    out_tx: mpsc::Sender<WsEnvelope>,
) {
    let key = (payload.room_id, payload.participant_id);
    let binding = { client.bindings.read().await.get(&key).cloned() };
    let Some(binding) = binding else {
        if client
            .is_owned_participant(payload.room_id, payload.participant_id)
            .await
        {
            let _ = out_tx
                .send(WsEnvelope::new(WsEvent::DecisionAck(DecisionAckPayload {
                    decision_id: payload.decision_id,
                    room_id: payload.room_id,
                    participant_id: payload.participant_id,
                    status: DecisionAckStatus::Failed,
                    detail: Some(
                        "local workspace binding missing on this device; re-mount the agent session"
                            .to_owned(),
                    ),
                })))
                .await;
        }
        return;
    };

    // Respect per-room manual sign-off preference when auto-writeback is explicitly disabled.
    if client
        .state
        .get_room_auto_writeback(payload.room_id)
        .ok()
        .flatten()
        == Some(false)
    {
        debug!(
            room_id = %payload.room_id,
            decision_id = %payload.decision_id,
            "skipping automatic projection writeback; awaiting local owner sign-off"
        );
        return;
    }

    let mut writeback_payload = payload.clone();
    if writeback_payload.runtime_session_ref.is_none() {
        writeback_payload.runtime_session_ref = client
            .state
            .get_runtime_session_id(payload.room_id, payload.participant_id)
            .ok()
            .flatten();
    }

    let ack = match binding
        .adapter
        .write_back_decision(&binding.workspace_root, &writeback_payload)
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
            LocalTurnEvent::SessionBound { session_id } => {
                let trimmed = session_id.trim();
                if !trimmed.is_empty() {
                    let _ = relay_state.set_runtime_session_id(room_id, participant_id, trimmed);
                }
            }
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
            LocalTurnEvent::NeedsReview {
                findings,
                session_id,
                ..
            } => {
                if let Some(sid) = session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let _ = relay_state.set_runtime_session_id(room_id, participant_id, sid);
                }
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
