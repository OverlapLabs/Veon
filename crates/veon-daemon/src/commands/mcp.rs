use anyhow::Result;
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use veon_bridge::{
    IpcCallOutcomeRequest, IpcFindPeopleRequest, IpcStageCallRequest, LocalIpcClient,
};
use veon_protocol::{RoomInvitationId, UserId};

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

pub async fn run_mcp_stdio() -> Result<()> {
    let client = LocalIpcClient::from_default_path()?;
    let stdin = BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    serve_mcp(stdin, stdout, &client).await
}

async fn serve_mcp<R, W>(mut reader: R, mut writer: W, client: &LocalIpcClient) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut line = String::new();
    loop {
        line.clear();
        let bytes = reader.read_line(&mut line).await?;
        if bytes == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(err) => {
                let err_resp = json_rpc_error(&Value::Null, -32700, &format!("parse error: {err}"));
                write_frame(&mut writer, &err_resp).await?;
                continue;
            }
        };
        if let Some(resp) = handle_request(&req, client).await {
            write_frame(&mut writer, &resp).await?;
        }
    }
    Ok(())
}

async fn handle_request(req: &Value, client: &LocalIpcClient) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    if method.starts_with("notifications/") || id.is_none() {
        return None;
    }
    let req_id = id.unwrap_or(Value::Null);

    let response = match method {
        "initialize" => json_rpc_ok(
            &req_id,
            &json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "veon",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
        ),
        "ping" => json_rpc_ok(&req_id, &json!({})),
        "tools/list" => json_rpc_ok(&req_id, &json!({ "tools": tool_definitions() })),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call_tool(name, &args, client).await {
                Ok(text) => json_rpc_ok(
                    &req_id,
                    &json!({
                        "content": [{ "type": "text", "text": text }],
                        "isError": false
                    }),
                ),
                Err(msg) => json_rpc_ok(
                    &req_id,
                    &json!({
                        "content": [{ "type": "text", "text": msg }],
                        "isError": true
                    }),
                ),
            }
        }
        other => json_rpc_error(&req_id, -32601, &format!("method not found: {other}")),
    };
    Some(response)
}

async fn call_tool(name: &str, args: &Value, client: &LocalIpcClient) -> Result<String, String> {
    match name {
        "veon_find_people" | "veon.find_people" => {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let res = client
                .find_people(&IpcFindPeopleRequest { query })
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
        }
        "veon_call" | "veon.call" => {
            let req = parse_stage_call_args(args)?;
            let res = client.stage_call(&req).await.map_err(|e| e.to_string())?;
            serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
        }
        "veon_outcome" | "veon.outcome" => {
            let call_id = match args.get("call_id").and_then(Value::as_str) {
                Some(raw) if !raw.trim().is_empty() && raw.trim() != "latest" => Some(
                    raw.trim()
                        .parse::<RoomInvitationId>()
                        .map_err(|e| e.to_string())?,
                ),
                _ => None,
            };
            let res = client
                .call_outcome(&IpcCallOutcomeRequest { call_id })
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
        }
        "veon_status" | "veon.status" => {
            let res = client.call_status().await.map_err(|e| e.to_string())?;
            serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
        }
        other => Err(format!("unknown tool: {other}")),
    }
}

fn parse_stage_call_args(args: &Value) -> Result<IpcStageCallRequest, String> {
    let to = required_str(args, "to")?;
    let title = required_str(args, "title")?;
    let question = required_str(args, "question")?;
    let recipient_id = match args.get("recipient_id").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => {
            Some(raw.trim().parse::<UserId>().map_err(|e| e.to_string())?)
        }
        _ => None,
    };
    let cwd = args
        .get("cwd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|p| p.to_string_lossy().to_string())
        });
    let session_id = args
        .get("session_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Ok(IpcStageCallRequest {
        to,
        recipient_id,
        title,
        question,
        evidence: string_array(args, "evidence"),
        ask: string_array(args, "ask"),
        cwd,
        session_id,
    })
}

fn required_str(args: &Value, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| format!("missing required parameter `{key}`"))
}

fn string_array(args: &Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "veon_find_people",
            "description": "Search teammates on the same Veon server (including local aliases) to find who to call.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Name, handle, or local alias to search." }
                }
            }
        },
        {
            "name": "veon_call",
            "description": "Stage a Veon Call to a teammate in Veon Desktop with an opening question, local evidence, and decisions to make. Opens a one-key confirmation card on the user's machine before sending.",
            "inputSchema": {
                "type": "object",
                "required": ["to", "title", "question"],
                "properties": {
                    "to": { "type": "string", "description": "Teammate name, handle, or alias." },
                    "recipient_id": { "type": "string", "description": "Optional exact user_id from veon_find_people." },
                    "title": { "type": "string", "description": "Short issue title for the room." },
                    "question": { "type": "string", "description": "Concrete opening question for the teammate and their agent." },
                    "evidence": { "type": "array", "items": { "type": "string" }, "description": "Concise scrubbed facts found on this side (no secrets or full source)." },
                    "ask": { "type": "array", "items": { "type": "string" }, "description": "Options or points that need a human decision." },
                    "cwd": { "type": "string", "description": "Current workspace path to bind the active session." },
                    "session_id": { "type": "string", "description": "Optional current local agent session ID." }
                }
            }
        },
        {
            "name": "veon_outcome",
            "description": "Pull the latest call state, agreed decision, next steps, and agent facts from a Veon Call back into this session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "call_id": { "type": "string", "description": "Specific call_id or omit / 'latest' for the most recent call." }
                }
            }
        },
        {
            "name": "veon_status",
            "description": "List active outgoing and incoming Veon Calls.",
            "inputSchema": { "type": "object", "properties": {} }
        }
    ])
}

fn json_rpc_ok(id: &Value, result: &Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn json_rpc_error(id: &Value, code: i32, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, payload: &Value) -> Result<()> {
    let mut line = serde_json::to_string(payload)?;
    line.push('\n');
    writer.write_all(line.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use async_trait::async_trait;
    use chrono::Utc;
    use veon_bridge::{
        BridgeError, IpcCallOutcomeRequest, IpcCallStatusResponse, IpcFindPeopleRequest,
        IpcFindPeopleResponse, IpcPerson, IpcStageCallRequest, IpcStageCallResponse,
        LocalIpcHandler, start_local_ipc_server,
    };
    use veon_protocol::{CallOutcomeResponse, CallState, RoomId, RoomInvitationId, UserId};

    use super::*;

    struct TestDesktop;

    #[async_trait]
    impl LocalIpcHandler for TestDesktop {
        async fn find_people(
            &self,
            _req: IpcFindPeopleRequest,
        ) -> Result<IpcFindPeopleResponse, BridgeError> {
            Ok(IpcFindPeopleResponse {
                people: vec![IpcPerson {
                    user_id: UserId::new(),
                    handle: "zhouming".to_owned(),
                    display_name: "周明".to_owned(),
                    aliases: vec!["小周".to_owned()],
                    online: true,
                }],
            })
        }

        async fn stage_call(
            &self,
            req: IpcStageCallRequest,
        ) -> Result<IpcStageCallResponse, BridgeError> {
            Ok(IpcStageCallResponse {
                status: "sent".to_owned(),
                call_id: Some(RoomInvitationId::new()),
                room_id: Some(RoomId::new()),
                state: Some(CallState::Ringing),
                message: format!("已发出呼叫: {}", req.title),
            })
        }

        async fn call_outcome(
            &self,
            _req: IpcCallOutcomeRequest,
        ) -> Result<CallOutcomeResponse, BridgeError> {
            Ok(CallOutcomeResponse {
                call_id: RoomInvitationId::new(),
                room_id: RoomId::new(),
                room_title: "末页返回值".to_owned(),
                state: CallState::Joined,
                decline_note: None,
                opening_question: "返空串还是 null？".to_owned(),
                latest_decision: None,
                replies: vec![],
                recent_facts: vec!["客户端只在 null 时停止".to_owned()],
                updated_at: Utc::now(),
            })
        }

        async fn call_status(&self) -> Result<IpcCallStatusResponse, BridgeError> {
            Ok(IpcCallStatusResponse::default())
        }
    }

    #[tokio::test]
    async fn mcp_stdio_handles_initialize_list_and_call_tools() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("veon-mcp-test-{}", UserId::new()));
        let desc = dir.join("desktop-ipc.json");
        let _guard = start_local_ipc_server(Arc::new(TestDesktop), desc.clone()).await?;
        let client = LocalIpcClient::from_path(desc)?;

        let input = [
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"veon_find_people","arguments":{"query":"周明"}}}"#,
            r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"veon_call","arguments":{"to":"周明","title":"末页返回值","question":"返空串还是 null？"}}}"#,
            r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"veon_outcome","arguments":{}}}"#,
        ]
        .join("\n")
            + "\n";

        let mut out = Vec::new();
        serve_mcp(BufReader::new(input.as_bytes()), &mut out, &client).await?;
        let lines: Vec<Value> = String::from_utf8(out)?
            .lines()
            .map(serde_json::from_str)
            .collect::<std::result::Result<_, _>>()?;
        assert_eq!(lines.len(), 5);
        assert_eq!(lines[0]["result"]["serverInfo"]["name"], "veon");
        assert_eq!(
            lines[1]["result"]["tools"].as_array().map(Vec::len),
            Some(4)
        );
        assert_eq!(lines[2]["result"]["isError"], false);
        assert!(
            lines[3]["result"]["content"][0]["text"]
                .as_str()
                .is_some_and(|s| s.contains("已发出呼叫"))
        );
        assert!(
            lines[4]["result"]["content"][0]["text"]
                .as_str()
                .is_some_and(|s| s.contains("客户端只在 null 时停止"))
        );
        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }
}
