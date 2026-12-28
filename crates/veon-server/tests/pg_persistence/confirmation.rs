use std::sync::Arc;

use anyhow::{Context, Result};
use serde_json::json;
use tokio::sync::broadcast::error::TryRecvError;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, ConfirmDecisionRequest, DecisionAckStatus, DecisionId,
    DecisionStatus, DiscussionReview, ParticipantId, ParticipantKind, ParticipantStatus,
    ParticipantSummary, RoomId, RoomSnapshotPayload, UserId, WsEvent,
};
use veon_server::actor::{RoomActorHandle, RoomRegistry};
use veon_server::db::connect_and_migrate;
use veon_server::error::ServerError;
use veon_server::repo::{InMemoryRoomRepository, RoomRepository};
use veon_server::repo_pg::PgRoomRepository;

use super::ManagedServer;

async fn reload(repo: &Arc<dyn RoomRepository>, id: RoomId) -> Result<RoomActorHandle> {
    RoomRegistry::with_repository(Arc::clone(repo))
        .get_room(id)
        .await?
        .context("missing room")
}

async fn scenario(repo: Arc<dyn RoomRepository>, token: &str) -> Result<RoomId> {
    let server = ManagedServer::start(Arc::clone(&repo), None).await?;
    let created: RoomSnapshotPayload = server
        .post_json("/api/v1/rooms", token, &json!({"title":"Confirmation"}))
        .await?;
    let human = &created.participants[0];
    let owner = human.owner_user_id;
    let id = created.room.id;
    let room = reload(&repo, id).await?;
    let agent = ParticipantId::new();
    room.upsert_participant(ParticipantSummary {
        id: agent,
        kind: ParticipantKind::Agent,
        adapter_kind: Some(AdapterKind::Codex),
        capability_mode: Some(AdapterCapabilityMode::Active),
        status: ParticipantStatus::Offline,
        display_name: "Codex".into(),
        ..human.clone()
    })
    .await?;
    let original = room.create_decision(owner, "Offset".into(), vec![]).await?;
    let draft = room
        .upsert_decision_draft(
            owner,
            serde_json::from_value(json!({
                "content":"Cursor","supersedes_decision_id":original.id,
                "agent_actions":[{"participant_id":agent,"owner_user_id":owner,
                                  "title":"Implement API","expected_output":"Tests"}]
            }))?,
        )
        .await?;
    let mut request = ConfirmDecisionRequest {
        expected_revision: Some(draft.draft_revision),
        handoff_participant_ids: Some(vec![agent]),
        ..Default::default()
    };
    let before = room.snapshot(None).await?;
    let mut events = room.subscribe();

    // Claim the next timeline position from a separate actor. In PostgreSQL
    // the unique violation happens at the last write in the transaction.
    let other = reload(&repo, id).await?;
    let late = other
        .send_human_message(human.id, "Late comment".into(), vec![], vec![])
        .await?;
    let durable = repo.load_room(id).await?.context("missing room")?;
    assert!(matches!(
        room.confirm_decision(owner, draft.id, request.clone())
            .await,
        Err(ServerError::Conflict(_))
    ));
    assert_eq!(room.snapshot(None).await?, before);
    assert_eq!(repo.load_room(id).await?, Some(durable));
    assert!(matches!(events.try_recv(), Err(TryRecvError::Empty)));

    request.discussion_review = Some(DiscussionReview {
        round_id: before.checkpoints.last().context("first seal")?.round_id,
        through_seq: late.seq,
    });
    let recovered = reload(&repo, id).await?;
    let rival = reload(&repo, id).await?;
    let mut rival_events = rival.subscribe();
    let events = recovered.subscribe();
    recovered
        .confirm_decision(owner, draft.id, request.clone())
        .await?;
    assert!(matches!(
        rival.confirm_decision(owner, draft.id, request).await,
        Err(ServerError::Conflict(_))
    ));
    assert!(matches!(rival_events.try_recv(), Err(TryRecvError::Empty)));
    assert_single_delivery(events, draft.id, agent);
    let saved = reload(&repo, id).await?.snapshot(None).await?;
    assert_eq!(saved.checkpoints.len(), before.checkpoints.len() + 1);
    assert_replacement(&saved, original.id, draft.id, agent);
    check_scoped_blocker(&repo, &saved).await?;
    assess_concurrently(&repo, id, draft.id).await?;
    Ok(id)
}

fn assert_single_delivery(
    mut events: tokio::sync::broadcast::Receiver<veon_protocol::WsEnvelope>,
    id: DecisionId,
    agent: ParticipantId,
) {
    let (mut invites, mut syncs) = (0, 0);
    while let Ok(event) = events.try_recv() {
        match event.event {
            WsEvent::HandoffCreated(p) if p.decision_id == id && p.participant_id == agent => {
                invites += 1;
            }
            WsEvent::DecisionSync(p) if p.decision_id == id && p.participant_id == agent => {
                syncs += 1;
            }
            _ => {}
        }
    }
    assert_eq!((invites, syncs), (1, 1));
}

fn assert_replacement(
    snap: &RoomSnapshotPayload,
    original: DecisionId,
    next: DecisionId,
    agent: ParticipantId,
) {
    assert_eq!(snap.decisions.len(), 2);
    assert_eq!(snap.decisions[0].id, original);
    assert_eq!(snap.decisions[0].status, DecisionStatus::Superseded);
    let version = &snap.decisions[1];
    assert_eq!(version.id, next);
    assert_eq!(version.status, DecisionStatus::Confirmed);
    assert_eq!(
        version.source_checkpoint_id,
        snap.checkpoints.last().map(|cp| cp.id)
    );
    assert_eq!(version.acks.len(), 1);
    assert_eq!(version.acks[0].participant_id, agent);
    assert_eq!(version.acks[0].status, DecisionAckStatus::Pending);
    assert_eq!(
        snap.messages
            .iter()
            .filter(|m| m.decision_id == Some(next))
            .count(),
        1
    );
}

#[tokio::test]
async fn confirmation_conflicts_leave_the_baseline_and_draft_intact() -> Result<()> {
    scenario(Arc::new(InMemoryRoomRepository::new()), "dev:owner:Owner").await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires VEON_TEST_DATABASE_URL pointing to PostgreSQL"]
async fn postgres_rolls_back_a_confirmation_on_a_late_message_conflict() -> Result<()> {
    let pool = connect_and_migrate(&std::env::var("VEON_TEST_DATABASE_URL")?).await?;
    let handle = format!("confirmation_{}", UserId::new());
    let id = scenario(
        Arc::new(PgRoomRepository::new(pool.clone())),
        &format!("dev:{handle}:Owner"),
    )
    .await?;
    let mut tx = pool.begin().await?;
    let removed = sqlx::query(
        "DELETE FROM evidences WHERE id IN (SELECT unnest(evidence_refs) FROM decisions WHERE room_id = $1)"
    ).bind(id.as_uuid()).execute(&mut *tx).await?;
    assert_eq!(removed.rows_affected(), 2);
    sqlx::query("DELETE FROM rooms WHERE id = $1")
        .bind(id.as_uuid())
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM users WHERE auth_provider = 'dev' AND handle = $1")
        .bind(handle)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

async fn check_scoped_blocker(
    repo: &Arc<dyn RoomRepository>,
    snapshot: &RoomSnapshotPayload,
) -> Result<()> {
    let decision = &snapshot.decisions[1];
    let scope = veon_protocol::AssignmentRef {
        decision_id: decision.id,
        assignment_id: decision.agent_actions[0]
            .id
            .clone()
            .context("generated assignment id")?,
    };
    let room = reload(repo, snapshot.room.id).await?;
    let pin = room.create_checkpoint(serde_json::from_value(json!({
        "kind":"blocked","title":"Waiting for API","summary":"Waiting for staging","assignment":scope,
        "source_message_ids":[]
    }))?).await?;
    let restored = reload(repo, snapshot.room.id).await?;
    let snapshot = restored.snapshot(None).await?;
    let current = snapshot
        .checkpoints
        .iter()
        .find(|cp| cp.id == pin.id)
        .context("missing blocker")?;
    assert_eq!(current.assignment.as_ref(), Some(&scope));
    assert!(current.resolved_at.is_none());
    let request = serde_json::from_value(json!({"evidences":[{
        "kind":"test", "summary":"staging", "reference":"integration", "verification_status":"verified",
        "assignment_id":scope.assignment_id,
    }]}))?;
    assert!(matches!(
        restored
            .verify_decision(snapshot.room.effective_dri(), decision.id, request)
            .await,
        Err(ServerError::Conflict(_))
    ));
    restored.resolve_checkpoint(pin.id).await?;
    let latest = reload(repo, snapshot.room.id).await?.snapshot(None).await?;
    assert!(latest.checkpoints.iter().any(|cp| cp.id == pin.id
        && cp.resolved_at.is_some()
        && cp.assignment.as_ref() == Some(&scope)));
    Ok(())
}

async fn assess_concurrently(
    repo: &Arc<dyn RoomRepository>,
    id: RoomId,
    decision: DecisionId,
) -> Result<()> {
    use veon_protocol::{VerificationStatus, VerifyDecisionRequest};
    let actor = reload(repo, id).await?;
    let other = reload(repo, id).await?;
    let reviewer = actor.snapshot(None).await?.room.effective_dri();
    let mut pending = other.subscribe();
    let mut ack = actor.snapshot(None).await?.decisions[1].acks[0].clone();
    ack.status = DecisionAckStatus::Adopted;
    // A receipt committed independently must not be overwritten by a stale assessment snapshot.
    repo.update_decision_ack(id, decision, &ack).await?;
    let request = |count, outcome| {
        serde_json::from_value::<VerifyDecisionRequest>(json!({
            "expected_evidence_count":count, "evidences":[{"kind":"test","reference":"integration",
            "summary":"Tested pagination", "verification_status":outcome}]
        }))
    };
    actor
        .verify_decision(reviewer, decision, request(0, "verified")?)
        .await?;
    let before = repo.load_room(id).await?.context("missing assessment")?;
    let current = &before.decisions[1];
    assert_eq!(current.acks[0].status, DecisionAckStatus::Adopted);
    assert_eq!(current.verification_status, VerificationStatus::Verified);
    assert_eq!(current.evidence_refs, [current.evidences[0].id]);

    // A resubmission can arrive in the original actor or on a separate connection.
    for writer in [&actor, &other] {
        assert!(matches!(
            writer
                .verify_decision(reviewer, decision, request(0, "failed")?)
                .await,
            Err(ServerError::Conflict(_))
        ));
    }
    assert!(matches!(pending.try_recv(), Err(TryRecvError::Empty)));
    assert_eq!(repo.load_room(id).await?, Some(before));
    actor
        .verify_decision(reviewer, decision, request(1, "failed")?)
        .await?;
    let saved = reload(repo, id).await?.snapshot(None).await?;
    let current = &saved.decisions[1];
    assert_eq!(current.acks[0].status, DecisionAckStatus::Adopted);
    assert_eq!(current.evidences.len(), 2);
    let assignment = current.agent_actions[0]
        .id
        .as_deref()
        .context("assignment id")?;
    assert!(
        current
            .evidences
            .iter()
            .all(|e| e.assignment_id.as_deref() == Some(assignment))
    );
    assert_eq!(current.verification_status, VerificationStatus::Failed);
    Ok(())
}
