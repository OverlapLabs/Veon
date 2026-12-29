use std::collections::HashSet;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use chrono::{Duration, Utc};
use sha2::{Digest, Sha256};
use veon_protocol::{
    CallState, CallStateChangedPayload, CreateCallRequest, CreateCallResponse, MessageId,
    MessageKind, ParticipantId, ParticipantKind, ParticipantStatus, RoomCreationId, RoomId,
    RoomInvitation, RoomInvitationId, RoomMessage, RoomMode, UserId,
};

use super::outcome::{check_cooldown, format_opening_card, human_participant, sanitize_brief};
use crate::actor::RoomRegistry;
use crate::auth::AuthenticatedUser;
use crate::error::ServerError;
use crate::http::{AppState, authenticate_headers};
use crate::http_participants::build_new_agent;
use crate::http_rooms::invitations::{hide_snooze, notify, notify_call_state};
use crate::http_rooms::{build_context_packet, require_room, trim_non_empty};
use crate::repo::{CallCreation, DiscussionCreation};

pub(super) async fn create_call(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateCallRequest>,
) -> Result<Json<CreateCallResponse>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    if !state.rooms.allow_directory_lookup() {
        return Err(ServerError::Forbidden(
            "same-server calls require directory lookup".into(),
        ));
    }
    let recipients = recipients(&req, user.user_id)?;
    let digest =
        Sha256::digest(serde_json::to_vec(&req).map_err(|e| ServerError::Internal(e.to_string()))?)
            .into();
    let _membership = state.rooms.membership.lock().await;
    let repo = state.rooms.repository();
    if let Some(key) = req.creation_id
        && let Some(id) = repo.created_room(user.user_id, key).await?
    {
        return replay(&state, user.user_id, id, Some(digest)).await;
    }
    for &recipient in &recipients {
        if repo.find_directory_person(recipient).await?.is_none() {
            return Err(ServerError::NotFound("recipient not found".into()));
        }
        check_cooldown(repo.as_ref(), user.user_id, recipient).await?;
    }
    dispatch(&state, user, req, recipients, digest).await
}

fn recipients(req: &CreateCallRequest, owner: UserId) -> Result<Vec<UserId>, ServerError> {
    if req.title.trim().is_empty() || req.opening_brief.question.trim().is_empty() {
        return Err(ServerError::InvalidPayload("群名和开场问题不能为空".into()));
    }
    if req.sender_agent.is_none() && req.sender_context.is_some() {
        return Err(ServerError::InvalidPayload(
            "共享摘要需要先选择 Agent".into(),
        ));
    }
    let mut ids = vec![req.recipient_id];
    ids.extend_from_slice(req.additional_recipients.as_deref().unwrap_or_default());
    if ids.len() > 8
        || ids.contains(&owner)
        || ids.iter().collect::<HashSet<_>>().len() != ids.len()
    {
        return Err(ServerError::InvalidPayload(
            "请选择 1 至 8 位不同的队友，不含本人".into(),
        ));
    }
    Ok(ids)
}

async fn dispatch(
    state: &AppState,
    user: AuthenticatedUser,
    req: CreateCallRequest,
    recipients: Vec<UserId>,
    digest: [u8; 32],
) -> Result<Json<CreateCallResponse>, ServerError> {
    let title = req.title.trim().to_owned();
    let summary = RoomRegistry::new_summary(title.clone(), RoomMode::Standalone, 2, user.user_id);
    let creator = human_participant(summary.id, user.user_id, user.display_name.clone());
    let question = req.opening_brief.question.trim().to_owned();
    let brief = sanitize_brief(req.opening_brief, &question);
    let mut messages = vec![card(
        summary.id,
        creator.id,
        MessageKind::OpeningCard,
        format_opening_card(&brief),
    )];
    let mut agent = req
        .sender_agent
        .map(|a| build_new_agent(summary.id, user.user_id, a))
        .transpose()?;
    if agent
        .as_ref()
        .is_some_and(|a| a.status == ParticipantStatus::Detached)
    {
        return Err(ServerError::InvalidPayload("Agent 已移出群聊".into()));
    }
    let context = if let (Some(a), Some(ctx)) = (&mut agent, req.sender_context) {
        let mut packet = build_context_packet(summary.id, a, ctx)?;
        packet.version = 1;
        a.has_approved_context = true;
        let mut note = card(
            summary.id,
            a.id,
            MessageKind::ContextCard,
            packet.summary.clone(),
        );
        note.seq = 2;
        note.referenced_files.clone_from(&packet.files);
        messages.push(note);
        Some(packet)
    } else {
        None
    };
    let now = Utc::now();
    let label = trim_non_empty(req.sender_agent_label);
    let invitations: Vec<_> = recipients
        .into_iter()
        .map(|recipient_id| RoomInvitation {
            id: RoomInvitationId::new(),
            room_id: summary.id,
            room_title: title.clone(),
            sender_id: user.user_id,
            sender_name: user.display_name.clone(),
            recipient_id,
            expires_at: now + Duration::days(1),
            state: CallState::Ringing,
            sender_agent_label: label.clone(),
            opening_brief: Some(brief.clone()),
            source_seq: Some(1),
            decline_note: None,
            updated_at: Some(now),
        })
        .collect();
    let id = state
        .rooms
        .repository()
        .create_call(CallCreation {
            discussion: DiscussionCreation {
                room: &summary,
                creator: &creator,
                creation_id: req.creation_id,
            },
            agent: agent.as_ref(),
            context: context.as_ref(),
            messages: &messages,
            invitations: &invitations,
            digest,
        })
        .await?;
    if id != summary.id {
        return replay(state, user.user_id, id, Some(digest)).await;
    }
    for call in &invitations {
        let users = [call.sender_id, call.recipient_id];
        notify(state, users);
        notify_call_state(
            state,
            users,
            &CallStateChangedPayload {
                call_id: call.id,
                room_id: id,
                state: CallState::Ringing,
                note: None,
            },
        );
    }
    response(state, user.user_id, id, invitations).await
}

fn card(room_id: RoomId, author: ParticipantId, kind: MessageKind, content: String) -> RoomMessage {
    RoomMessage {
        id: MessageId::new(),
        room_id,
        seq: 1,
        sender_participant_id: Some(author),
        kind,
        content,
        attachments: vec![],
        referenced_files: vec![],
        mentions: vec![],
        turn_run_id: None,
        reply_to_seq: None,
        turn_input_seq: None,
        decision_id: None,
        is_interrupted: false,
        abort_reason: None,
        turn_context: None,
        created_at: Utc::now(),
    }
}

// A missing response must never require another write. Only the creator can
// recover a dispatch, and a former member cannot use it to read the group.
pub(super) async fn receipt(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(key): Path<RoomCreationId>,
) -> Result<Json<Option<CreateCallResponse>>, ServerError> {
    let user = authenticate_headers(&state, &headers).await?;
    let _membership = state.rooms.membership.lock().await;
    let Some(id) = state
        .rooms
        .repository()
        .created_room(user.user_id, key)
        .await?
    else {
        return Ok(Json(None));
    };
    let Json(created) = replay(&state, user.user_id, id, None).await?;
    Ok(Json(Some(created)))
}

async fn replay(
    state: &AppState,
    owner: UserId,
    id: RoomId,
    digest: Option<[u8; 32]>,
) -> Result<Json<CreateCallResponse>, ServerError> {
    let repo = state.rooms.repository();
    let receipt = repo
        .call_receipt(id)
        .await?
        .filter(|r| digest.is_none_or(|value| r.digest == value))
        .ok_or_else(|| {
            ServerError::Conflict("本次请求与先前的群聊或收件人不一致，请重新确认".into())
        })?;
    let mut invitations = vec![];
    for key in receipt.invitations {
        let mut invite = repo
            .find_invitation(key)
            .await?
            .filter(|i| i.room_id == id && i.sender_id == owner)
            .ok_or_else(|| ServerError::Conflict("邀请已失效，请核对原群聊".into()))?;
        hide_snooze(&mut invite, owner);
        if invite.expires_at <= Utc::now() && invite.state.is_active_incoming() {
            invite.state = CallState::Expired;
        }
        invitations.push(invite);
    }
    response(state, owner, id, invitations).await
}

async fn response(
    state: &AppState,
    owner: UserId,
    id: RoomId,
    invitations: Vec<RoomInvitation>,
) -> Result<Json<CreateCallResponse>, ServerError> {
    let room = require_room(state, id).await?.snapshot(None).await?;
    if !room.participants.iter().any(|p| {
        p.owner_user_id == owner
            && p.kind == ParticipantKind::Human
            && p.status != ParticipantStatus::Detached
    }) {
        return Err(ServerError::Forbidden("已不在此群聊".into()));
    }
    let call = invitations
        .first()
        .cloned()
        .ok_or_else(|| ServerError::Conflict("邀请已失效".into()))?;
    Ok(Json(CreateCallResponse {
        room,
        call,
        invitations,
    }))
}
