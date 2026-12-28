import type { ParticipantSummary } from '../types/protocol';

export interface MentionDraft {
  text: string;
  explicitMentions: { start: number; label: string; id: string }[];
}

// An edit leaves an unchanged prefix and suffix. Anchor the suffix at the caret
// so deleting the first of two identical @labels preserves the second ID.
export function editMentionDraft(
  draft: MentionDraft, text: string, caret: number,
  inserted?: { start: number; people: ParticipantSummary[] },
): MentionDraft {
  const before = draft.text;
  let left = 0;
  let right = text.length;
  const shift = text.length - before.length;
  const explicitMentions: MentionDraft['explicitMentions'] = [];
  if (draft.explicitMentions.length) {
    while (left < caret && left < before.length && before[left] === text[left]) left++;
    while (right > caret && right - shift > left && text[right - 1] === before[right - shift - 1]) right--;
    for (const tag of draft.explicitMentions) {
      if (tag.start + tag.label.length <= left) explicitMentions.push(tag);
      else if (tag.start + shift >= right) explicitMentions.push({ ...tag, start: tag.start + shift });
    }
  }
  if (inserted) {
    let pos = inserted.start;
    for (const person of inserted.people) {
      const label = '@' + person.display_name;
      explicitMentions.push({ start: pos, label, id: person.id });
      pos += label.length + 1;
    }
  }
  return { text, explicitMentions };
}

export function mentionPattern(participantNames: string[]) {
  const names = [...new Set(participantNames)]
    .filter((name) => name.trim().length > 0)
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!names.length) return null;
  return new RegExp(`(?<![A-Za-z0-9_])(@(?:${names.join('|')}))(?=$|[^A-Za-z0-9_-])`, 'gi');
}

// Preserve the original UTF-16 offsets used by explicit selections.
export function unquotedMentionText(text: string) {
  return text.replace(/^[^\S\r\n]*>[^\r\n]*/gm, (quote) => ' '.repeat(quote.length));
}

export function selectedMentionIds(draft: MentionDraft, participants: ParticipantSummary[], roomId: string) {
  if (!draft.explicitMentions.length) return [];
  const active = participants.filter((p) => p.room_id === roomId && p.status !== 'detached');
  const tags = new Map(draft.explicitMentions.map((t) => [t.start, t]));
  const pattern = mentionPattern([
    ...active.map((p) => p.display_name),
    ...draft.explicitMentions.map((t) => t.label.slice(1)),
  ]);
  if (!pattern) return [];
  const ids = new Set<string>();
  for (const match of unquotedMentionText(draft.text).matchAll(pattern)) {
    const tag = tags.get(match.index);
    if (!tag || tag.label !== match[0]) continue;
    if (!active.some((p) => p.id === tag.id && '@' + p.display_name === tag.label)) {
      throw new Error(`${tag.label} 已改名或离群，请重新选择要提及的成员`);
    }
    ids.add(tag.id);
  }
  return [...ids];
}
