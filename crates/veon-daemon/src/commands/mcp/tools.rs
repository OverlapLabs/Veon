use super::discussions::{Discussions, session};
use serde_json::Value;
use veon_bridge::{IpcFindPeopleRequest, IpcStageCallRequest, LocalIpcClient};
use veon_protocol::UserId;

pub(super) async fn call_tool(
    name: &str,
    args: &Value,
    client: &LocalIpcClient,
    discussions: &mut Discussions,
) -> Result<String, String> {
    if !args.is_object() {
        return Err("工具参数必须为 JSON 对象".to_owned());
    }
    match name {
        "veon_find_people" | "veon.find_people" => {
            let query = match args.get("query") {
                Some(value) => value
                    .as_str()
                    .ok_or("query 必须为字符串")?
                    .trim()
                    .to_owned(),
                None => String::new(),
            };
            let res = client
                .find_people(&IpcFindPeopleRequest { query })
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
        }
        "veon_call" | "veon.call" => {
            let req = parse_stage_call_args(args)?;
            let res = client.stage_call(&req).await.map_err(|e| e.to_string())?;
            discussions.remember(&res);
            serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
        }
        "veon_invite" | "veon.invite" => {
            let req = veon_protocol::ipc::IpcReviewRequest::Invite {
                target: discussions.target(args)?,
                to: required_str(args, "to")?,
                question: args
                    .get("question")
                    .map(|_| required_str(args, "question"))
                    .transpose()?,
                source_seq: source_seq(args)?,
            };
            let res = client.review(&req).await.map_err(|e| e.to_string())?;
            discussions.remember(&res);
            serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
        }
        "veon_continue" | "veon.continue" => {
            let content = required_str(args, "content")?;
            if content.chars().count() > 8000 {
                return Err("回复最多 8000 字".into());
            }
            let req = veon_protocol::ipc::IpcReviewRequest::Continue {
                target: discussions.target(args)?,
                content,
                source_seq: source_seq(args)?,
            };
            let res = client.review(&req).await.map_err(|e| e.to_string())?;
            discussions.remember(&res);
            serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
        }
        "veon_reply" | "veon.reply" | "veon_answer" => {
            let req = super::inbox::reply(client, args).await?;
            let res = client.review(&req).await.map_err(|e| e.to_string())?;
            discussions.remember(&res);
            serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
        }
        "veon_inbox" | "veon.inbox" => super::inbox::list(client, args).await,
        "veon_outcome" | "veon.outcome" => discussions.outcome(client, args, false).await,
        "veon_status" | "veon.status" => discussions.outcome(client, args, true).await,
        other => Err(format!("unknown tool: {other}")),
    }
}

pub(super) fn source_seq(args: &Value) -> Result<Option<i64>, String> {
    args.get("source_seq")
        .map(|raw| {
            raw.as_i64()
                .filter(|seq| (1..=9_007_199_254_740_991).contains(seq))
                .ok_or_else(|| "请提供有效的群消息序号 source_seq".to_owned())
        })
        .transpose()
}

fn parse_stage_call_args(args: &Value) -> Result<IpcStageCallRequest, String> {
    let to = required_str(args, "to")?;
    let question = required_str(args, "question")?;
    let title = if args.get("title").is_some() {
        required_str(args, "title")?
    } else {
        veon_bridge::scrub_outbound_text(&question)
            .redacted_text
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
    let recipient_id = args
        .get("recipient_id")
        .map(|_| {
            required_str(args, "recipient_id")?
                .parse::<UserId>()
                .map_err(|e| e.to_string())
        })
        .transpose()?;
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
    let session_id = session(args)?;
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

pub(super) fn required_str(args: &Value, key: &str) -> Result<String, String> {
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
    fn refuses_to_drop_an_explicit_recipient_id() -> Result<(), String> {
        let id = UserId::new();
        let mut args = json!({"to":"周明", "question":"旧版会重试吗？", "recipient_id":id});
        assert_eq!(parse_stage_call_args(&args)?.recipient_id, Some(id));
        for invalid in [json!(null), json!(42), json!(" "), json!("zhou")] {
            args["recipient_id"] = invalid;
            assert!(parse_stage_call_args(&args).is_err());
        }
        Ok(())
    }

    #[test]
    fn keeps_all_targets_and_derives_a_short_editable_title() -> Result<(), String> {
        let mut args = json!({"to":"小周", "also":[" @chen ","小吴"], "question":"末页返回空串，\n旧版本会一直重试吗？"});
        let req = parse_stage_call_args(&args)?;
        assert_eq!(req.also, ["@chen", "小吴"]);
        let redacted = parse_stage_call_args(
            &json!({"to":"小周","question":"sk-abcdefghijklmnopqrstuvwxyz 哪个项目？"}),
        )?;
        assert!(!redacted.title.contains("sk-abc"));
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
