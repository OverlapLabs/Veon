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

const summaryTitles: Record<CheckpointSynthesisInput['kind'], string> = {
  manual_checkpoint: '讨论小结', handoff: '阶段交接检查点', scope_change: '讨论范围调整',
  artifact: '关键工件钉选', blocked: '外部依赖阻塞', decision: '决策确认检查点',
};

function excerpt(text: string, max: number) {
  const chars = Array.from(text.trim().replace(/\s+/g, ' '));
  const clipped = chars.length > max;
  return { text: literal(chars.slice(0, max).join('')) + (clipped ? '…' : ''), clipped };
}

// Match the desktop excerpt policy in the browser without invoking any Agent.
export function discussionSummary(input: CheckpointSynthesisInput): SynthesizedCheckpoint {
  const chat = summaryMessages(input.messages);
  const kind = input.kind ?? 'manual_checkpoint';
  const manual = kind === 'manual_checkpoint';
  const sources = chat.slice(manual ? -8 : -5);
  const groups: string[][] = [[], [], []];
  const titles = ['讨论要点', '分歧', '待确认'];
  const original = sources.length === 1 ? publishedNote(sources[0].content) : undefined;
  const clipped: number[] = [];
  for (const m of sources) {
    const sender = input.participants.find((p) => p.room_id === m.room_id && p.id === m.sender_participant_id);
    const name = excerpt(sender?.display_name || '成员', 50).text;
    const body = excerpt(publishedNote(m.content) ?? m.content, 160);
    if (body.clipped && !original) clipped.push(m.seq);
    if (!manual) {
      groups[0].push(`- ${name}: ${body.text}`);
      continue;
    }
    const group = /[?？]|待确认|待讨论|尚未确定|未决|待定/.test(body.text) ? 2
      : /不同意|不赞成|反对|有分歧|disagree/i.test(body.text) ? 1 : 0;
    groups[group].push(`- **${name}**（#${m.seq}） ${body.text}`);
  }
  const ids = sources.map((m) => m.id);
  const summary = original ?? (manual
    ? groups.map((lines, i) => lines.length ? `### ${titles[i]}\n${lines.join('\n')}` : '').filter(Boolean).join('\n\n')
    : groups[0].join('\n'));
  return {
    kind, title: summaryTitles[kind], summary, clipped_seqs: clipped, source_message_ids: ids,
    ai_provenance: {
      synthesizer: 'local_runner', source_checkpoint_id: input.source_checkpoint_id,
      source_message_ids: ids, evidence_refs: [], inferred_fields: ['title'], confidence: 0.74,
      diff_summary: `摘录 ${ids.length} 条讨论消息。` +
        (chat.length > ids.length ? `已裁剪 #${sources[0].seq} 之前的 ${chat.length - ids.length} 条消息。` : '') +
        (clipped.length ? `${clipped.map((seq) => `#${seq}`).join('、')} 仅摘录部分内容。` : ''),
    },
  };
}
