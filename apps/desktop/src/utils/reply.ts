import type { RoomDraft } from '../store/useVeonStore';
import type { ParticipantSummary, RoomMessage } from '../types/protocol';

export interface ReplyOption { label: string; text: string }

// Suggestions are editable text. A selection never sends, signs, or changes a decision.
export function replyOptions(content: string): ReplyOption[] {
  const lines = content.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length || lines.length > 5 || /[`~]{3}|^\s*>|多选/m.test(content)) return [];
  const [question, ...choices] = lines;
  if (choices.length >= 2 && /请选择|[哪选]一个|选哪|选项|[?？]$/.test(question)) {
    const options: ReplyOption[] = [];
    for (const [index, choice] of choices.entries()) {
      const match = choice.match(/^(?:[-*]\s+)?([A-D])[.、)）:：]\s*(.{1,42})$/);
      if (!match || match[1] !== 'ABCD'[index]) return [];
      options.push({ label: match[1] + ' · ' + match[2], text: '我选 ' + match[1] + '。' });
    }
    return options;
  }
  if (choices.length || !/^[^?？]{1,120}[?？]$/.test(question)) return [];
  const pair = question.match(/[`“「]([^`”」@\n]{1,18})[`”」]\s*还是\s*[`“「]([^`”」@\n]{1,18})[`”」][?？]$/);
  if (pair && pair[1] !== pair[2]) return pair.slice(1).map((value) => ({ label: value, text: '选「' + value + '」。' }));
  if (/还是|或者|哪个|如何|怎么|为什么|哪些/.test(question)) return [];
  const labels = /可以吗[?？]$/.test(question) ? ['可以', '需要调整']
    : /是否需要|需要.{1,40}吗[?？]$/.test(question) ? ['需要', '不需要']
    : /对吗[?？]$/.test(question) ? ['是的', '不对'] : [];
  return labels.map((label) => ({ label, text: label + '。' }));
}

export function beginReply(current: RoomDraft, message: RoomMessage, sender?: ParticipantSummary, question = message): RoomDraft {
  if (current.replyTarget) return current;
  const mention = sender && sender.status !== 'detached' ? '@' + sender.display_name : '';
  const saved = current.text || current.attachments.length
    ? { text: current.text, attachments: current.attachments, explicitMentions: current.explicitMentions } : undefined;
  return {
    text: mention ? mention + ' ' : '',
    explicitMentions: mention && sender ? [{ start: 0, label: mention, id: sender.id }] : [],
    attachments: [],
    replyTarget: {
      senderName: sender?.display_name ?? '原消息', senderId: question.sender_participant_id ?? '',
      messageId: message.id, seq: message.seq, excerpt: question.content.replace(/\s+/g, ' ').trim().slice(0, 120),
      question: { seq: question.seq, text: question.content },
      saved,
    },
  };
}

export function cancelReply(current: RoomDraft): RoomDraft {
  if (current.replyTarget?.saved) return current.replyTarget.saved;
  if (current.replyTarget && current.text.trim() === '@' + current.replyTarget.senderName) {
    return { ...current, text: '', explicitMentions: [], replyTarget: null };
  }
  return { ...current, replyTarget: null };
}
