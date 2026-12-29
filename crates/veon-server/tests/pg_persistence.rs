use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, ClientCapability, ContextPacket, ContextPacketId,
    DEFAULT_TURN_LIMIT, DecisionAckPayload, DecisionAckStatus, DecisionRecord, DeviceId,
    HelloPayload, MessageKind, MessageSendPayload, ParticipantId, ParticipantKind,
    ParticipantStatus, ParticipantSummary, RoomId, RoomMode, RoomSnapshotPayload, RoomState,
    RoomSubscribePayload, SessionAttachMode, TurnDonePayload, UserId, WsEnvelope, WsEvent,
};
use veon_server::actor::{RoomInvite, RoomRegistry};
use veon_server::auth::DevTokenAuthProvider;
use veon_server::db::connect_and_migrate;
use veon_server::http::{AppState, build_router};
use veon_server::http_rooms::RoomListResponse;
use veon_server::repo::{InMemoryRoomRepository, RoomRepository};
use veon_server::repo_pg::PgRoomRepository;

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct ManagedServer {
    addr: SocketAddr,
    client: Client,
    task: JoinHandle<()>,
    repo: Arc<dyn RoomRepository>,
}

impl ManagedServer {
    async fn start(repo: Arc<dyn RoomRepository>, db: Option<PgPool>) -> Result<Self> {
        let state = Arc::new(AppState {
            auth: Arc::new(DevTokenAuthProvider),
            rooms: RoomRegistry::with_repository(Arc::clone(&repo)),
            db,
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
            repo,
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

impl Drop for ManagedServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn send_ws(ws: &mut WsStream, event: WsEvent) -> Result<()> {
    let text = serde_json::to_string(&WsEnvelope::new(event))?;
    ws.send(Message::Text(text.into())).await?;
    Ok(())
}

async fn wait_for_event<T>(
    ws: &mut WsStream,
    mut matcher: impl FnMut(WsEvent) -> Option<T>,
) -> Result<T> {
    timeout(Duration::from_secs(5), async {
        while let Some(item) = ws.next().await {
            let msg = item?;
            if let Message::Text(text) = msg {
                let env: WsEnvelope = serde_json::from_str(&text)?;
                if let Some(matched) = matcher(env.event) {
                    return Ok::<T, anyhow::Error>(matched);
                }
            }
        }
        bail!("websocket closed before matching event")
    })
    .await
    .context("timed out waiting for websocket event")?
}

async fn connect_ws(
    url: &str,
    token: &str,
    device_id: DeviceId,
    room_id: RoomId,
) -> Result<WsStream> {
    let (mut ws, _) = connect_async(url).await?;
    send_ws(
        &mut ws,
        WsEvent::Hello(HelloPayload {
            token: token.to_owned(),
            device_id,
            hostname: "pg-test-host".to_owned(),
            os: "macos".to_owned(),
            capabilities: vec![ClientCapability::Client, ClientCapability::Bridge],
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

#[tokio::test]
async fn room_registry_rebuilds_actor_from_repository_after_restart() -> Result<()> {
    let repo: Arc<dyn RoomRepository> = Arc::new(InMemoryRoomRepository::new());
    let registry_before = RoomRegistry::with_repository(Arc::clone(&repo));

    let lin = UserId::new();
    let dev = DeviceId::new();
    let handle = registry_before
        .create_room(
            "Restart Recovery".to_owned(),
            RoomMode::WorkItem,
            DEFAULT_TURN_LIMIT,
            lin,
        )
        .await?;
    let room_id = handle.room_id();
    let invite = registry_before.create_invite(room_id, Some(3600)).await?;

    let human = ParticipantSummary {
        id: ParticipantId::new(),
        room_id,
        kind: ParticipantKind::Human,
        display_name: "Lin".to_owned(),
        owner_user_id: lin,
        device_id: None,
        adapter_kind: None,
        capability_mode: None,
        attach_mode: None,
        local_session_ref: None,
        role_tag: None,
        model: None,
        reasoning_effort: None,
        status: ParticipantStatus::Live,
        has_approved_context: false,
    };
    let agent = ParticipantSummary {
        id: ParticipantId::new(),
        room_id,
        kind: ParticipantKind::Agent,
        display_name: "Codex".to_owned(),
        owner_user_id: lin,
        device_id: Some(dev),
        adapter_kind: Some(AdapterKind::Codex),
        capability_mode: Some(AdapterCapabilityMode::Active),
        attach_mode: Some(SessionAttachMode::ForkNewSession),
        local_session_ref: Some("thread-123".to_owned()),
        role_tag: Some("backend".to_owned()),
        model: None,
        reasoning_effort: None,
        status: ParticipantStatus::Live,
        has_approved_context: false,
    };
    handle.upsert_participant(human.clone()).await?;
    handle.upsert_participant(agent.clone()).await?;
    handle
        .publish_context(ContextPacket {
            id: ContextPacketId::new(),
            room_id,
            participant_id: agent.id,
            version: 0,
            summary: "Initial L0".to_owned(),
            goal: "Survive restart".to_owned(),
            findings: vec!["finding-1".to_owned()],
            contracts: Vec::new(),
            assumptions: Vec::new(),
            files: vec!["src/main.rs".to_owned()],
            tool_name: "codex".to_owned(),
            branch_name: Some("main".to_owned()),
            approved_at: chrono::Utc::now(),
            ..Default::default()
        })
        .await?;
    let msg_before = handle
        .send_human_message(
            human.id,
            "Before restart".to_owned(),
            Vec::new(),
            Vec::new(),
        )
        .await?;
    drop(handle);
    drop(registry_before);

    // Cold restart with empty in-memory registry over the same repository.
    let registry_after = RoomRegistry::with_repository(repo);
    let resolved = registry_after.resolve_invite(&invite.invite_token).await?;
    assert_eq!(resolved.room_id, room_id);

    let recovered = registry_after
        .get_room(room_id)
        .await?
        .context("room missing after restart")?;
    let snap = recovered.snapshot(None).await?;
    assert_eq!(snap.room.title, "Restart Recovery");
    assert_eq!(snap.participants.len(), 2);
    assert_eq!(snap.contexts.len(), 1);
    assert_eq!(snap.messages.len(), 2);
    assert!(snap.participants.iter().any(|p| {
        p.id == agent.id
            && p.attach_mode == Some(SessionAttachMode::ForkNewSession)
            && p.has_approved_context
    }));

    let msg_after = recovered
        .send_human_message(human.id, "After restart".to_owned(), Vec::new(), Vec::new())
        .await?;
    assert_eq!(msg_after.seq, msg_before.seq + 1);
    Ok(())
}

async fn run_ws_turn_and_decision(
    server: &ManagedServer,
    room_id: RoomId,
    dev_a: DeviceId,
    agent: &ParticipantSummary,
) -> Result<i64> {
    let agent_id = agent.id;
    let mut ws = connect_ws(&server.ws_url(), "dev:pg_lin:PG Lin", dev_a, room_id).await?;
    let msg = MessageSendPayload {
        room_id,
        content: "Hey @Codex, verify persistence!".to_owned(),
        mentions: Vec::new(),
        attachments: Vec::new(),
        reply_to_seq: None,
    };
    send_ws(&mut ws, WsEvent::MessageSend(msg)).await?;
    let turn = wait_for_event(&mut ws, |ev| match ev {
        WsEvent::TurnStart(t) => Some(t),
        _ => None,
    })
    .await?;
    send_ws(
        &mut ws,
        WsEvent::TurnDone(TurnDonePayload {
            turn_run_id: turn.turn_run_id,
            room_id,
            participant_id: agent_id,
            content: "Persistence verified from Postgres turn.".to_owned(),
            referenced_files: vec!["crates/veon-server/src/repo_pg.rs".to_owned()],
            mentions: Vec::new(),
        }),
    )
    .await?;
    let agent_msg = wait_for_event(&mut ws, |ev| match ev {
        WsEvent::MessageCreated(m) if m.turn_run_id == Some(turn.turn_run_id) => Some(m),
        _ => None,
    })
    .await?;

    let decisions = format!("/api/v1/rooms/{room_id}/decisions");
    let draft: DecisionRecord = server
        .post_json(
            &format!("{decisions}/draft"),
            "dev:pg_lin:PG Lin",
            &json!({
                "content": "Ship PgRoomRepository with restart recovery.",
                "agent_actions": [{
                    "participant_id": agent.id, "owner_user_id": agent.owner_user_id,
                    "title": "Update repository", "expected_output": "Restart recovery"
                }]
            }),
        )
        .await?;
    let saved = server
        .repo
        .load_room(room_id)
        .await?
        .context("missing room")?;
    assert!(draft.discussion_review.is_some());
    assert_eq!(
        saved.decisions[0].discussion_review,
        draft.discussion_review
    );
    let confirmed: DecisionRecord = server
        .post_json(
            &format!("{decisions}/{}/confirm", draft.id),
            "dev:pg_lin:PG Lin",
            &json!({"handoff_participant_ids": [agent.id]}),
        )
        .await?;
    assert_eq!(confirmed.acks.len(), 1);
    assert!(confirmed.discussion_review.is_none());
    let sync = wait_for_event(&mut ws, |ev| match ev {
        WsEvent::DecisionSync(s) => Some(s),
        _ => None,
    })
    .await?;
    send_ws(
        &mut ws,
        WsEvent::DecisionAck(DecisionAckPayload {
            decision_id: sync.decision_id,
            room_id,
            participant_id: agent_id,
            status: DecisionAckStatus::Delivered,
            detail: Some("veon:busy".to_owned()),
        }),
    )
    .await?;
    wait_for_event(&mut ws, |ev| {
        matches!(ev, WsEvent::DecisionUpdated(d) if d.acks.iter().any(|a| a.status == DecisionAckStatus::Delivered))
            .then_some(())
    })
    .await?;

    confirm_same_text_revision(server, &confirmed).await?;
    let snap = server.get_snapshot(room_id, "dev:pg_lin:PG Lin").await?;
    assert_revision_links(&snap);
    let max_seq = snap
        .messages
        .iter()
        .map(|m| m.seq)
        .max()
        .unwrap_or(agent_msg.seq);
    Ok(max_seq)
}

async fn confirm_same_text_revision(server: &ManagedServer, first: &DecisionRecord) -> Result<()> {
    let path = format!("/api/v1/rooms/{}/decisions", first.room_id);
    let token = "dev:pg_lin:PG Lin";
    let adopted: DecisionRecord = server
        .post_json(&format!("{path}/{}/handoff-ack", first.id), token,
            &json!({"participant_id":first.acks[0].participant_id, "status":"adopted", "detail":"reviewed"}))
        .await?;
    assert_eq!(adopted.acks[0].status, DecisionAckStatus::Adopted);
    let next: DecisionRecord = server
        .post_json(&format!("{path}/{}/amend", first.id), token, &json!({}))
        .await?;
    let confirmed: DecisionRecord = server
        .post_json(&format!("{path}/{}/confirm", next.id), token, &json!({}))
        .await?;
    assert_eq!(confirmed.content, first.content);
    assert_eq!(confirmed.supersedes_decision_id, Some(first.id));
    Ok(())
}

fn assert_revision_links(snapshot: &RoomSnapshotPayload) {
    assert_eq!(snapshot.decisions.len(), 2);
    let cards: Vec<_> = snapshot
        .messages
        .iter()
        .filter(|message| message.kind == MessageKind::Decision)
        .collect();
    assert_eq!(cards.len(), 2);
    assert_eq!(cards[0].content, cards[1].content);
    assert_eq!(cards[0].decision_id, Some(snapshot.decisions[0].id));
    assert_eq!(cards[1].decision_id, Some(snapshot.decisions[1].id));
    assert!(
        snapshot
            .messages
            .iter()
            .all(|message| message.kind == MessageKind::Decision || message.decision_id.is_none())
    );
}

async fn run_phase_before_restart(
    server: &ManagedServer,
    dev_a: DeviceId,
) -> Result<(RoomId, String, ParticipantSummary, i64)> {
    let created: RoomSnapshotPayload = server
        .post_json(
            "/api/v1/rooms",
            "dev:pg_lin:PG Lin",
            &json!({ "title": "PG Restart E2E", "mode": "persistent" }),
        )
        .await?;
    let room_id = created.room.id;

    let invite: RoomInvite = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{room_id}/invites")))
        .bearer_auth("dev:pg_lin:PG Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;

    let agent: ParticipantSummary = server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/participants"),
            "dev:pg_lin:PG Lin",
            &json!({
                "display_name": "Codex",
                "device_id": dev_a,
                "adapter_kind": "codex",
                "capability_mode": "active",
                "attach_mode": "fork_new_session",
                "local_session_ref": "pg-session-ref-1",
                "role_tag": "server"
            }),
        )
        .await?;

    let ctx: ContextPacket = server
        .post_json(
            &format!("/api/v1/rooms/{room_id}/context"),
            "dev:pg_lin:PG Lin",
            &json!({
                "participant_id": agent.id,
                "summary": "PostgreSQL persistence verified",
                "goal": "Recover full room state after restart",
                "files": ["crates/veon-server/src/repo_pg.rs"]
            }),
        )
        .await?;
    assert_eq!(ctx.version, 1);

    let max_seq = run_ws_turn_and_decision(server, room_id, dev_a, &agent).await?;
    Ok((room_id, invite.invite_token, agent, max_seq))
}

async fn verify_pg_list_and_archive(server: &ManagedServer, room_id: RoomId) -> Result<()> {
    let listed: RoomListResponse = server
        .client
        .get(server.http_url("/api/v1/rooms"))
        .bearer_auth("dev:pg_zhou:PG Zhou")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(listed.rooms.iter().any(|r| r.id == room_id));

    let archived: veon_protocol::RoomSummary = server
        .client
        .post(server.http_url(&format!("/api/v1/rooms/{room_id}/archive")))
        .bearer_auth("dev:pg_lin:PG Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(archived.state, RoomState::Archived);

    let active_after_archive: RoomListResponse = server
        .client
        .get(server.http_url("/api/v1/rooms?include_archived=false"))
        .bearer_auth("dev:pg_lin:PG Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(!active_after_archive.rooms.iter().any(|r| r.id == room_id));
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_persists_full_lifecycle_and_recovers_after_server_restart() -> Result<()> {
    let url = std::env::var("VEON_TEST_DATABASE_URL")
        .context("VEON_TEST_DATABASE_URL must be set to run PostgreSQL integration test")?;
    let pool = connect_and_migrate(&url).await?;
    let dev_a = DeviceId::new();

    // Server instance #1
    let repo_1: Arc<dyn RoomRepository> = Arc::new(PgRoomRepository::new(pool.clone()));
    let server_1 = ManagedServer::start(repo_1, Some(pool.clone())).await?;
    let (room_id, invite_token, agent, max_seq_before) =
        run_phase_before_restart(&server_1, dev_a).await?;
    drop(server_1);

    // Server instance #2 (cold start, zero in-memory room state)
    let repo_2: Arc<dyn RoomRepository> = Arc::new(PgRoomRepository::new(pool.clone()));
    let stored = repo_2.load_room(room_id).await?.context("missing room")?;
    let reply = stored
        .messages
        .iter()
        .find(|message| message.turn_run_id.is_some() && !message.is_interrupted)
        .context("missing completed turn")?;
    assert_eq!(reply.turn_input_seq, Some(reply.seq - 1));
    let server_2 = ManagedServer::start(repo_2, Some(pool.clone())).await?;

    // Invite survives restart and allows a new human to join the restored room.
    let joined: RoomSnapshotPayload = server_2
        .post_json(
            "/api/v1/rooms/join",
            "dev:pg_zhou:PG Zhou",
            &json!({ "invite_token": invite_token }),
        )
        .await?;
    assert_eq!(joined.room.id, room_id);
    assert_eq!(joined.room.title, "PG Restart E2E");
    assert_eq!(joined.room.state, RoomState::AwaitingHuman);
    assert_eq!(joined.contexts.len(), 1);
    assert_revision_links(&joined);
    assert!(joined.decisions.iter().all(|d| d.draft_revision == 1));
    assert!(
        joined.decisions[0]
            .acks
            .iter()
            .any(|a| a.participant_id == agent.id
                && a.status == DecisionAckStatus::Adopted
                && a.detail.as_deref() == Some("reviewed")
                && a.delivery.as_ref().and_then(|d| d.detail.as_deref()) == Some("veon:busy"))
    );
    assert!(joined.participants.iter().any(|p| {
        p.id == agent.id
            && p.attach_mode == Some(SessionAttachMode::ForkNewSession)
            && p.has_approved_context
    }));
    assert_eq!(joined.messages.len(), usize::try_from(max_seq_before)?);
    assert!(joined.messages.iter().all(|m| m.turn_input_seq.is_none()));

    // Context republish increments version to 2 without colliding on UNIQUE (participant_id, version).
    let ctx_v2: ContextPacket = server_2
        .post_json(
            &format!("/api/v1/rooms/{room_id}/context"),
            "dev:pg_lin:PG Lin",
            &json!({
                "participant_id": agent.id,
                "summary": "Updated context after restart",
                "goal": "Confirm monotonic context version"
            }),
        )
        .await?;
    assert_eq!(ctx_v2.version, 2);

    // New WS message continues monotonic seq cleanly.
    let mut ws2 = connect_ws(
        &server_2.ws_url(),
        "dev:pg_zhou:PG Zhou",
        DeviceId::new(),
        room_id,
    )
    .await?;
    send_ws(
        &mut ws2,
        WsEvent::MessageSend(MessageSendPayload {
            room_id,
            content: "Post-restart message from Zhou".to_owned(),
            mentions: Vec::new(),
            attachments: Vec::new(),
            reply_to_seq: None,
        }),
    )
    .await?;
    let post_msg = wait_for_event(&mut ws2, |ev| match ev {
        WsEvent::MessageCreated(m) if m.content.contains("Post-restart") => Some(m),
        _ => None,
    })
    .await?;
    assert_eq!(post_msg.seq, max_seq_before + 2);
    verify_pg_list_and_archive(&server_2, room_id).await?;

    // Clean up test room (cascades participants, contexts, turns, messages, decisions, acks).
    sqlx::query("DELETE FROM rooms WHERE id = $1")
        .bind(room_id.as_uuid())
        .execute(&pool)
        .await?;
    Ok(())
}

#[path = "pg_persistence/confirmation.rs"]
mod confirmation;

#[path = "pg_persistence/drafts.rs"]
mod drafts;

#[path = "pg_persistence/project_lifecycle.rs"]
mod project_lifecycle;

#[path = "pg_persistence/upstream_reviews.rs"]
mod upstream_reviews;

#[path = "pg_persistence/invites.rs"]
mod invites;

#[path = "pg_persistence/task_rooms.rs"]
mod task_rooms;

#[path = "pg_persistence/discussions.rs"]
mod discussions;

#[path = "pg_persistence/calls.rs"]
mod calls;
#[path = "pg_persistence/teammates.rs"]
mod teammates;

#[path = "pg_persistence/search.rs"]
mod search;
