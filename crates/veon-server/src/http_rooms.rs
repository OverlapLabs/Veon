use std::sync::Arc;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use chrono::Utc;
use serde::Deserialize;
use veon_protocol::{
    AdapterKind, ContextPacket, ContextPacketId, MessageId, OrchestratorError, ParticipantId,
    ParticipantKind, ParticipantStatus, ParticipantSummary, RoomId, RoomInvite,
    RoomSnapshotPayload, RoomState, RoomSummary, UserId,
};
pub use veon_protocol::{
    CreateInviteRequest, JoinRoomRequest, PublishContextRequest, RoomListResponse,
};

use crate::actor::RoomActorHandle;
use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};

#[derive(Debug, Default, Deserialize)]
pub struct ListRoomsQuery {
    #[serde(default = "default_include_archived")]
    pub include_archived: bool,
}

const fn default_include_archived() -> bool {
    true
}

pub(crate) async fn list_rooms(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ListRoomsQuery>,
) -> Result<Json<RoomListResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let mut rooms = state.rooms.list_rooms_for_user(user.user_id).await?;
    if !query.include_archived {
        rooms.retain(|room| room.state != RoomState::Archived);
    }
    Ok(Json(RoomListResponse { rooms }))
}

pub(crate) async fn archive_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
) -> Result<Json<RoomSummary>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;
    if meta.room.created_by != user.user_id {
        return Err(ServerError::Forbidden(
            "only the room creator can archive this room".to_owned(),
        ));
    }

    let archived = handle.archive_room().await?;
    Ok(Json(archived))
}

pub(crate) async fn unarchive_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
) -> Result<Json<RoomSummary>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;
    if meta.room.created_by != user.user_id {
        return Err(ServerError::Forbidden(
            "only the room creator can unarchive this room".to_owned(),
        ));
    }

    let unarchived = handle.unarchive_room().await?;
    Ok(Json(unarchived))
}

pub(crate) async fn create_invite(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
    body: Bytes,
) -> Result<Json<RoomInvite>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let req: CreateInviteRequest = if body.is_empty() {
        CreateInviteRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|err| ServerError::InvalidPayload(format!("invalid invite request: {err}")))?
    };

    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;
    if meta.room.state == RoomState::Archived {
        return Err(ServerError::Orchestrator(
            veon_protocol::OrchestratorError::RoomArchived,
        ));
    }

    let invite = state
        .rooms
        .issue_invite(room_id, req.ttl_seconds, req.reuse_active.unwrap_or(false))
        .await?;
    Ok(Json(invite))
}

pub(crate) async fn join_room(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<JoinRoomRequest>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let invite = state.rooms.resolve_invite(&req.invite_token).await?;
    let handle = require_room(&state, invite.room_id).await?;
    let meta = handle.access_meta().await?;
    if meta.room.state == RoomState::Archived {
        return Err(OrchestratorError::RoomArchived.into());
    }

    let requested_name = trim_non_empty(req.display_name);
    let existing_human = meta
        .participants
        .iter()
        .find(|p| p.kind == ParticipantKind::Human && p.owner_user_id == user.user_id)
        .cloned();

    if let Some(mut human) = existing_human {
        let needs_update = human.status != ParticipantStatus::Live
            || requested_name
                .as_deref()
                .is_some_and(|name| name != human.display_name);
        if needs_update {
            if let Some(name) = requested_name {
                human.display_name = name;
            }
            human.status = ParticipantStatus::Live;
            handle.upsert_participant(human).await?;
        }
    } else {
        let participant = ParticipantSummary {
            id: ParticipantId::new(),
            room_id: invite.room_id,
            kind: ParticipantKind::Human,
            display_name: requested_name.unwrap_or(user.display_name),
            owner_user_id: user.user_id,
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
        handle.upsert_participant(participant).await?;
    }

    let updated = handle.snapshot(None).await?;
    Ok(Json(updated))
}

pub(crate) async fn publish_context(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
    Json(req): Json<PublishContextRequest>,
) -> Result<Json<ContextPacket>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    let target = meta
        .participants
        .iter()
        .find(|p| p.id == req.participant_id)
        .ok_or_else(|| {
            ServerError::NotFound(format!("participant {} not found", req.participant_id))
        })?;
    validate_agent_owner(target, user.user_id)?;

    let summary = req.summary.trim().to_owned();
    let goal = req.goal.trim().to_owned();
    if summary.is_empty() || goal.is_empty() {
        return Err(ServerError::InvalidPayload(
            "context summary and goal cannot be empty".to_owned(),
        ));
    }

    let tool_name = trim_non_empty(req.tool_name).unwrap_or_else(|| {
        target
            .adapter_kind
            .map_or_else(|| "custom".to_owned(), adapter_kind_label)
    });

    let packet = ContextPacket {
        id: ContextPacketId::new(),
        room_id,
        participant_id: req.participant_id,
        version: 0,
        summary,
        goal,
        findings: req.findings,
        contracts: req.contracts,
        rejected_options: req.rejected_options,
        open_questions: req.open_questions,
        assumptions: req.assumptions,
        files: req.files,
        tool_name,
        branch_name: trim_non_empty(req.branch_name),
        repo_identifier: trim_non_empty(req.repo_identifier),
        head_commit: trim_non_empty(req.head_commit),
        dirty_files: req.dirty_files,
        local_session_ref: trim_non_empty(req.local_session_ref)
            .or_else(|| target.local_session_ref.clone()),
        source_session_updated_at: req.source_session_updated_at,
        last_handoff_at: req.last_handoff_at,
        test_status: trim_non_empty(req.test_status),
        build_status: trim_non_empty(req.build_status),
        captured_at: req.captured_at.unwrap_or_else(Utc::now),
        approved_at: Utc::now(),
    };

    let saved = handle
        .publish_context_if_current(packet, req.expected_version)
        .await?;
    Ok(Json(saved))
}

pub(crate) async fn get_message_attachment(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((room_id, message_id, index)): Path<(RoomId, MessageId, usize)>,
) -> Result<Response, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;

    let attachment = handle
        .message_attachment(message_id, index)
        .await?
        .ok_or_else(|| {
            ServerError::NotFound(format!(
                "attachment {index} on message {message_id} not found"
            ))
        })?;

    let etag = format!("\"{message_id}-{index}\"");
    let cache_control = HeaderValue::from_static("private, max-age=31536000, immutable");
    let nosniff = HeaderValue::from_static("nosniff");
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|raw| {
            raw.split(',')
                .any(|tag| tag.trim() == etag || tag.trim() == "*")
        })
    {
        let mut resp = StatusCode::NOT_MODIFIED.into_response();
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, cache_control);
        if let Ok(val) = HeaderValue::from_str(&etag) {
            resp.headers_mut().insert(header::ETAG, val);
        }
        return Ok(resp);
    }

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&attachment.data_base64)
        .map_err(|_| {
            ServerError::Internal("stored attachment data is invalid base64".to_owned())
        })?;
    let content_type = match attachment.mime_type.as_str() {
        "image/png" => HeaderValue::from_static("image/png"),
        "image/jpeg" => HeaderValue::from_static("image/jpeg"),
        "image/webp" => HeaderValue::from_static("image/webp"),
        "image/gif" => HeaderValue::from_static("image/gif"),
        _ => HeaderValue::from_static("application/octet-stream"),
    };
    let mut resp = (StatusCode::OK, bytes).into_response();
    let resp_headers = resp.headers_mut();
    resp_headers.insert(header::CONTENT_TYPE, content_type);
    resp_headers.insert(header::CACHE_CONTROL, cache_control);
    resp_headers.insert(header::X_CONTENT_TYPE_OPTIONS, nosniff);
    if let Ok(val) = HeaderValue::from_str(&etag) {
        resp_headers.insert(header::ETAG, val);
    }
    Ok(resp)
}

pub(crate) async fn require_room(
    state: &AppState,
    room_id: RoomId,
) -> Result<RoomActorHandle, ServerError> {
    state
        .rooms
        .get_room(room_id)
        .await?
        .ok_or_else(|| ServerError::NotFound(format!("room {room_id} not found")))
}

pub(crate) fn require_human_member(
    participants: &[ParticipantSummary],
    user_id: UserId,
) -> Result<ParticipantId, ServerError> {
    participants
        .iter()
        .find(|p| p.kind == ParticipantKind::Human && p.owner_user_id == user_id)
        .map(|p| p.id)
        .ok_or_else(|| {
            ServerError::Forbidden("user is not a human participant in this room".to_owned())
        })
}

pub(crate) fn validate_agent_owner(
    participant: &ParticipantSummary,
    user_id: UserId,
) -> Result<(), ServerError> {
    if participant.kind != ParticipantKind::Agent {
        return Err(ServerError::InvalidPayload(
            "target participant must be an agent".to_owned(),
        ));
    }
    if participant.owner_user_id != user_id {
        return Err(ServerError::Forbidden(
            "only the agent owner can modify or approve this participant".to_owned(),
        ));
    }
    Ok(())
}

pub(crate) fn trim_non_empty(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn adapter_kind_label(kind: AdapterKind) -> String {
    match kind {
        AdapterKind::ClaudeCode => "claude_code",
        AdapterKind::Codex => "codex",
        AdapterKind::Cursor => "cursor",
        AdapterKind::Antigravity => "antigravity",
        AdapterKind::OpenCode => "open_code",
        AdapterKind::Custom => "custom",
    }
    .to_owned()
}
