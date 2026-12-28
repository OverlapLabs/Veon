use axum::{
    Json, Router,
    extract::{Path, State},
    http::HeaderMap,
    routing::{delete, get, post},
};
use chrono::{Duration, Utc};
use std::sync::Arc;
use veon_protocol::{
    InviteTeammateRequest, ParticipantKind, ParticipantStatus, ParticipantSummary, RoomId,
    RoomInvitation, RoomInvitationId, RoomSnapshotPayload, UserId,
};

use super::{join::admit, require_room};
use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/invitations", get(list))
        .route("/api/v1/rooms/{room_id}/invitations", post(offer))
        .route("/api/v1/invitations/{id}/accept", post(accept))
        .route("/api/v1/invitations/{id}", delete(dismiss))
}

fn member(people: &[ParticipantSummary], user: UserId) -> Result<&ParticipantSummary, ServerError> {
    people
        .iter()
        .find(|p| {
            p.kind == ParticipantKind::Human
                && p.owner_user_id == user
                && p.status != ParticipantStatus::Detached
        })
        .ok_or_else(|| ServerError::Forbidden("teammates must share a room".into()))
}

async fn list(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Vec<RoomInvitation>>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    Ok(Json(
        state.rooms.repository().invitations(user.user_id).await?,
    ))
}

async fn offer(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
    Json(req): Json<InviteTeammateRequest>,
) -> Result<Json<RoomInvitation>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _membership = state.rooms.membership.lock().await;
    let target = require_room(&state, room_id).await?.access_meta().await?;
    let me = member(&target.participants, user.user_id)?;
    if member(&target.participants, req.recipient_id).is_ok() {
        return Err(ServerError::InvalidPayload("already a room member".into()));
    }
    let shared = require_room(&state, req.shared_room_id)
        .await?
        .access_meta()
        .await?;
    member(&shared.participants, user.user_id)?;
    member(&shared.participants, req.recipient_id)?;
    let invite = state
        .rooms
        .repository()
        .invite_teammate(RoomInvitation {
            id: RoomInvitationId::new(),
            room_id,
            room_title: target.room.title,
            sender_id: user.user_id,
            sender_name: me.display_name.clone(),
            recipient_id: req.recipient_id,
            expires_at: Utc::now() + Duration::days(1),
        })
        .await?;
    notify(&state, [invite.sender_id, invite.recipient_id]);
    Ok(Json(invite))
}

async fn find(
    state: &AppState,
    user: UserId,
    id: RoomInvitationId,
) -> Result<RoomInvitation, ServerError> {
    state
        .rooms
        .repository()
        .invitations(user)
        .await?
        .into_iter()
        .find(|i| i.id == id)
        .ok_or_else(|| ServerError::NotFound("invitation not available".into()))
}

pub(super) fn notify(state: &AppState, users: impl IntoIterator<Item = UserId>) {
    for user in users {
        let _ = state.rooms.invitation_changes.send(user);
    }
}

async fn accept(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<RoomInvitationId>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _membership = state.rooms.membership.lock().await;
    let invite = find(&state, user.user_id, id).await?;
    if invite.recipient_id != user.user_id {
        return Err(ServerError::Forbidden(
            "only the recipient can accept".into(),
        ));
    }
    let meta = require_room(&state, invite.room_id)
        .await?
        .access_meta()
        .await?;
    member(&meta.participants, invite.sender_id)?;
    // Admission consumes all outstanding invitations for this recipient, regardless of sender.
    admit(&state, user, invite.room_id, None).await
}

async fn dismiss(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<RoomInvitationId>,
) -> Result<Json<()>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _membership = state.rooms.membership.lock().await;
    let invite = find(&state, user.user_id, id).await?;
    state
        .rooms
        .repository()
        .dismiss_invitation(id, user.user_id)
        .await?;
    notify(&state, [invite.sender_id, invite.recipient_id]);
    Ok(Json(()))
}
