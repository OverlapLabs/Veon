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
    let question = required_str(args, "question")?;
    let title = if args.get("title").is_some() {
        required_str(args, "title")?
    } else {
        question
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(22)
            .collect()
    };
    let also = string_array(args, "also")?;
    if also.len() > 7 {
        return Err("同一讨论最多邀请 8 位队友".into());
    }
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
        also,
        recipient_id,
        title,
        question,
        evidence: string_array(args, "evidence")?,
        ask: string_array(args, "ask")?,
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

fn string_array(args: &Value, key: &str) -> Result<Vec<String>, String> {
    let Some(values) = args.get(key) else {
        return Ok(vec![]);
    };
    let entries = values
        .as_array()
        .ok_or_else(|| format!("{key} must be a list of strings"))?;
    entries
        .iter()
        .map(|v| {
            v.as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| format!("{key} requires non-empty strings"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_all_targets_and_derives_a_short_editable_title() -> Result<(), String> {
        let mut args = json!({"to":"小周", "also":[" @chen ","小吴"], "question":"末页返回空串，\n旧版本会一直重试吗？"});
        let req = parse_stage_call_args(&args)?;
        assert_eq!(req.also, ["@chen", "小吴"]);
        assert_eq!(req.title, "末页返回空串， 旧版本会一直重试吗？");
        for invalid in [
            json!([""]),
            json!(false),
            json!(["chen", null]),
            json!(vec!["peer"; 8]),
        ] {
            args["also"] = invalid;
            assert!(parse_stage_call_args(&args).is_err());
        }
        assert!(parse_stage_call_args(&json!({"to":"周明"})).is_err());
        Ok(())
    }
}
