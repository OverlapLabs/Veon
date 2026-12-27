use std::collections::{HashMap, HashSet};

use async_trait::async_trait;
use veon_protocol::{
    AgentActionItem, AiProvenance, CheckpointKind, DecisionKind, MessageId, MessageKind,
    ParticipantKind, ParticipantStatus, RejectedOption, RoomMessage,
};

use crate::error::BridgeError;
use crate::scrubber::scrub_outbound_text;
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
        let relevant = select_relevant_messages(&input.messages, &input.anchor_message_ids);
        let source_message_ids: Vec<MessageId> = relevant.iter().map(|m| m.id).collect();
        let referenced_files = collect_files(&relevant, &input.contexts);
        let evidence_refs = collect_evidence_refs(&referenced_files, &input.contexts);

        let title = derive_title(&input.room_title, &relevant);
        let content = derive_conclusion(&relevant);
        let rejected_options = extract_rejected_options(&relevant);
        let agent_actions = extract_agent_actions(&relevant, &input.participants);
        let decision_kind = infer_decision_kind(&referenced_files, &content);

        let mut inferred_fields = vec!["decision_kind".to_owned()];
        if rejected_options.is_empty() {
            inferred_fields.push("rejected_options".to_owned());
        }
        if !agent_actions.is_empty() {
            inferred_fields.push("agent_actions".to_owned());
        }

        let diff_summary = format!(
            "从 {} 条轮次消息提炼决策草案，识别 {} 项否决方案、{} 条分 Agent 行动与 {} 个引用文件。",
            relevant.len(),
            rejected_options.len(),
            agent_actions.len(),
            referenced_files.len()
        );

        Ok(SynthesizedDecisionDraft {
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
                diff_summary,
            },
        })
    }

    async fn synthesize_checkpoint_summary(
        &self,
        input: &CheckpointSynthesisInput,
    ) -> Result<SynthesizedCheckpoint, BridgeError> {
        let chat_msgs: Vec<&RoomMessage> = input
            .messages
            .iter()
            .filter(|m| m.kind == MessageKind::Chat && !m.content.trim().is_empty())
            .collect();
        let source_message_ids: Vec<MessageId> = chat_msgs.iter().map(|m| m.id).collect();
        let names: HashMap<_, _> = input
            .participants
            .iter()
            .map(|p| (p.id, p.display_name.as_str()))
            .collect();

        let title = checkpoint_default_title(input.kind).to_owned();
        let summary_lines: Vec<String> = chat_msgs
            .iter()
            .rev()
            .take(5)
            .rev()
            .map(|m| {
                let author = m
                    .sender_participant_id
                    .and_then(|id| names.get(&id).copied())
                    .unwrap_or("成员");
                format!("- {author}: {}", first_sentence(&m.content, 160))
            })
            .collect();
        let summary = if summary_lines.is_empty() {
            "暂无讨论消息，手动创建阶段检查点。".to_owned()
        } else {
            scrub(&summary_lines.join("\n"))
        };

        let evidence_refs: Vec<String> = chat_msgs
            .iter()
            .flat_map(|m| m.referenced_files.iter().cloned())
            .collect::<HashSet<_>>()
            .into_iter()
            .take(12)
            .collect();

        Ok(SynthesizedCheckpoint {
            kind: input.kind,
            title,
            summary,
            source_message_ids: source_message_ids.clone(),
            ai_provenance: AiProvenance {
                synthesizer: "local_runner".to_owned(),
                synthesizer_participant_id: None,
                source_checkpoint_id: input.source_checkpoint_id,
                source_message_ids,
                evidence_refs,
                inferred_fields: vec!["title".to_owned()],
                confidence: 0.74,
                diff_summary: format!("压缩最近 {} 条消息为阶段检查点摘要", chat_msgs.len()),
            },
        })
    }

    async fn synthesize_roadmap_patch(
        &self,
        input: &RoadmapSynthesisInput,
    ) -> Result<SynthesizedRoadmapPatch, BridgeError> {
        Ok(synthesize_roadmap_patch_deterministic(input))
    }
}

const fn checkpoint_default_title(kind: CheckpointKind) -> &'static str {
    match kind {
        CheckpointKind::Handoff => "阶段交接检查点",
        CheckpointKind::ScopeChange => "讨论范围调整",
        CheckpointKind::ManualCheckpoint => "阶段讨论摘要检查点",
        CheckpointKind::Artifact => "关键工件钉选",
        CheckpointKind::Blocked => "外部依赖阻塞",
        CheckpointKind::Decision => "决策确认检查点",
    }
}

fn select_relevant_messages<'a>(
    messages: &'a [RoomMessage],
    anchors: &[MessageId],
) -> Vec<&'a RoomMessage> {
    if !anchors.is_empty() {
        let anchored: Vec<_> = messages
            .iter()
            .filter(|m| anchors.contains(&m.id))
            .collect();
        if !anchored.is_empty() {
            return anchored;
        }
    }
    messages
        .iter()
        .filter(|m| m.kind == MessageKind::Chat && !m.content.trim().is_empty())
        .collect()
}

fn collect_files(
    messages: &[&RoomMessage],
    contexts: &[veon_protocol::ContextPacket],
) -> Vec<String> {
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    let all_files = messages
        .iter()
        .flat_map(|m| m.referenced_files.iter())
        .chain(contexts.iter().flat_map(|c| c.files.iter()));
    for f in all_files {
        let t = f.trim();
        if !t.is_empty() && seen.insert(t.to_owned()) && files.len() < 32 {
            files.push(t.to_owned());
        }
    }
    files
}

fn collect_evidence_refs(
    files: &[String],
    contexts: &[veon_protocol::ContextPacket],
) -> Vec<String> {
    let mut refs: Vec<String> = files.iter().take(8).cloned().collect();
    for ctx in contexts {
        if let Some(test_status) = ctx.test_status.as_deref() {
            refs.push(format!("test:{} ({test_status})", ctx.tool_name));
        }
        if let Some(build_status) = ctx.build_status.as_deref() {
            refs.push(format!("build:{} ({build_status})", ctx.tool_name));
        }
    }
    refs
}

fn derive_title(room_title: &str, messages: &[&RoomMessage]) -> String {
    if let Some(last) = messages.last() {
        let sentence = first_sentence(&last.content, 64);
        if !sentence.is_empty() {
            return sentence;
        }
    }
    format!("{room_title} 决策结论")
}

fn derive_conclusion(messages: &[&RoomMessage]) -> String {
    if messages.is_empty() {
        return "待补充核心结论与接口契约。".to_owned();
    }
    if messages.len() == 1 {
        return messages[0].content.trim().to_owned();
    }
    messages
        .iter()
        .rev()
        .take(3)
        .rev()
        .map(|m| first_sentence(&m.content, 240))
        .collect::<Vec<_>>()
        .join("\n")
}

fn extract_rejected_options(messages: &[&RoomMessage]) -> Vec<RejectedOption> {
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
    for msg in messages {
        for line in msg.content.lines() {
            let trimmed = line.trim().trim_start_matches(['-', '*', '•']).trim();
            let lower = trimmed.to_ascii_lowercase();
            if trimmed.len() >= 6 && markers.iter().any(|m| lower.contains(m)) {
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

fn extract_agent_actions(
    messages: &[&RoomMessage],
    participants: &[veon_protocol::ParticipantSummary],
) -> Vec<AgentActionItem> {
    let mut actions = Vec::new();
    for agent in participants
        .iter()
        .filter(|p| p.kind == ParticipantKind::Agent && p.status == ParticipantStatus::Live)
    {
        let agent_msgs: Vec<_> = messages
            .iter()
            .filter(|m| m.sender_participant_id == Some(agent.id))
            .collect();
        if agent_msgs.is_empty() {
            continue;
        }
        let modules: Vec<String> = agent_msgs
            .iter()
            .flat_map(|m| m.referenced_files.iter().cloned())
            .collect::<HashSet<_>>()
            .into_iter()
            .take(6)
            .collect();
        let last_summary = agent_msgs.last().map_or_else(
            || "按决策推进本地实现".to_owned(),
            |m| first_sentence(&m.content, 140),
        );
        actions.push(AgentActionItem {
            participant_id: Some(agent.id),
            owner_user_id: Some(agent.owner_user_id),
            title: format!(
                "{} 负责项{}",
                agent.display_name,
                agent
                    .role_tag
                    .as_deref()
                    .map_or_else(String::new, |role| format!("（{role}）"))
            ),
            target_modules: modules,
            expected_output: scrub(&last_summary),
            boundary: Some("仅修改本 Agent 关联模块，勿改动其他成员负责范围".to_owned()),
        });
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
    let cleaned = line.trim_start_matches(['#', '-', '*', '>', ' ']).trim();
    let mut chars = cleaned.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

fn scrub(text: &str) -> String {
    scrub_outbound_text(text).redacted_text
}
