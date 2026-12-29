use std::sync::Arc;

use super::outcome::{check_cooldown, format_opening_card, human_participant, sanitize_brief};
use crate::actor::RoomRegistry;
use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_participants::build_new_agent;
use crate::http_rooms::invitations::{notify, notify_call_state};
use crate::http_rooms::{build_context_packet, require_room, trim_non_empty};
use crate::repo::DiscussionCreation;
use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use chrono::{Duration, Utc};
use veon_protocol::{
    CallState, CallStateChangedPayload, CreateCallRequest, CreateCallResponse, RoomInvitation,
    RoomInvitationId, RoomMode,
};

const CALL_DEFAULT_TURN_LIMIT: u8 = 2;

pub(super) async fn create_call(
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
