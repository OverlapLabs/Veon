use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use veon_protocol::{
    ClientCapability, ContextPacket, DecisionAckPayload, DecisionAckStatus, DecisionCreatePayload,
    DecisionRecord, DeviceId, HelloPayload, MessageKind, MessageSendPayload, ParticipantId,
    ParticipantKind, ParticipantStatus, ParticipantSummary, RoomId, RoomSnapshotPayload, RoomState,
    RoomSubscribePayload, SessionAttachMode, TurnAbortReason, TurnDeltaPayload, TurnDonePayload,
    TurnStatusPayload, WsEnvelope, WsEvent,
};
use veon_server::actor::{RoomInvite, RoomRegistry};
use veon_server::auth::DevTokenAuthProvider;
use veon_server::http::{AppState, build_router};

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct TestServer {
    addr: SocketAddr,
    client: Client,
    task: JoinHandle<()>,
}

impl TestServer {
    async fn start() -> Result<Self> {
        let state = Arc::new(AppState {
            auth: Arc::new(DevTokenAuthProvider),
            rooms: RoomRegistry::new(),
            db: None,
        });
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let app = build_router(state);
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Ok(Self {
            addr,
            client: Client::new(),
            task,
        })
    }

    fn http_url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    fn ws_url(&self) -> String {
        format!("ws://{}/ws", self.addr)
    }

    async fn post_json<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        token: &str,
        body: &Value,
    ) -> Result<T> {
        let parsed = self
            .client
            .post(self.http_url(path))
            .bearer_auth(token)
            .json(body)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(parsed)
    }

    async fn get_snapshot(&self, room_id: RoomId, token: &str) -> Result<RoomSnapshotPayload> {
        let parsed = self
            .client
            .get(self.http_url(&format!("/api/v1/rooms/{room_id}")))
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(parsed)
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn send_ws(ws: &mut WsStream, event: WsEvent) -> Result<()> {
    let text = serde_json::to_string(&WsEnvelope::new(event))?;
    ws.send(Message::Text(text.into())).await?;
    Ok(())
}

async fn recv_ws(ws: &mut WsStream) -> Result<WsEvent> {
    let next = timeout(Duration::from_secs(3), async {
        while let Some(item) = ws.next().await {
            let msg = item?;
            if let Message::Text(text) = msg {
                let env: WsEnvelope = serde_json::from_str(&text)?;
                return Ok::<WsEvent, anyhow::Error>(env.event);
            }
        }
        bail!("websocket closed before expected event")
    })
    .await
    .context("timed out waiting for websocket event")??;
    Ok(next)
}

async fn wait_for_event<T>(
    ws: &mut WsStream,
    mut matcher: impl FnMut(WsEvent) -> Option<T>,
) -> Result<T> {
    timeout(Duration::from_secs(3), async {
        loop {
            let event = recv_ws(ws).await?;
            if let Some(matched) = matcher(event) {
                return Ok::<T, anyhow::Error>(matched);
            }
        }
    })
    .await
    .context("timed out waiting for matching websocket event")?
}

async fn connect_ws(
    url: &str,
    token: &str,
    device_id: DeviceId,
    room_id: RoomId,
    capabilities: Vec<ClientCapability>,
) -> Result<WsStream> {
    let (mut ws, _) = connect_async(url).await?;
    send_ws(
        &mut ws,
        WsEvent::Hello(HelloPayload {
            token: token.to_owned(),
            device_id,
            hostname: "test-host".to_owned(),
            os: "macos".to_owned(),
            capabilities,
        }),
    )
    .await?;
    wait_for_event(&mut ws, |ev| {
        matches!(ev, WsEvent::HelloAck(_)).then_some(())
    })
    .await?;

    send_ws(
        &mut ws,
        WsEvent::RoomSubscribe(RoomSubscribePayload {
            room_id,
            last_seq: None,
            message_limit: None,
        }),
    )
    .await?;
    wait_for_event(&mut ws, |ev| {
        matches!(ev, WsEvent::RoomSnapshot(_)).then_some(())
    })
    .await?;
    Ok(ws)
}

async fn setup_room_and_invites(server: &TestServer) -> Result<RoomId> {
    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Pagination Alignment", "mode": "persistent" }),
        )
        .await?;
    let room_id = created.room.id;

    let denied = server
        .client
        .get(server.http_url(&format!("/api/v1/rooms/{room_id}")))
        .bearer_auth("dev:zhou:Zhou")
        .send()
        .await?;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);

    let invite: RoomInvite = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{room_id}/invites")))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(invite.room_id, room_id);

    let joined: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms/join",
            "dev:zhou:Zhou",
            &json!({ "invite_token": invite.invite_token }),
        )
        .await?;
    assert_eq!(
        joined
            .participants
            .iter()
            .filter(|p| p.kind == ParticipantKind::Human)
            .count(),
        2
    );
    Ok(room_id)
}

async fn mount_agents_and_publish_contexts(
    server: &TestServer,
    room_id: RoomId,
    dev_a: DeviceId,
    dev_b: DeviceId,
) -> Result<(ParticipantSummary, ParticipantSummary)> {
    let participants_path = format!("/api/v1/rooms/{room_id}/participants");
    let context_path = format!("/api/v1/rooms/{room_id}/context");

    let agent_a: ParticipantSummary = server
        .post_json(
            &participants_path,
            "dev:lin:Lin",
            &json!({
                "display_name": "Codex",
                "device_id": dev_a,
                "adapter_kind": "codex",
                "capability_mode": "active",
                "attach_mode": "fork_new_session",
                "local_session_ref": "codex-thread-1",
                "role_tag": "backend"
            }),
        )
        .await?;
    assert_eq!(agent_a.attach_mode, Some(SessionAttachMode::ForkNewSession));

    let agent_b: ParticipantSummary = server
        .post_json(
            &participants_path,
            "dev:zhou:Zhou",
            &json!({
                "display_name": "Claude Code",
                "device_id": dev_b,
                "adapter_kind": "claude_code",
                "capability_mode": "active",
                "attach_mode": "continue_in_place",
                "local_session_ref": "claude-thread-2",
                "role_tag": "frontend"
            }),
        )
        .await?;

    let cross_owner = server
        .client
        .post(server.http_url(&context_path))
        .bearer_auth("dev:zhou:Zhou")
        .json(&json!({ "participant_id": agent_a.id, "summary": "Denied", "goal": "Denied" }))
        .send()
        .await?;
    assert_eq!(cross_owner.status(), StatusCode::FORBIDDEN);

    let ctx_v1: ContextPacket = server
        .post_json(
            &context_path,
            "dev:lin:Lin",
            &json!({
                "participant_id": agent_a.id,
                "summary": "Backend switched to cursor pagination",
                "goal": "Align feed API contract",
                "contracts": ["GET /feed -> { next_cursor }"],
                "files": ["api/feed.rs"]
            }),
        )
        .await?;
    assert_eq!(ctx_v1.version, 1);

    let ctx_v2: ContextPacket = server
        .post_json(
            &context_path,
            "dev:lin:Lin",
            &json!({
                "participant_id": agent_a.id,
                "summary": "Backend keeps total on page 1 and uses next_cursor",
                "goal": "Align feed API contract",
                "files": ["api/feed.rs"]
            }),
        )
        .await?;
    assert_eq!(ctx_v2.version, 2);

    let ctx_b: ContextPacket = server
        .post_json(
            &context_path,
            "dev:zhou:Zhou",
            &json!({
                "participant_id": agent_b.id,
                "summary": "Frontend currently passes page=2",
                "goal": "Migrate feed hook to cursor",
                "files": ["web/useFeed.ts"]
            }),
        )
        .await?;
    assert_eq!(ctx_b.version, 1);
    Ok((agent_a, agent_b))
}

async fn verify_decision_sync_roundtrip(
    server: &TestServer,
    ws_a: &mut WsStream,
    ws_b: &mut WsStream,
    room_id: RoomId,
    agent: &ParticipantSummary,
) -> Result<()> {
    let agent_a_id = agent.id;
    send_ws(
        ws_a,
        WsEvent::DecisionCreate(DecisionCreatePayload {
            room_id,
            content: "Adopt next_cursor while preserving total on page 1.".to_owned(),
            source_message_ids: Vec::new(),
        }),
    )
    .await?;
    // A legacy one-shot confirmation does not ask for a handoff.
    let card = wait_for_event(ws_a, |ev| match ev {
        WsEvent::MessageCreated(message) if message.kind == MessageKind::Decision => Some(message),
        _ => None,
    })
    .await?;
    let legacy = wait_for_event(ws_a, |ev| match ev {
        WsEvent::DecisionUpdated(d) => Some(d),
        _ => None,
    })
    .await?;
    assert_eq!(legacy.acks.len(), 0);
    assert_eq!(card.decision_id, Some(legacy.id));

    let decisions = format!("/api/v1/rooms/{room_id}/decisions");
    let draft: DecisionRecord = server
        .post_json(
            &format!("{decisions}/draft"),
            "dev:lin:Lin",
            &json!({
                "content": "Integrate next_cursor in the feed.",
                "agent_actions": [{
                    "participant_id": agent.id, "owner_user_id": agent.owner_user_id,
                    "title": "Update feed", "expected_output": "Cursor integration"
                }]
            }),
        )
        .await?;
    let confirmed: DecisionRecord = server
        .post_json(
            &format!("{decisions}/{}/confirm", draft.id),
            "dev:lin:Lin",
            &json!({"handoff_participant_ids": [agent.id]}),
        )
        .await?;
    assert_eq!(confirmed.acks.len(), 1);
    let sync = wait_for_event(ws_a, |ev| match ev {
        WsEvent::DecisionSync(s) if s.participant_id == agent_a_id => Some(s),
        _ => None,
    })
    .await?;
    assert_eq!(sync.decision_id, confirmed.id);
    send_ws(
        ws_a,
        WsEvent::DecisionAck(DecisionAckPayload {
            decision_id: sync.decision_id,
            room_id,
            participant_id: agent_a_id,
            status: DecisionAckStatus::Delivered,
            detail: Some(".veon/rooms/decision.md".to_owned()),
        }),
    )
    .await?;

    let acked = wait_for_event(ws_b, |ev| match ev {
        WsEvent::DecisionUpdated(d)
            if d.acks.iter().any(|a| {
                a.participant_id == agent_a_id && a.status == DecisionAckStatus::Delivered
            }) =>
        {
            Some(d)
        }
        _ => None,
    })
    .await?;
    assert_eq!(acked.id, sync.decision_id);
    Ok(())
}

async fn run_two_turn_mention_handoff(
    ws_a: &mut WsStream,
    ws_b: &mut WsStream,
    room_id: RoomId,
    codex_id: ParticipantId,
    claude_id: ParticipantId,
) -> Result<()> {
    send_ws(
        ws_a,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "Hey @Codex, please explain the feed contract.".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;

    let human_msg = wait_for_event(ws_a, |ev| match ev {
        WsEvent::MessageCreated(m) if m.content.contains("@Codex") => Some(m),
        _ => None,
    })
    .await?;
    assert_eq!(human_msg.mentions, vec![codex_id]);

    let turn_a = wait_for_event(ws_a, |ev| match ev {
        WsEvent::TurnStart(t) if t.participant_id == codex_id => Some(t),
        _ => None,
    })
    .await?;
    assert_eq!(turn_a.round_index, 1);
    assert_eq!(turn_a.code_contexts.len(), 2);
    assert!(turn_a.read_only);

    send_ws(
        ws_a,
        WsEvent::TurnStatus(TurnStatusPayload {
            turn_run_id: turn_a.turn_run_id,
            room_id,
            participant_id: codex_id,
            status_text: "Reading api/feed.rs".to_owned(),
            active_file: Some("api/feed.rs".to_owned()),
        }),
    )
    .await?;
    send_ws(
        ws_a,
        WsEvent::TurnDelta(TurnDeltaPayload {
            turn_run_id: turn_a.turn_run_id,
            room_id,
            participant_id: codex_id,
            delta: "Backend expects cursor. ".to_owned(),
        }),
    )
    .await?;
    send_ws(
        ws_a,
        WsEvent::TurnDone(TurnDonePayload {
            turn_run_id: turn_a.turn_run_id,
            room_id,
            participant_id: codex_id,
            content: "Backend expects cursor. @Claude Code what is sent?".to_owned(),
            referenced_files: vec!["api/feed.rs".to_owned()],
            mentions: Vec::new(),
        }),
    )
    .await?;

    let turn_b = wait_for_event(ws_b, |ev| match ev {
        WsEvent::TurnStart(t) if t.participant_id == claude_id => Some(t),
        _ => None,
    })
    .await?;
    assert_eq!(turn_b.round_index, 2);
    assert!(
        turn_b
            .discussion_messages
            .iter()
            .any(|m| m.mentions == vec![claude_id])
    );

    send_ws(
        ws_b,
        WsEvent::TurnDone(TurnDonePayload {
            turn_run_id: turn_b.turn_run_id,
            room_id,
            participant_id: claude_id,
            content: "Frontend sends page=2; ready to adopt next_cursor.".to_owned(),
            referenced_files: vec!["web/useFeed.ts".to_owned()],
            mentions: Vec::new(),
        }),
    )
    .await?;

    wait_for_event(ws_a, |ev| {
        matches!(ev, WsEvent::RoomStateChanged(s) if s.state == RoomState::AwaitingHuman)
            .then_some(())
    })
    .await
}

#[tokio::test]
async fn http_and_ws_e2e_invite_context_mention_handoff_and_decision() -> Result<()> {
    let server = TestServer::start().await?;
    let dev_a = DeviceId::new();
    let dev_b = DeviceId::new();
    let room_id = setup_room_and_invites(&server).await?;
    let (agent_a, agent_b) =
        mount_agents_and_publish_contexts(&server, room_id, dev_a, dev_b).await?;

    let caps = vec![ClientCapability::Client, ClientCapability::Bridge];
    let mut ws_a = connect_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_a,
        room_id,
        caps.clone(),
    )
    .await?;
    let mut ws_b = connect_ws(&server.ws_url(), "dev:zhou:Zhou", dev_b, room_id, caps).await?;

    run_two_turn_mention_handoff(&mut ws_a, &mut ws_b, room_id, agent_a.id, agent_b.id).await?;
    verify_decision_sync_roundtrip(&server, &mut ws_a, &mut ws_b, room_id, &agent_a).await
}

async fn setup_lifecycle_agent(
    server: &TestServer,
    dev_a: DeviceId,
) -> Result<(RoomId, ParticipantSummary)> {
    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Lifecycle Test" }),
        )
        .await?;
    let room_id = created.room.id;
    let participants_path = format!("/api/v1/rooms/{room_id}/participants");

    let bad_agent = server
        .client
        .post(server.http_url(&participants_path))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({
            "display_name": "Antigravity",
            "adapter_kind": "antigravity",
            "capability_mode": "active"
        }))
        .send()
        .await?;
    assert_eq!(bad_agent.status(), StatusCode::BAD_REQUEST);

    let agent: ParticipantSummary = server
        .post_json(
            &participants_path,
            "dev:lin:Lin",
            &json!({
                "display_name": "Antigravity",
                "device_id": dev_a,
                "adapter_kind": "antigravity",
                "capability_mode": "active",
                "attach_mode": "fork_new_session",
                "role_tag": "server"
            }),
        )
        .await?;
    let _: ContextPacket = server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/context"),
            "dev:lin:Lin",
            &json!({ "participant_id": agent.id, "summary": "L0 summary", "goal": "Verify" }),
        )
        .await?;

    let updated: ParticipantSummary = server
        .post_json(
            &participants_path,
            "dev:lin:Lin",
            &json!({ "participant_id": agent.id, "role_tag": "infra" }),
        )
        .await?;
    assert_eq!(updated.role_tag.as_deref(), Some("infra"));
    assert!(updated.has_approved_context);
    Ok((room_id, agent))
}

#[tokio::test]
async fn participant_update_preserves_context_detach_aborts_turn_and_reconnect_restores()
-> Result<()> {
    let server = TestServer::start().await?;
    let dev_a = DeviceId::new();
    let (room_id, agent) = setup_lifecycle_agent(&server, dev_a).await?;
    let participants_path = format!("/api/v1/rooms/{room_id}/participants");

    // Bridge disconnect -> Offline; reconnect -> Live.
    let ws_bridge = connect_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_a,
        room_id,
        vec![ClientCapability::Bridge],
    )
    .await?;
    drop(ws_bridge);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let offline_snap = server.get_snapshot(room_id, "dev:lin:Lin").await?;
    assert!(
        offline_snap
            .participants
            .iter()
            .any(|p| p.id == agent.id && p.status == ParticipantStatus::Offline)
    );

    let mut ws_reconnected = connect_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        dev_a,
        room_id,
        vec![ClientCapability::Client, ClientCapability::Bridge],
    )
    .await?;
    let live_snap = server.get_snapshot(room_id, "dev:lin:Lin").await?;
    assert!(
        live_snap
            .participants
            .iter()
            .any(|p| p.id == agent.id && p.status == ParticipantStatus::Live)
    );

    // Start turn via @mention, then detach mid-turn -> TurnAbort emitted.
    send_ws(
        &mut ws_reconnected,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "@Antigravity please check logs".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;
    wait_for_event(&mut ws_reconnected, |ev| {
        matches!(ev, WsEvent::TurnStart(_)).then_some(())
    })
    .await?;

    let detached: ParticipantSummary = server
        .client
        .delete(server.http_url(&format!("{participants_path}/{}", agent.id)))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(detached.status, ParticipantStatus::Detached);

    let abort = wait_for_event(&mut ws_reconnected, |ev| match ev {
        WsEvent::TurnAbort(a) => Some(a),
        _ => None,
    })
    .await?;
    assert_eq!(abort.reason, TurnAbortReason::DeviceDisconnected);
    Ok(())
}

#[tokio::test]
async fn ws_message_send_roundtrips_image_attachment_and_rejects_invalid() -> Result<()> {
    let server = TestServer::start().await?;
    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Image Attachments E2E" }),
        )
        .await?;
    let room_id = created.room.id;

    let mut ws = connect_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        DeviceId::new(),
        room_id,
        vec![ClientCapability::Client],
    )
    .await?;

    let attachment = veon_protocol::MessageAttachment {
        file_name: "mockup.png".to_owned(),
        mime_type: "image/png".to_owned(),
        data_base64: "AQIDBA==".to_owned(),
        size_bytes: 4,
        width: Some(120),
        height: Some(80),
    };

    // Image-only send over WS round-trips via MessageCreated and RoomSnapshot.
    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: String::new(),
            mentions: Vec::new(),
            attachments: vec![attachment.clone()],
            reply_to_seq: None,
        }),
    )
    .await?;

    let created_msg = wait_for_event(&mut ws, |ev| match ev {
        WsEvent::MessageCreated(m) if !m.attachments.is_empty() => Some(m),
        _ => None,
    })
    .await?;
    assert_eq!(created_msg.attachments, vec![attachment.clone()]);

    let snap = server.get_snapshot(room_id, "dev:lin:Lin").await?;
    assert!(
        snap.messages
            .iter()
            .any(|m| m.id == created_msg.id && m.attachments == vec![attachment.clone()])
    );

    // Invalid attachment (SVG) returns ProtocolErrorCode::InvalidPayload.
    let mut bad_attachment = attachment;
    bad_attachment.mime_type = "image/svg+xml".to_owned();
    send_ws(
        &mut ws,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "bad".to_owned(),
            mentions: Vec::new(),
            attachments: vec![bad_attachment],
            reply_to_seq: None,
        }),
    )
    .await?;

    let err = wait_for_event(&mut ws, |ev| match ev {
        WsEvent::Error(e) => Some(e),
        _ => None,
    })
    .await?;
    assert_eq!(err.code, veon_protocol::ProtocolErrorCode::InvalidPayload);
    Ok(())
}

#[tokio::test]
async fn http_responses_support_gzip_compression_without_breaking_ws() -> Result<()> {
    let server = TestServer::start().await?;
    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Compression Check" }),
        )
        .await?;
    let room_id = created.room.id;

    let raw_client = reqwest::Client::builder().no_gzip().build()?;
    let resp = raw_client
        .get(server.http_url(&format!("/api/v1/rooms/{room_id}")))
        .bearer_auth("dev:lin:Lin")
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .send()
        .await?
        .error_for_status()?;
    assert_eq!(
        resp.headers()
            .get(reqwest::header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok()),
        Some("gzip")
    );
    let compressed_bytes = resp.bytes().await?;
    assert!(compressed_bytes.starts_with(&[0x1f, 0x8b]));

    let decoded = server.get_snapshot(room_id, "dev:lin:Lin").await?;
    assert_eq!(decoded.room.id, room_id);
    assert_eq!(decoded.room.title, "Compression Check");

    let _ws = connect_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        DeviceId::new(),
        room_id,
        vec![ClientCapability::Client],
    )
    .await?;
    Ok(())
}

async fn get_snapshot_query(
    server: &TestServer,
    room_id: RoomId,
    token: &str,
    query: &str,
) -> Result<RoomSnapshotPayload> {
    let url = server.http_url(&format!("/api/v1/rooms/{room_id}?{query}"));
    let snap = server
        .client
        .get(url)
        .bearer_auth(token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(snap)
}

async fn seed_paginated_room(
    server: &TestServer,
) -> Result<(RoomId, WsStream, veon_protocol::MessageAttachment)> {
    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:lin:Lin",
            &json!({ "title": "Paginated Room" }),
        )
        .await?;
    let room_id = created.room.id;
    let mut ws = connect_ws(
        &server.ws_url(),
        "dev:lin:Lin",
        DeviceId::new(),
        room_id,
        vec![ClientCapability::Client],
    )
    .await?;
    let attachment = veon_protocol::MessageAttachment {
        file_name: "shot.png".to_owned(),
        mime_type: "image/png".to_owned(),
        data_base64: "AQIDBA==".to_owned(),
        size_bytes: 4,
        width: Some(10),
        height: Some(10),
    };
    for idx in 1..=5 {
        send_ws(
            &mut ws,
            WsEvent::MessageSend(MessageSendPayload {
                room_id,
                content: format!("msg-{idx}"),
                mentions: Vec::new(),
                attachments: if idx == 5 {
                    vec![attachment.clone()]
                } else {
                    Vec::new()
                },
                reply_to_seq: None,
            }),
        )
        .await?;
        wait_for_event(&mut ws, |ev| match ev {
            WsEvent::MessageCreated(m) if m.content == format!("msg-{idx}") => Some(()),
            _ => None,
        })
        .await?;
    }
    Ok((room_id, ws, attachment))
}

#[tokio::test]
async fn room_snapshot_supports_pagination_incremental_sync_and_metadata_subscribe() -> Result<()> {
    let server = TestServer::start().await?;
    let (room_id, mut ws, attachment) = seed_paginated_room(&server).await?;

    let tail = get_snapshot_query(
        &server,
        room_id,
        "dev:lin:Lin",
        "limit=2&omit_attachment_data=true",
    )
    .await?;
    assert_eq!(
        tail.messages.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![4, 5]
    );
    assert!(tail.has_more_messages);
    assert_eq!(tail.earliest_seq, Some(1));
    assert_eq!(tail.latest_seq, Some(5));
    assert_eq!(tail.messages[1].attachments.len(), 1);
    assert_eq!(tail.messages[1].attachments[0].data_base64, "");
    assert_eq!(
        tail.messages[1].attachments[0].file_name,
        attachment.file_name
    );

    let older = get_snapshot_query(&server, room_id, "dev:lin:Lin", "before_seq=4&limit=2").await?;
    assert_eq!(
        older.messages.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![2, 3]
    );
    assert!(older.has_more_messages);

    let oldest =
        get_snapshot_query(&server, room_id, "dev:lin:Lin", "before_seq=2&limit=2").await?;
    assert_eq!(
        oldest.messages.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![1]
    );
    assert!(!oldest.has_more_messages);

    let inc = get_snapshot_query(&server, room_id, "dev:lin:Lin", "after_seq=3").await?;
    assert_eq!(
        inc.messages.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![4, 5]
    );
    assert_eq!(
        inc.messages[1].attachments[0].data_base64,
        attachment.data_base64
    );

    send_ws(
        &mut ws,
        WsEvent::RoomSubscribe(RoomSubscribePayload {
            room_id,
            last_seq: None,
            message_limit: Some(0),
        }),
    )
    .await?;
    let meta_snap = wait_for_event(&mut ws, |ev| match ev {
        WsEvent::RoomSnapshot(snap) if snap.room.id == room_id => Some(snap),
        _ => None,
    })
    .await?;
    assert_eq!(meta_snap.messages.len(), 0);
    assert!(meta_snap.has_more_messages);
    assert_eq!(meta_snap.earliest_seq, Some(1));
    assert_eq!(meta_snap.latest_seq, Some(5));
    Ok(())
}

#[tokio::test]
async fn message_attachment_endpoint_serves_cacheable_binary_and_enforces_access() -> Result<()> {
    let server = TestServer::start().await?;
    let (room_id, _ws, _att) = seed_paginated_room(&server).await?;
    let tail = get_snapshot_query(&server, room_id, "dev:lin:Lin", "limit=1").await?;
    let msg_id = tail.messages[0].id;
    let url = server.http_url(&format!(
        "/api/v1/rooms/{room_id}/messages/{msg_id}/attachments/0"
    ));

    // Member receives decoded binary image with immutable cache headers and ETag.
    let resp = server
        .client
        .get(&url)
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(
        resp.headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("private, max-age=31536000, immutable")
    );
    let etag = resp
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned)
        .context("missing ETag header")?;
    assert_eq!(resp.bytes().await?.as_ref(), &[1u8, 2, 3, 4]);

    // Conditional request with matching ETag returns 304 Not Modified.
    let cached = server
        .client
        .get(&url)
        .bearer_auth("dev:lin:Lin")
        .header(reqwest::header::IF_NONE_MATCH, &etag)
        .send()
        .await?;
    assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);

    // Non-member receives 403 Forbidden; out-of-range attachment index returns 404.
    let forbidden = server
        .client
        .get(&url)
        .bearer_auth("dev:zhou:Zhou")
        .send()
        .await?;
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    let missing = server
        .client
        .get(server.http_url(&format!(
            "/api/v1/rooms/{room_id}/messages/{msg_id}/attachments/9"
        )))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    Ok(())
}
