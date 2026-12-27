use std::collections::HashMap;

use sqlx::types::Json;
use sqlx::{PgPool, Row};
use uuid::Uuid;
use veon_protocol::{
    Checkpoint, CheckpointId, ContextPacket, ContextPacketId, DecisionAck, DecisionId,
    DecisionRecord, DeviceId, MessageAttachment, MessageId, ParticipantId, ParticipantSummary,
    ProjectId, RoomId, RoomMessage, RoomSummary, TurnRunId, UserId, WorkItemId,
};

use crate::error::ServerError;
use crate::repo_pg_codec::{
    parse_abort_reason, parse_adapter_kind, parse_attach_mode, parse_capability_mode,
    parse_checkpoint_kind, parse_decision_ack_status, parse_decision_status, parse_message_kind,
    parse_participant_kind, parse_participant_status, parse_room_mode, parse_room_state,
    parse_verification_status,
};

pub(crate) async fn list_rooms_for_user(
    pool: &PgPool,
    user_id: UserId,
) -> Result<Vec<RoomSummary>, ServerError> {
    let rows = sqlx::query(
        "SELECT r.id, r.title, r.mode, r.state, r.default_turn_limit,
                r.created_by, r.project_id, r.work_item_id, r.created_at, r.updated_at
         FROM rooms r
         WHERE EXISTS (
             SELECT 1
             FROM room_participants p
             WHERE p.room_id = r.id
               AND p.kind = 'human'
               AND p.owner_user_id = $1
         )
         ORDER BY r.updated_at DESC, r.id DESC",
    )
    .bind(user_id.as_uuid())
    .fetch_all(pool)
    .await?;

    rows.into_iter()
        .map(|row| {
            let limit_i16: i16 = row.try_get("default_turn_limit")?;
            Ok(RoomSummary {
                id: RoomId::from_uuid(row.try_get("id")?),
                title: row.try_get("title")?,
                mode: parse_room_mode(row.try_get::<String, _>("mode")?.as_str())?,
                state: parse_room_state(row.try_get::<String, _>("state")?.as_str())?,
                default_turn_limit: u8::try_from(limit_i16).unwrap_or(2),
                created_by: UserId::from_uuid(row.try_get("created_by")?),
                dri_user_id: None,
                governance_policy: veon_protocol::RoomGovernancePolicy::default(),
                project_id: row
                    .try_get::<Option<Uuid>, _>("project_id")?
                    .map(ProjectId::from_uuid),
                work_item_id: row
                    .try_get::<Option<Uuid>, _>("work_item_id")?
                    .map(WorkItemId::from_uuid),
                created_at: row.try_get("created_at")?,
                updated_at: row.try_get("updated_at")?,
            })
        })
        .collect()
}

pub(crate) async fn load_participants(
    pool: &PgPool,
    room_id: RoomId,
) -> Result<Vec<ParticipantSummary>, ServerError> {
    let rows = sqlx::query(
        "SELECT id, room_id, kind, display_name, owner_user_id, device_id,
                adapter_kind, capability_mode, attach_mode, local_session_ref,
                role_tag, model, reasoning_effort, status, has_approved_context
         FROM room_participants
         WHERE room_id = $1
         ORDER BY joined_at ASC, id ASC",
    )
    .bind(room_id.as_uuid())
    .fetch_all(pool)
    .await?;

    rows.into_iter()
        .map(|row| {
            let adapter_kind = row
                .try_get::<Option<String>, _>("adapter_kind")?
                .as_deref()
                .map(parse_adapter_kind)
                .transpose()?;
            let capability_mode = row
                .try_get::<Option<String>, _>("capability_mode")?
                .as_deref()
                .map(parse_capability_mode)
                .transpose()?;
            let attach_mode = row
                .try_get::<Option<String>, _>("attach_mode")?
                .as_deref()
                .map(parse_attach_mode)
                .transpose()?;
            Ok(ParticipantSummary {
                id: ParticipantId::from_uuid(row.try_get("id")?),
                room_id: RoomId::from_uuid(row.try_get("room_id")?),
                kind: parse_participant_kind(row.try_get::<String, _>("kind")?.as_str())?,
                display_name: row.try_get("display_name")?,
                owner_user_id: UserId::from_uuid(row.try_get("owner_user_id")?),
                device_id: row
                    .try_get::<Option<Uuid>, _>("device_id")?
                    .map(DeviceId::from_uuid),
                adapter_kind,
                capability_mode,
                attach_mode,
                local_session_ref: row.try_get("local_session_ref")?,
                role_tag: row.try_get("role_tag")?,
                model: row.try_get("model")?,
                reasoning_effort: row.try_get("reasoning_effort")?,
                status: parse_participant_status(row.try_get::<String, _>("status")?.as_str())?,
                has_approved_context: row.try_get("has_approved_context")?,
            })
        })
        .collect()
}

pub(crate) async fn load_contexts(
    pool: &PgPool,
    room_id: RoomId,
) -> Result<Vec<ContextPacket>, ServerError> {
    let rows = sqlx::query(
        "SELECT DISTINCT ON (participant_id)
                id, room_id, participant_id, version, summary, goal,
                findings, contracts, assumptions, files, tool_name, branch_name,
                repo_identifier, head_commit, dirty_files, local_session_ref,
                last_handoff_at, test_status, build_status, captured_at, approved_at
         FROM context_packets
         WHERE room_id = $1
         ORDER BY participant_id, version DESC",
    )
    .bind(room_id.as_uuid())
    .fetch_all(pool)
    .await?;

    let mut packets: Vec<ContextPacket> = rows
        .into_iter()
        .map(|row| {
            let version_i32: i32 = row.try_get("version")?;
            let version = u32::try_from(version_i32).unwrap_or(1);
            Ok(ContextPacket {
                id: ContextPacketId::from_uuid(row.try_get("id")?),
                room_id: RoomId::from_uuid(row.try_get("room_id")?),
                participant_id: ParticipantId::from_uuid(row.try_get("participant_id")?),
                version,
                summary: row.try_get("summary")?,
                goal: row.try_get("goal")?,
                findings: row.try_get::<Json<Vec<String>>, _>("findings")?.0,
                contracts: row.try_get::<Json<Vec<String>>, _>("contracts")?.0,
                assumptions: row.try_get::<Json<Vec<String>>, _>("assumptions")?.0,
                files: row.try_get::<Json<Vec<String>>, _>("files")?.0,
                tool_name: row.try_get("tool_name")?,
                branch_name: row.try_get("branch_name")?,
                repo_identifier: row.try_get("repo_identifier")?,
                head_commit: row.try_get("head_commit")?,
                dirty_files: row.try_get::<Json<Vec<String>>, _>("dirty_files")?.0,
                local_session_ref: row.try_get("local_session_ref")?,
                last_handoff_at: row.try_get("last_handoff_at")?,
                test_status: row.try_get("test_status")?,
                build_status: row.try_get("build_status")?,
                captured_at: row.try_get("captured_at")?,
                approved_at: row.try_get("approved_at")?,
            })
        })
        .collect::<Result<_, ServerError>>()?;

    packets.sort_by_key(|c| c.approved_at);
    Ok(packets)
}

pub(crate) async fn load_messages(
    pool: &PgPool,
    room_id: RoomId,
) -> Result<Vec<RoomMessage>, ServerError> {
    let rows = sqlx::query(
        "SELECT id, room_id, seq, sender_participant_id, kind, content,
                attachments, referenced_files, mentions, turn_run_id,
                reply_to_seq, is_interrupted, abort_reason, created_at
         FROM messages
         WHERE room_id = $1
         ORDER BY seq ASC",
    )
    .bind(room_id.as_uuid())
    .fetch_all(pool)
    .await?;

    rows.into_iter()
        .map(|row| {
            let mentions: Vec<Uuid> = row.try_get("mentions")?;
            let abort_reason = row
                .try_get::<Option<String>, _>("abort_reason")?
                .as_deref()
                .map(parse_abort_reason)
                .transpose()?;
            Ok(RoomMessage {
                id: MessageId::from_uuid(row.try_get("id")?),
                room_id: RoomId::from_uuid(row.try_get("room_id")?),
                seq: row.try_get("seq")?,
                sender_participant_id: row
                    .try_get::<Option<Uuid>, _>("sender_participant_id")?
                    .map(ParticipantId::from_uuid),
                kind: parse_message_kind(row.try_get::<String, _>("kind")?.as_str())?,
                content: row.try_get("content")?,
                attachments: row
                    .try_get::<Json<Vec<MessageAttachment>>, _>("attachments")?
                    .0,
                referenced_files: row.try_get::<Json<Vec<String>>, _>("referenced_files")?.0,
                mentions: mentions.into_iter().map(ParticipantId::from_uuid).collect(),
                turn_run_id: row
                    .try_get::<Option<Uuid>, _>("turn_run_id")?
                    .map(TurnRunId::from_uuid),
                reply_to_seq: row.try_get("reply_to_seq")?,
                is_interrupted: row.try_get("is_interrupted")?,
                abort_reason,
                created_at: row.try_get("created_at")?,
            })
        })
        .collect()
}

pub(crate) async fn load_checkpoints(
    pool: &PgPool,
    room_id: RoomId,
) -> Result<Vec<Checkpoint>, ServerError> {
    let rows = sqlx::query(
        "SELECT id, room_id, round_id, kind, title, summary, source_message_ids,
                resets_context, resolved_at, created_at
         FROM checkpoints
         WHERE room_id = $1
         ORDER BY created_at ASC, id ASC",
    )
    .bind(room_id.as_uuid())
    .fetch_all(pool)
    .await?;

    rows.into_iter()
        .map(|row| {
            let source_ids: Vec<Uuid> = row.try_get("source_message_ids")?;
            let round_id = u32::try_from(row.try_get::<i32, _>("round_id")?).unwrap_or(0);
            Ok(Checkpoint {
                id: CheckpointId::from_uuid(row.try_get("id")?),
                room_id: RoomId::from_uuid(row.try_get("room_id")?),
                round_id,
                kind: parse_checkpoint_kind(row.try_get::<String, _>("kind")?.as_str())?,
                title: row.try_get("title")?,
                summary: row.try_get("summary")?,
                source_message_ids: source_ids.into_iter().map(MessageId::from_uuid).collect(),
                boundary_seq: 0,
                resets_context: row.try_get("resets_context")?,
                ai_provenance: None,
                resolved_at: row.try_get("resolved_at")?,
                created_at: row.try_get("created_at")?,
            })
        })
        .collect()
}

pub(crate) async fn load_decisions(
    pool: &PgPool,
    room_id: RoomId,
) -> Result<Vec<DecisionRecord>, ServerError> {
    let decision_rows = sqlx::query(
        "SELECT id, room_id, author_user_id, content,
                source_message_ids, selected_proposals, discussion_summary,
                agent_conclusions, referenced_files, version, status, rejected_options,
                agent_actions, source_checkpoint_id, evidence_refs, ai_provenance,
                supersedes_decision_id, verification_status, created_at
         FROM decisions
         WHERE room_id = $1
         ORDER BY created_at ASC, id ASC",
    )
    .bind(room_id.as_uuid())
    .fetch_all(pool)
    .await?;

    let ack_rows = sqlx::query(
        "SELECT a.decision_id, a.participant_id, a.status, a.detail, a.updated_at
         FROM decision_acks a
         INNER JOIN decisions d ON d.id = a.decision_id
         WHERE d.room_id = $1
         ORDER BY a.updated_at ASC, a.participant_id ASC",
    )
    .bind(room_id.as_uuid())
    .fetch_all(pool)
    .await?;

    let mut acks_by_decision: HashMap<Uuid, Vec<DecisionAck>> = HashMap::new();
    for row in ack_rows {
        let decision_id: Uuid = row.try_get("decision_id")?;
        let status_raw: String = row.try_get("status")?;
        acks_by_decision
            .entry(decision_id)
            .or_default()
            .push(DecisionAck {
                participant_id: ParticipantId::from_uuid(row.try_get("participant_id")?),
                status: parse_decision_ack_status(status_raw.as_str())?,
                detail: row.try_get("detail")?,
                updated_at: row.try_get("updated_at")?,
            });
    }

    decision_rows
        .into_iter()
        .map(|row| {
            let id: Uuid = row.try_get("id")?;
            let source_message_ids: Vec<Uuid> = row.try_get("source_message_ids")?;
            Ok(DecisionRecord {
                id: DecisionId::from_uuid(id),
                room_id: RoomId::from_uuid(row.try_get("room_id")?),
                author_user_id: UserId::from_uuid(row.try_get("author_user_id")?),
                title: String::new(),
                content: row.try_get("content")?,
                decision_kind: veon_protocol::DecisionKind::default(),
                source_message_ids: source_message_ids
                    .into_iter()
                    .map(MessageId::from_uuid)
                    .collect(),
                selected_proposals: row.try_get::<Json<Vec<String>>, _>("selected_proposals")?.0,
                discussion_summary: row.try_get("discussion_summary")?,
                agent_conclusions: row.try_get::<Json<Vec<String>>, _>("agent_conclusions")?.0,
                referenced_files: row.try_get::<Json<Vec<String>>, _>("referenced_files")?.0,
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
                    .map(veon_protocol::CheckpointId::from_uuid),
                evidence_refs: row
                    .try_get::<Vec<Uuid>, _>("evidence_refs")?
                    .into_iter()
                    .map(veon_protocol::EvidenceId::from_uuid)
                    .collect(),
                evidences: Vec::new(),
                ai_provenance: row
                    .try_get::<Option<Json<veon_protocol::AiProvenance>>, _>("ai_provenance")?
                    .map(|value| value.0),
                supersedes_decision_id: row
                    .try_get::<Option<Uuid>, _>("supersedes_decision_id")?
                    .map(DecisionId::from_uuid),
                required_approver_user_ids: Vec::new(),
                approved_by_user_ids: Vec::new(),
                confirmed_by_user_id: None,
                confirmed_at: None,
                emergency_override: false,
                emergency_reason: None,
                verification_status: parse_verification_status(
                    row.try_get::<String, _>("verification_status")?.as_str(),
                )?,
                created_at: row.try_get("created_at")?,
                acks: acks_by_decision.remove(&id).unwrap_or_default(),
            })
        })
        .collect()
}
