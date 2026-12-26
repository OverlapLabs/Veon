use serde_json::{Value, json};
use std::path::PathBuf;
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout};
use tokio_util::sync::CancellationToken;
use veon_protocol::{SessionAttachMode, TurnStartPayload};

use crate::adapter::LocalTurnEvent;
use crate::error::BridgeError;
use crate::runners::codex::CodexAdapter;
use crate::runners::process::ParsedStreamState;

impl CodexAdapter {
    /// Builds `codex exec` arguments with OS-level `read-only` sandbox before `resume`/`fork`.
    pub fn build_exec_resume_args(
        req: &TurnStartPayload,
        prompt: &str,
    ) -> Result<Vec<String>, BridgeError> {
        let mut args = vec![
            "exec".to_owned(),
            "--sandbox".to_owned(),
            "read-only".to_owned(),
            "--skip-git-repo-check".to_owned(),
            "-c".to_owned(),
            r#"approval_policy="never""#.to_owned(),
            "--thread-source".to_owned(),
            "vscode".to_owned(),
            "--json".to_owned(),
        ];

        if let Some(session_ref) = req
            .local_session_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let subcmd = match req.attach_mode {
                SessionAttachMode::ForkNewSession => "fork",
                SessionAttachMode::ContinueInPlace => "resume",
            };
            args.push(subcmd.to_owned());
            args.push(session_ref.to_owned());
        } else {
            return Err(BridgeError::SessionNotFound(
                "codex requires an existing thread_id so GUI/CLI lineage stays intact".to_owned(),
            ));
        }

        if let Some(model) = req.model.as_deref().filter(|s| !s.trim().is_empty()) {
            args.push("--model".to_owned());
            args.push(model.to_owned());
        }
        if let Some(effort) = req
            .reasoning_effort
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            args.push("--effort".to_owned());
            args.push(effort.to_owned());
        }

        args.push(prompt.to_owned());
        Ok(args)
    }

    /// Builds official `codex app-server` JSON-RPC 2.0 request frames for live bidirectional
    /// integration (`thread/resume`, `turn/start` with `readOnly` sandbox, and `turn/interrupt`).
    pub fn build_app_server_resume_rpc(request_id: u64, thread_id: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "thread/resume",
            "params": {
                "threadId": thread_id,
                "sandbox": "read-only",
                "approvalPolicy": "never",
                "excludeTurns": true
            }
        })
    }

    /// Branches a new Codex thread from `thread_id` without mutating or locking the original thread.
    pub fn build_app_server_fork_rpc(request_id: u64, thread_id: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "thread/fork",
            "params": {
                "threadId": thread_id,
                "threadSource": "vscode",
                "sandbox": "read-only",
                "approvalPolicy": "never",
                "ephemeral": false,
                "excludeTurns": true
            }
        })
    }

    /// Branches an ephemeral read-only Codex thread without adding a persistent thread to the
    /// Codex Desktop sidebar or overwriting the canonical Veon runtime thread binding.
    pub fn build_app_server_ephemeral_fork_rpc(request_id: u64, thread_id: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "thread/fork",
            "params": {
                "threadId": thread_id,
                "sandbox": "read-only",
                "approvalPolicy": "never",
                "ephemeral": true,
                "excludeTurns": true
            }
        })
    }

    pub fn build_app_server_turn_start_rpc(
        request_id: u64,
        thread_id: &str,
        prompt: &str,
        model: Option<&str>,
        reasoning_effort: Option<&str>,
    ) -> Value {
        Self::build_app_server_turn_start_rpc_with_images(
            request_id,
            thread_id,
            prompt,
            model,
            reasoning_effort,
            &[],
        )
    }

    pub fn build_app_server_turn_start_rpc_with_images(
        request_id: u64,
        thread_id: &str,
        prompt: &str,
        model: Option<&str>,
        reasoning_effort: Option<&str>,
        image_paths: &[PathBuf],
    ) -> Value {
        let mut input = vec![json!({ "type": "text", "text": prompt })];
        input.extend(image_paths.iter().map(|path| {
            json!({
                "type": "localImage",
                "path": path.to_string_lossy()
            })
        }));
        let mut params = json!({
            "threadId": thread_id,
            "input": input,
            "sandboxPolicy": { "type": "readOnly" },
            "approvalPolicy": "never"
        });
        if let Some(model) = model.filter(|s| !s.trim().is_empty())
            && let Some(params) = params.as_object_mut()
        {
            params.insert("model".to_owned(), json!(model));
        }
        if let Some(effort) = reasoning_effort.filter(|s| !s.trim().is_empty())
            && let Some(params) = params.as_object_mut()
        {
            params.insert("effort".to_owned(), json!(effort));
        }
        json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "turn/start",
            "params": params
        })
    }

    pub fn build_app_server_interrupt_rpc(request_id: u64, thread_id: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "turn/interrupt",
            "params": {
                "threadId": thread_id
            }
        })
    }
}

pub fn parse_codex_json_line(line: &str, state: &mut ParsedStreamState) -> Vec<LocalTurnEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    let kind = val.get("type").and_then(Value::as_str).unwrap_or_default();

    if kind == "thread.started"
        && let Some(tid) = val.get("thread_id").and_then(Value::as_str)
        && !tid.is_empty()
    {
        state.session_id = Some(tid.to_owned());
        events.push(LocalTurnEvent::SessionBound {
            session_id: tid.to_owned(),
        });
        return events;
    }

    if (kind == "error" || kind == "turn.failed")
        && let Some(msg) = val
            .get("message")
            .or_else(|| val.pointer("/error/message"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|m| !m.is_empty())
    {
        state.error_message = Some(msg.to_owned());
        return events;
    }

    if (kind == "item.started" || kind == "item.updated")
        && let Some(item) = val.get("item")
        && let Some(cmd) = item.get("command").and_then(Value::as_str)
    {
        events.push(LocalTurnEvent::Status {
            status_text: format!("Inspecting via: {cmd}"),
            active_file: None,
        });
    }

    if kind.contains("delta")
        && let Some(delta) = val.get("delta").and_then(Value::as_str)
        && !delta.is_empty()
    {
        state.full_text.push_str(delta);
        events.push(LocalTurnEvent::Delta {
            text: delta.to_owned(),
        });
    } else if kind == "item.completed"
        && val.pointer("/item/type").and_then(Value::as_str) == Some("agent_message")
        && let Some(text) = val.pointer("/item/text").and_then(Value::as_str)
        && !text.is_empty()
    {
        if !state.full_text.is_empty() {
            state.full_text.push('\n');
        }
        state.full_text.push_str(text);
        events.push(LocalTurnEvent::Delta {
            text: text.to_owned(),
        });
    }

    events
}

pub(crate) async fn send_app_server_message(
    stdin: &mut ChildStdin,
    message: Value,
) -> Result<(), BridgeError> {
    let mut encoded = serde_json::to_vec(&message)?;
    encoded.push(b'\n');
    stdin.write_all(&encoded).await?;
    stdin.flush().await?;
    Ok(())
}

pub(crate) async fn next_app_server_line(
    lines: &mut tokio::io::Lines<BufReader<ChildStdout>>,
    cancel: &CancellationToken,
) -> Result<Option<String>, BridgeError> {
    tokio::select! {
        () = cancel.cancelled() => Err(BridgeError::Cancelled("turn aborted by room orchestrator".to_owned())),
        line = lines.next_line() => Ok(line?),
    }
}

pub(crate) async fn read_app_server_response(
    lines: &mut tokio::io::Lines<BufReader<ChildStdout>>,
    cancel: &CancellationToken,
    request_id: u64,
) -> Result<Value, BridgeError> {
    loop {
        let Some(line) = next_app_server_line(lines, cancel).await? else {
            return Err(BridgeError::Internal(
                "Codex app-server closed before returning a response".to_owned(),
            ));
        };
        let message = serde_json::from_str::<Value>(&line)?;
        if message.get("id").and_then(Value::as_u64) != Some(request_id) {
            continue;
        }
        if message.get("error").is_some() {
            let detail = message
                .pointer("/error/message")
                .and_then(Value::as_str)
                .or_else(|| {
                    message
                        .pointer("/error/data/message")
                        .and_then(Value::as_str)
                })
                .unwrap_or("Codex app-server request failed");
            return Err(BridgeError::Internal(detail.to_owned()));
        }
        return Ok(message.get("result").cloned().unwrap_or(Value::Null));
    }
}
