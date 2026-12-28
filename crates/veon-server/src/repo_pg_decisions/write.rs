use sqlx::types::Json;
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;
use veon_protocol::{CheckpointId, DecisionId, DecisionRecord, EvidenceRecord, UserId};

use crate::error::ServerError;
use crate::repo::{Assessment, DecisionConfirmation, DraftWrite};
use crate::repo_pg_codec::{decision_kind_str, decision_status_str, verification_status_str};
use crate::repo_pg_write;

pub(crate) async fn confirm_decision(
    pool: &PgPool,
    change: DecisionConfirmation<'_>,
) -> Result<(), ServerError> {
    change.validate()?;
    let mut tx = pool.begin().await?;
    let next = change.decision;
    let draft = sqlx::query(
        "SELECT id FROM decisions WHERE id=$1 AND room_id=$2 AND status='draft'
            AND draft_revision=$3 AND approved_by_user_ids <@ $4 FOR UPDATE",
    )
    .bind(next.id.as_uuid())
    .bind(next.room_id.as_uuid())
    .bind(i64::from(next.draft_revision))
    .bind(
        next.approved_by_user_ids
            .iter()
            .map(|id| id.as_uuid())
            .collect::<Vec<_>>(),
    )
    .fetch_optional(&mut *tx)
    .await?;
    if draft.is_none() {
        return Err(DecisionConfirmation::conflict());
    }
    if let Some(old_id) = next.supersedes_decision_id {
        let retired = sqlx::query(
            "UPDATE decisions SET status='superseded'
             WHERE id=$1 AND room_id=$2 AND status='confirmed'",
        )
        .bind(old_id.as_uuid())
        .bind(next.room_id.as_uuid())
        .execute(&mut *tx)
        .await?;
        if retired.rows_affected() != 1 {
            return Err(DecisionConfirmation::conflict());
        }
    }
    repo_pg_write::save_checkpoint(&mut *tx, change.checkpoint).await?;
    upsert_decision_row(&mut tx, next, true).await?;
    for ack in &next.acks {
        repo_pg_write::update_decision_ack(&mut *tx, next.id, ack).await?;
    }
    // A concurrent room writer may have claimed the reviewed sequence. Propagate
    // that conflict without committing a seal, a replacement or any invitation.
    repo_pg_write::append_message(&mut tx, change.message)
        .await
        .map_err(|error| match error {
            ServerError::Database(sqlx::Error::Database(ref db)) if db.is_unique_violation() => {
                DecisionConfirmation::conflict()
            }
            other => other,
        })?;
    tx.commit().await?;
    Ok(())
}

pub(crate) async fn save_draft(pool: &PgPool, change: DraftWrite<'_>) -> Result<(), ServerError> {
    let mut tx = pool.begin().await?;
    if let Some(prior) = change.previous {
        let reviewers: Vec<_> = prior
            .approved_by_user_ids
            .iter()
            .map(|id| id.as_uuid())
            .collect();
        let locked = sqlx::query(
            "SELECT id FROM decisions WHERE id=$1 AND room_id=$2 AND status='draft'
             AND draft_revision=$3 AND approved_by_user_ids=$4
             AND discussion_review IS NOT DISTINCT FROM $5 FOR UPDATE",
        )
        .bind(change.draft.id.as_uuid())
        .bind(change.draft.room_id.as_uuid())
        .bind(i64::from(prior.draft_revision))
        .bind(reviewers)
        .bind(prior.discussion_review.as_ref().map(Json))
        .fetch_optional(&mut *tx)
        .await?;
        if locked.is_none() {
            return Err(DraftWrite::conflict());
        }
    }
    upsert_decision_row(&mut tx, change.draft, change.previous.is_some()).await?;
    tx.commit().await?;
    Ok(())
}

async fn upsert_decision_row(
    tx: &mut Transaction<'_, Postgres>,
    d: &DecisionRecord,
    replace: bool,
) -> Result<(), ServerError> {
    let source_ids: Vec<Uuid> = d.source_message_ids.iter().map(|x| x.as_uuid()).collect();
    let ev_ids: Vec<Uuid> = d.evidence_refs.iter().map(|x| x.as_uuid()).collect();
    let req_ids: Vec<Uuid> = d
        .required_approver_user_ids
        .iter()
        .map(|x| x.as_uuid())
        .collect();
    let app_ids: Vec<Uuid> = d.approved_by_user_ids.iter().map(|x| x.as_uuid()).collect();
    let updated = sqlx::query(
        "INSERT INTO decisions (
             id, room_id, author_user_id, title, content, decision_kind, source_message_ids,
             selected_proposals, discussion_summary, agent_conclusions, referenced_files, version,
             status, rejected_options, agent_actions, source_checkpoint_id, evidence_refs,
             evidences, ai_provenance, supersedes_decision_id, required_approver_user_ids,
             approved_by_user_ids, confirmed_by_user_id, confirmed_at, emergency_override,
             emergency_reason, verification_status, created_at, draft_revision, discussion_review
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
         ON CONFLICT (id) DO UPDATE SET
             title = EXCLUDED.title, content = EXCLUDED.content,
             decision_kind = EXCLUDED.decision_kind, source_message_ids = EXCLUDED.source_message_ids,
             selected_proposals = EXCLUDED.selected_proposals, discussion_summary = EXCLUDED.discussion_summary,
             agent_conclusions = EXCLUDED.agent_conclusions, referenced_files = EXCLUDED.referenced_files,
             version = EXCLUDED.version, status = EXCLUDED.status,
             rejected_options = EXCLUDED.rejected_options, agent_actions = EXCLUDED.agent_actions,
             source_checkpoint_id = EXCLUDED.source_checkpoint_id, evidence_refs = EXCLUDED.evidence_refs,
             evidences = EXCLUDED.evidences, ai_provenance = EXCLUDED.ai_provenance,
             supersedes_decision_id = EXCLUDED.supersedes_decision_id,
             required_approver_user_ids = EXCLUDED.required_approver_user_ids,
             approved_by_user_ids = EXCLUDED.approved_by_user_ids,
             confirmed_by_user_id = EXCLUDED.confirmed_by_user_id, confirmed_at = EXCLUDED.confirmed_at,
             emergency_override = EXCLUDED.emergency_override, emergency_reason = EXCLUDED.emergency_reason,
             verification_status = EXCLUDED.verification_status, draft_revision = EXCLUDED.draft_revision,
             discussion_review = EXCLUDED.discussion_review
         WHERE $31 AND decisions.room_id=EXCLUDED.room_id
           AND decisions.author_user_id=EXCLUDED.author_user_id AND decisions.status='draft'",
    )
    .bind(d.id.as_uuid())
    .bind(d.room_id.as_uuid())
    .bind(d.author_user_id.as_uuid())
    .bind(&d.title)
    .bind(&d.content)
    .bind(decision_kind_str(d.decision_kind))
    .bind(source_ids)
    .bind(Json(&d.selected_proposals))
    .bind(&d.discussion_summary)
    .bind(Json(&d.agent_conclusions))
    .bind(Json(&d.referenced_files))
    .bind(i32::try_from(d.version.max(1)).unwrap_or(i32::MAX))
    .bind(decision_status_str(d.status))
    .bind(Json(&d.rejected_options))
    .bind(Json(&d.agent_actions))
    .bind(d.source_checkpoint_id.map(CheckpointId::as_uuid))
    .bind(ev_ids)
    .bind(Json(&d.evidences))
    .bind(d.ai_provenance.as_ref().map(Json))
    .bind(d.supersedes_decision_id.map(DecisionId::as_uuid))
    .bind(req_ids)
    .bind(app_ids)
    .bind(d.confirmed_by_user_id.map(UserId::as_uuid))
    .bind(d.confirmed_at)
    .bind(d.emergency_override)
    .bind(&d.emergency_reason)
    .bind(verification_status_str(d.verification_status))
    .bind(d.created_at)
    .bind(i64::from(d.draft_revision))
    .bind(d.discussion_review.as_ref().map(Json))
    .bind(replace)
    .execute(&mut **tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(DraftWrite::conflict());
    }
    Ok(())
}

pub(crate) async fn assess_decision(
    pool: &PgPool,
    change: Assessment<'_>,
) -> Result<(), ServerError> {
    let previous = change.previous;
    let mut tx = pool.begin().await?;
    let refs: Vec<_> = previous
        .evidence_refs
        .iter()
        .map(|id| id.as_uuid())
        .collect();
    let new: Vec<_> = change.evidence.iter().map(|ev| ev.id.as_uuid()).collect();
    let result = sqlx::query(
        "UPDATE decisions
            SET evidence_refs = evidence_refs || $3::uuid[], evidences = evidences || $4::jsonb,
                verification_status = $5
          WHERE room_id = $1 AND id = $2 AND status = 'confirmed' AND evidence_refs = $6",
    )
    .bind(previous.room_id.as_uuid())
    .bind(previous.id.as_uuid())
    .bind(new)
    .bind(Json(change.evidence))
    .bind(verification_status_str(change.status))
    .bind(refs)
    .execute(&mut *tx)
    .await?;
    if result.rows_affected() != 1 {
        return Err(Assessment::conflict());
    }
    for evidence in change.evidence {
        save_evidence(&mut *tx, evidence).await?;
    }
    tx.commit().await?;
    Ok(())
}

pub(crate) async fn save_evidence(
    pool: impl sqlx::PgExecutor<'_>,
    evidence: &EvidenceRecord,
) -> Result<(), ServerError> {
    sqlx::query(
        "INSERT INTO evidences (id, kind, reference, summary, verification_status, created_at, assignment_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET
             kind = EXCLUDED.kind, reference = EXCLUDED.reference,
             summary = EXCLUDED.summary, verification_status = EXCLUDED.verification_status",
    )
    .bind(evidence.id.as_uuid())
    .bind(&evidence.kind)
    .bind(&evidence.reference)
    .bind(&evidence.summary)
    .bind(verification_status_str(evidence.verification_status))
    .bind(evidence.created_at)
    .bind(&evidence.assignment_id)
    .execute(pool)
    .await?;
    Ok(())
}
