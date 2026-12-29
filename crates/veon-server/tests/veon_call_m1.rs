#[path = "veon_call_m1/replies.rs"]
mod replies;

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Result;
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, AnswerCallRequest, CallOpeningBrief, CallOutcomeResponse,
    CallState, CreateCallRequest, CreateCallResponse, DeclineCallRequest, DeviceId,
    DirectoryPeopleResponse, MessageKind, ParticipantId, ParticipantStatus, PublishContextRequest,
    RoomSnapshotPayload, UpsertParticipantRequest,
};
use veon_server::actor::RoomRegistry;
use veon_server::auth::DevTokenAuthProvider;
use veon_server::http::{AppState, build_router};
use veon_server::repo::InMemoryRoomRepository;

const LIN: &str = "dev:calllin:Lin";
const ZHOU: &str = "dev:callzhou:Zhou";

struct CallTestServer {
    state: Arc<AppState>,
    addr: SocketAddr,
    client: Client,
    task: JoinHandle<()>,
}

impl CallTestServer {
    async fn start(allow_directory: bool) -> Result<Self> {
        let repo = Arc::new(InMemoryRoomRepository::new());
        let state = Arc::new(AppState {
            auth: Arc::new(DevTokenAuthProvider),
            rooms: RoomRegistry::with_repository(repo).with_directory_lookup(allow_directory),
            db: None,
        });
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let app = build_router(state.clone());
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Ok(Self {
            state,
            addr,
            client: Client::new(),
            task,
        })
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    async fn get(&self, path: &str, token: &str) -> Result<(StatusCode, Value)> {
        let resp = self
            .client
            .get(self.url(path))
            .bearer_auth(token)
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        let val = if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text)?
        };
        Ok((status, val))
    }

    async fn post(&self, path: &str, token: &str, body: &Value) -> Result<(StatusCode, Value)> {
        let resp = self
            .client
            .post(self.url(path))
            .bearer_auth(token)
            .json(body)
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        let val = if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text)?
        };
        Ok((status, val))
    }
}

impl Drop for CallTestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn sample_brief() -> CallOpeningBrief {
    CallOpeningBrief {
        question: "后端末页目前返空字符串，客户端只在 null 停止吗？".to_owned(),
        evidence: vec!["feed.rs 末页分支返回空串".to_owned()],
        ask: vec!["接口改为 null".to_owned(), "客户端兼容空串".to_owned()],
    }
}

#[tokio::test]
async fn call_directory_and_decline_cooldown() -> Result<()> {
    let server = CallTestServer::start(true).await?;
    assert_eq!(server.get("/api/v1/rooms", LIN).await?.0, StatusCode::OK);
    assert_eq!(server.get("/api/v1/rooms", ZHOU).await?.0, StatusCode::OK);

    let (status, people_val) = server.get("/api/v1/people?q=callzhou", LIN).await?;
    assert_eq!(status, StatusCode::OK);
    let dir: DirectoryPeopleResponse = serde_json::from_value(people_val)?;
    assert_eq!(dir.people.len(), 1);
    let zhou = &dir.people[0];
    assert_eq!(zhou.display_name, "Zhou");

    let call_req = CreateCallRequest {
        title: "列表末页返回值对齐".to_owned(),
        creation_id: None,
        recipient_id: zhou.user_id,
        additional_recipients: None,
        sender_agent_label: Some("Codex · backend-api".to_owned()),
        opening_brief: sample_brief(),
        sender_agent: None,
        sender_context: None,
    };
    let (status, created_val) = server
        .post("/api/v1/calls", LIN, &serde_json::to_value(&call_req)?)
        .await?;
    assert_eq!(status, StatusCode::OK);
    let created: CreateCallResponse = serde_json::from_value(created_val)?;
    assert_eq!(created.call.state, CallState::Ringing);
    assert_eq!(created.room.room.default_turn_limit, 2);
    assert_eq!(created.room.messages.len(), 1);
    assert_eq!(created.room.messages[0].kind, MessageKind::OpeningCard);
    assert!(created.room.messages[0].content.contains("空字符串"));

    let decline_path = format!("/api/v1/invitations/{}/decline", created.call.id);
    let (status, _) = server
        .post(
            &decline_path,
            ZHOU,
            &serde_json::to_value(DeclineCallRequest {
                note: Some("正在发版，稍后看".to_owned()),
            })?,
        )
        .await?;
    assert_eq!(status, StatusCode::OK);

    let (status, err_val) = server
        .post("/api/v1/calls", LIN, &serde_json::to_value(&call_req)?)
        .await?;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(err_val["code"], json!("rate_limited"));

    let outcome_path = format!("/api/v1/calls/{}/outcome", created.call.id);
    let (status, outcome_val) = server.get(&outcome_path, LIN).await?;
    assert_eq!(status, StatusCode::OK);
    let outcome: CallOutcomeResponse = serde_json::from_value(outcome_val)?;
    assert_eq!(outcome.state, CallState::Declined);
    assert_eq!(outcome.decline_note.as_deref(), Some("正在发版，稍后看"));
    Ok(())
}

#[tokio::test]
async fn answer_call_attaches_agent_triggers_opening_turn_and_exposes_outcome() -> Result<()> {
    let server = CallTestServer::start(true).await?;
    let _ = server.get("/api/v1/rooms", LIN).await?;
    let _ = server.get("/api/v1/rooms", ZHOU).await?;
    let (_, people_val) = server.get("/api/v1/people", LIN).await?;
    let dir: DirectoryPeopleResponse = serde_json::from_value(people_val)?;
    let zhou_id = dir.people[0].user_id;

    let call_req = CreateCallRequest {
        title: "列表末页返回值对齐".to_owned(),
        creation_id: None,
        recipient_id: zhou_id,
        additional_recipients: None,
        sender_agent_label: Some("Codex · backend-api".to_owned()),
        opening_brief: sample_brief(),
        sender_agent: None,
        sender_context: None,
    };
    let (_, created_val) = server
        .post("/api/v1/calls", LIN, &serde_json::to_value(&call_req)?)
        .await?;
    let created: CreateCallResponse = serde_json::from_value(created_val)?;

    let answer_path = format!("/api/v1/invitations/{}/answer", created.call.id);
    let answer_req = AnswerCallRequest {
        attach_agent: Some(UpsertParticipantRequest {
            display_name: Some("Claude Code · mobile-app".to_owned()),
            device_id: Some(DeviceId::new()),
            adapter_kind: Some(AdapterKind::ClaudeCode),
            capability_mode: Some(AdapterCapabilityMode::Active),
            local_session_ref: Some("sess-mobile-1".to_owned()),
            status: Some(ParticipantStatus::Live),
            ..Default::default()
        }),
        initial_context: Some(PublishContextRequest {
            expected_version: None,
            participant_id: ParticipantId::new(),
            summary: "正在排查列表末页停止条件".to_owned(),
            goal: "修复翻到底重复请求".to_owned(),
            findings: vec!["ListPager 仅判断 next_cursor == null".to_owned()],
            contracts: Vec::new(),
            rejected_options: Vec::new(),
            open_questions: Vec::new(),
            assumptions: Vec::new(),
            files: Vec::new(),
            tool_name: Some("Claude Code".to_owned()),
            branch_name: Some("feat/feed-pager".to_owned()),
            repo_identifier: Some("mobile-app".to_owned()),
            head_commit: None,
            dirty_files: Vec::new(),
            local_session_ref: Some("sess-mobile-1".to_owned()),
            source_session_updated_at: None,
            last_handoff_at: None,
            test_status: None,
            build_status: None,
            captured_at: None,
        }),
        auto_opening_reply: true,
    };
    let (status, answered_val) = server
        .post(&answer_path, ZHOU, &serde_json::to_value(&answer_req)?)
        .await?;
    assert_eq!(status, StatusCode::OK);
    let snap: RoomSnapshotPayload = serde_json::from_value(answered_val)?;
    assert_eq!(snap.participants.len(), 3);
    assert_eq!(snap.contexts.len(), 1);
    assert!(
        !snap.active_turns.is_empty() || !snap.queued_turns.is_empty(),
        "answering with auto_opening_reply should immediately schedule recipient agent turn"
    );

    let (status, latest_val) = server.get("/api/v1/calls/latest/outcome", LIN).await?;
    assert_eq!(status, StatusCode::OK);
    let latest: CallOutcomeResponse = serde_json::from_value(latest_val)?;
    assert_eq!(latest.state, CallState::Joined);
    assert_eq!(latest.room_id, created.room.room.id);
    Ok(())
}

#[tokio::test]
async fn disabled_directory_blocks_people_lookup() -> Result<()> {
    let server = CallTestServer::start(false).await?;
    let (status, _) = server.get("/api/v1/people", LIN).await?;
    assert_eq!(status, StatusCode::FORBIDDEN);
    Ok(())
}

#[tokio::test]
async fn outcomes_require_membership_and_include_attributed_human_replies() -> Result<()> {
    let server = CallTestServer::start(true).await?;
    server.get("/api/v1/rooms", ZHOU).await?;
    let dir: DirectoryPeopleResponse =
        serde_json::from_value(server.get("/api/v1/people", LIN).await?.1)?;
    let (_, res) = server
        .post(
            "/api/v1/calls",
            LIN,
            &json!({
                "title":"分页", "recipient_id":dir.people[0].user_id, "opening_brief":sample_brief()
            }),
        )
        .await?;
    let created: CreateCallResponse = serde_json::from_value(res)?;
    let room = server
        .state
        .rooms
        .get_room(created.room.room.id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("missing room"))?;
    let lin = created.room.participants[0].id;
    room.send_human_message(lin, "Only members".to_owned(), vec![], vec![])
        .await?;
    let path = format!("/api/v1/calls/{}/outcome", created.call.id);
    for endpoint in [path.as_str(), "/api/v1/calls/latest/outcome"] {
        let (status, res) = server.get(endpoint, ZHOU).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(res["opening_question"], sample_brief().question);
        assert_eq!(res["recent_facts"], json!([]));
        assert_eq!(res["replies"], json!([]));
        assert!(res.get("latest_decision").is_none());
    }
    let answer = format!("/api/v1/invitations/{}/answer", created.call.id);
    let (_, res) = server.post(&answer, ZHOU, &json!({})).await?;
    let snap: RoomSnapshotPayload = serde_json::from_value(res)?;
    let zhou = snap
        .participants
        .iter()
        .find(|p| p.owner_user_id == created.call.recipient_id)
        .ok_or_else(|| anyhow::anyhow!("missing recipient"))?;
    let sent = room
        .send_human_message_with_reply(zhou.id, "Only null stops".into(), vec![], vec![], Some(1))
        .await?;
    let out: CallOutcomeResponse = serde_json::from_value(server.get(&path, LIN).await?.1)?;
    assert_eq!(out.replies.len(), 2);
    assert_eq!(out.replies[1].author, "Zhou");
    assert_eq!(out.replies[1].seq, sent.seq);
    assert_eq!(out.replies[1].reply_to_seq, Some(1));
    assert_eq!(out.replies[1].content, "Only null stops");
    assert!(out.latest_decision.is_none());
    Ok(())
}

#[tokio::test]
async fn directory_matches_beyond_the_first_page_and_resolves_stable_ids() -> Result<()> {
    let server = CallTestServer::start(true).await?;
    for n in 0..54 {
        server
            .get("/api/v1/rooms", &format!("dev:z{n}:Anna{n}"))
            .await?;
    }
    server.get("/api/v1/rooms", "dev:anna:Zoe").await?;
    let (_, data) = server.get("/api/v1/people?q=%40anna", LIN).await?;
    let people: DirectoryPeopleResponse = serde_json::from_value(data)?;
    assert_eq!(people.people.len(), 50);
    assert_eq!(people.people[0].handle, "anna");
    let id = people.people[0].user_id;
    let endpoint = format!("/api/v1/people?ids={id}");
    let (_, data) = server.get(&endpoint, LIN).await?;
    assert_eq!(data["people"][0]["display_name"], "Zoe");
    let (_, own) = server.get(&endpoint, "dev:anna:Zoe").await?;
    assert_eq!(own["people"], json!([]));
    Ok(())
}

#[tokio::test]
async fn waiting_is_private_repeatable_and_can_be_accepted_later() -> Result<()> {
    let server = CallTestServer::start(true).await?;
    server.get("/api/v1/rooms", ZHOU).await?;
    let (_, dir) = server.get("/api/v1/people", LIN).await?;
    let (_,created)=server.post("/api/v1/calls", LIN, &json!({
       "recipient_id":dir["people"][0]["user_id"],"title":"quiet", "opening_brief":sample_brief()
    })).await?;
    let id = created["call"]["id"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("missing id"))?;
    let path = format!("/api/v1/invitations/{id}/later");
    assert_eq!(
        server.post(&path, LIN, &json!({})).await?.0,
        StatusCode::FORBIDDEN
    );
    let another = json!({
        "recipient_id":dir["people"][0]["user_id"], "title":"second",
        "opening_brief":sample_brief()
    });
    assert_eq!(
        server.post("/api/v1/calls", LIN, &another).await?.0,
        StatusCode::OK
    );
    let latest = server.get("/api/v1/calls/latest/outcome", LIN).await?.1;
    let pending = server.get("/api/v1/invitations", LIN).await?.1;
    let (_, waiting) = server.post(&path, ZHOU, &json!({})).await?;
    assert_eq!(waiting["state"], "waiting");
    assert_eq!(server.post(&path, ZHOU, &json!({})).await?.1, waiting);
    assert_eq!(
        server.get("/api/v1/calls/latest/outcome", LIN).await?.1,
        latest
    );
    assert_eq!(server.get("/api/v1/invitations", LIN).await?.1, pending);
    assert_eq!(
        server.get("/api/v1/invitations", ZHOU).await?.1[1]["state"],
        "waiting"
    );
    assert_eq!(
        server.post("/api/v1/calls", LIN, &another).await?.0,
        StatusCode::OK
    );
    let answer = format!("/api/v1/invitations/{id}/answer");
    assert_eq!(
        server.post(&answer, ZHOU, &json!({})).await?.0,
        StatusCode::OK
    );
    assert_eq!(
        server.get("/api/v1/calls/latest/outcome", LIN).await?.1["state"],
        "joined"
    );
    Ok(())
}
