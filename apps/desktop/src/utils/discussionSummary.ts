import type { CheckpointSynthesisInput, RoomMessage, SynthesizedCheckpoint } from '../types/protocol';

export function summaryMessages(messages: RoomMessage[]) {
  return messages.filter((m) => m.kind === 'chat' && !m.is_interrupted && m.content.trim())
    .sort((a, b) => a.seq - b.seq);
}

// Only unwrap a complete note created by the room summary endpoint.
export function publishedNote(text: string) {
  const note = /^\*\*讨论小结\*\*\n\n([\s\S]+)\n\n来源消息 · #\d+(?:、#\d+)*$/u.exec(text)?.[1];
  return note?.trim() ? note : undefined;
}

export function noteLead(note: string) {
  for (const raw of note.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('```') || /^### (讨论要点|分歧|待确认)$/.test(line)) continue;
    const lead = line.replace(/^- \*\*.+?\*\*（#\d+）\s*/, '');
    if (lead) return lead;
  }
  return '';
}

function literal(text: string) {
  return text.replace(/[\\*_`\[\]<>~|]/g, '\\$&');
}

// Match the desktop excerpt policy in the browser without invoking any Agent.
export function discussionSummary(input: CheckpointSynthesisInput): SynthesizedCheckpoint {
  const chat = summaryMessages(input.messages);
  const sources = chat.slice(-8);
  const groups: string[][] = [[], [], []];
  const titles = ['讨论要点', '分歧', '待确认'];
  for (const m of sources) {
    const sender = input.participants.find((p) => p.room_id === m.room_id && p.id === m.sender_participant_id);
    const name = sender?.display_name.replace(/\s+/g, ' ') || '成员';
    const note = publishedNote(m.content);
    const excerpt = note ? noteLead(note) : m.content;
    const chars = Array.from(excerpt.trim().replace(/\s+/g, ' '));
    const body = chars.slice(0, 160).join('') + (chars.length > 160 ? '…' : '');
    const group = /[?？]|待确认|待讨论|尚未确定|未决|待定/.test(body) ? 2
      : /不同意|不赞成|反对|有分歧|disagree/i.test(body) ? 1 : 0;
    groups[group].push(`- **${literal(name)}**（#${m.seq}） ${literal(body)}`);
  }
  const ids = sources.map((m) => m.id);
  const original = sources.length === 1 ? publishedNote(sources[0].content) : undefined;
  const summary = original ?? groups.map((lines, i) => lines.length ? `### ${titles[i]}\n${lines.join('\n')}` : '')
    .filter(Boolean).join('\n\n');
  return {
    kind: input.kind, title: '讨论小结', summary, source_message_ids: ids,
    ai_provenance: {
      synthesizer: 'local_runner', source_checkpoint_id: input.source_checkpoint_id,
      source_message_ids: ids, evidence_refs: [], inferred_fields: ['title'], confidence: 0.74,
      diff_summary: `摘录 ${ids.length} 条讨论消息。` +
        (chat.length > ids.length ? `已裁剪更早的 ${chat.length - ids.length} 条消息。` : ''),
    },
  };
}
