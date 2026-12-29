use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{SessionAttachMode, TurnStartPayload};

use crate::adapter::{LocalTurnEvent, OutboundReviewPolicy};
use crate::error::BridgeError;
use crate::runners::codex::CodexAdapter;
use crate::runners::codex_rpc::{read_app_server_response, send_app_server_message};
use crate::runners::codex_stream::{
    AppServerIo, collect_codex_app_server_turn, send_graceful_turn_interrupt,
};
use crate::runners::process::{ParsedStreamState, finish_stream_state, spawn_stderr_collector};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ThreadAttachStrategy {
    ResumeAndBind,
    ResumeExact,
    PersistentForkAndBind,
    EphemeralReadOnlyFork,
}

pub(super) struct CodexTurnInput<'a> {
    pub workspace_root: &'a Path,
    pub prompt: &'a str,
    pub image_paths: &'a [std::path::PathBuf],
}

impl ThreadAttachStrategy {
    const fn persists_runtime_id(self) -> bool {
        matches!(self, Self::ResumeAndBind | Self::PersistentForkAndBind)
    }
}

pub(crate) fn is_codex_writer_lock_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("already has an active writer") || lower.contains("thread-store conflict")
}

fn app_server_thread_id(result: &Value) -> Option<String> {
    result
        .pointer("/thread/id")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
}

async fn initialize_and_attach_thread(
    io: &mut AppServerIo,
    request: &TurnStartPayload,
    strategy: ThreadAttachStrategy,
    cancel: &CancellationToken,
) -> Result<String, BridgeError> {
    send_app_server_message(
        &mut io.stdin,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": { "name": "veon-bridge", "version": env!("CARGO_PKG_VERSION") }
            }
        }),
    )
    .await?;
    let _ = read_app_server_response(&mut io.lines, cancel, 1).await?;
    send_app_server_message(
        &mut io.stdin,
        json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }),
    )
    .await?;

    let source_ref = request
        .local_session_ref
        .as_deref()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(|| {
            BridgeError::SessionNotFound(
                "codex requires an existing thread_id so GUI/CLI lineage stays intact".to_owned(),
            )
        })?;
    let thread_request = match strategy {
        ThreadAttachStrategy::ResumeAndBind | ThreadAttachStrategy::ResumeExact => {
            CodexAdapter::build_app_server_resume_rpc(2, source_ref)
        }
        ThreadAttachStrategy::PersistentForkAndBind => {
            CodexAdapter::build_app_server_fork_rpc(2, source_ref)
        }
        ThreadAttachStrategy::EphemeralReadOnlyFork => {
            CodexAdapter::build_app_server_ephemeral_fork_rpc(2, source_ref)
        }
    };
    send_app_server_message(&mut io.stdin, thread_request).await?;
    let thread_result = match read_app_server_response(&mut io.lines, cancel, 2).await {
        // Only a refusal before turn/start is safe to retry as busy.
        Err(BridgeError::Internal(message))
            if strategy == ThreadAttachStrategy::ResumeExact
                && is_codex_writer_lock_error(&message) =>
        {
            return Err(BridgeError::ActiveWriterConflict("session busy".to_owned()));
        }
        result => result?,
    };
    let thread_id = app_server_thread_id(&thread_result).ok_or_else(|| {
        BridgeError::Internal("Codex app-server did not return a thread id".to_owned())
    })?;
    if strategy == ThreadAttachStrategy::ResumeExact && thread_id != source_ref {
        return Err(BridgeError::SessionNotFound(
            "original thread mismatch".to_owned(),
        ));
    }
    Ok(thread_id)
}

async fn execute_attached_turn(
    io: &mut AppServerIo,
    request: &TurnStartPayload,
    input: CodexTurnInput<'_>,
    strategy: ThreadAttachStrategy,
    review_policy: OutboundReviewPolicy,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
) -> Result<(), BridgeError> {
    let thread_id = initialize_and_attach_thread(io, request, strategy, cancel).await?;
    if strategy.persists_runtime_id() {
        let _ = events_tx
            .send(LocalTurnEvent::SessionBound {
                session_id: thread_id.clone(),
            })
            .await;
    }

    let mut turn_request = CodexAdapter::build_app_server_turn_start_rpc_with_images(
        3,
        &thread_id,
        input.prompt,
        request.model.as_deref(),
        request.reasoning_effort.as_deref(),
        input.image_paths,
    );
    if let Some(params) = turn_request
        .get_mut("params")
        .and_then(Value::as_object_mut)
    {
        params.insert(
            "cwd".to_owned(),
            json!(input.workspace_root.to_string_lossy()),
        );
        params.insert("turnTrigger".to_owned(), json!("veon"));
    }
    send_app_server_message(&mut io.stdin, turn_request).await?;

    let turn_result = read_app_server_response(&mut io.lines, cancel, 3).await?;
    let turn_id = turn_result
        .pointer("/turn/id")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            BridgeError::Internal("Codex app-server did not return a turn id".to_owned())
        })?
        .to_owned();

    let mut state = ParsedStreamState {
        session_id: strategy.persists_runtime_id().then(|| thread_id.clone()),
        ..ParsedStreamState::default()
    };
    if let Err(err) =
        collect_codex_app_server_turn(&mut io.lines, cancel, &turn_id, &mut state, events_tx).await
    {
        if matches!(err, BridgeError::Cancelled(_)) {
            send_graceful_turn_interrupt(io, &thread_id).await;
        }
        return Err(err);
    }

    finish_stream_state(state, events_tx, review_policy).await
}

pub(super) async fn run_codex_app_server_once(
    binary: &Path,
    request: &TurnStartPayload,
    input: CodexTurnInput<'_>,
    strategy: ThreadAttachStrategy,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
) -> Result<(), BridgeError> {
    run_codex_app_server_with_policy(
        binary,
        request,
        input,
        strategy,
        OutboundReviewPolicy::AutoBlock,
        events_tx,
        cancel,
    )
    .await
}

pub(crate) async fn run_codex_ephemeral_summary_turn(
    binary: &Path,
    request: &TurnStartPayload,
    workspace_root: &Path,
    prompt: &str,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
) -> Result<(), BridgeError> {
    let input = CodexTurnInput {
        workspace_root,
        prompt,
        image_paths: &[],
    };
    run_codex_app_server_with_policy(
        binary,
        request,
        input,
        ThreadAttachStrategy::EphemeralReadOnlyFork,
        OutboundReviewPolicy::RequestHumanApproval,
        events_tx,
        cancel,
    )
    .await
}

async fn run_codex_app_server_with_policy(
    binary: &Path,
    request: &TurnStartPayload,
    input: CodexTurnInput<'_>,
    strategy: ThreadAttachStrategy,
    review_policy: OutboundReviewPolicy,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
) -> Result<(), BridgeError> {
    let mut cmd = Command::new(binary);
    if strategy == ThreadAttachStrategy::EphemeralReadOnlyFork {
        cmd.args(["-c", "mcp_servers={}", "-c", "web_search=\"disabled\""]);
    }
    cmd.args(["app-server", "--listen", "stdio://"])
        .current_dir(input.workspace_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(unix)]
    {
        cmd.process_group(0);
    }

    let mut child = cmd.spawn()?;
    let stdout = child.stdout.take().ok_or_else(|| {
        BridgeError::Internal("failed to capture Codex app-server stdout".to_owned())
    })?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| BridgeError::Internal("failed to open Codex app-server stdin".to_owned()))?;
    let stderr_task = child.stderr.take().map(spawn_stderr_collector);

    let mut io = AppServerIo {
        stdin,
        lines: BufReader::new(stdout).lines(),
    };
    let protocol_result = execute_attached_turn(
        &mut io,
        request,
        input,
        strategy,
        review_policy,
        events_tx,
        cancel,
    )
    .await;

    let _ = child.start_kill();
    let _ = child.wait().await;
    let stderr_tail = match stderr_task {
        Some(handle) => handle.await.unwrap_or_default(),
        None => String::new(),
    };
    match protocol_result {
        Ok(()) => Ok(()),
        Err(BridgeError::Internal(message)) if !stderr_tail.is_empty() => {
            Err(BridgeError::Internal(format!("{message}: {stderr_tail}")))
        }
        Err(err) => Err(err),
    }
}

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
