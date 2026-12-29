use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use std::sync::Arc;
use veon_protocol::{
    CallAudience, CallAudienceAgent, CallAudiencePerson, CallState, CallStateChangedPayload,
    MessageId, MessageKind, ParticipantKind, ParticipantStatus, ReviewedReplyRequest, RoomId,
    RoomInvitation, RoomInvitationId, RoomSnapshotPayload, UserId,
};

use crate::actor::SnapshotQuery;
use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_rooms::invitations::{find, notify, notify_call_state};
use crate::http_rooms::join::admit;
use crate::http_rooms::require_room;

pub(super) async fn preview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<RoomInvitationId>,
) -> Result<Json<CallAudience>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _guard = state.rooms.membership.lock().await;
    let invite = find(&state, user.user_id, id).await?;
    Ok(Json(
        audience(&state, invite.room_id, invite.sender_id).await?,
    ))
}

pub(super) async fn members(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room): Path<RoomId>,
) -> Result<Json<CallAudience>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _guard = state.rooms.membership.lock().await;
    Ok(Json(audience(&state, room, user.user_id).await?))
}

pub(super) async fn audience(
    state: &AppState,
    room: RoomId,
    member: UserId,
) -> Result<CallAudience, ServerError> {
    let meta = require_room(state, room).await?.access_meta().await?;
    let mut people = vec![];
    let mut agents = vec![];
    for p in meta
        .participants
        .into_iter()
        .filter(|p| p.status != ParticipantStatus::Detached)
    {
        match p.kind {
            ParticipantKind::Human => people.push(CallAudiencePerson {
                user_id: p.owner_user_id,
                display_name: p.display_name,
                pending: false,
            }),
            ParticipantKind::Agent => agents.push(CallAudienceAgent {
                participant_id: p.id,
                display_name: p.display_name,
                owner_user_id: p.owner_user_id,
            }),
        }
    }
    if !people.iter().any(|p| p.user_id == member) {
        return Err(ServerError::Forbidden("已不在此群聊".into()));
    }
    let repo = state.rooms.repository();
    for user_id in repo.invitation_audience(room, None).await? {
        if !people.iter().any(|p| p.user_id == user_id) {
            let display_name = repo
                .find_directory_person(user_id)
                .await?
                .map_or_else(|| "受邀成员".to_owned(), |p| p.display_name);
            people.push(CallAudiencePerson {
                user_id,
                display_name,
                pending: true,
            });
        }
    }
    people.sort_by_key(|p| p.user_id);
    agents.sort_by_key(|p| p.participant_id);
    Ok(CallAudience { people, agents })
}

pub(super) fn check_audience(
    expected: &CallAudience,
    actual: &CallAudience,
) -> Result<(), ServerError> {
    if expected.agents != actual.agents
        || expected.people.len() != actual.people.len()
        || expected
            .people
            .iter()
            .zip(&actual.people)
            .any(|(a, b)| a.user_id != b.user_id || a.display_name != b.display_name)
    {
        return Err(ServerError::Conflict(
            "群聊成员已变更，请重新核对后发送".into(),
        ));
    }
    Ok(())
}

fn validate_text(req: &ReviewedReplyRequest) -> Result<(), ServerError> {
    if req.content.trim().is_empty()
        || req.content.chars().count() > 8000
        || req.content.contains('\0')
    {
        return Err(ServerError::InvalidPayload("回复应为 1 至 8000 字".into()));
    }
    Ok(())
}

pub(super) async fn respond(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<RoomInvitationId>,
    Json(mut req): Json<ReviewedReplyRequest>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    validate_text(&req)?;
    if req.check_with.is_some() {
        return Err(ServerError::InvalidPayload(
            "加入群聊后才能发起双方核对".into(),
        ));
    }
    let _guard = state.rooms.membership.lock().await;
    let repo = state.rooms.repository();
    let invite = repo
        .find_invitation(id)
        .await?
        .ok_or_else(|| ServerError::NotFound("邀请已失效".into()))?;
    if invite.recipient_id != user.user_id {
        return Err(ServerError::Forbidden("仅受邀人可回复".into()));
    }
    let room = require_room(&state, invite.room_id).await?;
    let snapshot = room
        .snapshot_query(SnapshotQuery {
            omit_attachment_data: true,
            ..Default::default()
        })
        .await?;
    let member = snapshot.participants.iter().any(|p| {
        p.kind == ParticipantKind::Human
            && p.owner_user_id == user.user_id
            && p.status != ParticipantStatus::Detached
    });
    // A stable first-message key survives transport loss, another device and server restart.
    let message_id = MessageId::from_uuid(id.as_uuid());
    let replay = member && snapshot.messages.iter().any(|m| m.id == message_id);
    if !replay {
        if !invite.state.is_active_incoming() && invite.state != CallState::Joined {
            return Err(ServerError::Conflict("邀请已结束".into()));
        }
        if !member {
            find(&state, user.user_id, id).await?;
        }
        check_audience(
            &req.audience,
            &audience(&state, invite.room_id, invite.sender_id).await?,
        )?;
    }
    req.reply_to_seq = invite.opening_brief.as_ref().and_then(|brief| {
        snapshot
            .messages
            .iter()
            .find(|m| {
                m.kind == MessageKind::OpeningCard
                    && m.content == super::outcome::format_opening_card(brief)
            })
            .map(|m| m.seq)
    });
    if !member {
        let _ = admit(&state, user.clone(), invite.room_id, None).await?;
    }
    room.post_reviewed(user.user_id, message_id, req).await?;
    if invite.state != CallState::Joined {
        repo.update_invitation_state(id, CallState::Joined, None)
            .await?;
        joined(&state, &invite);
    }
    Ok(Json(room.snapshot(None).await?))
}

fn joined(state: &AppState, invite: &RoomInvitation) {
    let users = [invite.sender_id, invite.recipient_id];
    notify(state, users);
    notify_call_state(
        state,
        users,
        &CallStateChangedPayload {
            call_id: invite.id,
            room_id: invite.room_id,
            state: CallState::Joined,
            note: None,
        },
    );
}

pub(super) async fn publish(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((room_id, id)): Path<(RoomId, MessageId)>,
    Json(req): Json<ReviewedReplyRequest>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    validate_text(&req)?;
    let _guard = state.rooms.membership.lock().await;
    let room = require_room(&state, room_id).await?;
    check_audience(
        &req.audience,
        &audience(&state, room_id, user.user_id).await?,
    )?;
    room.post_reviewed(user.user_id, id, req).await?;
    Ok(Json(room.snapshot(None).await?))
}
