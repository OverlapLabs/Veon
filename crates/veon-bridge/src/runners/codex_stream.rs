use std::collections::HashSet;
use std::time::Duration;

use serde_json::Value;
use tokio::io::BufReader;
use tokio::process::{ChildStdin, ChildStdout};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::adapter::LocalTurnEvent;
use crate::error::BridgeError;
use crate::runners::codex::CodexAdapter;
use crate::runners::codex_rpc::{next_app_server_line, send_app_server_message};
use crate::runners::process::ParsedStreamState;

pub(crate) struct AppServerIo {
    pub stdin: ChildStdin,
    pub lines: tokio::io::Lines<BufReader<ChildStdout>>,
}

pub(crate) async fn collect_codex_app_server_turn(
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

pub(crate) async fn send_graceful_turn_interrupt(io: &mut AppServerIo, thread_id: &str) {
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
