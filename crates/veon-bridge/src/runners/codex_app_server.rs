use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use veon_protocol::{SessionAttachMode, TurnStartPayload};

use crate::adapter::LocalTurnEvent;
use crate::error::BridgeError;
use crate::runners::codex::CodexAdapter;
use crate::runners::codex_rpc::{
    next_app_server_line, read_app_server_response, send_app_server_message,
};
use crate::runners::process::{ParsedStreamState, finish_stream_state, spawn_stderr_collector};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ThreadAttachStrategy {
    ResumeAndBind,
    PersistentForkAndBind,
    EphemeralReadOnlyFork,
}

impl ThreadAttachStrategy {
    const fn persists_runtime_id(self) -> bool {
        !matches!(self, Self::EphemeralReadOnlyFork)
    }
}

struct AppServerIo {
    stdin: ChildStdin,
    lines: tokio::io::Lines<BufReader<ChildStdout>>,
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

async fn collect_codex_app_server_turn(
    lines: &mut tokio::io::Lines<BufReader<ChildStdout>>,
    cancel: &CancellationToken,
    turn_id: &str,
    state: &mut ParsedStreamState,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
) -> Result<(), BridgeError> {
    let mut delta_items = HashSet::new();
    loop {
        let Some(line) = next_app_server_line(lines, cancel).await? else {
            return Err(BridgeError::Internal(
                "Codex app-server closed before turn completion".to_owned(),
            ));
        };
        let message = serde_json::from_str::<Value>(&line)?;
        let Some(method) = message.get("method").and_then(Value::as_str) else {
            continue;
        };
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        match method {
            "item/agentMessage/delta" => {
                if let Some(delta) = params.get("delta").and_then(Value::as_str)
                    && !delta.is_empty()
                {
                    state.full_text.push_str(delta);
                    if let Some(item_id) = params.get("itemId").and_then(Value::as_str) {
                        delta_items.insert(item_id.to_owned());
                    }
                    let scrubbed = crate::scrubber::scrub_outbound_text(delta);
                    let _ = events_tx
                        .send(LocalTurnEvent::Delta {
                            text: scrubbed.redacted_text,
                        })
                        .await;
                }
            }
            "item/completed" => {
                let item = params.get("item").cloned().unwrap_or(Value::Null);
                let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();
                if (item_type == "agentMessage" || item_type == "agent_message")
                    && let Some(text) = item.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    let item_id = item.get("id").and_then(Value::as_str).unwrap_or_default();
                    if !delta_items.contains(item_id) {
                        state.full_text.push_str(text);
                        let scrubbed = crate::scrubber::scrub_outbound_text(text);
                        let _ = events_tx
                            .send(LocalTurnEvent::Delta {
                                text: scrubbed.redacted_text,
                            })
                            .await;
                    }
                }
            }
            "item/started" | "item/updated" => {
                if let Some(command) = params.pointer("/item/command").and_then(Value::as_str) {
                    let _ = events_tx
                        .send(LocalTurnEvent::Status {
                            status_text: format!("Inspecting via: {command}"),
                            active_file: None,
                        })
                        .await;
                }
            }
            "error" => {
                if !params
                    .get("willRetry")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    state.error_message = params
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .or_else(|| params.pointer("/error/summary").and_then(Value::as_str))
                        .map(ToOwned::to_owned)
                        .or_else(|| Some("Codex app-server turn failed".to_owned()));
                }
            }
            "turn/completed" => {
                let turn = params.get("turn").cloned().unwrap_or(Value::Null);
                if turn.get("id").and_then(Value::as_str) != Some(turn_id) {
                    continue;
                }
                let status = turn
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if status != "completed" {
                    state.error_message = turn
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                        .or_else(|| Some(format!("Codex turn ended with status '{status}'")));
                }
                break;
            }
            _ => {}
        }
    }
    Ok(())
}

async fn send_graceful_turn_interrupt(io: &mut AppServerIo, thread_id: &str) {
    let rpc = CodexAdapter::build_app_server_interrupt_rpc(4, thread_id);
    if send_app_server_message(&mut io.stdin, rpc).await.is_err() {
        return;
    }
    let _ = tokio::time::timeout(Duration::from_millis(350), async {
        while let Ok(Some(line)) = io.lines.next_line().await {
            if let Ok(val) = serde_json::from_str::<Value>(&line)
                && (val.get("id").and_then(Value::as_u64) == Some(4)
                    || val.get("method").and_then(Value::as_str) == Some("turn/completed"))
            {
                break;
            }
        }
    })
    .await;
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
        ThreadAttachStrategy::ResumeAndBind => {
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
    let thread_result = read_app_server_response(&mut io.lines, cancel, 2).await?;
    app_server_thread_id(&thread_result).ok_or_else(|| {
        BridgeError::Internal("Codex app-server did not return a thread id".to_owned())
    })
}

async fn execute_attached_turn(
    io: &mut AppServerIo,
    request: &TurnStartPayload,
    workspace_root: &Path,
    prompt: &str,
    strategy: ThreadAttachStrategy,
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

    let mut turn_request = CodexAdapter::build_app_server_turn_start_rpc(
        3,
        &thread_id,
        prompt,
        request.model.as_deref(),
        request.reasoning_effort.as_deref(),
    );
    if let Some(params) = turn_request
        .get_mut("params")
        .and_then(Value::as_object_mut)
    {
        params.insert("cwd".to_owned(), json!(workspace_root.to_string_lossy()));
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

    finish_stream_state(
        state,
        events_tx,
        crate::adapter::OutboundReviewPolicy::AutoBlock,
    )
    .await
}

async fn run_codex_app_server_once(
    binary: &Path,
    request: &TurnStartPayload,
    workspace_root: &Path,
    prompt: &str,
    strategy: ThreadAttachStrategy,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
    cancel: &CancellationToken,
) -> Result<(), BridgeError> {
    let mut cmd = Command::new(binary);
    cmd.args(["app-server", "--listen", "stdio://"])
        .current_dir(workspace_root)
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
        workspace_root,
        prompt,
        strategy,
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

pub(crate) async fn run_codex_app_server_turn(
    binary: &Path,
    request: &TurnStartPayload,
    workspace_root: &Path,
    prompt: &str,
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
        workspace_root,
        prompt,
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
            workspace_root,
            prompt,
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
            workspace_root,
            prompt,
            fallback,
            events_tx,
            cancel,
        )
        .await;
    }
    result
}
