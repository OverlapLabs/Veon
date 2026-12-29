use serde_json::Value;
use veon_bridge::{
    IpcCallOutcomeRequest, IpcFindPeopleRequest, IpcStageCallRequest, LocalIpcClient,
};
use veon_protocol::{RoomInvitationId, UserId};

pub(super) async fn call_tool(
    name: &str,
    args: &Value,
    client: &LocalIpcClient,
) -> Result<String, String> {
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
