use super::{require_human_member, require_room, trim_non_empty};
use crate::auth::AuthenticatedUser;
use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use axum::{
    Json,
    body::Bytes,
    extract::{Path, State},
    http::HeaderMap,
};
use std::sync::Arc;
use veon_protocol::{
    CallState, CallStateChangedPayload, CreateInviteRequest, JoinRoomRequest, OrchestratorError,
    ParticipantId, ParticipantKind, ParticipantStatus, ParticipantSummary, RoomId, RoomInvite,
    RoomSnapshotPayload, RoomState,
};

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
    let _membership = state.rooms.membership.lock().await;
    let invite = state.rooms.resolve_invite(&req.invite_token).await?;
    let repo = state.rooms.repository();
    let offers = repo.invitations(user.user_id).await?;
    let recipient = user.user_id;
    let snapshot = admit(&state, user, invite.room_id, req.display_name).await?;
    // Redeeming a code also completes any personal offer, even on another device.
    for offer in offers
        .into_iter()
        .filter(|i| i.room_id == invite.room_id && i.recipient_id == recipient)
    {
        repo.update_invitation_state(offer.id, CallState::Joined, None)
            .await?;
        super::invitations::notify_call_state(
            &state,
            [offer.sender_id, recipient],
            &CallStateChangedPayload {
                call_id: offer.id,
                room_id: offer.room_id,
                state: CallState::Joined,
                note: None,
            },
        );
    }
    Ok(snapshot)
}

pub(crate) async fn admit(
    state: &Arc<AppState>,
    user: AuthenticatedUser,
    room_id: RoomId,
    display_name: Option<String>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let handle = require_room(state, room_id).await?;
    let meta = handle.access_meta().await?;
    if meta.room.state == RoomState::Archived {
        return Err(OrchestratorError::RoomArchived.into());
    }

    let requested_name = trim_non_empty(display_name);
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
        let mut affected = state
            .rooms
            .repository()
            .invitation_audience(room_id, Some(user.user_id))
            .await?;
        let participant = ParticipantSummary {
            id: ParticipantId::new(),
            room_id,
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
        // A code can be redeemed without a prior personal offer. Refresh the user's other devices too.
        affected.insert(user.user_id);
        super::invitations::notify(state, affected);
    }

    let updated = handle.snapshot(None).await?;
    Ok(Json(updated))
}
