mod write;
pub(crate) use write::{assess_decision, confirm_decision, save_decision, save_evidence};

use std::collections::HashMap;

use sqlx::types::Json;
use sqlx::{PgPool, Row};
use uuid::Uuid;
use veon_protocol::{
    CheckpointId, DecisionAck, DecisionId, DecisionRecord, EvidenceId, EvidenceRecord, MessageId,
    ParticipantId, ProjectId, RoomId, UserId,
};

use crate::error::ServerError;
use crate::repo_pg_codec::{
    parse_decision_ack_status, parse_decision_kind, parse_decision_status,
    parse_verification_status,
};

const DECISION_SELECT_COLUMNS: &str = "id, room_id, author_user_id, title, content, decision_kind,
    source_message_ids, selected_proposals, discussion_summary, agent_conclusions,
    referenced_files, version, status, rejected_options, agent_actions, source_checkpoint_id,
    evidence_refs, evidences, ai_provenance, supersedes_decision_id, required_approver_user_ids,
    approved_by_user_ids, confirmed_by_user_id, confirmed_at, emergency_override,
    emergency_reason, verification_status, created_at, draft_revision, discussion_review";

pub(crate) async fn load_decisions(
    pool: &PgPool,
    room_id: RoomId,
) -> Result<Vec<DecisionRecord>, ServerError> {
    let sql = format!(
        "SELECT {DECISION_SELECT_COLUMNS} FROM decisions WHERE room_id = $1 ORDER BY created_at ASC, id ASC"
    );
    let rows = sqlx::query(&sql)
        .bind(room_id.as_uuid())
        .fetch_all(pool)
        .await?;
    let acks = load_acks_for_room(pool, room_id).await?;
    decode_decisions(rows, acks)
}

pub(crate) async fn list_decisions_for_project(
    pool: &PgPool,
    project_id: ProjectId,
) -> Result<Vec<DecisionRecord>, ServerError> {
    let rows = sqlx::query(
        "SELECT d.id, d.room_id, d.author_user_id, d.title, d.content, d.decision_kind,
                d.source_message_ids, d.selected_proposals, d.discussion_summary,
                d.agent_conclusions, d.referenced_files, d.version, d.status, d.rejected_options,
                d.agent_actions, d.source_checkpoint_id, d.evidence_refs, d.evidences, d.ai_provenance,
                d.supersedes_decision_id, d.required_approver_user_ids, d.approved_by_user_ids,
                d.confirmed_by_user_id, d.confirmed_at, d.emergency_override, d.emergency_reason,
                d.verification_status, d.created_at, d.draft_revision, d.discussion_review
         FROM decisions d
         INNER JOIN rooms r ON r.id = d.room_id
         WHERE r.project_id = $1
         ORDER BY d.created_at DESC, d.id DESC",
    )
    .bind(project_id.as_uuid())
    .fetch_all(pool)
    .await?;
    let ids: Vec<Uuid> = rows.iter().filter_map(|r| r.try_get("id").ok()).collect();
    let acks = load_acks_for_ids(pool, &ids).await?;
    decode_decisions(rows, acks)
}

pub(crate) async fn load_decisions_by_ids(
    pool: &PgPool,
    ids: &[DecisionId],
) -> Result<Vec<DecisionRecord>, ServerError> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let raw_ids: Vec<Uuid> = ids.iter().map(|id| id.as_uuid()).collect();
    let sql = format!(
        "SELECT {DECISION_SELECT_COLUMNS} FROM decisions WHERE id = ANY($1) ORDER BY created_at ASC, id ASC"
    );
    let rows = sqlx::query(&sql).bind(&raw_ids).fetch_all(pool).await?;
    let acks = load_acks_for_ids(pool, &raw_ids).await?;
    decode_decisions(rows, acks)
}

async fn load_acks_for_room(
    pool: &PgPool,
    room_id: RoomId,
) -> Result<HashMap<Uuid, Vec<DecisionAck>>, ServerError> {
    let rows = sqlx::query(
        "SELECT a.decision_id, a.participant_id, a.status, a.detail, a.updated_at, a.delivery
         FROM decision_acks a INNER JOIN decisions d ON d.id = a.decision_id
         WHERE d.room_id = $1 ORDER BY a.updated_at ASC, a.participant_id ASC",
    )
    .bind(room_id.as_uuid())
    .fetch_all(pool)
    .await?;
    collect_acks(rows)
}

async fn load_acks_for_ids(
    pool: &PgPool,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<DecisionAck>>, ServerError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = sqlx::query(
        "SELECT decision_id, participant_id, status, detail, updated_at, delivery
         FROM decision_acks WHERE decision_id = ANY($1)
         ORDER BY updated_at ASC, participant_id ASC",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    collect_acks(rows)
}

fn collect_acks(
    rows: Vec<sqlx::postgres::PgRow>,
) -> Result<HashMap<Uuid, Vec<DecisionAck>>, ServerError> {
    let mut map: HashMap<Uuid, Vec<DecisionAck>> = HashMap::new();
    for row in rows {
        let decision_id: Uuid = row.try_get("decision_id")?;
        let status_raw: String = row.try_get("status")?;
        map.entry(decision_id).or_default().push(DecisionAck {
            participant_id: ParticipantId::from_uuid(row.try_get("participant_id")?),
            delivery: row
                .try_get::<Option<Json<veon_protocol::DecisionDelivery>>, _>("delivery")?
                .map(|r| r.0),
            status: parse_decision_ack_status(status_raw.as_str())?,
            detail: row.try_get("detail")?,
            updated_at: row.try_get("updated_at")?,
        });
    }
    Ok(map)
}

fn decode_decisions(
    rows: Vec<sqlx::postgres::PgRow>,
    mut acks: HashMap<Uuid, Vec<DecisionAck>>,
) -> Result<Vec<DecisionRecord>, ServerError> {
    rows.into_iter()
        .map(|row| decode_decision_row(&row, &mut acks))
        .collect()
}

fn decode_decision_row(
    row: &sqlx::postgres::PgRow,
    acks: &mut HashMap<Uuid, Vec<DecisionAck>>,
) -> Result<DecisionRecord, ServerError> {
    let id: Uuid = row.try_get("id")?;
    Ok(DecisionRecord {
        id: DecisionId::from_uuid(id),
        room_id: RoomId::from_uuid(row.try_get("room_id")?),
        author_user_id: UserId::from_uuid(row.try_get("author_user_id")?),
        title: row.try_get("title")?,
        content: row.try_get("content")?,
        decision_kind: parse_decision_kind(row.try_get::<String, _>("decision_kind")?.as_str())?,
        source_message_ids: row
            .try_get::<Vec<Uuid>, _>("source_message_ids")?
            .into_iter()
            .map(MessageId::from_uuid)
            .collect(),
        selected_proposals: row.try_get::<Json<Vec<String>>, _>("selected_proposals")?.0,
        discussion_summary: row.try_get("discussion_summary")?,
        agent_conclusions: row.try_get::<Json<Vec<String>>, _>("agent_conclusions")?.0,
        referenced_files: row.try_get::<Json<Vec<String>>, _>("referenced_files")?.0,
        discussion_review: row
            .try_get::<Option<Json<veon_protocol::DiscussionReview>>, _>("discussion_review")?
            .map(|r| r.0),
        draft_revision: u32::try_from(row.try_get::<i64, _>("draft_revision")?).unwrap_or(0),
        version: u32::try_from(row.try_get::<i32, _>("version")?).unwrap_or(1),
        status: parse_decision_status(row.try_get::<String, _>("status")?.as_str())?,
        rejected_options: row
            .try_get::<Json<Vec<veon_protocol::RejectedOption>>, _>("rejected_options")?
            .0,
        agent_actions: row
            .try_get::<Json<Vec<veon_protocol::AgentActionItem>>, _>("agent_actions")?
            .0,
        source_checkpoint_id: row
            .try_get::<Option<Uuid>, _>("source_checkpoint_id")?
            .map(CheckpointId::from_uuid),
        evidence_refs: row
            .try_get::<Vec<Uuid>, _>("evidence_refs")?
            .into_iter()
            .map(EvidenceId::from_uuid)
            .collect(),
        evidences: row.try_get::<Json<Vec<EvidenceRecord>>, _>("evidences")?.0,
        ai_provenance: row
            .try_get::<Option<Json<veon_protocol::AiProvenance>>, _>("ai_provenance")?
            .map(|v| v.0),
        supersedes_decision_id: row
            .try_get::<Option<Uuid>, _>("supersedes_decision_id")?
            .map(DecisionId::from_uuid),
        required_approver_user_ids: row
            .try_get::<Vec<Uuid>, _>("required_approver_user_ids")?
            .into_iter()
            .map(UserId::from_uuid)
            .collect(),
        approved_by_user_ids: row
            .try_get::<Vec<Uuid>, _>("approved_by_user_ids")?
            .into_iter()
            .map(UserId::from_uuid)
            .collect(),
        confirmed_by_user_id: row
            .try_get::<Option<Uuid>, _>("confirmed_by_user_id")?
            .map(UserId::from_uuid),
        confirmed_at: row.try_get("confirmed_at")?,
        emergency_override: row.try_get("emergency_override")?,
        emergency_reason: row.try_get("emergency_reason")?,
        verification_status: parse_verification_status(
            row.try_get::<String, _>("verification_status")?.as_str(),
        )?,
        created_at: row.try_get("created_at")?,
        acks: acks.remove(&id).unwrap_or_default(),
    })
}
