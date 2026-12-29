use std::collections::HashSet;

use chrono::{Duration, Utc};
use veon_protocol::{
    AgentActionItem, CallOpeningBrief, CallOutcomeDecision, CallOutcomeResponse, MessageKind,
    ParticipantId, ParticipantKind, ParticipantStatus, ParticipantSummary, RoomId, RoomInvitation,
    UserId,
};

use crate::error::ServerError;
use crate::http::AppState;
use crate::http_rooms::trim_non_empty;
use crate::repo::RoomRepository;

const CALL_COOLDOWN_MINUTES: i64 = 10;

pub(super) async fn check_cooldown(
    repo: &dyn RoomRepository,
    sender: UserId,
    recipient: UserId,
) -> Result<(), ServerError> {
    let window = Duration::minutes(CALL_COOLDOWN_MINUTES);
    let since = Utc::now() - window;
    if let Some(last) = repo.recent_cooldown(sender, recipient, since).await? {
        let elapsed = Utc::now() - last;
        let remain = (window - elapsed).num_seconds().max(1);
        return Err(ServerError::RateLimited(format!(
            "对方近期已暂缓呼叫，请 {remain} 秒后再试。"
        )));
    }
    Ok(())
}

pub(super) async fn build_outcome(
    state: &AppState,
    viewer: UserId,
    invite: RoomInvitation,
) -> Result<CallOutcomeResponse, ServerError> {
    let opening_question = invite
        .opening_brief
        .as_ref()
        .map(|b| b.question.clone())
        .unwrap_or_default();
    let updated_at = invite.updated_at.unwrap_or(invite.expires_at);
    let Some(handle) = state.rooms.get_room(invite.room_id).await? else {
        return Ok(CallOutcomeResponse {
            call_id: invite.id,
            room_id: invite.room_id,
            room_title: invite.room_title,
            state: invite.state,
            decline_note: invite.decline_note,
            opening_question,
            latest_decision: None,
            recent_facts: Vec::new(),
            updated_at,
        });
    };
    let snap = handle.snapshot(None).await?;
    let latest_decision = snap
        .decisions
        .iter()
        .rev()
        .find(|d| d.status.is_effective_baseline())
        .map(|d| {
            let mine: Vec<String> = d
                .agent_actions
                .iter()
                .filter(|a| a.owner_user_id == Some(viewer))
                .map(format_action_step)
                .collect();
            let my_next_steps = if mine.is_empty() {
                d.agent_actions.iter().map(format_action_step).collect()
            } else {
                mine
            };
            CallOutcomeDecision {
                decision_id: d.id,
                version: d.version,
                title: d.title.clone(),
                content: d.content.clone(),
                rejected_options: d
                    .rejected_options
                    .iter()
                    .map(|r| format!("{}（{}）", r.option, r.reason))
                    .collect(),
                my_next_steps,
            }
        });
    let agent_ids: HashSet<ParticipantId> = snap
        .participants
        .iter()
        .filter(|p| p.kind == ParticipantKind::Agent)
        .map(|p| p.id)
        .collect();
    let mut recent_facts: Vec<String> = snap
        .messages
        .iter()
        .rev()
        .filter(|m| {
            m.kind == MessageKind::Chat
                && !m.is_interrupted
                && m.sender_participant_id
                    .is_some_and(|id| agent_ids.contains(&id))
        })
        .take(4)
        .map(|m| truncate_chars(m.content.trim(), 280))
        .collect();
    recent_facts.reverse();

    Ok(CallOutcomeResponse {
        call_id: invite.id,
        room_id: invite.room_id,
        room_title: snap.room.title,
        state: invite.state,
        decline_note: invite.decline_note,
        opening_question,
        latest_decision,
        recent_facts,
        updated_at,
    })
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
