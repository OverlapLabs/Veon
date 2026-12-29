mod create;
use create::create_call;
pub(super) mod outcome;
pub(super) mod reviewed;

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};

use serde::Deserialize;
use veon_protocol::{
    AdapterCapabilityMode, AnswerCallRequest, CallOutcomeResponse, CallState,
    CallStateChangedPayload, DeclineCallRequest, DirectoryPeopleResponse, ParticipantId,
    ParticipantStatus, RoomId, RoomInvitation, RoomInvitationId, RoomSnapshotPayload,
};

use super::invitations::{find as find_active_invitation, notify, notify_call_state};
use super::join::admit;
use super::{
    build_context_packet, require_human_member, require_room, trim_non_empty, validate_agent_owner,
};

use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_participants::build_new_agent;

use outcome::{build_outcome, truncate_chars};

#[derive(Debug, Default, Deserialize)]
struct PeopleQuery {
    #[serde(default)]
    q: String,
    ids: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TriggerOpeningReplyRequest {
    participant_id: ParticipantId,
}

pub(crate) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/v1/people", get(list_people))
        .route("/api/v1/invitations/{id}/audience", get(reviewed::preview))
        .route("/api/v1/rooms/{room_id}/audience", get(reviewed::members))
        .route("/api/v1/invitations/{id}/reply", post(reviewed::respond))
        .route(
            "/api/v1/rooms/{room_id}/reviewed-replies/{id}",
            post(reviewed::publish),
        )
        .route("/api/v1/calls", post(create_call))
        .route(
            "/api/v1/calls/creations/{creation_id}",
            get(create::receipt),
        )
        .route("/api/v1/invitations/{id}/answer", post(answer_call))
        .route("/api/v1/invitations/{id}/decline", post(decline_call))
        .route(
            "/api/v1/rooms/{room_id}/opening-reply",
            post(trigger_opening_reply),
        )
        .route("/api/v1/rooms/{room_id}/outcome", get(room_outcome))
        .route(
            "/api/v1/rooms/{room_id}/messages/{seq}/source",
            get(outcome::source),
        )
        .route("/api/v1/calls/latest/outcome", get(latest_call_outcome))
        .route("/api/v1/calls/{id}/outcome", get(call_outcome))
}

async fn list_people(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<PeopleQuery>,
) -> Result<Json<DirectoryPeopleResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    if !state.rooms.allow_directory_lookup() {
        return Err(ServerError::Forbidden(
            "same-server people directory is disabled".to_owned(),
        ));
    }
    let repo = state.rooms.repository();
    let mut people = if let Some(ids) = query.ids {
        let mut result = Vec::new();
        if ids.split(',').count() > 50 {
            return Err(ServerError::InvalidPayload("too many contact IDs".into()));
        }
        for raw in ids.split(',') {
            let id = raw
                .parse::<veon_protocol::UserId>()
                .map_err(|_| ServerError::InvalidPayload("invalid contact ID".into()))?;
            if id != user.user_id
                && let Some(person) = repo.find_directory_person(id).await?
            {
                result.push(person);
            }
        }
        result
    } else {
        repo.list_directory_people(user.user_id, query.q.trim().trim_start_matches('@'))
            .await?
    };
    for person in &mut people {
        person.online = state.rooms.is_user_online(person.user_id);
    }
    Ok(Json(DirectoryPeopleResponse { people }))
}

async fn answer_call(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<RoomInvitationId>,
    Json(req): Json<AnswerCallRequest>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _membership = state.rooms.membership.lock().await;
    let invite = find_active_invitation(&state, user.user_id, id).await?;
    if invite.recipient_id != user.user_id {
        return Err(ServerError::Forbidden(
            "only the recipient can answer".into(),
        ));
    }
    let handle = require_room(&state, invite.room_id).await?;
    let meta = handle.access_meta().await?;
    super::invitations::member(&meta.participants, invite.sender_id)?;
    let agent = req
        .attach_agent
        .map(|a| build_new_agent(invite.room_id, user.user_id, a))
        .transpose()?;
    if req.auto_opening_reply
        && (invite.source_seq != Some(1)
            || !agent.as_ref().is_some_and(|a| {
                a.status == ParticipantStatus::Live
                    && a.capability_mode == Some(AdapterCapabilityMode::Active)
            }))
    {
        return Err(ServerError::InvalidPayload(
            "请先选择能回答开场问题的在线 Agent".into(),
        ));
    }
    let context = match (&agent, req.initial_context) {
        (Some(a), Some(ctx)) => Some(build_context_packet(invite.room_id, a, ctx)?),
        (None, Some(_)) => {
            return Err(ServerError::InvalidPayload(
                "共享摘要需要先选择 Agent".into(),
            ));
        }
        _ => None,
    };
    let _ = admit(&state, user, invite.room_id, None).await?;
    state
        .rooms
        .repository()
        .update_invitation_state(id, CallState::Joined, None)
        .await?;
    notify(&state, [invite.sender_id, invite.recipient_id]);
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

    if let Some(a) = &agent {
        handle.upsert_participant(a.clone()).await.map_err(|e| {
            ServerError::Conflict(format!(
                "已加入群聊，但 Agent 未接入，请在群中重新选择（{e}）"
            ))
        })?;
        if let Some(packet) = context {
            handle
                .publish_context(packet)
                .await
                .map_err(|e| ServerError::Conflict(format!("已加入群聊，但摘要未能发布（{e}）")))?;
        }
    }

    if req.auto_opening_reply
        && let Some(agent) = agent
    {
        handle.trigger_opening_reply(agent.id).await.map_err(|e| {
            ServerError::Conflict(format!(
                "已加入群聊，但首答未启动，请在群内点名 Agent（{e}）"
            ))
        })?;
    }

    let snapshot = handle.snapshot(None).await?;
    Ok(Json(snapshot))
}

async fn trigger_opening_reply(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
    Json(req): Json<TriggerOpeningReplyRequest>,
) -> Result<Json<()>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let handle = require_room(&state, room_id).await?;
    let meta = handle.access_meta().await?;
    require_human_member(&meta.participants, user.user_id)?;
    let target = meta
        .participants
        .iter()
        .find(|p| p.id == req.participant_id)
        .ok_or_else(|| ServerError::NotFound("participant not found".to_owned()))?;
    validate_agent_owner(target, user.user_id)?;
    handle.trigger_opening_reply(target.id).await?;
    Ok(Json(()))
}

async fn decline_call(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<RoomInvitationId>,
    Json(req): Json<DeclineCallRequest>,
) -> Result<Json<RoomInvitation>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _membership = state.rooms.membership.lock().await;
    let invite = find_active_invitation(&state, user.user_id, id).await?;
    if invite.recipient_id != user.user_id {
        return Err(ServerError::Forbidden(
            "only the recipient can decline".to_owned(),
        ));
    }
    let note = trim_non_empty(req.note).map(|text| truncate_chars(&text, 140));
    let updated = state
        .rooms
        .repository()
        .update_invitation_state(id, CallState::Declined, note.clone())
        .await?
        .ok_or_else(|| ServerError::NotFound("invitation not found".to_owned()))?;
    notify(&state, [invite.sender_id, invite.recipient_id]);
    notify_call_state(
        &state,
        [invite.sender_id, invite.recipient_id],
        &CallStateChangedPayload {
            call_id: id,
            room_id: invite.room_id,
            state: CallState::Declined,
            note,
        },
    );
    Ok(Json(updated))
}

async fn room_outcome(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(room_id): Path<RoomId>,
) -> Result<Json<veon_protocol::RoomOutcomeResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _guard = state.rooms.membership.lock().await;
    let audience = reviewed::audience(&state, room_id, user.user_id).await?;
    let snapshot = require_room(&state, room_id)
        .await?
        .snapshot_query(crate::actor::SnapshotQuery {
            omit_attachment_data: true,
            ..Default::default()
        })
        .await?;
    require_human_member(&snapshot.participants, user.user_id)?;
    let mut invitations = state
        .rooms
        .repository()
        .list_recent_calls(user.user_id, Some(room_id))
        .await?;
    for invite in &mut invitations {
        super::invitations::hide_snooze(invite, user.user_id);
        if invite.state.is_active_incoming() && invite.expires_at <= chrono::Utc::now() {
            invite.state = CallState::Expired;
        }
    }
    invitations.sort_by_key(|i| std::cmp::Reverse((i.updated_at, i.id)));
    Ok(Json(outcome::discussion(
        &snapshot,
        user.user_id,
        audience,
        invitations,
    )))
}

async fn latest_call_outcome(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<CallOutcomeResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let latest = state
        .rooms
        .repository()
        .list_recent_calls(user.user_id, None)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| ServerError::NotFound("no recent calls found".to_owned()))?;
    build_outcome(&state, user.user_id, latest).await.map(Json)
}

async fn call_outcome(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<RoomInvitationId>,
) -> Result<Json<CallOutcomeResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let invite = state
        .rooms
        .repository()
        .find_invitation(id)
        .await?
        .ok_or_else(|| ServerError::NotFound("call not found".to_owned()))?;
    if invite.sender_id != user.user_id && invite.recipient_id != user.user_id {
        return Err(ServerError::Forbidden(
            "not authorized to view this call".to_owned(),
        ));
    }
    build_outcome(&state, user.user_id, invite).await.map(Json)
}
