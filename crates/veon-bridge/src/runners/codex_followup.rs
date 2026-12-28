use std::path::Path;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{DecisionSyncPayload, SessionAttachMode, TurnRunId, TurnStartPayload};

use crate::adapter::LocalHandoffStatus;
use crate::error::BridgeError;
use crate::runners::codex_app_server::{
    CodexTurnInput, ThreadAttachStrategy, is_codex_writer_lock_error, run_codex_app_server_once,
};
use crate::runners::process::DECISION_FOLLOWUP_TIMEOUT;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CodexFollowupOutcome {
    DeliveredToThread(String),
    DeferredActiveWriter(String),
}

pub(super) async fn send_local_handoff(
    binary: &Path,
    workspace_root: &Path,
    session_id: &str,
    text: &str,
) -> LocalHandoffStatus {
    let request = TurnStartPayload {
        local_session_ref: Some(session_id.to_owned()),
        attach_mode: SessionAttachMode::ContinueInPlace,
        read_only: true,
        ..Default::default()
    };
    // No event relay: the answer stays in the selected private thread.
    let (tx, rx) = mpsc::channel(1);
    drop(rx);
    let result = run_codex_app_server_once(
        binary,
        &request,
        CodexTurnInput {
            workspace_root,
            prompt: text,
            image_paths: &[],
        },
        ThreadAttachStrategy::ResumeExact,
        &tx,
        &CancellationToken::new(),
    )
    .await;
    match result {
        Ok(()) => LocalHandoffStatus::Delivered,
        Err(BridgeError::ActiveWriterConflict(_)) => LocalHandoffStatus::Busy,
        Err(BridgeError::SessionNotFound(_)) => LocalHandoffStatus::Manual,
        Err(_) => LocalHandoffStatus::Unconfirmed,
    }
}

pub(crate) async fn run_codex_decision_followup(
    binary: &Path,
    workspace_root: &Path,
    payload: &DecisionSyncPayload,
    prompt: &str,
) -> Result<CodexFollowupOutcome, BridgeError> {
    // Prefer the user's original coding thread (`local_session_ref`) over any forked read-only
    // group-chat shadow (`runtime_session_ref`) so confirmed decisions land where implementation happens.
    let target_thread = payload
        .local_session_ref
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .or_else(|| {
            payload
                .runtime_session_ref
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
        })
        .ok_or_else(|| BridgeError::SessionNotFound("Codex source session is missing".to_owned()))?
        .to_owned();

    let request = TurnStartPayload {
        turn_run_id: TurnRunId::new(),
        room_id: payload.room_id,
        participant_id: payload.participant_id,
        local_session_ref: Some(target_thread.clone()),
        runtime_session_ref: None,
        attach_mode: SessionAttachMode::ContinueInPlace,
        model: None,
        reasoning_effort: None,
        round_index: 0,
        round_limit: 0,
        trigger_seq: None,
        code_contexts: Vec::new(),
        discussion_messages: Vec::new(),
        read_only: true,
        ..Default::default()
    };

    let cancel = CancellationToken::new();
    let cancel_for_timeout = cancel.clone();
    let outcome = tokio::time::timeout(DECISION_FOLLOWUP_TIMEOUT, async {
        let mut attempt =
            execute_followup_once(binary, workspace_root, &request, prompt, &cancel).await;
        if let Err(BridgeError::Internal(ref msg)) = attempt
            && is_codex_writer_lock_error(msg)
        {
            tokio::time::sleep(Duration::from_millis(250)).await;
            attempt =
                execute_followup_once(binary, workspace_root, &request, prompt, &cancel).await;
        }
        match attempt {
            Ok(()) => Ok(CodexFollowupOutcome::DeliveredToThread(target_thread)),
            Err(BridgeError::Internal(ref msg)) if is_codex_writer_lock_error(msg) => {
                Ok(CodexFollowupOutcome::DeferredActiveWriter(target_thread))
            }
            Err(err) => Err(err),
        }
    })
    .await;

    if let Ok(res) = outcome {
        res
    } else {
        cancel_for_timeout.cancel();
        Err(BridgeError::Internal(format!(
            "Codex decision follow-up timed out after {}s",
            DECISION_FOLLOWUP_TIMEOUT.as_secs()
        )))
    }
}

async fn execute_followup_once(
    binary: &Path,
    workspace_root: &Path,
    request: &TurnStartPayload,
    prompt: &str,
    cancel: &CancellationToken,
) -> Result<(), BridgeError> {
    let (events_tx, mut events_rx) = mpsc::channel(64);
    let drain = tokio::spawn(async move { while events_rx.recv().await.is_some() {} });
    let result = run_codex_app_server_once(
        binary,
        request,
        CodexTurnInput {
            workspace_root,
            prompt,
            image_paths: &[],
        },
        ThreadAttachStrategy::ResumeAndBind,
        &events_tx,
        cancel,
    )
    .await;
    drop(events_tx);
    let _ = drain.await;
    result
}
