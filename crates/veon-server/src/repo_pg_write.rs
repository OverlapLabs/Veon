use chrono::Duration;
use sqlx::PgPool;
use sqlx::types::Json;
use uuid::Uuid;
use veon_protocol::{
    ContextPacket, DecisionAck, DecisionId, DecisionRecord, ParticipantId, RoomMessage, TurnRun,
    TurnRunId,
};

use crate::error::ServerError;
use crate::repo_pg_codec::{
    abort_reason_str, decision_ack_status_str, message_kind_str, turn_status_str,
};

const DEFAULT_TURN_LEASE_SECONDS: i64 = 120;

pub(crate) async fn save_context_packet(
    pool: &PgPool,
    packet: &ContextPacket,
) -> Result<(), ServerError> {
    let version = i32::try_from(packet.version).unwrap_or(i32::MAX);
    sqlx::query(
        "INSERT INTO context_packets (
             id, room_id, participant_id, version, summary, goal,
             findings, contracts, assumptions, files, tool_name, branch_name, approved_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (participant_id, version) DO UPDATE SET
             summary = EXCLUDED.summary,
             goal = EXCLUDED.goal,
             findings = EXCLUDED.findings,
             contracts = EXCLUDED.contracts,
             assumptions = EXCLUDED.assumptions,
             files = EXCLUDED.files,
             tool_name = EXCLUDED.tool_name,
             branch_name = EXCLUDED.branch_name,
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
    .bind(Json(&packet.assumptions))
    .bind(Json(&packet.files))
    .bind(&packet.tool_name)
    .bind(&packet.branch_name)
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

pub(crate) async fn append_message(
    pool: &PgPool,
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
             reply_to_seq, is_interrupted, abort_reason, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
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
    .bind(message.is_interrupted)
    .bind(message.abort_reason.map(abort_reason_str))
    .bind(message.created_at)
    .execute(pool)
    .await?;

    sqlx::query("UPDATE rooms SET updated_at = $2 WHERE id = $1")
        .bind(message.room_id.as_uuid())
        .bind(message.created_at)
        .execute(pool)
        .await?;
    Ok(())
}

pub(crate) async fn save_decision(
    pool: &PgPool,
    decision: &DecisionRecord,
) -> Result<(), ServerError> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO decisions (
             id, room_id, author_user_id, content, source_message_ids,
             selected_proposals, discussion_summary, agent_conclusions,
             referenced_files, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(decision.id.as_uuid())
    .bind(decision.room_id.as_uuid())
    .bind(decision.author_user_id.as_uuid())
    .bind(&decision.content)
    .bind(
        decision
            .source_message_ids
            .iter()
            .map(|id| id.as_uuid())
            .collect::<Vec<_>>(),
    )
    .bind(Json(&decision.selected_proposals))
    .bind(&decision.discussion_summary)
    .bind(Json(&decision.agent_conclusions))
    .bind(Json(&decision.referenced_files))
    .bind(decision.created_at)
    .execute(&mut *tx)
    .await?;

    for ack in &decision.acks {
        sqlx::query(
            "INSERT INTO decision_acks (decision_id, participant_id, status, detail, updated_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (decision_id, participant_id) DO UPDATE SET
                 status = EXCLUDED.status,
                 detail = EXCLUDED.detail,
                 updated_at = EXCLUDED.updated_at",
        )
        .bind(decision.id.as_uuid())
        .bind(ack.participant_id.as_uuid())
        .bind(decision_ack_status_str(ack.status))
        .bind(&ack.detail)
        .bind(ack.updated_at)
        .execute(&mut *tx)
        .await?;
    }

    tx.commit().await?;
    Ok(())
}

pub(crate) async fn update_decision_ack(
    pool: &PgPool,
    decision_id: DecisionId,
    ack: &DecisionAck,
) -> Result<(), ServerError> {
    sqlx::query(
        "INSERT INTO decision_acks (decision_id, participant_id, status, detail, updated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (decision_id, participant_id) DO UPDATE SET
             status = EXCLUDED.status,
             detail = EXCLUDED.detail,
             updated_at = EXCLUDED.updated_at",
    )
    .bind(decision_id.as_uuid())
    .bind(ack.participant_id.as_uuid())
    .bind(decision_ack_status_str(ack.status))
    .bind(&ack.detail)
    .bind(ack.updated_at)
    .execute(pool)
    .await?;
    Ok(())
}
