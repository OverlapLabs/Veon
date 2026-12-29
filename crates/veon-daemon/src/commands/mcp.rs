use anyhow::Result;
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use veon_bridge::LocalIpcClient;

mod discussions;
use discussions::Discussions;
mod inbox;
mod schema;
mod sources;
mod tools;
use schema::tool_definitions;
use tools::call_tool;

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
    let mut discussions = Discussions::default();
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
        if let Some(resp) = handle_request(&req, client, &mut discussions).await {
            write_frame(&mut writer, &resp).await?;
        }
    }
    Ok(())
}

async fn handle_request(
    req: &Value,
    client: &LocalIpcClient,
    discussions: &mut Discussions,
) -> Option<Value> {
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
                "capabilities": { "tools": {}, "resources": {} },
                "serverInfo": {
                    "name": "veon",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
        ),
        "ping" => json_rpc_ok(&req_id, &json!({})),
        "resources/list" => json_rpc_ok(&req_id, &json!({"resources":[]})),
        "resources/templates/list" => json_rpc_ok(&req_id, &sources::templates()),
        "resources/read" => sources::read(client, &req_id, &params).await,
        "tools/list" => json_rpc_ok(&req_id, &json!({ "tools": tool_definitions() })),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call_tool(name, &args, client, discussions).await {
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
mod tests;
