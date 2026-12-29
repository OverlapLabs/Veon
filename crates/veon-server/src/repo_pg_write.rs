use chrono::Duration;
use sqlx::PgPool;
use sqlx::types::Json;
use uuid::Uuid;
use veon_protocol::{
    Checkpoint, ContextPacket, DecisionAck, DecisionId, DeviceId, ParticipantId,
    ParticipantSummary, RoomMessage, TurnRun, TurnRunId,
};

use crate::error::ServerError;
use crate::repo_pg_codec::{
    abort_reason_str, adapter_kind_str, attach_mode_str, capability_mode_str, checkpoint_kind_str,
    decision_ack_status_str, message_kind_str, participant_kind_str, participant_status_str,
    turn_status_str,
};

const DEFAULT_TURN_LEASE_SECONDS: i64 = 120;

pub(crate) async fn upsert_participant(
    pool: &PgPool,
    participant: &ParticipantSummary,
) -> Result<(), ServerError> {
    ensure_device(pool, participant).await?;
    save_participant(pool, participant).await
}

pub(crate) async fn ensure_device<'a>(
    pool: impl sqlx::PgExecutor<'a>,
    participant: &ParticipantSummary,
) -> Result<(), ServerError> {
    if let Some(device_id) = participant.device_id {
        sqlx::query(
            "INSERT INTO devices (id, user_id, hostname, os, capabilities, last_seen_at)
             VALUES ($1, $2, 'pending-device', 'unknown', ARRAY['bridge']::TEXT[], NOW())
             ON CONFLICT (id) DO NOTHING",
        )
        .bind(device_id.as_uuid())
        .bind(participant.owner_user_id.as_uuid())
        .execute(pool)
        .await?;
    }
    Ok(())
}

pub(crate) async fn save_participant<'a>(
    conn: impl sqlx::PgExecutor<'a>,
    participant: &ParticipantSummary,
) -> Result<(), ServerError> {
    sqlx::query(
        "WITH saved AS (
         INSERT INTO room_participants (
             id, room_id, kind, display_name, owner_user_id, device_id,
             adapter_kind, capability_mode, attach_mode, local_session_ref,
             role_tag, model, reasoning_effort, status, has_approved_context, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())
         ON CONFLICT (id) DO UPDATE SET
             display_name = EXCLUDED.display_name,
             device_id = EXCLUDED.device_id,
             adapter_kind = EXCLUDED.adapter_kind,
             capability_mode = EXCLUDED.capability_mode,
             attach_mode = EXCLUDED.attach_mode,
             local_session_ref = EXCLUDED.local_session_ref,
             role_tag = EXCLUDED.role_tag,
             model = EXCLUDED.model,
             reasoning_effort = EXCLUDED.reasoning_effort,
             status = EXCLUDED.status,
             has_approved_context = EXCLUDED.has_approved_context,
             updated_at = NOW()
         RETURNING id, room_id, status
         )
         UPDATE rooms r SET governance_policy = r.governance_policy - 'decision_agent_id'
         FROM saved s
         WHERE s.status = 'detached' AND r.id = s.room_id
           AND r.governance_policy ->> 'decision_agent_id' = s.id::text",
    )
    .bind(participant.id.as_uuid())
    .bind(participant.room_id.as_uuid())
    .bind(participant_kind_str(participant.kind))
    .bind(&participant.display_name)
    .bind(participant.owner_user_id.as_uuid())
    .bind(participant.device_id.map(DeviceId::as_uuid))
    .bind(participant.adapter_kind.map(adapter_kind_str))
    .bind(participant.capability_mode.map(capability_mode_str))
    .bind(participant.attach_mode.map(attach_mode_str))
    .bind(&participant.local_session_ref)
    .bind(&participant.role_tag)
    .bind(&participant.model)
    .bind(&participant.reasoning_effort)
    .bind(participant_status_str(participant.status))
    .bind(participant.has_approved_context)
    .execute(conn)
    .await?;
    Ok(())
}

pub(crate) async fn save_context_packet<'a>(
    pool: impl sqlx::PgExecutor<'a>,
    packet: &ContextPacket,
) -> Result<(), ServerError> {
    let version = i32::try_from(packet.version).unwrap_or(i32::MAX);
    sqlx::query(
        "INSERT INTO context_packets (
             id, room_id, participant_id, version, summary, goal,
             findings, contracts, rejected_options, open_questions, assumptions,
             files, tool_name, branch_name, repo_identifier, head_commit, dirty_files,
             local_session_ref, source_session_updated_at,
             last_handoff_at, test_status, build_status, captured_at, approved_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                 $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)
         ON CONFLICT (participant_id, version) DO UPDATE SET
             summary = EXCLUDED.summary,
             goal = EXCLUDED.goal,
             findings = EXCLUDED.findings,
             contracts = EXCLUDED.contracts,
             rejected_options = EXCLUDED.rejected_options,
             open_questions = EXCLUDED.open_questions,
             assumptions = EXCLUDED.assumptions,
             files = EXCLUDED.files,
             tool_name = EXCLUDED.tool_name,
             branch_name = EXCLUDED.branch_name,
             repo_identifier = EXCLUDED.repo_identifier,
             head_commit = EXCLUDED.head_commit,
             dirty_files = EXCLUDED.dirty_files,
             local_session_ref = EXCLUDED.local_session_ref,
             source_session_updated_at = EXCLUDED.source_session_updated_at,
             last_handoff_at = EXCLUDED.last_handoff_at,
             test_status = EXCLUDED.test_status,
             build_status = EXCLUDED.build_status,
             captured_at = EXCLUDED.captured_at,
             approved_at = EXCLUDED.approved_at",
    )
    .bind(packet.id.as_uuid())
    .bind(packet.room_id.as_uuid())
    .bind(packet.participant_id.as_uuid())
    .bind(version)
    .bind(&packet.summary)
    .bind(&packet.goal)
    .bind(Json(&packet.findings))
    .bind(Json(&packet.contracts))
    .bind(Json(&packet.rejected_options))
    .bind(Json(&packet.open_questions))
    .bind(Json(&packet.assumptions))
    .bind(Json(&packet.files))
    .bind(&packet.tool_name)
    .bind(&packet.branch_name)
    .bind(&packet.repo_identifier)
    .bind(&packet.head_commit)
    .bind(Json(&packet.dirty_files))
    .bind(&packet.local_session_ref)
    .bind(packet.source_session_updated_at)
    .bind(packet.last_handoff_at)
    .bind(&packet.test_status)
    .bind(&packet.build_status)
    .bind(packet.captured_at)
    .bind(packet.approved_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn save_turn_run(pool: &PgPool, turn: &TurnRun) -> Result<(), ServerError> {
    let lease_expires_at = turn.started_at + Duration::seconds(DEFAULT_TURN_LEASE_SECONDS);
    sqlx::query(
        "INSERT INTO turn_runs (
             id, room_id, participant_id, device_id, round_index, round_limit,
             status, abort_reason, lease_expires_at, started_at, ended_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             abort_reason = EXCLUDED.abort_reason,
             ended_at = EXCLUDED.ended_at",
    )
    .bind(turn.id.as_uuid())
    .bind(turn.room_id.as_uuid())
    .bind(turn.participant_id.as_uuid())
    .bind(turn.device_id.as_uuid())
    .bind(i16::from(turn.round_index.max(1)))
    .bind(i16::from(turn.round_limit.max(1)))
    .bind(turn_status_str(turn.status))
    .bind(turn.abort_reason.map(abort_reason_str))
    .bind(lease_expires_at)
    .bind(turn.started_at)
    .bind(turn.ended_at)
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn save_checkpoint(
    pool: impl sqlx::PgExecutor<'_>,
    checkpoint: &Checkpoint,
) -> Result<(), ServerError> {
    let round_id = i32::try_from(checkpoint.round_id).unwrap_or(i32::MAX);
    sqlx::query(
        "INSERT INTO checkpoints (
             id, room_id, round_id, kind, title, summary, source_message_ids,
             boundary_seq, resets_context, ai_provenance, resolved_at, created_at, upstream_review_for, assignment
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO UPDATE SET
             title = EXCLUDED.title,
             summary = EXCLUDED.summary,
             boundary_seq = EXCLUDED.boundary_seq,
             resolved_at = EXCLUDED.resolved_at,
             upstream_review_for = EXCLUDED.upstream_review_for",
    )
    .bind(checkpoint.id.as_uuid())
    .bind(checkpoint.room_id.as_uuid())
    .bind(round_id)
    .bind(checkpoint_kind_str(checkpoint.kind))
    .bind(&checkpoint.title)
    .bind(&checkpoint.summary)
    .bind(
        checkpoint
            .source_message_ids
            .iter()
            .map(|id| id.as_uuid())
            .collect::<Vec<_>>(),
    )
    .bind(checkpoint.boundary_seq)
    .bind(checkpoint.resets_context)
    .bind(checkpoint.ai_provenance.as_ref().map(Json))
    .bind(checkpoint.resolved_at)
    .bind(checkpoint.created_at)
    .bind(checkpoint.upstream_review_for.map(DecisionId::as_uuid))
    .bind(checkpoint.assignment.as_ref().map(Json))
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn append_message(
    connection: &mut sqlx::PgConnection,
    message: &RoomMessage,
) -> Result<(), ServerError> {
    let mentions: Vec<Uuid> = message
        .mentions
        .iter()
        .copied()
        .map(ParticipantId::as_uuid)
        .collect();
    sqlx::query(
        "INSERT INTO messages (
             id, room_id, seq, sender_participant_id, kind, content,
             attachments, referenced_files, mentions, turn_run_id,
             reply_to_seq, decision_id, is_interrupted, abort_reason, created_at, turn_input_seq,
             turn_context
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)",
    )
    .bind(message.id.as_uuid())
    .bind(message.room_id.as_uuid())
    .bind(message.seq)
    .bind(message.sender_participant_id.map(ParticipantId::as_uuid))
    .bind(message_kind_str(message.kind))
    .bind(&message.content)
    .bind(Json(&message.attachments))
    .bind(Json(&message.referenced_files))
    .bind(&mentions)
    .bind(message.turn_run_id.map(TurnRunId::as_uuid))
    .bind(message.reply_to_seq)
    .bind(message.decision_id.map(DecisionId::as_uuid))
    .bind(message.is_interrupted)
    .bind(message.abort_reason.map(abort_reason_str))
    .bind(message.created_at)
    .bind(message.turn_input_seq)
    .bind(message.turn_context.as_ref().map(Json))
    .execute(&mut *connection)
    .await?;

    sqlx::query("UPDATE rooms SET updated_at = $2 WHERE id = $1")
        .bind(message.room_id.as_uuid())
        .bind(message.created_at)
        .execute(connection)
        .await?;
    Ok(())
}

pub(crate) async fn update_decision_ack(
    db: impl sqlx::PgExecutor<'_>,
    decision_id: DecisionId,
    ack: &DecisionAck,
) -> Result<(), ServerError> {
    sqlx::query(
        "INSERT INTO decision_acks (decision_id, participant_id, status, detail, updated_at, delivery)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (decision_id, participant_id) DO UPDATE SET
             status = EXCLUDED.status,
             detail = EXCLUDED.detail,
             delivery = EXCLUDED.delivery,
             updated_at = EXCLUDED.updated_at",
    )
    .bind(decision_id.as_uuid())
    .bind(ack.participant_id.as_uuid())
    .bind(decision_ack_status_str(ack.status))
    .bind(&ack.detail)
    .bind(ack.updated_at)
    .bind(ack.delivery.as_ref().map(Json))
    .execute(db)
    .await?;
    Ok(())
}
