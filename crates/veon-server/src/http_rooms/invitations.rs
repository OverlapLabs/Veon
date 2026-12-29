use axum::{
    Json, Router,
    extract::{Path, State},
    http::HeaderMap,
    routing::{delete, get, post},
};
use chrono::{Duration, Utc};
use std::sync::Arc;
use veon_protocol::{
    CallOpeningBrief, CallState, CallStateChangedPayload, InviteTeammateRequest, MessageKind,
    ParticipantKind, ParticipantStatus, ParticipantSummary, RoomId, RoomInvitation,
    RoomInvitationId, RoomSnapshotPayload, UserId,
};

use super::{
    calls::{outcome::check_cooldown, reviewed},
    join::admit,
    require_room,
};
use crate::actor::SnapshotQuery;
use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/invitations", get(list))
        .route("/api/v1/rooms/{room_id}/invitations", post(offer))
        .route("/api/v1/invitations/{id}/accept", post(accept))
        .route("/api/v1/invitations/{id}/later", post(later))
        .route("/api/v1/invitations/{id}", delete(dismiss))
}

pub(super) fn member(
    people: &[ParticipantSummary],
    user: UserId,
) -> Result<&ParticipantSummary, ServerError> {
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
    let mut invites = state.rooms.repository().invitations(user.user_id).await?;
    for invite in &mut invites {
        hide_snooze(invite, user.user_id);
    }
    Ok(Json(invites))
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
    if let Some(shared_room_id) = req.shared_room_id {
        let shared = require_room(&state, shared_room_id)
            .await?
            .access_meta()
            .await?;
        member(&shared.participants, user.user_id)?;
        member(&shared.participants, req.recipient_id)?;
    } else if state.rooms.allow_directory_lookup() {
        if state
            .rooms
            .repository()
            .find_directory_person(req.recipient_id)
            .await?
            .is_none()
        {
            return Err(ServerError::NotFound("recipient not found".into()));
        }
    } else {
        return Err(ServerError::Forbidden("teammates must share a room".into()));
    }
    let brief = reviewed_question(&state, room_id, &req).await?;
    let repo = state.rooms.repository();
    if let Some(mut existing) = repo
        .invitations(user.user_id)
        .await?
        .into_iter()
        .find(|i| i.room_id == room_id && i.recipient_id == req.recipient_id)
    {
        if existing.source_seq != req.source_seq || existing.opening_brief != brief {
            return Err(ServerError::Conflict("已发出邀请，请先撤回旧邀请".into()));
        }
        hide_snooze(&mut existing, user.user_id);
        return Ok(Json(existing));
    }
    if !repo
        .invitation_audience(room_id, Some(req.recipient_id))
        .await?
        .is_empty()
    {
        return Err(ServerError::Conflict("已有群成员邀请了对方".into()));
    }
    if let Some(expected) = &req.audience {
        reviewed::check_audience(
            expected,
            &reviewed::audience(&state, room_id, user.user_id).await?,
        )?;
    }
    if brief.is_some() {
        check_cooldown(repo.as_ref(), user.user_id, req.recipient_id).await?;
    }
    let now = Utc::now();
    let invite = repo
        .invite_teammate(RoomInvitation {
            id: RoomInvitationId::new(),
            room_id,
            room_title: target.room.title,
            sender_id: user.user_id,
            sender_name: me.display_name.clone(),
            recipient_id: req.recipient_id,
            expires_at: now + Duration::days(1),
            state: CallState::Ringing,
            sender_agent_label: None,
            opening_brief: brief,
            source_seq: req.source_seq,
            decline_note: None,
            updated_at: Some(now),
        })
        .await?;
    notify(&state, [invite.sender_id, invite.recipient_id]);
    Ok(Json(invite))
}

async fn reviewed_question(
    state: &AppState,
    room_id: RoomId,
    req: &InviteTeammateRequest,
) -> Result<Option<CallOpeningBrief>, ServerError> {
    let Some(question) = req.question.as_deref().map(str::trim) else {
        if req.source_seq.is_some() {
            return Err(ServerError::InvalidPayload("请先核对准备分享的问题".into()));
        }
        return Ok(None);
    };
    if question.is_empty()
        || question.chars().count() > 300
        || question.contains('\0')
        || req.audience.is_none()
    {
        return Err(ServerError::InvalidPayload(
            "请核对群成员并填写 1 至 300 字的问题".into(),
        ));
    }
    if let Some(seq) = req.source_seq {
        let snapshot = require_room(state, room_id)
            .await?
            .snapshot_query(SnapshotQuery {
                after_seq: Some(seq.saturating_sub(1)),
                limit: Some(1),
                omit_attachment_data: true,
                ..Default::default()
            })
            .await?;
        if !snapshot.messages.iter().any(|m| {
            m.seq == seq
                && !m.is_interrupted
                && matches!(m.kind, MessageKind::Chat | MessageKind::OpeningCard)
        }) {
            return Err(ServerError::InvalidPayload("无法引用这条消息".into()));
        }
    }
    Ok(Some(CallOpeningBrief {
        question: question.to_owned(),
        ..Default::default()
    }))
}

pub(super) async fn find(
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

pub(super) fn notify_call_state(
    state: &AppState,
    users: impl IntoIterator<Item = UserId>,
    payload: &CallStateChangedPayload,
) {
    for user in users {
        let _ = state.rooms.call_events.send((user, payload.clone()));
    }
}

pub(super) fn hide_snooze(invite: &mut RoomInvitation, viewer: UserId) {
    if invite.sender_id == viewer && invite.state == CallState::Waiting {
        invite.state = CallState::Ringing;
        invite.updated_at = Some(invite.expires_at - Duration::days(1));
    }
}

async fn later(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<RoomInvitationId>,
) -> Result<Json<RoomInvitation>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _membership = state.rooms.membership.lock().await;
    let current = find(&state, user.user_id, id).await?;
    if current.recipient_id != user.user_id {
        return Err(ServerError::Forbidden(
            "only the recipient can snooze".into(),
        ));
    }
    if current.state == CallState::Waiting {
        return Ok(Json(current));
    }
    let waiting = state
        .rooms
        .repository()
        .update_invitation_state(id, CallState::Waiting, None)
        .await?
        .ok_or_else(|| ServerError::NotFound("invitation not available".into()))?;
    notify(&state, [user.user_id]);
    Ok(Json(waiting))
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
    let snapshot = admit(&state, user, invite.room_id, None).await?;
    let _ = state
        .rooms
        .repository()
        .update_invitation_state(id, CallState::Joined, None)
        .await?;
    notify_call_state(
        &state,
        [invite.sender_id, invite.recipient_id],
        &CallStateChangedPayload {
            call_id: id,
            room_id: invite.room_id,
            state: CallState::Joined,
            note: None,
        },
    );
    Ok(snapshot)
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
    let users = [invite.sender_id, invite.recipient_id];
    notify(&state, users);
    if invite.opening_brief.is_some() {
        notify_call_state(
            &state,
            users,
            &CallStateChangedPayload {
                call_id: id,
                room_id: invite.room_id,
                state: if invite.sender_id == user.user_id {
                    CallState::Cancelled
                } else {
                    CallState::Declined
                },
                note: None,
            },
        );
    }
    Ok(Json(()))
}
