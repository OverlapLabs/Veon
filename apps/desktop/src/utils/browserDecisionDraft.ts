import type { DecisionSynthesisInput, SynthesizedDecisionDraft } from '../types/protocol';
import { summaryMessages } from './discussionSummary.ts';

// Only unwrap a complete note created by the room summary endpoint.
function readNote(body: string) {
  return /^\*\*讨论小结\*\*\n\n([\s\S]+)\n\n来源消息 · #\d+(?:、#\d+)*$/u.exec(body)?.[1];
}

function headline(text: string, note: boolean) {
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('```') || (note && /^### (讨论要点|分歧|待确认)$/.test(line))) continue;
    const value = note ? line.replace(/^- \*\*.+?\*\*（#\d+）\s*/, '') : line;
    return Array.from(value.replace(/^#{1,6}\s+/, '').replace(/^\*\*(.+)\*\*$/, '$1')).slice(0, 64).join('');
  }
  return '';
}

export function browserDecisionDraft(input: DecisionSynthesisInput): SynthesizedDecisionDraft {
  const ids = new Set(input.anchor_message_ids);
  const discussion = summaryMessages(input.messages).filter((m) => !ids.size || ids.has(m.id));
  const messages = [];
  let remaining = 24_000;
  let truncated = false;
  for (const message of discussion.slice(-96).reverse()) {
    if (!remaining) break;
    const chars = Array.from(message.content.trim());
    truncated ||= chars.length > remaining;
    const content = chars.slice(0, remaining).join('');
    remaining -= Math.min(remaining, chars.length);
    messages.push({ ...message, content });
  }
  messages.reverse();
  const note = messages.length === 1 ? readNote(messages[0].content) : undefined;
  const latest = messages.at(-1)?.content ?? '';
  const title = headline(note ?? latest, Boolean(note)) || `${input.room_title} 决策草案`;
  const files = [...new Set(messages.flatMap((m) => m.referenced_files ?? []))].slice(0, 24);
  const sources = messages.map((m) => m.id);
  const omitted = discussion.length - messages.length;
  return {
    title,
    content: note ?? messages.map((m) => m.content).join('\n\n'),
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
