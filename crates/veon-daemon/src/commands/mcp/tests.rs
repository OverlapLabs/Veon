use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use veon_bridge::{
    BridgeError, IpcCallOutcomeRequest, IpcCallStatusResponse, IpcFindPeopleRequest,
    IpcFindPeopleResponse, IpcPerson, IpcStageCallRequest, IpcStageCallResponse, LocalIpcHandler,
    start_local_ipc_server,
};
use veon_protocol::{CallOutcomeResponse, CallState, RoomId, RoomInvitationId, UserId};

use super::*;

struct TestDesktop {
    sender: UserId,
    id: RoomInvitationId,
}

impl TestDesktop {
    fn example(&self, seq: i64, text: &str) -> veon_protocol::CallReply {
        veon_protocol::CallReply {
            seq,
            content: text.into(),
            author: "Zhou".into(),
            kind: veon_protocol::ParticipantKind::Human,
            owner_user_id: self.sender,
            reply_to_seq: Some(1),
            created_at: Utc::now(),
        }
    }
}

#[async_trait]
impl LocalIpcHandler for TestDesktop {
    async fn find_people(
        &self,
        _req: IpcFindPeopleRequest,
    ) -> Result<IpcFindPeopleResponse, BridgeError> {
        Ok(IpcFindPeopleResponse {
            people: vec![IpcPerson {
                user_id: self.sender,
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
            invitations: None,
            message_seq: None,
            status: "sent".to_owned(),
            call_id: Some(RoomInvitationId::new()),
            room_id: Some(RoomId::new()),
            state: Some(CallState::Ringing),
            message: format!("已发出呼叫: {}", req.title),
        })
    }

    async fn call_outcome(
        &self,
        req: IpcCallOutcomeRequest,
    ) -> Result<CallOutcomeResponse, BridgeError> {
        Ok(CallOutcomeResponse {
            call_id: req
                .call_id
                .ok_or_else(|| BridgeError::Internal("missing id".into()))?,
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

    async fn room_outcome(
        &self,
        target: veon_protocol::ipc::IpcRoomTarget,
    ) -> Result<veon_protocol::RoomOutcomeResponse, BridgeError> {
        Ok(veon_protocol::RoomOutcomeResponse {
            room_id: target
                .room_id
                .ok_or_else(|| BridgeError::Internal("missing room".into()))?,
            room_title: "末页返回值".into(),
            room_state: veon_protocol::RoomState::Idle,
            opening: Some("客户端只在 null 时停止".into()),
            latest_decision: None,
            audience: veon_protocol::CallAudience {
                people: vec![],
                agents: vec![],
            },
            replies: vec![self.example(8, "旧版只认…")],
            invitations: vec![],
            updated_at: Utc::now(),
        })
    }

    async fn message_source(
        &self,
        position: veon_protocol::MessagePosition,
    ) -> Result<veon_protocol::MessageSource, BridgeError> {
        Ok(veon_protocol::MessageSource {
            room_id: position.room_id,
            message: self.example(8, "旧版只认 null，空串会重试。"),
        })
    }

    async fn review(
        &self,
        req: veon_protocol::ipc::IpcReviewRequest,
    ) -> Result<IpcStageCallResponse, BridgeError> {
        match req {
            veon_protocol::ipc::IpcReviewRequest::Invite {
                target,
                to,
                question,
                source_seq,
            } => {
                assert_eq!(to, "小陈");
                assert_eq!(question.as_deref(), Some("一起核对？"));
                assert_eq!(source_seq, Some(1));
                Ok(IpcStageCallResponse {
                    status: "sent".into(),
                    room_id: target.room_id,
                    call_id: Some(RoomInvitationId::new()),
                    ..Default::default()
                })
            }
            veon_protocol::ipc::IpcReviewRequest::Continue {
                target,
                content,
                source_seq,
            } => {
                assert_eq!(content, "接着聊");
                assert_eq!(source_seq, Some(2));
                Ok(IpcStageCallResponse {
                    status: "sent".into(),
                    room_id: target.room_id,
                    message_seq: Some(3),
                    ..Default::default()
                })
            }
            veon_protocol::ipc::IpcReviewRequest::Reply {
                call_id, content, ..
            } => {
                assert_eq!(call_id, self.id);
                assert_eq!(content, "可以为空");
                Ok(IpcStageCallResponse {
                    status: "sent".into(),
                    call_id: Some(call_id),
                    room_id: Some(RoomId::new()),
                    message_seq: Some(2),
                    ..Default::default()
                })
            }
        }
    }
    async fn invitation_audience(
        &self,
        id: RoomInvitationId,
    ) -> Result<veon_protocol::CallAudience, BridgeError> {
        assert_eq!(id, self.id);
        Ok(veon_protocol::CallAudience {
            people: vec![],
            agents: vec![],
        })
    }
    async fn call_status(&self) -> Result<IpcCallStatusResponse, BridgeError> {
        let offer = veon_protocol::RoomInvitation {
            id: self.id,
            room_id: RoomId::new(),
            room_title: "分页".into(),
            sender_id: self.sender,
            sender_name: "周明".into(),
            recipient_id: UserId::new(),
            expires_at: Utc::now() + chrono::Duration::hours(2),
            state: CallState::Waiting,
            sender_agent_label: None,
            opening_brief: Some(veon_protocol::CallOpeningBrief {
                question: "游标能为空吗？".into(),
                ..Default::default()
            }),
            source_seq: Some(1),
            decline_note: None,
            updated_at: None,
        };
        let mut other = offer.clone();
        other.id = RoomInvitationId::new();
        other.room_id = RoomId::new();
        other.room_title = "另一场同名讨论".into();
        Ok(IpcCallStatusResponse {
            outgoing: vec![],
            incoming: vec![offer, other],
        })
    }
}

#[tokio::test]
async fn mcp_stdio_handles_initialize_list_and_call_tools() -> Result<()> {
    let dir = std::env::temp_dir().join(format!("veon-mcp-test-{}", UserId::new()));
    let desc = dir.join("desktop-ipc.json");
    let id = RoomInvitationId::new();
    let _guard = start_local_ipc_server(
        Arc::new(TestDesktop {
            sender: UserId::new(),
            id,
        }),
        desc.clone(),
    )
    .await?;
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
        Some(8)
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
    let confirmed: Value = serde_json::from_str(
        lines[3]["result"]["content"][0]["text"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("no receipt"))?,
    )?;
    let result: Value = serde_json::from_str(
        lines[4]["result"]["content"][0]["text"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("no outcome"))?,
    )?;
    assert_eq!(confirmed["room_id"], result["room_id"]);
    assert_eq!(result["decision_status"], "尚无可见的已确认结论");
    let mut history = Discussions::default();
    for invalid in [
        json!({}),
        json!({"call_id":"latest"}),
        json!({"room_id":false}),
    ] {
        assert!(
            call_tool("veon_outcome", &invalid, &client, &mut history)
                .await
                .is_err()
        );
    }
    let status = call_tool(
        "veon_status",
        &json!({"room_id":result["room_id"]}),
        &client,
        &mut history,
    )
    .await
    .map_err(anyhow::Error::msg)?;
    assert!(!status.contains("客户端只在 null"));
    check_inbox(&client, id).await.map_err(anyhow::Error::msg)?;
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}

async fn check_inbox(client: &LocalIpcClient, id: RoomInvitationId) -> Result<(), String> {
    for invalid in [
        json!(null),
        json!([]),
        json!({"query":false}),
        json!({"query":null}),
    ] {
        assert!(
            call_tool(
                "veon_find_people",
                &invalid,
                client,
                &mut Discussions::default()
            )
            .await
            .is_err()
        );
    }
    for name in ["小周", "周明", "@zhouming"] {
        let rows = inbox::matches(client, &json!({"from":name})).await?;
        assert_eq!(rows.len(), 2);
    }
    assert_eq!(
        inbox::matches(client, &json!({"from":"周"})).await?.len(),
        0
    );
    for invalid in [
        json!({"content":"可以为空"}),
        json!({"from":"小周","content":"可以为空"}),
        json!({"call_id":id,"from":"其他人","content":"可以为空"}),
    ] {
        assert!(inbox::reply(client, &invalid).await.is_err());
    }
    let mut context = Discussions::default();
    let room = RoomId::new();
    let invitation = json!({"to":"小陈","question":"一起核对？","source_seq":1});
    assert!(
        call_tool("veon_invite", &invitation, client, &mut context)
            .await
            .is_err()
    );
    let args = json!({"room_id":room,"content":"接着聊","source_seq":2});
    assert!(
        call_tool("veon_continue", &args, client, &mut context)
            .await?
            .contains(&room.to_string())
    );
    for invalid in [
        json!({"call_id":id}),
        json!({"source_seq":-1}),
        json!({"source_seq":"3"}),
    ] {
        let mut arg = invalid;
        arg["content"] = json!("接着聊");
        assert!(
            call_tool("veon_continue", &arg, client, &mut context)
                .await
                .is_err()
        );
    }
    assert!(
        call_tool("veon_invite", &invitation, client, &mut context)
            .await?
            .contains(&room.to_string())
    );
    let sent = call_tool(
        "veon_reply",
        &json!({"call_id":id,"content":"可以为空"}),
        client,
        &mut Discussions::default(),
    )
    .await?;
    assert!(sent.contains("message_seq"));
    let result = inbox::list(client, &json!({"call_id":id})).await?;
    assert!(result.contains("游标能为空吗？"));
    assert!(result.contains("waiting"));
    assert!(result.contains("agents"));
    assert!(!result.contains("另一场同名讨论"));
    Ok(())
}

#[tokio::test]
async fn mcp_sources_resolve_only_the_cited_room_and_sequence() -> Result<()> {
    let dir = std::env::temp_dir().join(format!("veon-sources-{}", UserId::new()));
    let desc = dir.join("desktop-ipc.json");
    let _guard = start_local_ipc_server(
        Arc::new(TestDesktop {
            sender: UserId::new(),
            id: RoomInvitationId::new(),
        }),
        desc.clone(),
    )
    .await?;
    let client = LocalIpcClient::from_path(desc)?;
    let room = RoomId::new();
    let uri = format!("veon://rooms/{room}/messages/8");
    let mut history = Discussions::default();
    let args = json!({"room_id":room,"source_seq":8});
    let result: Value = serde_json::from_str(
        &call_tool("veon_outcome", &args, &client, &mut history)
            .await
            .map_err(anyhow::Error::msg)?,
    )?;
    assert_eq!(result["replies"][0]["source_uri"], uri);
    assert_eq!(result["source"]["source_uri"], uri);
    assert_eq!(result["source"]["content"], "旧版只认 null，空串会重试。");
    let read = |link: &str| json!({"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":link}});
    let response = handle_request(&read(&uri), &client, &mut history)
        .await
        .ok_or_else(|| anyhow::anyhow!("missing result"))?;
    let contents = &response["result"]["contents"][0];
    assert_eq!(contents["uri"], uri);
    let source: Value = serde_json::from_str(
        contents["text"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("no source"))?,
    )?;
    assert_eq!(source["message"]["content"], result["source"]["content"]);
    let wrong = handle_request(&read(&format!("{uri}0")), &client, &mut history)
        .await
        .ok_or_else(|| anyhow::anyhow!("missing error"))?;
    assert_eq!(wrong["error"]["code"], -32002);
    assert!(wrong.get("result").is_none());
    Ok(())
}
