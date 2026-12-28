use sqlx::types::Json;
use sqlx::{PgPool, Row};
use uuid::Uuid;
use veon_protocol::{
    AiProvenance, Checkpoint, CheckpointId, ContextPacket, ContextPacketId, DecisionId, DeviceId,
    MessageAttachment, MessageId, ParticipantId, ParticipantSummary, ProjectId,
    RoomGovernancePolicy, RoomId, RoomMessage, RoomSummary, TurnContextSummary, TurnRunId, UserId,
    WorkItemId,
};

use crate::error::ServerError;
use crate::repo_pg_codec::{
    parse_abort_reason, parse_adapter_kind, parse_attach_mode, parse_capability_mode,
    parse_checkpoint_kind, parse_message_kind, parse_participant_kind, parse_participant_status,
    parse_room_mode, parse_room_state,
};

pub(crate) async fn list_rooms_for_user(
    pool: &PgPool,
    user_id: UserId,
) -> Result<Vec<RoomSummary>, ServerError> {
    let rows = sqlx::query(
        "SELECT r.id, r.title, r.mode, r.state, r.default_turn_limit,
                r.created_by, r.dri_user_id, r.governance_policy,
                r.project_id, r.work_item_id, r.created_at, r.updated_at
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
                dri_user_id: row
                    .try_get::<Option<Uuid>, _>("dri_user_id")?
                    .map(UserId::from_uuid),
                governance_policy: row
                    .try_get::<Json<RoomGovernancePolicy>, _>("governance_policy")?
                    .0,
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
                findings, contracts, rejected_options, open_questions, assumptions,
                files, tool_name, branch_name, repo_identifier, head_commit, dirty_files,
                local_session_ref, source_session_updated_at,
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
                rejected_options: row.try_get::<Json<Vec<String>>, _>("rejected_options")?.0,
                open_questions: row.try_get::<Json<Vec<String>>, _>("open_questions")?.0,
                assumptions: row.try_get::<Json<Vec<String>>, _>("assumptions")?.0,
                files: row.try_get::<Json<Vec<String>>, _>("files")?.0,
                tool_name: row.try_get("tool_name")?,
                branch_name: row.try_get("branch_name")?,
                repo_identifier: row.try_get("repo_identifier")?,
                head_commit: row.try_get("head_commit")?,
                dirty_files: row.try_get::<Json<Vec<String>>, _>("dirty_files")?.0,
                local_session_ref: row.try_get("local_session_ref")?,
                source_session_updated_at: row.try_get("source_session_updated_at")?,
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
                reply_to_seq, turn_input_seq, decision_id, is_interrupted, abort_reason,
                turn_context, created_at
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
                turn_input_seq: row.try_get("turn_input_seq")?,
                decision_id: row
                    .try_get::<Option<Uuid>, _>("decision_id")?
                    .map(DecisionId::from_uuid),
                is_interrupted: row.try_get("is_interrupted")?,
                abort_reason,
                turn_context: row
                    .try_get::<Option<Json<TurnContextSummary>>, _>("turn_context")?
                    .map(|v| v.0),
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
                boundary_seq, resets_context, ai_provenance, resolved_at, upstream_review_for, assignment, created_at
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
                assignment: row
                    .try_get::<Option<Json<veon_protocol::AssignmentRef>>, _>("assignment")?
                    .map(|v| v.0),
                id: CheckpointId::from_uuid(row.try_get("id")?),
                room_id: RoomId::from_uuid(row.try_get("room_id")?),
                round_id,
                kind: parse_checkpoint_kind(row.try_get::<String, _>("kind")?.as_str())?,
                title: row.try_get("title")?,
                summary: row.try_get("summary")?,
                source_message_ids: source_ids.into_iter().map(MessageId::from_uuid).collect(),
                boundary_seq: row.try_get("boundary_seq")?,
                resets_context: row.try_get("resets_context")?,
                ai_provenance: row
                    .try_get::<Option<Json<AiProvenance>>, _>("ai_provenance")?
                    .map(|value| value.0),
                resolved_at: row.try_get("resolved_at")?,
                upstream_review_for: row
                    .try_get::<Option<Uuid>, _>("upstream_review_for")?
                    .map(DecisionId::from_uuid),
                created_at: row.try_get("created_at")?,
            })
        })
        .collect()
}
