mod outcome;

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{Duration, Utc};
use serde::Deserialize;
use veon_protocol::{
    AnswerCallRequest, CallOutcomeResponse, CallState, CallStateChangedPayload, CreateCallRequest,
    CreateCallResponse, DeclineCallRequest, DirectoryPeopleResponse, ParticipantId,
    ParticipantStatus, ParticipantSummary, RoomId, RoomInvitation, RoomInvitationId, RoomMode,
    RoomSnapshotPayload,
};

use super::invitations::{find as find_active_invitation, notify, notify_call_state};
use super::join::admit;
use super::{
    build_context_packet, require_human_member, require_room, trim_non_empty, validate_agent_owner,
};
use crate::actor::RoomRegistry;
use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_participants::build_new_agent;
use crate::repo::DiscussionCreation;
use outcome::{
    build_outcome, check_cooldown, format_opening_card, human_participant, sanitize_brief,
    truncate_chars,
};

const CALL_DEFAULT_TURN_LIMIT: u8 = 2;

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
        .route("/api/v1/calls", post(create_call))
        .route("/api/v1/invitations/{id}/answer", post(answer_call))
        .route("/api/v1/invitations/{id}/decline", post(decline_call))
        .route(
            "/api/v1/rooms/{room_id}/opening-reply",
            post(trigger_opening_reply),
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

async fn create_call(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateCallRequest>,
) -> Result<Json<CreateCallResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    if !state.rooms.allow_directory_lookup() {
        return Err(ServerError::Forbidden(
            "same-server calls require directory lookup".to_owned(),
        ));
    }
    let title = req.title.trim().to_owned();
    let question = req.opening_brief.question.trim().to_owned();
    if title.is_empty() || question.is_empty() {
        return Err(ServerError::InvalidPayload(
            "call title and opening question cannot be empty".to_owned(),
        ));
    }
    if req.recipient_id == user.user_id {
        return Err(ServerError::InvalidPayload(
            "cannot call yourself".to_owned(),
        ));
    }
    let repo = state.rooms.repository();
    if repo
        .find_directory_person(req.recipient_id)
        .await?
        .is_none()
    {
        return Err(ServerError::NotFound("recipient not found".to_owned()));
    }
    check_cooldown(repo.as_ref(), user.user_id, req.recipient_id).await?;

    let summary = RoomRegistry::new_summary(
        title.clone(),
        RoomMode::Standalone,
        CALL_DEFAULT_TURN_LIMIT,
        user.user_id,
    );
    let creator = human_participant(summary.id, user.user_id, user.display_name.clone());
    let room_id = repo
        .create_discussion(DiscussionCreation {
            room: &summary,
            creator: &creator,
            creation_id: req.creation_id,
        })
        .await?;
    let handle = require_room(&state, room_id).await?;

    if let Some(agent_req) = req.sender_agent {
        let agent = build_new_agent(room_id, user.user_id, agent_req)?;
        let saved_agent = handle.upsert_participant(agent).await?;
        if let Some(ctx_req) = req.sender_context {
            let packet = build_context_packet(room_id, &saved_agent, ctx_req)?;
            let _ = handle.publish_context(packet).await?;
        }
    }

    let brief = sanitize_brief(req.opening_brief, &question);
    let _ = handle
        .post_opening_card(creator.id, format_opening_card(&brief))
        .await?;

    let now = Utc::now();
    let call = repo
        .invite_teammate(RoomInvitation {
            id: RoomInvitationId::new(),
            room_id,
            room_title: title,
            sender_id: user.user_id,
            sender_name: user.display_name,
            recipient_id: req.recipient_id,
            expires_at: now + Duration::days(1),
            state: CallState::Ringing,
            sender_agent_label: trim_non_empty(req.sender_agent_label),
            opening_brief: Some(brief),
            decline_note: None,
            updated_at: Some(now),
        })
        .await?;
    notify(&state, [call.sender_id, call.recipient_id]);
    notify_call_state(
        &state,
        [call.sender_id, call.recipient_id],
        &CallStateChangedPayload {
            call_id: call.id,
            room_id,
            state: CallState::Ringing,
            note: None,
        },
    );
    let room = handle.snapshot(None).await?;
    Ok(Json(CreateCallResponse { room, call }))
}

async fn answer_call(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<RoomInvitationId>,
    Json(req): Json<AnswerCallRequest>,
) -> Result<Json<RoomSnapshotPayload>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let invite = {
        let _membership = state.rooms.membership.lock().await;
        let invite = find_active_invitation(&state, user.user_id, id).await?;
        if invite.recipient_id != user.user_id {
            return Err(ServerError::Forbidden(
                "only the recipient can answer".to_owned(),
            ));
        }
        let _ = admit(&state, user.clone(), invite.room_id, None).await?;
        let _ = state
            .rooms
            .repository()
            .update_invitation_state(id, CallState::Joined, None)
            .await?;
        invite
    };

    let handle = require_room(&state, invite.room_id).await?;
    let mut attached_agent: Option<ParticipantSummary> = None;
    if let Some(agent_req) = req.attach_agent {
        let agent = build_new_agent(invite.room_id, user.user_id, agent_req)?;
        let saved = handle.upsert_participant(agent).await?;
        if let Some(ctx_req) = req.initial_context {
            let packet = build_context_packet(invite.room_id, &saved, ctx_req)?;
            let _ = handle.publish_context(packet).await?;
        }
        attached_agent = Some(saved);
    }

    let note = attached_agent
        .as_ref()
        .map(|a| format!("{} 已带 {} 接入", user.display_name, a.display_name));
    notify(&state, [invite.sender_id, invite.recipient_id]);
    notify_call_state(
        &state,
        [invite.sender_id, invite.recipient_id],
        &CallStateChangedPayload {
            call_id: id,
            room_id: invite.room_id,
            state: CallState::Joined,
            note,
        },
    );

    if req.auto_opening_reply
        && let Some(agent) = attached_agent
        && agent.status == ParticipantStatus::Live
    {
        let _ = handle.trigger_opening_reply(agent.id).await;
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
    if target.status == ParticipantStatus::Live {
        let _ = handle.trigger_opening_reply(target.id).await;
    }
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

async fn latest_call_outcome(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<CallOutcomeResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let latest = state
        .rooms
        .repository()
        .list_recent_calls(user.user_id)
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
