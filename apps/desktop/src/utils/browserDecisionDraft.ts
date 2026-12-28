import type { DecisionSynthesisInput, SynthesizedDecisionDraft } from '../types/protocol';
import { noteLead, publishedNote, summaryMessages } from './discussionSummary.ts';

function headline(text: string) {
  const lead = text.split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('```'));
  return Array.from((lead ?? '').replace(/^#{1,6}\s+/, '').replace(/^\*\*(.+)\*\*$/, '$1')).slice(0, 64).join('');
}

export function browserDecisionDraft(input: DecisionSynthesisInput): SynthesizedDecisionDraft {
  const ids = new Set(input.anchor_message_ids);
  const discussion = summaryMessages(input.messages).filter((m) => !ids.size || ids.has(m.id));
  const messages = [];
  let remaining = 24_000;
  let truncated = false;
  for (const message of discussion.slice(-96).reverse()) {
    if (!remaining) break;
    const note = publishedNote(message.content);
    const chars = Array.from(note ?? message.content.trim());
    truncated ||= chars.length > remaining;
    const content = chars.slice(0, remaining).join('');
    remaining -= Math.min(remaining, chars.length);
    messages.push({ ...message, content, isNote: note !== undefined });
  }
  messages.reverse();
  const title = messages.map((m) => headline(m.isNote ? noteLead(m.content) : m.content))
    .find(Boolean) || `${input.room_title} 决策草案`;
  const files = [...new Set(messages.flatMap((m) => m.referenced_files ?? []))].slice(0, 24);
  const sources = messages.map((m) => m.id);
  const omitted = discussion.length - messages.length;
  return {
    title,
    content: messages.map((m) => m.content).join('\n\n'),
    decision_kind: 'implementation',
    source_message_ids: sources,
    referenced_files: files,
    rejected_options: [],
    agent_actions: [],
    ai_provenance: {
      synthesizer: 'local_runner',
      source_checkpoint_id: input.source_checkpoint_id,
      source_message_ids: sources,
      evidence_refs: files.slice(0, 8),
      inferred_fields: ['decision_kind'],
      confidence: 0.72,
      diff_summary: `从 ${sources.length} 条消息整理草案。` +
        (omitted ? `已裁剪更早的 ${omitted} 条。` : '') +
        (truncated ? `消息 #${messages[0].seq} 已裁剪。` : ''),
    },
  };
}
