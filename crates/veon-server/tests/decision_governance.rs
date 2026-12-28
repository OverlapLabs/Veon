use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use reqwest::{Client, StatusCode};
use serde_json::json;
use tokio::net::TcpListener;
use tokio::time::timeout;
use veon_protocol::{
    ContextPacket, DecisionAckStatus, DecisionRecord, DecisionStatus, DeviceId, ParticipantSummary,
    RoomId, RoomInvite, RoomSnapshotPayload, RoomSummary, UserId, VerificationStatus, WsEvent,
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

async fn setup_governed_room_with_agent(
    client: &Client,
    base: &str,
) -> Result<(RoomSnapshotPayload, UserId, ParticipantSummary)> {
    let created: RoomSnapshotPayload = client
        .post(format!("{base}/api/v1/rooms"))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({ "title": "Governance Room" }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let room_id = created.room.id;
    let invite: RoomInvite = client
        .post(format!("{base}/api/v1/rooms/{room_id}/invites"))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let joined: RoomSnapshotPayload = client
        .post(format!("{base}/api/v1/rooms/join"))
        .bearer_auth("dev:zhou:Zhou")
        .json(&json!({ "invite_token": invite.invite_token }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let zhou_id = joined
        .participants
        .iter()
        .find(|p| p.display_name == "Zhou")
        .map(|p| p.owner_user_id)
        .context("zhou missing")?;

    let updated: RoomSummary = client
        .patch(format!("{base}/api/v1/rooms/{room_id}/governance"))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({
            "governance_policy": {
                "codeowner_rules": [{
                    "path_prefix": "crates/veon-protocol/",
                    "required_reviewer_user_ids": [zhou_id]
                }],
                "emergency_override_user_ids": [zhou_id]
            }
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(updated.governance_policy.codeowner_rules.len(), 1);

    let agent: ParticipantSummary = client
        .post(format!("{base}/api/v1/rooms/{room_id}/participants"))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({
            "display_name": "Codex",
            "device_id": DeviceId::new(),
            "adapter_kind": "codex",
            "capability_mode": "active"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let _ctx: ContextPacket = client
        .post(format!("{base}/api/v1/rooms/{room_id}/context"))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({
            "participant_id": agent.id,
            "summary": "Protocol cursor contract",
            "goal": "Align pagination"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok((joined, zhou_id, agent))
}

async fn create_protocol_draft(
    client: &Client,
    base: &str,
    room_id: RoomId,
    agent: &ParticipantSummary,
) -> Result<DecisionRecord> {
    let draft = client
        .post(format!("{base}/api/v1/rooms/{room_id}/decisions/draft"))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({
            "title": "Cursor pagination contract",
            "content": "Return next_cursor on all feed endpoints.",
            "decision_kind": "api_contract",
            "referenced_files": ["crates/veon-protocol/src/ws/mod.rs"],
            "rejected_options": [{ "option": "Offset pagination", "reason": "Skips rows" }],
            "agent_actions": [{
                "participant_id": agent.id,
                "owner_user_id": agent.owner_user_id,
                "title": "Add cursor field",
                "target_modules": ["crates/veon-protocol"],
                "expected_output": "Updated TurnStartPayload",
                "boundary": "Do not modify frontend"
            }]
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(draft)
}

#[tokio::test]
async fn structured_decision_governance_handoff_and_verification() -> Result<()> {
    let (base, _state, _task) = spawn_server().await?;
    let client = Client::new();
    let (joined, zhou_id, agent) = setup_governed_room_with_agent(&client, &base).await?;
    let room_id = joined.room.id;

    let draft = create_protocol_draft(&client, &base, room_id, &agent).await?;
    assert_eq!(draft.status, DecisionStatus::Draft);
    assert!(draft.required_approver_user_ids.contains(&zhou_id));

    let confirm = format!(
        "{base}/api/v1/rooms/{room_id}/decisions/{}/confirm",
        draft.id
    );
    let zhou_forbidden = client
        .post(&confirm)
        .bearer_auth("dev:zhou:Zhou")
        .send()
        .await?;
    assert_eq!(zhou_forbidden.status(), StatusCode::FORBIDDEN);

    let missing_cosign = client
        .post(&confirm)
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?;
    assert_eq!(missing_cosign.status(), StatusCode::FORBIDDEN);

    client
        .post(format!(
            "{base}/api/v1/rooms/{room_id}/decisions/{}/approve",
            draft.id
        ))
        .bearer_auth("dev:zhou:Zhou")
        .send()
        .await?
        .error_for_status()?;
    let confirmed: DecisionRecord = client
        .post(&confirm)
        .bearer_auth("dev:lin:Lin")
        .json(&json!({"handoff_participant_ids": [agent.id, agent.id]}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(confirmed.status, DecisionStatus::Confirmed);
    assert_eq!(confirmed.acks.len(), 1);

    let adopted: DecisionRecord = client
        .post(format!(
            "{base}/api/v1/rooms/{room_id}/decisions/{}/handoff-ack",
            confirmed.id
        ))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({
            "participant_id": agent.id,
            "status": "adopted",
            "handoff_strategy": "fork_new_session"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(
        adopted
            .acks
            .iter()
            .any(|a| a.participant_id == agent.id && a.status == DecisionAckStatus::Adopted)
    );

    let snap: RoomSnapshotPayload = client
        .get(format!("{base}/api/v1/rooms/{room_id}"))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(snap.contexts[0].last_handoff_at.is_none());
    assert!(adopted.acks[0].delivery.is_none());
    verify_stale_answer(&client, &base, &adopted, snap.messages.len()).await?;

    let verified: DecisionRecord = client
        .post(format!(
            "{base}/api/v1/rooms/{room_id}/decisions/{}/verify",
            confirmed.id
        ))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({
            "evidences": [{
                "kind": "test_pass",
                "reference": "cargo test pagination",
                "summary": "All cursor pagination tests passed."
            }]
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(verified.status, DecisionStatus::Confirmed);
    assert_eq!(verified.verification_status, VerificationStatus::Verified);
    assert_eq!(verified.acks, adopted.acks);
    verify_regression(&client, &base, &verified, zhou_id).await?;
    Ok(())
}

async fn confirmed_contract(
    client: &Client,
    base: &str,
    room_id: RoomId,
    agent: &ParticipantSummary,
) -> Result<DecisionRecord> {
    let draft = create_protocol_draft(client, base, room_id, agent).await?;
    client
        .post(format!(
            "{base}/api/v1/rooms/{room_id}/decisions/{}/approve",
            draft.id
        ))
        .bearer_auth("dev:zhou:Zhou")
        .send()
        .await?
        .error_for_status()?;
    let v1: DecisionRecord = client
        .post(format!(
            "{base}/api/v1/rooms/{room_id}/decisions/{}/confirm",
            draft.id
        ))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;

    Ok(v1)
}

#[tokio::test]
async fn amend_and_emergency_override_supersede_old_decision_from_baseline() -> Result<()> {
    let (base, state, _task) = spawn_server().await?;
    let client = Client::new();
    let (joined, _zhou_id, agent) = setup_governed_room_with_agent(&client, &base).await?;
    let room_id = joined.room.id;

    let v1 = confirmed_contract(&client, &base, room_id, &agent).await?;
    assert_eq!(v1.acks.len(), 0);
    let room = state
        .rooms
        .get_room(room_id)
        .await?
        .context("room missing")?;
    let before = room.snapshot(None).await?;
    let amend_draft: DecisionRecord = client
        .post(format!(
            "{base}/api/v1/rooms/{room_id}/decisions/{}/amend",
            v1.id
        ))
        .bearer_auth("dev:zhou:Zhou")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(amend_draft.version, 2);
    assert_eq!(amend_draft.supersedes_decision_id, Some(v1.id));
    let editing = room.snapshot(None).await?;
    assert_eq!(editing.checkpoints, before.checkpoints);
    assert_eq!(editing.messages, before.messages);
    assert!(editing.decisions.contains(&v1));

    let v2: DecisionRecord = client
        .post(format!(
            "{base}/api/v1/rooms/{room_id}/decisions/{}/confirm",
            amend_draft.id
        ))
        .bearer_auth("dev:zhou:Zhou")
        .json(&json!({
            "emergency_override": true,
            "emergency_reason": "Hotfix production 500 on cursor decode"
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(v2.emergency_override);
    assert_eq!(v2.acks.len(), 0);

    let after = room.snapshot(None).await?;
    assert_eq!(after.checkpoints.len(), before.checkpoints.len() + 1);
    let obsolete = client
        .post(format!("{base}/api/v1/rooms/{room_id}/decisions/draft"))
        .bearer_auth("dev:zhou:Zhou")
        .json(&json!({"content":"obsolete change", "supersedes_decision_id":v1.id}))
        .send()
        .await?;
    assert_eq!(obsolete.status(), StatusCode::BAD_REQUEST);
    assert_eq!(room.snapshot(None).await?.decisions, after.decisions);
    let mut rx = room.subscribe();
    let lin_human = joined
        .participants
        .iter()
        .find(|p| p.display_name == "Lin")
        .context("lin missing")?;
    room.send_human_message(
        lin_human.id,
        "@Codex verify v2 baseline".to_owned(),
        vec![agent.id],
        Vec::new(),
    )
    .await?;
    let turn = timeout(Duration::from_secs(2), async {
        loop {
            let env = rx.recv().await?;
            if let WsEvent::TurnStart(p) = env.event {
                return Ok::<_, anyhow::Error>(p);
            }
        }
    })
    .await??;
    assert_eq!(turn.baseline_decisions.len(), 1);
    assert_eq!(turn.baseline_decisions[0].id, v2.id);
    Ok(())
}

async fn verify_stale_answer(
    client: &Client,
    base: &str,
    decision: &DecisionRecord,
    before: usize,
) -> Result<()> {
    let room = format!("{base}/api/v1/rooms/{}", decision.room_id);
    let endpoint = format!("{room}/decisions/{}/handoff-ack", decision.id);
    let agent = decision.acks[0].participant_id;
    let stale = client
        .post(&endpoint)
        .bearer_auth("dev:lin:Lin")
        .json(&json!({"participant_id": agent, "status": "rejected", "detail": "Stale window"}))
        .send()
        .await?;
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    let retry: DecisionRecord = client
        .post(&endpoint)
        .bearer_auth("dev:lin:Lin")
        .json(&json!({"participant_id": agent, "status": "adopted", "handoff_strategy": "fork_new_session"}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(retry.acks, decision.acks);
    let snap: RoomSnapshotPayload = client
        .get(room)
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(snap.messages.len(), before);
    Ok(())
}

async fn verify_regression(
    client: &Client,
    base: &str,
    decision: &DecisionRecord,
    reviewer: UserId,
) -> Result<()> {
    let url = format!(
        "{base}/api/v1/rooms/{}/decisions/{}",
        decision.room_id, decision.id
    );
    let stale = client
        .post(format!("{url}/handoff-ack"))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({"participant_id": decision.acks[0].participant_id, "status":"rejected"}))
        .send()
        .await?;
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    let late: DecisionRecord = client
        .post(format!("{url}/handoff-ack"))
        .bearer_auth("dev:lin:Lin")
        .json(&json!({"participant_id": decision.acks[0].participant_id, "status":"delivered", "detail":"veon:original"}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let ack = &late.acks[0];
    assert_eq!(ack.status, DecisionAckStatus::Adopted);
    assert_eq!(ack.detail, decision.acks[0].detail);
    assert_eq!(ack.updated_at, decision.acks[0].updated_at);
    let receipt = ack.delivery.as_ref().context("missing session receipt")?;
    assert_eq!(receipt.detail.as_deref(), Some("veon:original"));
    let snapshot: RoomSnapshotPayload = client
        .get(format!("{base}/api/v1/rooms/{}", decision.room_id))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(
        snapshot.contexts[0].last_handoff_at,
        Some(receipt.updated_at)
    );
    let failed: DecisionRecord = client
        .post(format!("{url}/verify"))
        .bearer_auth("dev:zhou:Zhou")
        .json(&json!({"evidences": [{
            "kind": " Human_Signoff ", "reference": format!("user:{}", decision.author_user_id),
            "summary": "Cursor repeats a row.", "verification_status": "failed"
        }]}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(failed.status, DecisionStatus::Confirmed);
    assert_eq!(failed.verification_status, VerificationStatus::Failed);
    assert_eq!(failed.acks, late.acks);
    assert_eq!(failed.evidences.len(), 2);
    assert_eq!(failed.evidences[0].reference, "cargo test pagination");
    assert_eq!(failed.evidences[1].kind, "human_signoff");
    assert_eq!(failed.evidences[1].reference, format!("Zhou ({reviewer})"));
    Ok(())
}

#[test]
fn legacy_consensus_states_normalize_to_confirmed() -> Result<()> {
    for old in ["handed_off", "verified"] {
        let status = serde_json::from_value::<DecisionStatus>(json!(old))?;
        assert_eq!(serde_json::to_value(status)?, json!("confirmed"));
    }
    Ok(())
}

#[tokio::test]
async fn cosignatures_survive_resave_but_not_changed_agent_boundaries() -> Result<()> {
    let (base, _state, _task) = spawn_server().await?;
    let client = Client::new();
    let (joined, zhou_id, agent) = setup_governed_room_with_agent(&client, &base).await?;
    let room_id = joined.room.id;
    let draft = create_protocol_draft(&client, &base, room_id, &agent).await?;
    let path = format!("{base}/api/v1/rooms/{room_id}/decisions");
    client
        .post(format!("{path}/{}/approve", draft.id))
        .bearer_auth("dev:zhou:Zhou")
        .send()
        .await?
        .error_for_status()?;
    let mut fields = json!({
        "decision_id": draft.id, "title": draft.title, "content": draft.content,
        "decision_kind": draft.decision_kind, "source_message_ids": draft.source_message_ids,
        "referenced_files": draft.referenced_files, "rejected_options": draft.rejected_options,
        "agent_actions": draft.agent_actions, "required_approver_user_ids": draft.required_approver_user_ids
    });
    let save = |fields: &serde_json::Value| {
        client
            .post(format!("{path}/draft"))
            .bearer_auth("dev:lin:Lin")
            .json(fields)
    };
    let unchanged: DecisionRecord = save(&fields)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert!(unchanged.approved_by_user_ids.contains(&zhou_id));
    assert_eq!(unchanged.draft_revision, draft.draft_revision);
    fields["expected_revision"] = json!(draft.draft_revision);
    fields["agent_actions"][0]["boundary"] = json!("May also modify frontend");
    let edited: DecisionRecord = save(&fields)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(edited.approved_by_user_ids.len(), 0);
    assert_eq!(edited.draft_revision, draft.draft_revision + 1);
    assert_eq!(edited.version, draft.version);
    fields["content"] = json!("stale edit");
    assert_eq!(save(&fields).send().await?.status(), StatusCode::CONFLICT);
    for (action, token) in [("approve", "dev:zhou:Zhou"), ("confirm", "dev:lin:Lin")] {
        let conflict = client
            .post(format!("{path}/{}/{action}", draft.id))
            .bearer_auth(token)
            .json(&json!({"expected_revision": draft.draft_revision}))
            .send()
            .await?;
        assert_eq!(conflict.status(), StatusCode::CONFLICT);
    }
    let rejected = client
        .post(format!("{path}/{}/confirm", draft.id))
        .bearer_auth("dev:lin:Lin")
        .send()
        .await?;
    assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
    let signed: DecisionRecord = client
        .post(format!("{path}/{}/approve", draft.id))
        .bearer_auth("dev:zhou:Zhou")
        .json(&json!({"expected_revision": edited.draft_revision}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(signed.content, edited.content);
    assert!(signed.approved_by_user_ids.contains(&zhou_id));
    assert_eq!(signed.draft_revision, edited.draft_revision);
    Ok(())
}

#[tokio::test]
async fn late_objections_require_review_without_revoking_unchanged_signatures() -> Result<()> {
    let (base, state, _task) = spawn_server().await?;
    let client = Client::new();
    let (joined, reviewer, agent) = setup_governed_room_with_agent(&client, &base).await?;
    let room_id = joined.room.id;
    let room = state
        .rooms
        .get_room(room_id)
        .await?
        .context("room missing")?;
    let draft = create_protocol_draft(&client, &base, room_id, &agent).await?;
    let path = format!("{base}/api/v1/rooms/{room_id}/decisions/{}", draft.id);
    let human = joined
        .participants
        .iter()
        .find(|p| p.owner_user_id == reviewer)
        .context("reviewer")?;
    let objection = room
        .send_human_message(human.id, "Check old clients".into(), vec![], vec![])
        .await?;
    let approve = |review: &serde_json::Value| {
        client
            .post(format!("{path}/approve"))
            .bearer_auth("dev:zhou:Zhou")
            .json(review)
    };
    let confirm = |review: &serde_json::Value| {
        client
            .post(format!("{path}/confirm"))
            .bearer_auth("dev:lin:Lin")
            .json(review)
    };
    let old = json!({"discussion_review":draft.discussion_review});
    assert_eq!(approve(&old).send().await?.status(), StatusCode::CONFLICT);
    let first_check = json!({"discussion_review":{"round_id":0, "through_seq":objection.seq}});
    approve(&first_check).send().await?.error_for_status()?;
    let later = room
        .send_human_message(human.id, "Include UI tests".into(), vec![], vec![])
        .await?;
    assert_eq!(
        confirm(&first_check).send().await?.status(),
        StatusCode::CONFLICT
    );
    let before = room.snapshot(None).await?;
    assert_eq!(before.checkpoints.len(), 0);
    assert!(before.decisions[0].approved_by_user_ids.contains(&reviewer));
    assert_eq!(before.decisions[0].acks.len(), 0);
    assert_eq!(before.messages.last(), Some(&later));

    let mut last = json!({"discussion_review":{"round_id":0, "through_seq":later.seq}});
    room.create_checkpoint(veon_protocol::CreateCheckpointRequest {
        assignment: None,
        kind: veon_protocol::CheckpointKind::ManualCheckpoint,
        title: "Switch scope".into(),
        summary: "Review compatibility".into(),
        discussion_review: None,
        source_message_ids: vec![],
        ai_provenance: None,
    })
    .await?;
    assert_eq!(confirm(&last).send().await?.status(), StatusCode::CONFLICT);
    last["discussion_review"]["round_id"] = json!(1);
    let confirmed: DecisionRecord = confirm(&last)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(confirmed.status, DecisionStatus::Confirmed);
    assert!(confirmed.approved_by_user_ids.contains(&reviewer));
    assert!(confirmed.discussion_review.is_none());
    assert_eq!(room.snapshot(None).await?.checkpoints.len(), 2);
    Ok(())
}

#[tokio::test]
async fn a_new_mandatory_reviewer_requires_resaving_before_cosigning_or_confirming() -> Result<()> {
    let (base, state, _task) = spawn_server().await?;
    let client = Client::new();
    let (joined, reviewer, _) = setup_governed_room_with_agent(&client, &base).await?;
    let id = joined.room.id;
    let url = format!("{base}/api/v1/rooms/{id}");
    let author = "dev:lin:Lin";
    let mut body = json!({"content":"Use cursors", "decision_kind":"api_contract",
        "referenced_files":["./apps/desktop/src/feed.ts"]});
    let save = |data: &serde_json::Value| {
        client
            .post(format!("{url}/decisions/draft"))
            .bearer_auth(author)
            .json(data)
            .send()
    };
    let initial: DecisionRecord = save(&body).await?.error_for_status()?.json().await?;
    assert_eq!(initial.required_approver_user_ids.len(), 0);
    client.patch(format!("{url}/governance")).bearer_auth(author)
        .json(&json!({"governance_policy":{
            "decision_type_rules":[{"decision_kind":"api_contract","required_approver_user_ids":[reviewer]}],
            "codeowner_rules":[{"path_prefix":"./desktop/src/","required_reviewer_user_ids":[reviewer]}]
        }}))
        .send().await?.error_for_status()?;
    let action = |name, user| {
        client
            .post(format!("{url}/decisions/{}/{name}", initial.id))
            .bearer_auth(user)
            .send()
    };
    assert_eq!(
        action("approve", "dev:zhou:Zhou").await?.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        action("confirm", author).await?.status(),
        StatusCode::CONFLICT
    );
    let room = state.rooms.get_room(id).await?.context("missing room")?;
    let untouched = room.snapshot(None).await?;
    assert_eq!(untouched.checkpoints.len(), 0);
    assert_eq!(untouched.decisions, std::slice::from_ref(&initial));
    body["decision_id"] = json!(initial.id);
    body["expected_revision"] = json!(initial.draft_revision);
    let revised: DecisionRecord = save(&body).await?.error_for_status()?.json().await?;
    assert_eq!(revised.draft_revision, initial.draft_revision + 1);
    assert_eq!(revised.required_approver_user_ids, [reviewer]);
    assert_eq!(revised.approved_by_user_ids.len(), 0);
    assert_eq!(
        action("confirm", author).await?.status(),
        StatusCode::FORBIDDEN
    );
    action("approve", "dev:zhou:Zhou")
        .await?
        .error_for_status()?;
    let confirmed: DecisionRecord = action("confirm", author)
        .await?
        .error_for_status()?
        .json()
        .await?;
    assert_eq!(confirmed.status, DecisionStatus::Confirmed);
    Ok(())
}
