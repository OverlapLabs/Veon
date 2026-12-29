use std::collections::HashMap;

use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use chrono::{Duration, Utc};
use std::sync::Arc;
use veon_protocol::{
    AgentActionItem, CallOpeningBrief, CallOutcomeDecision, CallOutcomeResponse, CallReply,
    MessageKind, MessagePosition, MessageSource, ParticipantId, ParticipantKind, ParticipantStatus,
    ParticipantSummary, RoomId, RoomInvitation, RoomMessage, RoomSnapshotPayload, UserId,
};

use crate::error::ServerError;
use crate::http::AppState;
use crate::http_rooms::trim_non_empty;
use crate::repo::RoomRepository;

const CALL_COOLDOWN_MINUTES: i64 = 10;

pub(in crate::http_rooms) async fn check_cooldown(
    repo: &dyn RoomRepository,
    sender: UserId,
    recipient: UserId,
) -> Result<(), ServerError> {
    let window = Duration::minutes(CALL_COOLDOWN_MINUTES);
    let since = Utc::now() - window;
    if repo
        .recent_cooldown(sender, recipient, since)
        .await?
        .is_some()
    {
        return Err(ServerError::RateLimited("邀请频率过高，请稍后再试".into()));
    }
    Ok(())
}

pub(super) async fn build_outcome(
    state: &AppState,
    viewer: UserId,
    mut invite: RoomInvitation,
) -> Result<CallOutcomeResponse, ServerError> {
    crate::http_rooms::invitations::hide_snooze(&mut invite, viewer);
    let mut outcome = CallOutcomeResponse {
        call_id: invite.id,
        room_id: invite.room_id,
        room_title: invite.room_title,
        state: if invite.state.is_active_incoming() && invite.expires_at <= Utc::now() {
            veon_protocol::CallState::Expired
        } else {
            invite.state
        },
        decline_note: invite.decline_note,
        opening_question: invite.opening_brief.map(|b| b.question).unwrap_or_default(),
        latest_decision: None,
        recent_facts: vec![],
        replies: vec![],
        updated_at: invite.updated_at.unwrap_or(invite.expires_at),
    };
    let Some(handle) = state.rooms.get_room(invite.room_id).await? else {
        return Ok(outcome);
    };
    let snap = handle
        .snapshot_query(crate::actor::SnapshotQuery {
            omit_attachment_data: true,
            ..Default::default()
        })
        .await?;
    // An invitation grants access to its brief, never to the room on its own.
    if !snap.participants.iter().any(|p| {
        p.kind == ParticipantKind::Human
            && p.owner_user_id == viewer
            && p.status != ParticipantStatus::Detached
    }) {
        return Ok(outcome);
    }
    outcome.room_title.clone_from(&snap.room.title);
    outcome.replies = discussion_replies(&snap);
    if let Some(last) = outcome.replies.last() {
        outcome.updated_at = last.created_at.max(outcome.updated_at);
    }
    outcome.recent_facts = outcome
        .replies
        .iter()
        .map(|r| format!("#{} {} · {}", r.seq, r.author, r.content))
        .collect();
    let (decision, confirmed) = decision(&snap, viewer);
    if let Some(at) = confirmed {
        outcome.updated_at = outcome.updated_at.max(at);
    }
    outcome.latest_decision = decision;
    Ok(outcome)
}

pub(super) fn discussion(
    snap: &RoomSnapshotPayload,
    viewer: UserId,
    audience: veon_protocol::CallAudience,
    invitations: Vec<RoomInvitation>,
) -> veon_protocol::RoomOutcomeResponse {
    let (latest_decision, confirmed) = decision(snap, viewer);
    let replies = discussion_replies(snap);
    let updated_at = replies
        .last()
        .map(|r| r.created_at)
        .into_iter()
        .chain(confirmed)
        .chain(invitations.iter().filter_map(|i| i.updated_at))
        .fold(snap.room.updated_at, std::cmp::max);
    veon_protocol::RoomOutcomeResponse {
        room_id: snap.room.id,
        room_title: snap.room.title.clone(),
        room_state: snap.room.state,
        opening: snap
            .messages
            .iter()
            .find(|m| m.kind == MessageKind::OpeningCard)
            .map(|m| m.content.clone()),
        audience,
        invitations,
        latest_decision,
        replies,
        updated_at,
    }
}

fn decision(
    snap: &RoomSnapshotPayload,
    viewer: UserId,
) -> (Option<CallOutcomeDecision>, Option<chrono::DateTime<Utc>>) {
    let Some(d) = snap
        .decisions
        .iter()
        .rev()
        .find(|d| d.status.is_effective_baseline())
    else {
        return (None, None);
    };
    (
        Some(CallOutcomeDecision {
            decision_id: d.id,
            version: d.version,
            title: d.title.clone(),
            content: d.content.clone(),
            rejected_options: d
                .rejected_options
                .iter()
                .map(|r| format!("{}（{}）", r.option, r.reason))
                .collect(),
            my_next_steps: personal_steps(&d.agent_actions, viewer),
        }),
        d.confirmed_at,
    )
}

fn personal_steps(actions: &[AgentActionItem], viewer: UserId) -> Vec<String> {
    actions
        .iter()
        .filter(|a| a.owner_user_id == Some(viewer))
        .map(format_action_step)
        .collect()
}

fn discussion_replies(snap: &RoomSnapshotPayload) -> Vec<CallReply> {
    let authors: HashMap<_, _> = snap.participants.iter().map(|p| (p.id, p)).collect();
    let mut replies: Vec<_> = snap
        .messages
        .iter()
        .rev()
        .filter(|m| {
            m.kind == MessageKind::Chat && !m.is_interrupted && !m.content.trim().is_empty()
        })
        .filter_map(|m| {
            let author = authors.get(&m.sender_participant_id?)?;
            Some(quote(m, author, truncate_chars(m.content.trim(), 500)))
        })
        .take(12)
        .collect();
    replies.reverse();
    replies
}

fn quote(m: &RoomMessage, author: &ParticipantSummary, content: String) -> CallReply {
    CallReply {
        seq: m.seq,
        author: author.display_name.clone(),
        kind: author.kind,
        owner_user_id: author.owner_user_id,
        content,
        reply_to_seq: m.reply_to_seq,
        created_at: m.created_at,
    }
}

// Resolve a citation again on each read. No files, private bindings, adjacent
// messages or decision drafts are included, even for the author.
pub(super) async fn source(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(pos): Path<MessagePosition>,
) -> Result<Json<MessageSource>, ServerError> {
    let user = crate::http::authenticate_headers(&state, &headers).await?;
    let snapshot = super::require_room(&state, pos.room_id)
        .await?
        .snapshot_query(crate::actor::SnapshotQuery {
            after_seq: Some(pos.seq.saturating_sub(1)),
            limit: Some(1),
            omit_attachment_data: true,
            ..Default::default()
        })
        .await?;
    crate::http_rooms::invitations::member(&snapshot.participants, user.user_id)?;
    let missing = || ServerError::NotFound("消息不可用".into());
    let message = snapshot
        .messages
        .iter()
        .find(|m| {
            m.seq == pos.seq
                && m.room_id == pos.room_id
                && !m.is_interrupted
                && matches!(m.kind, MessageKind::Chat | MessageKind::OpeningCard)
        })
        .ok_or_else(missing)?;
    let author = snapshot
        .participants
        .iter()
        .find(|p| Some(p.id) == message.sender_participant_id)
        .ok_or_else(missing)?;
    Ok(Json(MessageSource {
        room_id: pos.room_id,
        message: quote(message, author, message.content.clone()),
    }))
}

fn format_action_step(item: &AgentActionItem) -> String {
    let title = item.title.trim();
    let output = item.expected_output.trim();
    if output.is_empty() || output == title {
        title.to_owned()
    } else {
        format!("{title}：{output}")
    }
}

pub(super) fn human_participant(
    room_id: RoomId,
    user_id: UserId,
    name: String,
) -> ParticipantSummary {
    ParticipantSummary {
        id: ParticipantId::new(),
        room_id,
        kind: ParticipantKind::Human,
        display_name: name,
        owner_user_id: user_id,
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
    }
}

pub(super) fn sanitize_brief(brief: CallOpeningBrief, question: &str) -> CallOpeningBrief {
    CallOpeningBrief {
        question: truncate_chars(question, 300),
        evidence: brief
            .evidence
            .into_iter()
            .filter_map(|s| trim_non_empty(Some(s)))
            .take(5)
            .map(|s| truncate_chars(&s, 200))
            .collect(),
        ask: brief
            .ask
            .into_iter()
            .filter_map(|s| trim_non_empty(Some(s)))
            .take(5)
            .map(|s| truncate_chars(&s, 160))
            .collect(),
    }
}

pub(super) fn format_opening_card(brief: &CallOpeningBrief) -> String {
    let mut out = format!("**开场问题**\n{}", brief.question);
    if !brief.evidence.is_empty() {
        out.push_str("\n\n**我方证据**\n");
        for item in &brief.evidence {
            out.push_str("- ");
            out.push_str(item);
            out.push('\n');
        }
    }
    if !brief.ask.is_empty() {
        out.push_str("\n**待判断**\n");
        for item in &brief.ask {
            out.push_str("- ");
            out.push_str(item);
            out.push('\n');
        }
    }
    out.trim_end().to_owned()
}

pub(super) fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_assign_a_team_action_to_an_unassigned_viewer() {
        let me = UserId::new();
        let actions = [
            AgentActionItem {
                title: "Client".into(),
                owner_user_id: Some(me),
                ..Default::default()
            },
            AgentActionItem {
                title: "Shared".into(),
                ..Default::default()
            },
        ];
        assert_eq!(personal_steps(&actions, me), ["Client"]);
        assert_eq!(
            personal_steps(&actions, UserId::new()),
            Vec::<String>::new()
        );
    }
}
