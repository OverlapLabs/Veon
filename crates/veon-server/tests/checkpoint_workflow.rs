use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use reqwest::Client;
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio::time::timeout;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, Checkpoint, CheckpointKind, DeviceId, ParticipantId,
    ParticipantKind, ParticipantStatus, ParticipantSummary, RoomSnapshotPayload, SessionAttachMode,
    TurnStartPayload, WsEnvelope, WsEvent,
};
use veon_server::actor::RoomRegistry;
use veon_server::auth::DevTokenAuthProvider;
use veon_server::http::{AppState, build_router};

async fn spawn_server() -> Result<(String, Arc<AppState>, tokio::task::JoinHandle<()>)> {
    let state = Arc::new(AppState {
        auth: Arc::new(DevTokenAuthProvider),
        rooms: RoomRegistry::new(),
        db: None,
    });
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let router = build_router(Arc::clone(&state));
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok((format!("http://{addr}"), state, task))
}

async fn next_turn_start(rx: &mut broadcast::Receiver<WsEnvelope>) -> Result<TurnStartPayload> {
    timeout(Duration::from_secs(2), async {
        loop {
            let env = rx.recv().await?;
            if let WsEvent::TurnStart(payload) = env.event {
                return Ok::<_, anyhow::Error>(payload);
            }
        }
    })
    .await?
}

async fn post_checkpoint(
    client: &Client,
    base: &str,
    token: &str,
    room_id: veon_protocol::RoomId,
    kind: &str,
    title: &str,
    summary: &str,
) -> Result<Checkpoint> {
    let checkpoint = client
        .post(format!("{base}/api/v1/rooms/{room_id}/checkpoints"))
        .bearer_auth(token)
        .json(&json!({
            "kind": kind,
            "title": title,
            "summary": summary,
            "source_message_ids": []
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(checkpoint)
}

fn make_late_agent(
    room_id: veon_protocol::RoomId,
    owner_user_id: veon_protocol::UserId,
) -> ParticipantSummary {
    ParticipantSummary {
        id: ParticipantId::new(),
        room_id,
        kind: ParticipantKind::Agent,
        display_name: "LateCodex".to_owned(),
        owner_user_id,
        device_id: Some(DeviceId::new()),
        adapter_kind: Some(AdapterKind::Codex),
        capability_mode: Some(AdapterCapabilityMode::Active),
        attach_mode: Some(SessionAttachMode::ForkNewSession),
        local_session_ref: Some("codex-late-1".to_owned()),
        role_tag: Some("backend".to_owned()),
        model: None,
        reasoning_effort: None,
        status: ParticipantStatus::Live,
        has_approved_context: true,
    }
}

#[tokio::test]
async fn new_agent_joining_after_sealing_checkpoint_starts_from_round_boundary() -> Result<()> {
    let (base, state, _task) = spawn_server().await?;
    let client = Client::new();
    let token = "dev:lin:Lin";

    let created: RoomSnapshotPayload = client
        .post(format!("{base}/api/v1/rooms"))
        .bearer_auth(token)
        .json(&json!({ "title": "Cursor Boundary Room" }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let room_id = created.room.id;
    let human_id = created.participants[0].id;
    let room = state
        .rooms
        .get_room(room_id)
        .await?
        .context("room actor missing")?;

    room.send_human_message(human_id, "Old noise #1".to_owned(), Vec::new(), Vec::new())
        .await?;
    room.send_human_message(human_id, "Old noise #2".to_owned(), Vec::new(), Vec::new())
        .await?;

    let sealed = post_checkpoint(
        &client,
        &base,
        token,
        room_id,
        "manual_checkpoint",
        "Round 0 sealed",
        "Root cause isolated to retry jitter.",
    )
    .await?;
    assert!(sealed.resets_context);
    assert_eq!((sealed.round_id, sealed.boundary_seq), (1, 2));

    let blocked = post_checkpoint(
        &client,
        &base,
        token,
        room_id,
        "blocked",
        "Waiting on staging token",
        "Staging OAuth callback needs allowlist update.",
    )
    .await?;
    assert!(!blocked.resets_context);
    assert_eq!(blocked.round_id, 1);

    let late_agent = make_late_agent(room_id, created.room.created_by);
    room.upsert_participant(late_agent.clone()).await?;

    let mut rx = room.subscribe();
    room.send_human_message(
        human_id,
        "Fresh question for @LateCodex".to_owned(),
        vec![late_agent.id],
        Vec::new(),
    )
    .await?;

    let turn_start = next_turn_start(&mut rx).await?;
    assert_eq!(turn_start.discussion_messages.len(), 1);
    assert_eq!(
        turn_start.discussion_messages[0].content,
        "Fresh question for @LateCodex"
    );
    assert_eq!(turn_start.round_summary.as_ref(), Some(&sealed.summary));
    assert_eq!(turn_start.pinned_checkpoints.len(), 1);
    assert_eq!(turn_start.pinned_checkpoints[0].id, blocked.id);
    assert_eq!(
        turn_start
            .context_cursor
            .as_ref()
            .map(|c| (c.round_id, c.last_seen_seq)),
        Some((1, 2))
    );

    let resolved: Checkpoint = client
        .post(format!(
            "{base}/api/v1/rooms/{room_id}/checkpoints/{}/resolve",
            blocked.id
        ))
        .bearer_auth(token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(resolved.resolved_at.is_some());
    assert_eq!(resolved.kind, CheckpointKind::Blocked);

    room.manual_stop().await?;
    room.send_human_message(
        human_id,
        "Follow-up for @LateCodex".to_owned(),
        vec![late_agent.id],
        Vec::new(),
    )
    .await?;
    let second_turn = next_turn_start(&mut rx).await?;
    assert_eq!(second_turn.round_summary.as_ref(), Some(&sealed.summary));
    assert_eq!(second_turn.pinned_checkpoints.len(), 0);
    Ok(())
}

#[tokio::test]
async fn dormant_agent_stays_excluded_across_disconnect_and_reconnect() -> Result<()> {
    let (base, state, _task) = spawn_server().await?;
    let client = Client::new();
    let token = "dev:lin:Lin";
    let dev = DeviceId::new();

    let created: RoomSnapshotPayload = client
        .post(format!("{base}/api/v1/rooms"))
        .bearer_auth(token)
        .json(&json!({ "title": "Dormancy Room" }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let room_id = created.room.id;

    let agent: ParticipantSummary = client
        .post(format!("{base}/api/v1/rooms/{room_id}/participants"))
        .bearer_auth(token)
        .json(&json!({
            "display_name": "Claude",
            "device_id": dev,
            "adapter_kind": "claude_code",
            "capability_mode": "active"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;

    let dormant: ParticipantSummary = client
        .post(format!("{base}/api/v1/rooms/{room_id}/participants"))
        .bearer_auth(token)
        .json(&json!({
            "participant_id": agent.id,
            "status": "dormant"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(dormant.status, ParticipantStatus::Dormant);

    let room = state
        .rooms
        .get_room(room_id)
        .await?
        .context("room actor missing")?;
    room.device_disconnected(dev).await;
    room.device_connected(created.room.created_by, dev).await;

    let snap = room.snapshot(None).await?;
    let after = snap
        .participants
        .iter()
        .find(|p| p.id == agent.id)
        .context("agent missing")?;
    assert_eq!(after.status, ParticipantStatus::Dormant);
    assert!(room.start_alignment().await.is_err());
    Ok(())
}

#[tokio::test]
async fn reviewed_summary_keeps_the_round_open_without_triggering_mentions() -> Result<()> {
    let (base, state, _task) = spawn_server().await?;
    let client = Client::new();
    let token = "dev:lin:Lin";
    let created: RoomSnapshotPayload = client
        .post(format!("{base}/api/v1/rooms"))
        .bearer_auth(token)
        .json(&json!({ "title": "Ideas" }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let room = state
        .rooms
        .get_room(created.room.id)
        .await?
        .context("room actor missing")?;
    let sender = created.participants[0].id;
    let m = room
        .send_human_message(sender, "Maybe a map?".into(), vec![], vec![])
        .await?;
    room.upsert_participant(make_late_agent(created.room.id, created.room.created_by))
        .await?;
    let url = format!("{base}/api/v1/rooms/{}/summaries", created.room.id);
    let body = json!({"summary": "@LateCodex map or list?", "source_message_ids": [m.id, m.id]});
    let outsider = client
        .post(&url)
        .bearer_auth("dev:other:Other")
        .json(&body)
        .send()
        .await?;
    assert_eq!(outsider.status(), reqwest::StatusCode::FORBIDDEN);
    let foreign = client
        .post(&url)
        .bearer_auth(token)
        .json(&json!({"summary":"unknown", "source_message_ids":[veon_protocol::MessageId::new()]}))
        .send()
        .await?;
    assert_eq!(foreign.status(), reqwest::StatusCode::BAD_REQUEST);
    let mut events = room.subscribe();
    let result: veon_protocol::RoomMessage = client
        .post(&url)
        .bearer_auth(token)
        .json(&body)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(result.sender_participant_id, Some(sender));
    assert_eq!(result.kind, veon_protocol::MessageKind::Chat);
    assert!(result.content.ends_with("来源消息 · #1"));
    assert_eq!(result.mentions, Vec::<ParticipantId>::new());
    assert!(
        matches!(events.try_recv()?.event, WsEvent::MessageCreated(message) if message.id == result.id)
    );
    assert!(events.is_empty());
    let after = room.snapshot(None).await?;
    assert!(after.decisions.is_empty() && after.checkpoints.is_empty());
    assert!(after.active_turns.is_empty() && after.queued_turns.is_empty());
    assert_eq!(after.messages.len(), 2);
    room.archive_room().await?;
    assert!(
        !client
            .post(&url)
            .bearer_auth(token)
            .json(&body)
            .send()
            .await?
            .status()
            .is_success()
    );
    Ok(())
}

#[tokio::test]
async fn followups_during_an_answer_survive_the_reply_and_restart() -> Result<()> {
    let (base, state, _task) = spawn_server().await?;
    let created: RoomSnapshotPayload = Client::new()
        .post(format!("{base}/api/v1/rooms"))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({ "title": "Mid-turn follow-ups" }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let room_id = created.room.id;
    let human = &created.participants[0];
    let agent = make_late_agent(room_id, human.owner_user_id);
    let room = state
        .rooms
        .get_room(room_id)
        .await?
        .context("missing room")?;
    room.upsert_participant(agent.clone()).await?;
    let mut events = room.subscribe();
    let initial = room
        .send_human_message(human.id, "first".into(), vec![agent.id], vec![])
        .await?;
    let first = next_turn_start(&mut events).await?;
    let mut followups = Vec::new();
    for text in ["keep old clients working", "include tests"] {
        followups.push(
            room.send_human_message(human.id, text.into(), vec![agent.id], vec![])
                .await?,
        );
    }
    let answer = |t: &TurnStartPayload| veon_protocol::TurnDonePayload {
        turn_run_id: t.turn_run_id,
        room_id,
        participant_id: agent.id,
        content: "my reply".to_owned(),
        referenced_files: vec![],
        mentions: vec![],
    };
    let reply = room.complete_turn(answer(&first)).await?;
    assert_eq!(reply.reply_to_seq, Some(initial.seq));
    assert_eq!(reply.turn_input_seq, Some(initial.seq));
    assert!(
        serde_json::to_value(&reply)?
            .get("turn_input_seq")
            .is_none()
    );
    let second = next_turn_start(&mut events).await?;
    assert_eq!(second.trigger_seq, Some(followups[1].seq));
    assert_eq!(second.discussion_messages, followups);
    // The second turn had the floor, but did not complete. Its inputs must still be available.
    room.manual_stop().await?;
    let restored_registry = RoomRegistry::with_repository(Arc::clone(state.rooms.repository()));
    let restored = restored_registry
        .get_room(room_id)
        .await?
        .context("restore")?;
    let mut events = restored.subscribe();
    restored.continue_alignment(Some(1)).await?;
    let resumed = next_turn_start(&mut events).await?;
    assert_eq!(resumed.discussion_messages, followups);
    restored.complete_turn(answer(&resumed)).await?;
    let next = restored
        .send_human_message(human.id, "next".into(), vec![agent.id], vec![])
        .await?;
    assert_eq!(
        next_turn_start(&mut events).await?.discussion_messages,
        vec![next]
    );
    Ok(())
}

#[tokio::test]
async fn only_open_blockers_survive_seals_and_restart_until_explicitly_resolved() -> Result<()> {
    let (base, state, _task) = spawn_server().await?;
    let token = "dev:lin:Lin";
    let client = Client::new();
    let created: RoomSnapshotPayload = client
        .post(format!("{base}/api/v1/rooms"))
        .bearer_auth(token)
        .json(&json!({"title":"Across rounds"}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let id = created.room.id;
    let post = |kind, title| post_checkpoint(&client, &base, token, id, kind, title, "summary");
    let blocked = post("blocked", "Open dispute").await?;
    let _ = post("artifact", "Expired example").await?;
    let _ = post("manual_checkpoint", "Round one").await?;
    let seal = post("scope_change", "Round two").await?;
    let artifact = post("artifact", "New example").await?;
    let restore = || RoomRegistry::with_repository(Arc::clone(state.rooms.repository()));
    let room = restore().get_room(id).await?.context("room missing")?;
    assert!(room.resolve_checkpoint(seal.id).await.is_err());
    let human = &created.participants[0];
    let agent = make_late_agent(id, human.owner_user_id);
    room.upsert_participant(agent.clone()).await?;
    let mut events = room.subscribe();
    room.send_human_message(human.id, "Read baseline".into(), vec![agent.id], vec![])
        .await?;
    let turn = next_turn_start(&mut events).await?;
    assert_eq!(turn.pinned_checkpoints, [blocked.clone(), artifact.clone()]);
    assert_eq!(turn.round_summary, Some(seal.summary));
    room.manual_stop().await?;
    let resolved = room.resolve_checkpoint(blocked.id).await?;
    assert!(resolved.resolved_at.is_some());
    assert_eq!(room.resolve_checkpoint(blocked.id).await?, resolved);

    let reopened = restore()
        .get_room(id)
        .await?
        .context("missing after resolution")?;
    let mut events = reopened.subscribe();
    reopened
        .send_human_message(human.id, "Anything else?".into(), vec![agent.id], vec![])
        .await?;
    let turn = next_turn_start(&mut events).await?;
    assert_eq!(turn.pinned_checkpoints, [artifact]);
    Ok(())
}

#[tokio::test]
async fn manual_seals_only_end_the_reviewed_round_and_cannot_issue_a_decision() -> Result<()> {
    use reqwest::StatusCode;

    let (base, state, _task) = spawn_server().await?;
    let client = Client::new();
    let token = "dev:lin:Lin";
    let created: RoomSnapshotPayload = client
        .post(format!("{base}/api/v1/rooms"))
        .bearer_auth(token)
        .json(&json!({"title":"Review before sealing"}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let id = created.room.id;
    let room = state.rooms.get_room(id).await?.context("missing room")?;
    let url = format!("{base}/api/v1/rooms/{id}/checkpoints");
    let post =
        |payload: &serde_json::Value| client.post(&url).bearer_auth(token).json(payload).send();
    let human = &created.participants[0];
    let first = room
        .send_human_message(human.id, "Use cursors".into(), vec![], vec![])
        .await?;
    let mut seal = json!({"kind":"manual_checkpoint","title":"Cursor","summary":"Next step",
        "source_message_ids":[first.id],"discussion_review":{"round_id":0,"through_seq":first.seq}});
    let late = room
        .send_human_message(human.id, "Keep old clients".into(), vec![], vec![])
        .await?;
    let mut events = room.subscribe();
    for kind in ["manual_checkpoint", "handoff", "scope_change"] {
        seal["kind"] = json!(kind);
        assert_eq!(post(&seal).await?.status(), StatusCode::CONFLICT);
    }
    seal["discussion_review"]["through_seq"] = json!(late.seq);
    seal["kind"] = json!("decision");
    assert_eq!(post(&seal).await?.status(), StatusCode::BAD_REQUEST);
    seal["kind"] = json!("manual_checkpoint");
    let mut foreign = seal.clone();
    foreign["source_message_ids"] = json!([veon_protocol::MessageId::new()]);
    assert_eq!(post(&foreign).await?.status(), StatusCode::BAD_REQUEST);
    seal["ai_provenance"] = json!({"synthesizer":"local_runner","source_message_ids":[late.id],
        "confidence":0.74,"diff_summary":"excerpt"});
    assert_eq!(post(&seal).await?.status(), StatusCode::BAD_REQUEST);
    seal["ai_provenance"]["source_message_ids"] = json!([first.id]);
    assert!(events.try_recv().is_err());
    assert_eq!(room.snapshot(None).await?.checkpoints.len(), 0);

    let saved: Checkpoint = post(&seal).await?.error_for_status()?.json().await?;
    assert_eq!(saved.boundary_seq, late.seq);
    assert_eq!(saved.round_id, 1);
    assert_eq!(saved.source_message_ids, [first.id]);
    assert_eq!(post(&seal).await?.status(), StatusCode::CONFLICT);
    seal["kind"] = json!("artifact");
    assert_eq!(post(&seal).await?.status(), StatusCode::CONFLICT);
    assert_eq!(room.snapshot(None).await?.checkpoints, [saved]);
    Ok(())
}

#[tokio::test]
async fn a_live_answer_allows_pinning_but_never_sealing_even_for_older_clients() -> Result<()> {
    let (base, state, _task) = spawn_server().await?;
    let client = Client::new();
    let token = "dev:lin:Lin";
    let created: RoomSnapshotPayload = client
        .post(format!("{base}/api/v1/rooms"))
        .bearer_auth(token)
        .json(&json!({"title":"Busy room"}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let id = created.room.id;
    let room = state.rooms.get_room(id).await?.context("missing room")?;
    let agent = make_late_agent(id, created.room.created_by);
    room.upsert_participant(agent.clone()).await?;
    let mut events = room.subscribe();
    room.send_human_message(
        created.participants[0].id,
        "Review".into(),
        vec![agent.id],
        vec![],
    )
    .await?;
    let _started = next_turn_start(&mut events).await?;
    let url = format!("{base}/api/v1/rooms/{id}/checkpoints");
    let mut payload = json!({"kind":"scope_change","title":"Plan","summary":"Scope"});
    let post =
        |payload: &serde_json::Value| client.post(&url).bearer_auth(token).json(payload).send();
    assert_eq!(
        post(&payload).await?.status(),
        reqwest::StatusCode::CONFLICT
    );
    payload["kind"] = json!("blocked");
    payload["discussion_review"] = json!({"round_id":0,"through_seq":0});
    let pin: Checkpoint = post(&payload).await?.error_for_status()?.json().await?;
    assert!(!pin.resets_context);
    let after = room.snapshot(None).await?;
    assert_eq!(after.checkpoints, [pin]);
    assert_eq!(after.active_turns.len(), 1);
    Ok(())
}
