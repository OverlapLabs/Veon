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
            invitations: None,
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
            replies: vec![],
            invitations: vec![],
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
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}
