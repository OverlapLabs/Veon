use std::{collections::HashSet, fmt::Write};

use serde::Serialize;
use veon_protocol::{
    AdapterKind, CheckpointId, ContextPacket, ContextPacketId, MessageId, MessageKind,
    ParticipantId, ParticipantKind, ParticipantStatus, RoomId, UserId,
};

use super::{DecisionSynthesisInput, checkpoint::published_summary};
use crate::{BridgeError, scrub_outbound_text};

const MAX_MESSAGES: usize = 96;
const MAX_CHARS: usize = 24_000;

/// The only payload a model may receive. In particular, do not serialize a full
/// room snapshot, message attachments, device data or private session references.
#[derive(Serialize)]
pub(super) struct Sources {
    pub room_title: String,
    pub source_checkpoint_id: Option<CheckpointId>,
    pub room_id: Option<RoomId>,
    pub messages: Vec<Message>,
    pub participants: Vec<Member>,
    pub approved_l0: Vec<ApprovedContext>,
    pub coverage: String,
}

#[derive(Serialize)]
pub(super) struct Message {
    pub id: MessageId,
    seq: i64,
    pub sender_participant_id: Option<ParticipantId>,
    pub mentions: Vec<ParticipantId>,
    pub content: String,
    pub referenced_files: Vec<String>,
    pub is_summary: bool,
    pub truncated: bool,
}

#[derive(Serialize)]
pub(super) struct Member {
    pub participant_id: ParticipantId,
    pub owner_user_id: UserId,
    pub display_name: String,
    pub kind: ParticipantKind,
    pub status: ParticipantStatus,
    pub adapter_kind: Option<AdapterKind>,
    role_tag: Option<String>,
}

#[derive(Serialize)]
pub(super) struct ApprovedContext {
    pub id: ContextPacketId,
    pub version: u32,
    participant_id: ParticipantId,
    captured_at: chrono::DateTime<chrono::Utc>,
    files: Vec<String>,
    summary: String,
}

impl Sources {
    pub fn scoped(input: &DecisionSynthesisInput) -> Result<Self, BridgeError> {
        let anchors: HashSet<_> = input.anchor_message_ids.iter().copied().collect();
        let mut eligible: Vec<_> = input
            .messages
            .iter()
            .filter(|m| {
                matches!(m.kind, MessageKind::Chat | MessageKind::OpeningCard)
                    && !m.is_interrupted
                    && !m.content.trim().is_empty()
                    && (anchors.is_empty() || anchors.contains(&m.id))
            })
            .collect();
        eligible.sort_by_key(|m| m.seq);
        let room_id = eligible.first().map(|m| m.room_id);
        let mut ids = HashSet::new();
        if eligible
            .iter()
            .any(|m| Some(m.room_id) != room_id || !ids.insert(m.id))
        {
            return Err(BridgeError::Internal(
                "讨论消息跨群或存在重复 ID，请重新选择。".to_owned(),
            ));
        }
        let total = eligible.len();
        let mut remaining = MAX_CHARS;
        let mut messages = Vec::new();
        for m in eligible.into_iter().rev().take(MAX_MESSAGES) {
            if remaining == 0 {
                break;
            }
            let summary = published_summary(&m.content);
            let mut content = scrub(summary.unwrap_or(&m.content));
            let mut truncated = false;
            if let Some((end, _)) = content.char_indices().nth(remaining) {
                content.truncate(end);
                truncated = true;
            }
            remaining -= content.chars().count();
            messages.push(Message {
                id: m.id,
                seq: m.seq,
                sender_participant_id: m.sender_participant_id,
                mentions: m.mentions.clone(),
                content,
                is_summary: summary.is_some(),
                truncated,
                referenced_files: m
                    .referenced_files
                    .iter()
                    .filter_map(|path| safe_file(path))
                    .take(16)
                    .collect(),
            });
        }
        messages.reverse();
        let participants = input
            .participants
            .iter()
            .filter(|p| Some(p.room_id) == room_id && p.status != ParticipantStatus::Detached)
            .map(|p| Member {
                participant_id: p.id,
                owner_user_id: p.owner_user_id,
                kind: p.kind,
                status: p.status,
                adapter_kind: p.adapter_kind,
                display_name: scrub(&p.display_name),
                role_tag: p.role_tag.as_deref().map(scrub),
            })
            .collect();
        let coverage = describe_coverage(&messages, anchors.len(), total);
        Ok(Self {
            room_title: scrub(&input.room_title),
            room_id,
            source_checkpoint_id: input.source_checkpoint_id,
            approved_l0: approved_contexts(input, &messages, room_id),
            messages,
            participants,
            coverage,
        })
    }
}

fn describe_coverage(messages: &[Message], anchors: usize, total: usize) -> String {
    let scope = if anchors == 0 { "本轮" } else { "选区" };
    let mut coverage = format!("取自{scope} {} 条消息。", messages.len());
    if anchors > total {
        let _ = write!(coverage, "{} 条选中消息不可用。", anchors - total);
    }
    if let Some(first) = messages.first() {
        if total > messages.len() {
            let _ = write!(
                coverage,
                "已裁剪 #{} 之前的 {} 条消息。",
                first.seq,
                total - messages.len()
            );
        }
        if first.truncated {
            let _ = write!(
                coverage,
                "消息 #{} 已裁剪，仅保留前 {} 字。",
                first.seq,
                first.content.chars().count()
            );
        }
    }
    coverage
}

fn approved_contexts(
    input: &DecisionSynthesisInput,
    messages: &[Message],
    room: Option<RoomId>,
) -> Vec<ApprovedContext> {
    // A later packet cannot be assumed to describe a historical selection.
    if !input.anchor_message_ids.is_empty() {
        return Vec::new();
    }
    let mut contexts = Vec::new();
    for p in &input.participants {
        if Some(p.room_id) != room
            || p.kind != ParticipantKind::Agent
            || p.status == ParticipantStatus::Detached
            || !p.has_approved_context
        {
            continue;
        }
        let Some(ctx) = input
            .contexts
            .iter()
            .filter(|c| c.room_id == p.room_id && c.participant_id == p.id)
            .max_by_key(|c| (c.version, c.approved_at))
        else {
            continue;
        };
        let files = matching_files(ctx, messages);
        if files.is_empty() {
            continue;
        }
        contexts.push(ApprovedContext {
            id: ctx.id,
            participant_id: p.id,
            version: ctx.version,
            captured_at: ctx.captured_at,
            files,
            summary: scrub(&ctx.summary).chars().take(600).collect(),
        });
    }
    contexts
}

fn matching_files(ctx: &ContextPacket, messages: &[Message]) -> Vec<String> {
    ctx.files
        .iter()
        .filter_map(|f| safe_file(f))
        .filter(|f| {
            messages.iter().any(|m| {
                (m.sender_participant_id == Some(ctx.participant_id)
                    || m.mentions.contains(&ctx.participant_id))
                    && (m.referenced_files.contains(f) || m.content.contains(f))
            })
        })
        .take(8)
        .collect()
}

pub(super) fn scrub(text: &str) -> String {
    scrub_outbound_text(text.trim()).redacted_text
}

fn safe_file(path: &str) -> Option<String> {
    let path = path.trim();
    let lower = path.to_ascii_lowercase();
    let sensitive = lower.split('/').any(|part| {
        matches!(
            part,
            ".ssh"
                | ".aws"
                | ".kube"
                | ".gnupg"
                | ".netrc"
                | ".npmrc"
                | "id_rsa"
                | "id_ed25519"
                | "credentials"
                | "credentials.json"
        ) || part.starts_with(".env")
    });
    (!path.is_empty()
        && path.len() <= 256
        && !path.starts_with(['/', '~', '\\'])
        && !path.contains([':', '\\'])
        && !path.split('/').any(|part| part == "..")
        && !sensitive
        && !matches!(
            std::path::Path::new(&lower)
                .extension()
                .and_then(|s| s.to_str()),
            Some("pem" | "key")
        )
        && scrub_outbound_text(path).is_clean())
    .then(|| path.to_owned())
}
