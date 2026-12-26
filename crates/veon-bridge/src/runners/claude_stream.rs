use serde_json::Value;

use crate::adapter::LocalTurnEvent;
use crate::runners::process::{
    ParsedStreamState, flush_thought_buffer, push_thought_delta, summarize_thought_text,
};

pub fn parse_claude_stream_line(line: &str, state: &mut ParsedStreamState) -> Vec<LocalTurnEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    if state.session_id.is_none()
        && let Some(sid) = val
            .get("session_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        state.session_id = Some(sid.to_owned());
        events.push(LocalTurnEvent::SessionBound {
            session_id: sid.to_owned(),
        });
    }
    let kind = val.get("type").and_then(Value::as_str).unwrap_or_default();

    if kind == "assistant"
        && let Some(items) = val.pointer("/message/content").and_then(Value::as_array)
    {
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(text) = item.get("text").and_then(Value::as_str)
                        && !text.is_empty()
                    {
                        state.full_text.push_str(text);
                        events.push(LocalTurnEvent::Delta {
                            text: text.to_owned(),
                        });
                    }
                }
                Some("thinking") => {
                    let raw = item
                        .get("thinking")
                        .or_else(|| item.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let status_text =
                        summarize_thought_text(raw).unwrap_or_else(|| "思考中…".to_owned());
                    events.push(LocalTurnEvent::Status {
                        status_text,
                        active_file: None,
                    });
                }
                Some("tool_use") => {
                    let tool = item.get("name").and_then(Value::as_str).unwrap_or("tool");
                    let file = item
                        .pointer("/input/file_path")
                        .or_else(|| item.pointer("/input/path"))
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    if let Some(path) = file.as_deref() {
                        state.record_file(path);
                    }
                    let status_text = format_claude_tool_status(tool, file.as_deref(), item);
                    events.push(LocalTurnEvent::Status {
                        status_text,
                        active_file: file,
                    });
                }
                _ => {}
            }
        }
    } else if kind == "stream_event"
        && let Some(ev) = val.get("event")
    {
        parse_claude_stream_event(ev, state, &mut events);
    } else if kind == "result"
        && state.full_text.is_empty()
        && let Some(result) = val.get("result").and_then(Value::as_str)
        && !result.is_empty()
    {
        state.full_text.push_str(result);
    }

    events
}

fn format_claude_tool_status(tool: &str, file: Option<&str>, item: &Value) -> String {
    if let Some(path) = file {
        return format!("Inspecting {path}");
    }
    if let Some(cmd) = item
        .pointer("/input/command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("Inspecting via: {cmd}");
    }
    if let Some(pattern) = item
        .pointer("/input/pattern")
        .or_else(|| item.pointer("/input/query"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("Searching: {pattern}");
    }
    format!("Running {tool}")
}

fn push_thought_status(events: &mut Vec<LocalTurnEvent>, status: Option<String>) {
    if let Some(status_text) = status {
        events.push(LocalTurnEvent::Status {
            status_text,
            active_file: None,
        });
    }
}

fn parse_claude_stream_event(
    ev: &Value,
    state: &mut ParsedStreamState,
    events: &mut Vec<LocalTurnEvent>,
) {
    match ev.get("type").and_then(Value::as_str).unwrap_or_default() {
        "content_block_start" => {
            if ev.pointer("/content_block/type").and_then(Value::as_str) == Some("thinking") {
                state.thought_buffer.clear();
                state.thought_emitted_len = 0;
                push_thought_status(events, Some("思考中…".to_owned()));
            }
        }
        "content_block_delta" => {
            let delta = ev.get("delta").unwrap_or(&Value::Null);
            match delta.get("type").and_then(Value::as_str) {
                Some("thinking_delta") => {
                    if let Some(thought) = delta.get("thinking").and_then(Value::as_str) {
                        push_thought_status(events, push_thought_delta(state, thought));
                    }
                }
                Some("text_delta") => {
                    push_thought_status(events, flush_thought_buffer(state));
                    if let Some(text) = delta.get("text").and_then(Value::as_str)
                        && !text.is_empty()
                    {
                        state.full_text.push_str(text);
                        events.push(LocalTurnEvent::Delta {
                            text: text.to_owned(),
                        });
                    }
                }
                _ => {}
            }
        }
        "content_block_stop" => push_thought_status(events, flush_thought_buffer(state)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_assistant_tool_use_and_text_stream_lines() {
        let mut state = ParsedStreamState::default();
        let line = r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"Checking cache key normalization across routes."},{"type":"tool_use","name":"Read","input":{"file_path":"src/permissions.ts"}},{"type":"text","text":"Cache keys miss due to unsorted query params."}]}}"#;
        let events = parse_claude_stream_line(line, &mut state);
        assert_eq!(events.len(), 3);
        assert_eq!(
            events[0],
            LocalTurnEvent::Status {
                status_text: "思考：Checking cache key normalization across routes.".to_owned(),
                active_file: None,
            }
        );
        assert_eq!(state.referenced_files, vec!["src/permissions.ts"]);
        assert_eq!(
            state.full_text,
            "Cache keys miss due to unsorted query params."
        );
    }

    #[test]
    fn buffers_claude_thinking_deltas_and_flushes_on_boundary_and_stop() {
        let mut state = ParsedStreamState::default();

        let start = r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"thinking"}}}"#;
        assert_eq!(
            parse_claude_stream_line(start, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考中…".to_owned(),
                active_file: None,
            }]
        );

        let d1 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Checking "}}}"#;
        let d2 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"cache keys"}}}"#;
        assert_eq!(parse_claude_stream_line(d1, &mut state), Vec::new());
        assert_eq!(parse_claude_stream_line(d2, &mut state), Vec::new());

        let d3 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":" across routes."}}}"#;
        assert_eq!(
            parse_claude_stream_line(d3, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考：Checking cache keys across routes.".to_owned(),
                active_file: None,
            }]
        );

        let d4 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"\nNext checking auth"}}}"#;
        assert_eq!(
            parse_claude_stream_line(d4, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考：Next checking auth".to_owned(),
                active_file: None,
            }]
        );

        let d5 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":" middleware"}}}"#;
        assert_eq!(parse_claude_stream_line(d5, &mut state), Vec::new());

        let stop = r#"{"type":"stream_event","event":{"type":"content_block_stop"}}"#;
        assert_eq!(
            parse_claude_stream_line(stop, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考：Next checking auth middleware".to_owned(),
                active_file: None,
            }]
        );

        let d6 = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Final check"}}}"#;
        assert_eq!(parse_claude_stream_line(d6, &mut state), Vec::new());
        let text = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"All set."}}}"#;
        assert_eq!(
            parse_claude_stream_line(text, &mut state),
            vec![
                LocalTurnEvent::Status {
                    status_text: "思考：Final check".to_owned(),
                    active_file: None,
                },
                LocalTurnEvent::Delta {
                    text: "All set.".to_owned(),
                },
            ]
        );
    }
}
