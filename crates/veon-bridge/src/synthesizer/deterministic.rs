use std::collections::HashSet;

use async_trait::async_trait;
use veon_protocol::{
    AgentActionItem, AiProvenance, DecisionKind, MessageId, ParticipantKind, ParticipantStatus,
    RejectedOption,
};

use super::checkpoint::summary_lead;
use super::sources::{Member, Message, Sources, scrub};
use crate::error::BridgeError;
use crate::synthesizer::roadmap::synthesize_roadmap_patch_deterministic;
use crate::synthesizer::{
    CheckpointSynthesisInput, DecisionSynthesisInput, RoadmapSynthesisInput, SynthesizedCheckpoint,
    SynthesizedDecisionDraft, SynthesizedRoadmapPatch, Synthesizer,
};

/// Zero-dependency, strictly local heuristic synthesizer (`synthesizer: "local_runner"`).
#[derive(Debug, Clone, Default)]
pub struct DeterministicLocalSynthesizer;

#[async_trait]
impl Synthesizer for DeterministicLocalSynthesizer {
    async fn synthesize_decision_draft(
        &self,
        input: &DecisionSynthesisInput,
    ) -> Result<SynthesizedDecisionDraft, BridgeError> {
        Ok(draft(&Sources::scoped(input)?))
    }

    async fn synthesize_checkpoint_summary(
        &self,
        input: &CheckpointSynthesisInput,
    ) -> Result<SynthesizedCheckpoint, BridgeError> {
        Ok(super::checkpoint::summarize(input))
    }

    async fn synthesize_roadmap_patch(
        &self,
        input: &RoadmapSynthesisInput,
    ) -> Result<SynthesizedRoadmapPatch, BridgeError> {
        Ok(synthesize_roadmap_patch_deterministic(input))
    }
}

pub(super) fn draft(input: &Sources) -> SynthesizedDecisionDraft {
    let relevant = &input.messages;
    let mut seen = HashSet::new();
    let referenced_files: Vec<String> = relevant
        .iter()
        .flat_map(|m| &m.referenced_files)
        .filter(|f| seen.insert(*f))
        .take(32)
        .cloned()
        .collect();
    let evidence_refs = referenced_files
        .iter()
        .take(8)
        .cloned()
        .chain(
            input
                .approved_l0
                .iter()
                .map(|ctx| format!("l0:{}:v{}", ctx.id, ctx.version)),
        )
        .collect();
    let source_message_ids: Vec<MessageId> = relevant.iter().map(|m| m.id).collect();
    let title = derive_title(&input.room_title, relevant);
    let content = derive_conclusion(relevant);
    let rejected_options = extract_rejected_options(relevant);
    let agent_actions = extract_agent_actions(relevant, &input.participants);
    let decision_kind = infer_decision_kind(&referenced_files, &content);

    let mut inferred_fields = vec!["decision_kind".to_owned()];
    if !rejected_options.is_empty() {
        inferred_fields.push("rejected_options".to_owned());
    }
    if !agent_actions.is_empty() {
        inferred_fields.push("agent_actions".to_owned());
    }

    SynthesizedDecisionDraft {
        title: scrub(&title),
        content: scrub(&content),
        decision_kind,
        source_message_ids: source_message_ids.clone(),
        referenced_files,
        rejected_options,
        agent_actions,
        ai_provenance: AiProvenance {
            synthesizer: "local_runner".to_owned(),
            synthesizer_participant_id: None,
            source_checkpoint_id: input.source_checkpoint_id,
            source_message_ids,
            evidence_refs,
            inferred_fields,
            confidence: if relevant.is_empty() { 0.45 } else { 0.78 },
            diff_summary: input.coverage.clone(),
        },
    }
}

fn derive_title(room_title: &str, messages: &[Message]) -> String {
    for message in messages {
        let lead = if message.is_summary {
            summary_lead(&message.content)
        } else {
            &message.content
        };
        let sentence = first_sentence(lead, 64);
        if !sentence.is_empty() {
            return sentence;
        }
    }
    format!("{room_title} 决策草案")
}

fn derive_conclusion(messages: &[Message]) -> String {
    if messages.is_empty() {
        return "待补充核心结论与接口契约。".to_owned();
    }
    // Sources already enforces the message and character budgets. Preserve
    // complete statements and their order, including objections and questions.
    messages
        .iter()
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn extract_rejected_options(messages: &[Message]) -> Vec<RejectedOption> {
    let markers = [
        "不采用",
        "排除",
        "否决",
        "放弃",
        "rejected",
        "avoid ",
        "do not use",
    ];
    let mut out = Vec::new();
    for msg in messages.iter().filter(|m| !m.is_summary && !m.truncated) {
        for line in msg.content.lines() {
            let trimmed = line.trim().trim_start_matches(['-', '*', '•']).trim();
            let lower = trimmed.to_ascii_lowercase();
            if trimmed.len() >= 6
                && !trimmed.contains(['?', '？'])
                && markers.iter().any(|m| lower.starts_with(m))
            {
                out.push(RejectedOption {
                    option: scrub(&first_sentence(trimmed, 80)),
                    reason: scrub(&first_sentence(trimmed, 160)),
                });
                if out.len() >= 5 {
                    return out;
                }
            }
        }
    }
    out
}

fn extract_agent_actions(messages: &[Message], participants: &[Member]) -> Vec<AgentActionItem> {
    let mut actions = Vec::new();
    for message in messages.iter().filter(|m| !m.is_summary && !m.truncated) {
        for line in message.content.lines() {
            let line = line.trim().trim_start_matches(['-', '*', '•']).trim();
            if line.contains(['?', '？']) {
                continue;
            }
            let Some((name, task)) = [
                "负责",
                " is responsible for ",
                " owns ",
                " am responsible for ",
            ]
            .iter()
            .find_map(|marker| line.split_once(marker)) else {
                continue;
            };
            let name = name
                .trim()
                .trim_start_matches('由')
                .trim()
                .trim_start_matches('@');
            let task = task.trim_start_matches([' ', '：', ':']);
            if task.is_empty() || name.is_empty() {
                continue;
            }
            let mut matches = participants.iter().filter(|p| {
                if matches!(name, "我" | "我来" | "I") {
                    return Some(p.participant_id) == message.sender_participant_id;
                }
                name == p.display_name
                    && (message.mentions.is_empty() || message.mentions.contains(&p.participant_id))
            });
            let Some(agent) = matches.next() else {
                continue;
            };
            if matches.next().is_some()
                || agent.kind != ParticipantKind::Agent
                || agent.status != ParticipantStatus::Live
            {
                continue;
            }
            actions.push(AgentActionItem {
                id: None,
                participant_id: Some(agent.participant_id),
                owner_user_id: Some(agent.owner_user_id),
                title: first_sentence(task, 64),
                target_modules: message.referenced_files.iter().take(6).cloned().collect(),
                expected_output: first_sentence(task, 160),
                boundary: None,
                track_in_roadmap: None,
            });
        }
    }
    actions
}

fn infer_decision_kind(files: &[String], content: &str) -> DecisionKind {
    let lower = content.to_ascii_lowercase();
    if files.iter().any(|f| f.contains("migrations/"))
        || lower.contains("migration")
        || lower.contains("架构")
        || lower.contains("schema")
    {
        DecisionKind::ArchitectureMigration
    } else if files
        .iter()
        .any(|f| f.contains("protocol") || f.contains("api/"))
        || lower.contains("api")
        || lower.contains("契约")
        || lower.contains("接口")
    {
        DecisionKind::ApiContract
    } else {
        DecisionKind::Implementation
    }
}

pub(super) fn first_sentence(text: &str, max_chars: usize) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with("```"))
        .unwrap_or("");
    let cleaned = line.trim_start_matches(['#', '-', '>', ' ']).trim();
    let cleaned = cleaned.strip_prefix("* ").unwrap_or(cleaned);
    let cleaned = cleaned
        .strip_prefix("**")
        .and_then(|s| s.strip_suffix("**"))
        .unwrap_or(cleaned)
        .trim();
    let mut chars = cleaned.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}
