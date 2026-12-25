use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use veon_protocol::{
    AdapterCapabilityMode, AdapterKind, DeviceId, ParticipantId, ParticipantKind,
    ParticipantStatus, ParticipantSummary, RoomId, SessionAttachMode, UserId,
};

use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_rooms::{require_human_member, require_room, trim_non_empty, validate_agent_owner};

#[derive(Debug, Deserialize)]
pub struct UpsertParticipantRequest {
    #[serde(default)]
    pub participant_id: Option<ParticipantId>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub device_id: Option<DeviceId>,
    #[serde(default)]
    pub adapter_kind: Option<AdapterKind>,
    #[serde(default)]
    pub capability_mode: Option<AdapterCapabilityMode>,
    #[serde(default)]
    pub attach_mode: Option<SessionAttachMode>,
    #[serde(default)]
    pub local_session_ref: Option<String>,
    #[serde(default)]
    pub role_tag: Option<String>,
    #[serde(default)]
    pub status: Option<ParticipantStatus>,
}

pub(crate) async fn upsert_participant(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
    Json(req): Json<UpsertParticipantRequest>,
) -> Result<Json<ParticipantSummary>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let snapshot = handle.snapshot(None).await?;
    require_human_member(&snapshot.participants, user.user_id)?;

    let participant = match req.participant_id {
        Some(existing_id) => {
            merge_existing_agent(&snapshot.participants, existing_id, user.user_id, req)?
        }
        None => build_new_agent(room_id, user.user_id, req)?,
    };

    let saved = handle.upsert_participant(participant).await?;
    Ok(Json(saved))
}

pub(crate) async fn detach_participant(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((room_id, participant_id)): Path<(RoomId, ParticipantId)>,
) -> Result<Json<ParticipantSummary>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let snapshot = handle.snapshot(None).await?;
    require_human_member(&snapshot.participants, user.user_id)?;

    let mut existing = snapshot
        .participants
        .iter()
        .find(|p| p.id == participant_id)
        .cloned()
        .ok_or_else(|| ServerError::NotFound(format!("participant {participant_id} not found")))?;
    validate_agent_owner(&existing, user.user_id)?;

    existing.status = ParticipantStatus::Detached;
    let saved = handle.upsert_participant(existing).await?;
    Ok(Json(saved))
}

fn build_new_agent(
    room_id: RoomId,
    owner_user_id: UserId,
    req: UpsertParticipantRequest,
) -> Result<ParticipantSummary, ServerError> {
    let display_name = trim_non_empty(req.display_name).ok_or_else(|| {
        ServerError::InvalidPayload("display_name is required when mounting an agent".to_owned())
    })?;
    let adapter_kind = req.adapter_kind.ok_or_else(|| {
        ServerError::InvalidPayload("adapter_kind is required when mounting an agent".to_owned())
    })?;
    let capability_mode = req.capability_mode.unwrap_or(AdapterCapabilityMode::Active);
    let attach_mode = req.attach_mode.unwrap_or_default();
    let status = req.status.unwrap_or(ParticipantStatus::Live);

    validate_live_active_device(status, capability_mode, req.device_id)?;

    Ok(ParticipantSummary {
        id: ParticipantId::new(),
        room_id,
        kind: ParticipantKind::Agent,
        display_name,
        owner_user_id,
        device_id: req.device_id,
        adapter_kind: Some(adapter_kind),
        capability_mode: Some(capability_mode),
        attach_mode: Some(attach_mode),
        local_session_ref: trim_non_empty(req.local_session_ref),
        role_tag: trim_non_empty(req.role_tag),
        status,
        has_approved_context: false,
    })
}

fn merge_existing_agent(
    participants: &[ParticipantSummary],
    participant_id: ParticipantId,
    owner_user_id: UserId,
    req: UpsertParticipantRequest,
) -> Result<ParticipantSummary, ServerError> {
    let mut existing = participants
        .iter()
        .find(|p| p.id == participant_id)
        .cloned()
        .ok_or_else(|| ServerError::NotFound(format!("participant {participant_id} not found")))?;
    validate_agent_owner(&existing, owner_user_id)?;

    if let Some(name_raw) = req.display_name {
        let trimmed = name_raw.trim();
        if trimmed.is_empty() {
            return Err(ServerError::InvalidPayload(
                "display_name cannot be empty".to_owned(),
            ));
        }
        trimmed.clone_into(&mut existing.display_name);
    }
    if let Some(device_id) = req.device_id {
        existing.device_id = Some(device_id);
    }
    if let Some(adapter_kind) = req.adapter_kind {
        existing.adapter_kind = Some(adapter_kind);
    }
    if let Some(capability_mode) = req.capability_mode {
        existing.capability_mode = Some(capability_mode);
    }
    if let Some(attach_mode) = req.attach_mode {
        existing.attach_mode = Some(attach_mode);
    }
    if let Some(session_ref) = req.local_session_ref {
        existing.local_session_ref = trim_non_empty(Some(session_ref));
    }
    if let Some(role_tag) = req.role_tag {
        existing.role_tag = trim_non_empty(Some(role_tag));
    }
    if let Some(status) = req.status {
        existing.status = status;
    }

    if let Some(mode) = existing.capability_mode {
        validate_live_active_device(existing.status, mode, existing.device_id)?;
    }

    Ok(existing)
}

fn validate_live_active_device(
    status: ParticipantStatus,
    capability_mode: AdapterCapabilityMode,
    device_id: Option<DeviceId>,
) -> Result<(), ServerError> {
    if status == ParticipantStatus::Live
        && capability_mode == AdapterCapabilityMode::Active
        && device_id.is_none()
    {
        return Err(ServerError::InvalidPayload(
            "device_id is required when mounting a live active agent".to_owned(),
        ));
    }
    Ok(())
}
