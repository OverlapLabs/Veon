use std::collections::{HashMap, HashSet};

use veon_protocol::{MessageId, MessageKind, ParticipantKind, RoomMessage};

use crate::actor::runtime::RoomActor;
use crate::error::ServerError;

pub(super) struct DecisionHandoffContext {
    pub source_message_ids: Vec<MessageId>,
    pub selected_proposals: Vec<String>,
    pub discussion_summary: String,
    pub agent_conclusions: Vec<String>,
    pub referenced_files: Vec<String>,
}

impl RoomActor {
    pub(super) fn build_decision_handoff_context(
        &self,
        source_message_ids: &[MessageId],
    ) -> Result<DecisionHandoffContext, ServerError> {
        let messages_by_id: HashMap<_, _> = self.messages.iter().map(|m| (m.id, m)).collect();
        let mut unique_source_ids = Vec::new();
        for id in source_message_ids {
            if !messages_by_id.contains_key(id) {
                return Err(ServerError::InvalidPayload(format!(
                    "decision source message {id} does not belong to this room"
                )));
            }
            if !unique_source_ids.contains(id) {
                unique_source_ids.push(*id);
            }
        }

        let selected_proposals = unique_source_ids
            .iter()
            .filter_map(|id| messages_by_id.get(id))
            .map(|message| format_room_message(message))
            .collect();

        let round_start_seq = self
            .checkpoints
            .iter()
            .filter(|checkpoint| checkpoint.resets_context)
            .max_by_key(|checkpoint| checkpoint.created_at)
            .map_or(0, |checkpoint| {
                checkpoint
                    .source_message_ids
                    .iter()
                    .filter_map(|id| messages_by_id.get(id))
                    .map(|message| message.seq)
                    .max()
                    .unwrap_or(0)
            });
        let recent_messages: Vec<_> = self
            .messages
            .iter()
            .rev()
            .filter(|message| {
                message.seq > round_start_seq && message.kind != MessageKind::Decision
            })
            .collect();
        let participant_names: HashMap<_, _> = self
            .participants
            .iter()
            .map(|participant| (participant.id, participant.display_name.as_str()))
            .collect();

        let discussion_lines: Vec<_> = recent_messages
            .iter()
            .rev()
            .map(|message| {
                let sender = message
                    .sender_participant_id
                    .and_then(|id| participant_names.get(&id).copied())
                    .unwrap_or("系统");
                format!("- {sender}: {}", format_room_message(message))
            })
            .collect();
        let discussion_summary = if discussion_lines.is_empty() {
            "暂无可附带的群聊摘要。".to_owned()
        } else {
            discussion_lines.join("\n")
        };

        let mut agent_conclusions: Vec<_> = recent_messages
            .iter()
            .filter(|message| {
                message.sender_participant_id.is_some_and(|id| {
                    self.participants
                        .iter()
                        .any(|p| p.id == id && p.kind == ParticipantKind::Agent)
                }) && message.kind == MessageKind::Chat
            })
            .take(4)
            .map(|message| {
                let sender = message
                    .sender_participant_id
                    .and_then(|id| participant_names.get(&id).copied())
                    .unwrap_or("Agent");
                format!("{sender}: {}", format_room_message(message))
            })
            .collect();
        agent_conclusions.reverse();

        let referenced_files =
            self.collect_referenced_files(&messages_by_id, &unique_source_ids, &recent_messages);

        Ok(DecisionHandoffContext {
            source_message_ids: unique_source_ids,
            selected_proposals,
            discussion_summary,
            agent_conclusions,
            referenced_files,
        })
    }
}

impl RoomActor {
    fn collect_referenced_files(
        &self,
        messages_by_id: &HashMap<MessageId, &RoomMessage>,
        source_ids: &[MessageId],
        round_messages: &[&RoomMessage],
    ) -> Vec<String> {
        let mut referenced_files = Vec::new();
        let mut seen_files = HashSet::new();
        let mut context_messages = Vec::new();
        for id in source_ids {
            if let Some(message) = messages_by_id.get(id)
                && message.kind != MessageKind::Decision
            {
                context_messages.push(*message);
            }
        }
        for message in round_messages {
            if !context_messages
                .iter()
                .any(|candidate| candidate.id == message.id)
            {
                context_messages.push(*message);
            }
        }
        for message in context_messages {
            for file in &message.referenced_files {
                append_file(file, &mut referenced_files, &mut seen_files);
            }
        }
        for context in self.contexts.values() {
            for file in &context.files {
                append_file(file, &mut referenced_files, &mut seen_files);
            }
        }
        referenced_files
    }
}

fn append_file(file: &str, files: &mut Vec<String>, seen: &mut HashSet<String>) {
    let trimmed = file.trim();
    if !trimmed.is_empty() && files.len() < 64 && seen.insert(trimmed.to_owned()) {
        files.push(trimmed.to_owned());
    }
}

fn format_room_message(message: &RoomMessage) -> String {
    let collapsed = message
        .content
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = collapsed.chars();
    let head: String = chars.by_ref().take(1200).collect();
    let text = if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    };
    let attachment_count = message.attachments.len();
    match (text.is_empty(), attachment_count) {
        (true, 0) => "（空消息）".to_owned(),
        (true, n) => format!("[附带 {n} 张图片]"),
        (false, 0) => text,
        (false, n) => format!("{text} [附带 {n} 张图片]"),
    }
}
