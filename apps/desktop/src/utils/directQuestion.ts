import type { CreateCallRequest, DirectoryPerson } from '../types/protocol';

export type TrustedContact = Pick<DirectoryPerson, 'user_id' | 'display_name' | 'handle'>;

export function directKey(server: string, userId: string) {
  return 'veon.direct.v1:' + JSON.stringify([server.replace(/\/+$/, ''), userId]);
}

export function readTrusted(key: string): TrustedContact[] {
  try {
    const entries = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(entries)) return entries.filter(p =>
      [p?.user_id, p?.display_name, p?.handle].every(s => typeof s === 'string' && s.trim()));
  } catch { /* No authorization if the account record is inaccessible. */ }
  return [];
}

export function sameContact(a: TrustedContact, b: TrustedContact) {
  return a.user_id === b.user_id && a.handle === b.handle && a.display_name === b.display_name;
}

// This entry point accepts only a locally typed, single-line question. The title
// is always derived from that same text. It has no fields for files, summaries or Agents.
export function directQuestion(contact: TrustedContact, question: string, id: string): CreateCallRequest | null {
  if (question.trim() !== question || !question || Array.from(question).length > 300
    || /[\\/\r\n\t@~`{}<>\[\]|;=]|\p{C}/u.test(question)
    || /[\w.-]+\.[a-z0-9]{1,16}\b/i.test(question)) return null;
  return {
    creation_id: id,
    recipient_id: contact.user_id,
    title: Array.from(question).slice(0, 22).join(''),
    opening_brief: { question, evidence: [], ask: [] },
  };
}
