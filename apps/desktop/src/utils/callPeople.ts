import type { DirectoryPerson } from '../types/protocol';

// Only an exact, unambiguous match can be preselected for sending.
export function exactRecipient(
  query: string,
  people: DirectoryPerson[],
  aliases: Record<string, string[]>,
  expectedId?: string | null,
): DirectoryPerson | null {
  const key = query.trim().toLowerCase();
  if (!key) return null;
  const matches = people.filter(p => {
    if (key.startsWith('@')) return p.handle.toLowerCase() === key.slice(1);
    return [p.handle, p.display_name, ...(aliases[p.user_id] ?? [])]
      .some(name => name.trim().toLowerCase() === key);
  });
  const found = matches.length === 1 ? matches[0] : null;
  return found && (!expectedId || expectedId === found.user_id) ? found : null;
}

export function suggestedRoomTitle(question: string) {
  return Array.from(question.trim().replace(/\s+/g, ' ')).slice(0, 22).join('');
}
