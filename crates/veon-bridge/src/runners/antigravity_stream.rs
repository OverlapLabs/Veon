use serde_json::Value;

use crate::adapter::LocalTurnEvent;
use crate::runners::process::{
    ParsedStreamState, flush_thought_buffer, push_thought_delta, summarize_thought_text,
};

enum ExtractedThought<'a> {
    Delta(&'a str),
    Full(&'a str),
}

/// Parses verified `agy --output-format stream-json` NDJSON frames:
/// - `event == "init"` -> captures `conversation_id`
/// - `event == "step_update"` (`step_type == "tool"`) -> emits `Status` + captures tool errors
/// - `event == "step_update"` (`step_type == "agent_response"`) -> streams `text_delta`
/// - `event == "result"` -> captures `conversation_id`, fallback `response`, or non-`SUCCESS` error
pub fn parse_agy_stream_line(line: &str, state: &mut ParsedStreamState) -> Vec<LocalTurnEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    match val.get("event").and_then(Value::as_str).unwrap_or_default() {
        "init" => {
            capture_agy_session_id(&val, state);
            Vec::new()
        }
        "step_update" => val
            .get("step_update")
            .map_or_else(Vec::new, |u| parse_agy_step_update(u, state)),
        "result" => {
            if let Some(res) = val.get("result") {
                parse_agy_result(res, state);
            }
            Vec::new()
        }
        _ => Vec::new(),
    }
}

fn capture_agy_session_id(obj: &Value, state: &mut ParsedStreamState) {
    if let Some(cid) = obj.get("conversation_id").and_then(Value::as_str)
        && !cid.is_empty()
    {
        state.session_id = Some(cid.to_owned());
    }
}

fn parse_agy_step_update(update: &Value, state: &mut ParsedStreamState) -> Vec<LocalTurnEvent> {
    if state.session_id.is_none() {
        capture_agy_session_id(update, state);
    }

    let step_type = update
        .get("step_type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let step_state = update
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or_default();

    if matches!(
        step_type,
        "thinking" | "thought" | "reasoning" | "planner_thought"
    ) {
        return handle_agy_thinking_step(update, step_state, state);
    }

    if step_type == "tool" && step_state == "ACTIVE" {
        let mut events = status_events(flush_thought_buffer(state));
        let tool_name = update
            .get("tool_name")
            .or_else(|| update.pointer("/tool_info/name"))
            .and_then(Value::as_str)
            .unwrap_or("tool");
        let file = extract_agy_tool_path(update);
        if let Some(path) = file.as_deref() {
            state.record_file(path);
        }
        let status_text = format_agy_tool_status(tool_name, file.as_deref(), update);
        events.push(LocalTurnEvent::Status {
            status_text,
            active_file: file,
        });
        return events;
    }

    if step_type == "tool"
        && step_state == "ERROR"
        && let Some(msg) = update
            .pointer("/tool_info/error/message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|m| !m.is_empty())
    {
        state.last_tool_error = Some(msg.to_owned());
    } else if step_type == "agent_response" {
        return handle_agy_agent_response(update, step_state, state);
    }

    Vec::new()
}

fn status_events(status: Option<String>) -> Vec<LocalTurnEvent> {
    status
        .map(|status_text| LocalTurnEvent::Status {
            status_text,
            active_file: None,
        })
        .into_iter()
        .collect()
}

fn handle_agy_thinking_step(
    update: &Value,
    step_state: &str,
    state: &mut ParsedStreamState,
) -> Vec<LocalTurnEvent> {
    match extract_agy_thinking_step_text(update) {
        Some(ExtractedThought::Delta(delta)) => {
            let status = push_thought_delta(state, delta).or_else(|| {
                (step_state == "DONE")
                    .then(|| flush_thought_buffer(state))
                    .flatten()
            });
            if step_state == "DONE" {
                state.thought_buffer.clear();
                state.thought_emitted_len = 0;
            }
            status_events(status)
        }
        Some(ExtractedThought::Full(text)) => {
            state.thought_buffer.clear();
            state.thought_emitted_len = 0;
            let status = summarize_thought_text(text)
                .or_else(|| (step_state != "DONE").then(|| "思考中…".to_owned()));
            status_events(status)
        }
        None => {
            let status = if step_state == "DONE" {
                flush_thought_buffer(state)
            } else if state.thought_buffer.is_empty() {
                Some("思考中…".to_owned())
            } else {
                None
            };
            status_events(status)
        }
    }
}

fn handle_agy_agent_response(
    update: &Value,
    step_state: &str,
    state: &mut ParsedStreamState,
) -> Vec<LocalTurnEvent> {
    if let Some(delta) = update.get("text_delta").and_then(Value::as_str)
        && !delta.is_empty()
    {
        let mut events = status_events(flush_thought_buffer(state));
        state.full_text.push_str(delta);
        events.push(LocalTurnEvent::Delta {
            text: delta.to_owned(),
        });
        return events;
    }

    match extract_agy_explicit_thought(update) {
        Some(ExtractedThought::Delta(delta)) => {
            let status = push_thought_delta(state, delta).or_else(|| {
                (step_state == "DONE")
                    .then(|| flush_thought_buffer(state))
                    .flatten()
            });
            if step_state == "DONE" {
                state.thought_buffer.clear();
                state.thought_emitted_len = 0;
            }
            status_events(status)
        }
        Some(ExtractedThought::Full(text)) => {
            state.thought_buffer.clear();
            state.thought_emitted_len = 0;
            status_events(summarize_thought_text(text))
        }
        None => {
            if step_state == "DONE" {
                status_events(flush_thought_buffer(state))
            } else {
                Vec::new()
            }
        }
    }
}

fn extract_agy_explicit_thought(update: &Value) -> Option<ExtractedThought<'_>> {
    for key in ["thought_delta", "thinking_delta"] {
        if let Some(text) = update.get(key).and_then(Value::as_str)
            && !text.is_empty()
        {
            return Some(ExtractedThought::Delta(text));
        }
    }
    for key in ["thought", "thinking"] {
        if let Some(text) = update.get(key).and_then(Value::as_str)
            && !text.trim().is_empty()
        {
            return Some(ExtractedThought::Full(text));
        }
    }
    None
}

fn extract_agy_thinking_step_text(update: &Value) -> Option<ExtractedThought<'_>> {
    if let Some(explicit) = extract_agy_explicit_thought(update) {
        return Some(explicit);
    }
    if let Some(delta) = update.get("text_delta").and_then(Value::as_str)
        && !delta.is_empty()
    {
        return Some(ExtractedThought::Delta(delta));
    }
    for key in ["summary", "text"] {
        if let Some(text) = update.get(key).and_then(Value::as_str)
            && !text.trim().is_empty()
        {
            return Some(ExtractedThought::Full(text));
        }
    }
    None
}

fn format_agy_tool_status(tool_name: &str, file: Option<&str>, update: &Value) -> String {
    if let Some(path) = file {
        return format!("Inspecting {path}");
    }
    if let Some(cmd) = update
        .pointer("/tool_info/parameters/CommandLine")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("Inspecting via: {cmd}");
    }
    if let Some(query) = update
        .pointer("/tool_info/parameters/Query")
        .or_else(|| update.pointer("/tool_info/parameters/Pattern"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("Searching: {query}");
    }
    format!("Running {tool_name}")
}

fn parse_agy_result(res: &Value, state: &mut ParsedStreamState) {
    capture_agy_session_id(res, state);
    let status = res.get("status").and_then(Value::as_str);
    if let Some(status_str) = status
        && status_str != "SUCCESS"
    {
        let explicit_err = res
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|m| !m.is_empty());
        let detail = explicit_err.map_or_else(
            || match state.last_tool_error.as_deref() {
                Some(tool_err) => format!("agy turn ended with status {status_str}: {tool_err}"),
                None => format!("agy turn ended with status {status_str}"),
            },
            str::to_owned,
        );
        state.error_message = Some(detail);
    } else if state.full_text.is_empty() {
        if let Some(resp) = res.get("response").and_then(Value::as_str)
            && !resp.is_empty()
        {
            state.full_text.push_str(resp);
        } else if state.last_tool_error.is_none()
            && let Some(denied) = format_denied_actions(res)
        {
            state.error_message = Some(format!(
                "agy headless turn stopped because permission was denied for: {denied}"
            ));
        }
    }
}

fn format_denied_actions(res: &Value) -> Option<String> {
    let items = res.get("denied_actions")?.as_array()?;
    let names: Vec<&str> = items
        .iter()
        .filter_map(|item| {
            item.get("display_name")
                .or_else(|| item.get("action"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .collect();
    if names.is_empty() {
        None
    } else {
        Some(names.join(", "))
    }
}

fn extract_agy_tool_path(update: &Value) -> Option<String> {
    let params = update.pointer("/tool_info/parameters")?;
    for key in [
        "Path",
        "path",
        "AbsolutePath",
        "TargetFile",
        "SearchPath",
        "DirectoryPath",
    ] {
        if let Some(path) = params.get(key).and_then(Value::as_str)
            && !path.trim().is_empty()
        {
            return Some(path.to_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_captured_agy_stream_json_events() {
        let mut state = ParsedStreamState::default();

        let init = r#"{"event":"init","conversation_id":"660210dd-23d3-48b1-9366-a8093d57173c","init":{"cwd":"/Users/james/repo/Veon/Veon"}}"#;
        assert_eq!(parse_agy_stream_line(init, &mut state), Vec::new());
        assert_eq!(
            state.session_id.as_deref(),
            Some("660210dd-23d3-48b1-9366-a8093d57173c")
        );

        let tool_active = r#"{"event":"step_update","step_update":{"conversation_id":"660210dd-23d3-48b1-9366-a8093d57173c","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/Users/james/repo/Veon/Veon/README.md"}}}}"#;
        let ev1 = parse_agy_stream_line(tool_active, &mut state);
        assert_eq!(
            ev1,
            vec![LocalTurnEvent::Status {
                status_text: "Inspecting /Users/james/repo/Veon/Veon/README.md".to_owned(),
                active_file: Some("/Users/james/repo/Veon/Veon/README.md".to_owned()),
            }]
        );

        let delta = r#"{"event":"step_update","step_update":{"conversation_id":"660210dd-23d3-48b1-9366-a8093d57173c","step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"Veon brings your team together."}}"#;
        let ev2 = parse_agy_stream_line(delta, &mut state);
        assert_eq!(
            ev2,
            vec![LocalTurnEvent::Delta {
                text: "Veon brings your team together.".to_owned()
            }]
        );

        let done = r#"{"event":"result","result":{"conversation_id":"660210dd-23d3-48b1-9366-a8093d57173c","status":"SUCCESS","response":"Veon brings your team together."}}"#;
        assert_eq!(parse_agy_stream_line(done, &mut state), Vec::new());
        assert_eq!(state.full_text, "Veon brings your team together.");
        assert_eq!(
            state.referenced_files,
            vec!["/Users/james/repo/Veon/Veon/README.md"]
        );
        assert!(state.error_message.is_none());
    }

    #[test]
    fn captures_agy_result_error_and_canceled_tool_denial_payloads() {
        let mut state = ParsedStreamState::default();
        let err_line = r#"{"event":"result","result":{"conversation_id":"7cceba86","status":"ERROR","response":"","error":"failed to send message: not_found: trajectory not found"}}"#;
        parse_agy_stream_line(err_line, &mut state);
        assert!(
            state
                .error_message
                .as_deref()
                .is_some_and(|e| e.contains("trajectory not found"))
        );

        let mut canceled_state = ParsedStreamState::default();
        let cmd_active = r#"{"event":"step_update","step_update":{"conversation_id":"f4b49a0c","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls -la"}}}}"#;
        let status_ev = parse_agy_stream_line(cmd_active, &mut canceled_state);
        assert_eq!(
            status_ev,
            vec![LocalTurnEvent::Status {
                status_text: "Inspecting via: ls -la".to_owned(),
                active_file: None,
            }]
        );
        let cmd_denied = r#"{"event":"step_update","step_update":{"conversation_id":"f4b49a0c","step_index":2,"state":"ERROR","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","error":{"type":"TOOL_ERROR","message":"user denied permission to run command"}}}}"#;
        parse_agy_stream_line(cmd_denied, &mut canceled_state);
        let canceled_res = r#"{"event":"result","result":{"conversation_id":"f4b49a0c","status":"CANCELED","response":""}}"#;
        parse_agy_stream_line(canceled_res, &mut canceled_state);
        assert!(canceled_state.error_message.as_deref().is_some_and(|e| {
            e.contains("CANCELED") && e.contains("user denied permission to run command")
        }));

        let mut denied_only_state = ParsedStreamState::default();
        let denied_res = r#"{"event":"result","result":{"conversation_id":"739e22af","status":"SUCCESS","response":"","denied_actions":[{"action":"command","display_name":"Bash"}]}}"#;
        parse_agy_stream_line(denied_res, &mut denied_only_state);
        assert!(
            denied_only_state
                .error_message
                .as_deref()
                .is_some_and(|e| e.contains("Bash"))
        );
    }

    #[test]
    fn parses_agy_thinking_steps_and_search_tools() {
        let mut state = ParsedStreamState::default();
        let thinking = r#"{"event":"step_update","step_update":{"step_type":"thinking","state":"ACTIVE","thought":"Checking how turn anchoring interacts with queued human messages."}}"#;
        let ev1 = parse_agy_stream_line(thinking, &mut state);
        assert_eq!(
            ev1,
            vec![LocalTurnEvent::Status {
                status_text:
                    "思考：Checking how turn anchoring interacts with queued human messages."
                        .to_owned(),
                active_file: None,
            }]
        );

        let search = r#"{"event":"step_update","step_update":{"step_type":"tool","state":"ACTIVE","tool_name":"grep_search","tool_info":{"name":"grep_search","parameters":{"Query":"trigger_seq"}}}}"#;
        let ev2 = parse_agy_stream_line(search, &mut state);
        assert_eq!(
            ev2,
            vec![LocalTurnEvent::Status {
                status_text: "Searching: trigger_seq".to_owned(),
                active_file: None,
            }]
        );
    }

    #[test]
    fn final_done_agent_response_text_is_not_thinking_and_thought_deltas_buffer() {
        let mut state = ParsedStreamState::default();

        // Incremental thought_delta chunks buffer until punctuation / >= 48 bytes / DONE.
        let td1 = r#"{"event":"step_update","step_update":{"step_type":"thinking","state":"ACTIVE","thought_delta":"Checking "}}"#;
        let td2 = r#"{"event":"step_update","step_update":{"step_type":"thinking","state":"ACTIVE","thought_delta":"queue sync"}}"#;
        assert_eq!(parse_agy_stream_line(td1, &mut state), Vec::new());
        assert_eq!(parse_agy_stream_line(td2, &mut state), Vec::new());

        let td3 = r#"{"event":"step_update","step_update":{"step_type":"thinking","state":"ACTIVE","thought_delta":" logic."}}"#;
        assert_eq!(
            parse_agy_stream_line(td3, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考：Checking queue sync logic.".to_owned(),
                active_file: None,
            }]
        );

        // Trailing unemitted delta flushes on thinking DONE, and subsequent empty DONE emits nothing.
        let td4 = r#"{"event":"step_update","step_update":{"step_type":"thinking","state":"ACTIVE","thought_delta":"\nComparing seq"}}"#;
        assert_eq!(
            parse_agy_stream_line(td4, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考：Comparing seq".to_owned(),
                active_file: None,
            }]
        );
        let td5 = r#"{"event":"step_update","step_update":{"step_type":"thinking","state":"ACTIVE","thought_delta":" anchors"}}"#;
        assert_eq!(parse_agy_stream_line(td5, &mut state), Vec::new());
        let thinking_done =
            r#"{"event":"step_update","step_update":{"step_type":"thinking","state":"DONE"}}"#;
        assert_eq!(
            parse_agy_stream_line(thinking_done, &mut state),
            vec![LocalTurnEvent::Status {
                status_text: "思考：Comparing seq anchors".to_owned(),
                active_file: None,
            }]
        );
        // Empty thinking DONE with no buffered text must NOT emit "思考中…".
        assert_eq!(parse_agy_stream_line(thinking_done, &mut state), Vec::new());

        // Final DONE agent_response with "text" (no text_delta) must emit 0 thinking events.
        let done_resp = r#"{"event":"step_update","step_update":{"step_type":"agent_response","state":"DONE","text":"Here is the final answer for the user."}}"#;
        assert_eq!(parse_agy_stream_line(done_resp, &mut state), Vec::new());
    }
}
