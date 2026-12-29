use serde_json::{Value, json};
use std::collections::BTreeSet;
use veon_bridge::{IpcCallOutcomeRequest, IpcStageCallResponse, LocalIpcClient};
use veon_protocol::{RoomId, ipc::IpcRoomTarget};

use super::tools::required_str;

#[derive(Default)]
pub(super) struct Discussions {
    // This process may serve a host without a stable session identifier.
    rooms: BTreeSet<RoomId>,
}

impl Discussions {
    pub(super) fn remember(&mut self, receipt: &IpcStageCallResponse) {
        if let Some(id) = receipt.room_id
            && matches!(receipt.status.as_str(), "sent" | "joined")
        {
            self.rooms.insert(id);
        }
    }

    pub(super) fn target(&self, args: &Value) -> Result<IpcRoomTarget, String> {
        if args.get("call_id").is_some() {
            return Err("请使用 room_id 指定原群".into());
        }
        let session_id = session(args)?;
        let room_id = if args.get("room_id").is_some() {
            Some(
                required_str(args, "room_id")?
                    .parse::<RoomId>()
                    .map_err(|e| e.to_string())?,
            )
        } else if session_id.is_some() {
            None
        } else if self.rooms.len() == 1 {
            self.rooms.first().copied()
        } else if self.rooms.is_empty() {
            return Err("当前会话尚未关联讨论，请指定 room_id 或原会话 session_id".into());
        } else {
            let choices = self
                .rooms
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("、");
            return Err(format!("当前会话有多个讨论，请选择 room_id（{choices}）"));
        };
        Ok(IpcRoomTarget {
            room_id,
            session_id,
        })
    }

    pub(super) async fn outcome(
        &self,
        client: &LocalIpcClient,
        args: &Value,
        status: bool,
    ) -> Result<String, String> {
        let mut view = if args.get("call_id").is_some() {
            if args.get("room_id").is_some() {
                return Err("请只指定一个 call_id 或 room_id".into());
            }
            let call_id = required_str(args, "call_id")?
                .parse()
                .map_err(|_| "请指定明确的 call_id")?;
            let result = client
                .call_outcome(&IpcCallOutcomeRequest {
                    call_id: Some(call_id),
                })
                .await
                .map_err(|e| e.to_string())?;
            if result.call_id != call_id {
                return Err("返回的邀请与请求不一致".into());
            }
            json!(result)
        } else {
            let target = self.target(args)?;
            let result = client
                .room_outcome(&target)
                .await
                .map_err(|e| e.to_string())?;
            if target.room_id.is_some_and(|id| id != result.room_id) {
                return Err("返回的群与请求不一致".into());
            }
            json!(result)
        };
        view["decision_status"] = json!(if view["latest_decision"].is_null() {
            "尚无可见的已确认结论"
        } else {
            "已确认"
        });
        if !status {
            super::sources::cite(client, args, &mut view).await?;
        }
        if status && let Some(map) = view.as_object_mut() {
            for field in [
                "replies",
                "opening",
                "opening_question",
                "latest_decision",
                "recent_facts",
            ] {
                map.remove(field);
            }
            if let Some(items) = map.get_mut("invitations").and_then(Value::as_array_mut) {
                for item in items.iter_mut().filter_map(Value::as_object_mut) {
                    item.remove("opening_brief");
                }
            }
        }
        serde_json::to_string_pretty(&view).map_err(|e| e.to_string())
    }
}

pub(super) fn session(args: &Value) -> Result<Option<String>, String> {
    let Some(_) = args.get("session_id") else {
        return Ok(None);
    };
    let id = required_str(args, "session_id")?;
    if id.len() > 256 || id.chars().any(char::is_control) {
        return Err("无效的 session_id".into());
    }
    Ok(Some(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_uses_an_account_default_or_guesses_between_discussions() -> Result<(), String> {
        let mut history = Discussions::default();
        let id = RoomId::new();
        let mut receipt = IpcStageCallResponse {
            status: "cancelled".into(),
            room_id: Some(id),
            ..Default::default()
        };
        history.remember(&receipt);
        assert!(history.target(&json!({})).is_err());
        receipt.status = "sent".into();
        history.remember(&receipt);
        assert_eq!(history.target(&json!({}))?.room_id, Some(id));
        assert_eq!(
            history.target(&json!({"session_id":"other"}))?.room_id,
            None
        );
        for invalid in [
            json!({"session_id":""}),
            json!({"room_id":"latest"}),
            json!({"room_id":false}),
        ] {
            assert!(history.target(&invalid).is_err());
        }
        receipt.room_id = Some(RoomId::new());
        history.remember(&receipt);
        assert!(history.target(&json!({})).is_err());
        assert_eq!(history.target(&json!({"room_id":id}))?.room_id, Some(id));
        Ok(())
    }
}
