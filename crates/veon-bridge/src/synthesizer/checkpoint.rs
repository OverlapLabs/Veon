use std::collections::HashSet;
use std::fmt::Write;

use veon_protocol::{AiProvenance, CheckpointKind, MessageKind, ParticipantSummary, RoomMessage};

use super::{CheckpointSynthesisInput, SynthesizedCheckpoint};
use crate::scrubber::scrub_outbound_text;

/// Rendering a preview never seals a round or publishes a checkpoint.
pub(super) fn summarize(input: &CheckpointSynthesisInput) -> SynthesizedCheckpoint {
    let manual = input.kind == CheckpointKind::ManualCheckpoint;
    let mut chat: Vec<_> = input
        .messages
        .iter()
        .filter(|m| {
            matches!(m.kind, MessageKind::Chat | MessageKind::OpeningCard)
                && !m.is_interrupted
                && !m.content.trim().is_empty()
        })
        .collect();
    chat.sort_by_key(|m| m.seq);
    let total = chat.len();
    let messages = &chat[total.saturating_sub(if manual { 8 } else { 5 })..];
    let source_message_ids: Vec<_> = messages.iter().map(|m| m.id).collect();
    let mut seen = HashSet::new();
    let evidence_refs = messages
        .iter()
        .flat_map(|m| &m.referenced_files)
        .map(|s| scrub_outbound_text(s.trim()).redacted_text)
        .filter(|f| !f.is_empty() && seen.insert(f.clone()))
        .take(12)
        .collect();
    let mut clipped = Vec::new();
    let summary = if messages.is_empty() {
        "暂无可整理的讨论消息。".to_owned()
    } else if let [message] = messages
        && let Some(note) = published_summary(&message.content)
    {
        scrub_outbound_text(note).redacted_text
    } else {
        render(messages, &input.participants, manual, &mut clipped)
    };
    let mut diff_summary = format!("摘录 {} 条讨论消息。", messages.len());
    if let Some(first) = messages.first().filter(|_| total > messages.len()) {
        let _ = write!(
            diff_summary,
            "已裁剪 #{} 之前的 {} 条消息。",
            first.seq,
            total - messages.len()
        );
    }
    if !clipped.is_empty() {
        let numbers = clipped
            .iter()
            .map(|seq| format!("#{seq}"))
            .collect::<Vec<_>>();
        let _ = write!(diff_summary, "{} 仅摘录部分内容。", numbers.join("、"));
    }
    SynthesizedCheckpoint {
        clipped_seqs: clipped,
        kind: input.kind,
        title: title(input.kind).to_owned(),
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
            diff_summary,
        },
    }
}

fn render(
    messages: &[&RoomMessage],
    participants: &[ParticipantSummary],
    manual: bool,
    clipped: &mut Vec<i64>,
) -> String {
    let mut points = Vec::new();
    let mut differences = Vec::new();
    let mut questions = Vec::new();
    for message in messages {
        let name = participants
            .iter()
            .find(|p| p.room_id == message.room_id && Some(p.id) == message.sender_participant_id)
            .map_or("成员", |p| p.display_name.as_str());
        let (author, _) = excerpt(name, 50);
        let note = published_summary(&message.content);
        let (body, shortened) = excerpt(note.unwrap_or(&message.content), 160);
        if shortened {
            clipped.push(message.seq);
        }
        if !manual {
            points.push(format!("- {author}: {body}"));
            continue;
        }
        let lower = body.to_ascii_lowercase();
        let category = if ["?", "？", "待确认", "待讨论", "尚未确定", "未决", "待定"]
            .iter()
            .any(|marker| lower.contains(marker))
        {
            &mut questions
        } else if ["不同意", "不赞成", "反对", "有分歧", "disagree"]
            .iter()
            .any(|marker| lower.contains(marker))
        {
            &mut differences
        } else {
            &mut points
        };
        category.push(format!("- **{author}**（#{}） {body}", message.seq));
    }
    if !manual {
        return points.join("\n");
    }
    ["讨论要点", "分歧", "待确认"]
        .into_iter()
        .zip([points, differences, questions])
        .filter(|(_, lines)| !lines.is_empty())
        .map(|(heading, lines)| format!("### {heading}\n{}", lines.join("\n")))
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Match the full envelope written by `RoomActor::on_publish_summary`. A heading
/// or source line on its own is ordinary user text and must survive unchanged.
pub(super) fn published_summary(content: &str) -> Option<&str> {
    let (note, refs) = content
        .strip_prefix("**讨论小结**\n\n")?
        .rsplit_once("\n\n来源消息 · ")?;
    (!note.trim().is_empty() && refs.split('、').all(is_message_number)).then_some(note)
}

fn is_message_number(value: &str) -> bool {
    value
        .strip_prefix('#')
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Only skip our known section names and the generated Markdown attribution.
pub(super) fn summary_lead(note: &str) -> &str {
    for line in note.lines().map(str::trim) {
        if matches!(line, "" | "### 讨论要点" | "### 分歧" | "### 待确认")
            || line.starts_with("```")
        {
            continue;
        }
        let mut lead = line;
        if let Some((_, tail)) = line.strip_prefix("- **").and_then(|s| s.split_once("**（"))
            && let Some((number, body)) = tail.split_once("） ")
            && is_message_number(number)
        {
            lead = body.trim();
        }
        if !lead.is_empty() {
            return lead;
        }
    }
    ""
}

fn excerpt(text: &str, limit: usize) -> (String, bool) {
    // Preserve quoted text as text, even if a sender used image or link syntax.
    let clean = scrub_outbound_text(text).redacted_text;
    // An objection often follows the proposal on a separate line.
    let normalized = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = normalized.chars();
    let mut escaped = String::new();
    for ch in chars.by_ref().take(limit) {
        if "\\*_`[]<>~|".contains(ch) {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    let shortened = chars.next().is_some();
    if shortened {
        escaped.push('…');
    }
    (escaped, shortened)
}

const fn title(kind: CheckpointKind) -> &'static str {
    match kind {
        CheckpointKind::Handoff => "阶段交接检查点",
        CheckpointKind::ScopeChange => "讨论范围调整",
        CheckpointKind::ManualCheckpoint => "讨论小结",
        CheckpointKind::Artifact => "关键工件钉选",
        CheckpointKind::Blocked => "外部依赖阻塞",
        CheckpointKind::Decision => "决策确认检查点",
    }
}
