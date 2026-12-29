use std::path::Path;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{SessionAttachMode, TurnStartPayload};

use crate::adapter::LocalTurnEvent;
use crate::error::BridgeError;

use super::{
    CodexTurnInput, ThreadAttachStrategy, is_codex_writer_lock_error, run_codex_app_server_once,
};

pub(crate) async fn run_codex_app_server_turn_with_images(
    binary: &Path,
    request: &TurnStartPayload,
    workspace_root: &Path,
    prompt: &str,
    image_paths: &[std::path::PathBuf],
    events_tx: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
) -> Result<(), BridgeError> {
    let initial_strategy = match request.attach_mode {
        SessionAttachMode::ContinueInPlace => ThreadAttachStrategy::ResumeAndBind,
        SessionAttachMode::ForkNewSession => ThreadAttachStrategy::PersistentForkAndBind,
    };

    let mut result = run_codex_app_server_once(
        binary,
        request,
        CodexTurnInput {
            workspace_root,
            prompt,
            image_paths,
        },
        initial_strategy,
        events_tx,
        cancel,
    )
    .await;

    if initial_strategy == ThreadAttachStrategy::ResumeAndBind
        && let Err(BridgeError::Internal(ref message)) = result
        && is_codex_writer_lock_error(message)
    {
        tokio::select! {
            () = cancel.cancelled() => {
                return Err(BridgeError::Cancelled("turn aborted by room orchestrator".to_owned()));
            }
            () = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
        result = run_codex_app_server_once(
            binary,
            request,
            CodexTurnInput {
                workspace_root,
                prompt,
                image_paths,
            },
            ThreadAttachStrategy::ResumeAndBind,
            events_tx,
            cancel,
        )
        .await;
    }

    if initial_strategy == ThreadAttachStrategy::ResumeAndBind
        && let Err(BridgeError::Internal(ref message)) = result
        && is_codex_writer_lock_error(message)
    {
        let fallback = if request.runtime_session_ref.is_some() {
            ThreadAttachStrategy::EphemeralReadOnlyFork
        } else {
            ThreadAttachStrategy::PersistentForkAndBind
        };
        return run_codex_app_server_once(
            binary,
            request,
            CodexTurnInput {
                workspace_root,
                prompt,
                image_paths,
            },
            fallback,
            events_tx,
            cancel,
        )
        .await;
    }
    result
}
