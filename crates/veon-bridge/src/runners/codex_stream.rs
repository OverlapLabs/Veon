use std::collections::{HashMap, HashSet};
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
use crate::runners::process::{ParsedStreamState, scrub_turn_event, summarize_thought_text};

pub(crate) struct AppServerIo {
    pub stdin: ChildStdin,
    pub lines: tokio::io::Lines<BufReader<ChildStdout>>,
}

#[derive(Default)]
struct CodexStreamTracker {
    delta_items: HashSet<String>,
    reasoning_buffers: HashMap<String, String>,
    reasoning_emitted_len: HashMap<String, usize>,
}

pub(crate) async fn collect_codex_app_server_turn(
    lines: &mut tokio::io::Lines<BufReader<ChildStdout>>,
    cancel: &CancellationToken,
    turn_id: &str,
    state: &mut ParsedStreamState,
    events_tx: &mpsc::Sender<LocalTurnEvent>,
) -> Result<(), BridgeError> {
    let mut tracker = CodexStreamTracker::default();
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
        let (events, done) =
            handle_codex_notification(method, &params, turn_id, state, &mut tracker);
        for event in events {
            let _ = events_tx.send(scrub_turn_event(event)).await;
        }
        if done {
            break;
        }
    }
    Ok(())
}

fn handle_codex_notification(
    method: &str,
    params: &Value,
    turn_id: &str,
    state: &mut ParsedStreamState,
    tracker: &mut CodexStreamTracker,
) -> (Vec<LocalTurnEvent>, bool) {
    let mut events = Vec::new();
    match method {
        "item/agentMessage/delta" => {
            if let Some(delta) = params.get("delta").and_then(Value::as_str)
                && !delta.is_empty()
            {
                state.full_text.push_str(delta);
                if let Some(item_id) = params.get("itemId").and_then(Value::as_str) {
                    tracker.delta_items.insert(item_id.to_owned());
                }
                events.push(LocalTurnEvent::Delta {
                    text: delta.to_owned(),
                });
            }
        }
        "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" | "item/reasoning/delta" => {
            handle_codex_reasoning_delta(params, tracker, &mut events);
        }
        "item/completed" => {
            handle_codex_item_completed(params, state, tracker, &mut events);
        }
        "item/started" | "item/updated" => {
            if let Some(event) = format_codex_item_status(method, params, state) {
                events.push(event);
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
                return (events, false);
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
            return (events, true);
        }
        _ => {}
    }
    (events, false)
}

fn handle_codex_reasoning_delta(
    params: &Value,
    tracker: &mut CodexStreamTracker,
    events: &mut Vec<LocalTurnEvent>,
) {
    let Some(delta) = params.get("delta").and_then(Value::as_str) else {
        return;
    };
    if delta.is_empty() {
        return;
    }
    let item_id = params
        .get("itemId")
        .and_then(Value::as_str)
        .unwrap_or("reasoning")
        .to_owned();
    let buf = tracker
        .reasoning_buffers
        .entry(item_id.clone())
        .or_default();
    buf.push_str(delta);
    let prev_len = tracker
        .reasoning_emitted_len
        .get(&item_id)
        .copied()
        .unwrap_or(0);
    let should_emit = delta.contains('\n')
        || delta.ends_with(['.', '。', '!', '?', '；', ';'])
        || buf.len().saturating_sub(prev_len) >= 48;
    if should_emit && let Some(status_text) = summarize_thought_text(buf) {
        tracker.reasoning_emitted_len.insert(item_id, buf.len());
        events.push(LocalTurnEvent::Status {
            status_text,
            active_file: None,
        });
    }
}

fn handle_codex_item_completed(
    params: &Value,
    state: &mut ParsedStreamState,
    tracker: &CodexStreamTracker,
    events: &mut Vec<LocalTurnEvent>,
) {
    let item = params.get("item").cloned().unwrap_or(Value::Null);
    let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();
    if (item_type == "agentMessage" || item_type == "agent_message")
        && let Some(text) = item.get("text").and_then(Value::as_str)
        && !text.is_empty()
    {
        let item_id = item.get("id").and_then(Value::as_str).unwrap_or_default();
        if !tracker.delta_items.contains(item_id) {
            state.full_text.push_str(text);
            events.push(LocalTurnEvent::Delta {
                text: text.to_owned(),
            });
        }
    } else if item_type == "reasoning"
        && let Some(thought) = extract_codex_reasoning_text(&item)
        && let Some(status_text) = summarize_thought_text(&thought)
    {
        events.push(LocalTurnEvent::Status {
            status_text,
            active_file: None,
        });
    }
}

fn extract_codex_reasoning_text(item: &Value) -> Option<String> {
    if let Some(summary) = item.get("summary") {
        if let Some(text) = summary.as_str()
            && !text.trim().is_empty()
        {
            return Some(text.to_owned());
        }
        if let Some(arr) = summary.as_array() {
            let joined: Vec<&str> = arr
                .iter()
                .filter_map(|entry| {
                    entry
                        .as_str()
                        .or_else(|| entry.get("text").and_then(Value::as_str))
                })
                .filter(|s| !s.trim().is_empty())
                .collect();
            if !joined.is_empty() {
                return Some(joined.join("\n"));
            }
        }
    }
    item.get("text")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(ToOwned::to_owned)
}

fn format_codex_item_status(
    method: &str,
    params: &Value,
    state: &mut ParsedStreamState,
) -> Option<LocalTurnEvent> {
    let item = params.get("item")?;
    let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();

    if item_type == "reasoning" {
        let status_text = extract_codex_reasoning_text(item)
            .as_deref()
            .and_then(summarize_thought_text)
            .or_else(|| (method == "item/started").then(|| "思考中…".to_owned()))?;
        return Some(LocalTurnEvent::Status {
            status_text,
            active_file: None,
        });
    }

    if let Some(command) = item.get("command").and_then(Value::as_str)
        && !command.trim().is_empty()
    {
        return Some(LocalTurnEvent::Status {
            status_text: format!("Inspecting via: {}", command.trim()),
            active_file: None,
        });
    }

    let file = extract_codex_item_path(item);
    if let Some(path) = file.as_deref() {
        state.record_file(path);
        return Some(LocalTurnEvent::Status {
            status_text: format!("Inspecting {path}"),
            active_file: file,
        });
    }

    if let Some(query) = item
        .get("query")
        .or_else(|| item.pointer("/arguments/query"))
        .or_else(|| item.pointer("/arguments/pattern"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(LocalTurnEvent::Status {
            status_text: format!("Searching: {query}"),
            active_file: None,
        });
    }

    if matches!(
        item_type,
        "mcpToolCall" | "mcp_tool_call" | "toolCall" | "tool_call" | "webSearch" | "web_search"
    ) {
        let label = item
            .get("tool")
            .or_else(|| item.get("name"))
            .and_then(Value::as_str)
            .unwrap_or(item_type);
        return Some(LocalTurnEvent::Status {
            status_text: format!("Running {label}"),
            active_file: None,
        });
    }
    None
}

fn extract_codex_item_path(item: &Value) -> Option<String> {
    for ptr in [
        "/path",
        "/file_path",
        "/filePath",
        "/arguments/path",
        "/arguments/file_path",
    ] {
        if let Some(path) = item.pointer(ptr).and_then(Value::as_str)
            && !path.trim().is_empty()
        {
            return Some(path.trim().to_owned());
        }
    }
    None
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

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn relays_codex_reasoning_and_non_command_tool_events() {
        let mut state = ParsedStreamState::default();
        let mut tracker = CodexStreamTracker::default();

        let (ev1, done1) = handle_codex_notification(
            "item/started",
            &json!({"item": {"id": "r1", "type": "reasoning"}}),
            "t1",
            &mut state,
            &mut tracker,
        );
        assert!(!done1);
        assert_eq!(
            ev1,
            vec![LocalTurnEvent::Status {
                status_text: "思考中…".to_owned(),
                active_file: None,
            }]
        );

        let (ev2, _) = handle_codex_notification(
            "item/reasoning/summaryTextDelta",
            &json!({"itemId": "r1", "delta": "Comparing seq ordering across rooms.\n"}),
            "t1",
            &mut state,
            &mut tracker,
        );
        assert_eq!(
            ev2,
            vec![LocalTurnEvent::Status {
                status_text: "思考：Comparing seq ordering across rooms.".to_owned(),
                active_file: None,
            }]
        );

        let (ev3, _) = handle_codex_notification(
            "item/started",
            &json!({"item": {"id": "m1", "type": "mcpToolCall", "tool": "read_file", "arguments": {"path": "crates/veon-server/src/actor/turns.rs"}}}),
            "t1",
            &mut state,
            &mut tracker,
        );
        assert_eq!(
            ev3,
            vec![LocalTurnEvent::Status {
                status_text: "Inspecting crates/veon-server/src/actor/turns.rs".to_owned(),
                active_file: Some("crates/veon-server/src/actor/turns.rs".to_owned()),
            }]
        );
        assert_eq!(
            state.referenced_files,
            vec!["crates/veon-server/src/actor/turns.rs"]
        );
    }

    #[tokio::test]
    async fn codex_app_server_turn_scrubs_all_status_variants_centrally()
    -> Result<(), Box<dyn std::error::Error>> {
        use std::process::Stdio;
        use tokio::io::AsyncBufReadExt;
        use tokio::process::Command;

        let script = [
            r#"{"method":"item/started","params":{"item":{"id":"m1","type":"mcpToolCall","tool":"read_file","arguments":{"path":"tmp/sk-proj-abcdefghijklmnopqrstuvwxyz123456.txt"}}}}"#,
            r#"{"method":"item/started","params":{"item":{"id":"m2","type":"mcpToolCall","tool":"tool-sk-proj-abcdefghijklmnopqrstuvwxyz123456"}}}"#,
            r#"{"method":"turn/completed","params":{"turn":{"id":"t1","status":"completed"}}}"#,
        ]
        .join("\n");

        let mut child = Command::new("/bin/sh")
            .args(["-c", &format!("printf '%s\\n' '{script}'")])
            .stdout(Stdio::piped())
            .spawn()?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| std::io::Error::other("missing stdout"))?;
        let mut lines = BufReader::new(stdout).lines();
        let mut state = ParsedStreamState::default();
        let (tx, mut rx) = mpsc::channel(8);
        let cancel = CancellationToken::new();

        collect_codex_app_server_turn(&mut lines, &cancel, "t1", &mut state, &tx).await?;
        let _ = child.wait().await;

        let mut statuses = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if let LocalTurnEvent::Status { status_text, .. } = ev {
                statuses.push(status_text);
            }
        }
        assert_eq!(statuses.len(), 2);
        assert!(statuses[0].starts_with("Inspecting tmp/[REDACTED_API_KEY]"));
        assert!(!statuses[0].contains("abcdefghijklmnopqrstuvwxyz"));
        assert!(statuses[1].starts_with("Running tool-[REDACTED_API_KEY]"));
        assert!(!statuses[1].contains("abcdefghijklmnopqrstuvwxyz"));
        Ok(())
    }
}
