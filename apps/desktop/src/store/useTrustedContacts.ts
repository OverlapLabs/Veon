import { useEffect, useState } from 'react';
import { directKey, readTrusted, sameContact, type TrustedContact } from '../utils/directQuestion';

export function useTrustedContacts(server?: string | null, userId?: string) {
  const key = server && userId ? directKey(server, userId) : '';
  const [saved, setSaved] = useState(() => ({ key, people: key ? readTrusted(key) : [] }));
  const people = key === saved.key ? saved.people : [];
  useEffect(() => {
    if (!key) return;
    const refresh = () => setSaved({ key, people: readTrusted(key) });
    refresh();
    window.addEventListener('storage', refresh);
    return () => window.removeEventListener('storage', refresh);
  }, [key]);
  function configure(contact: TrustedContact, enabled: boolean) {
    if (!key) return false;
    const entries = readTrusted(key).filter(p => p.user_id !== contact.user_id);
    if (enabled) entries.push({ user_id: contact.user_id, handle: contact.handle, display_name: contact.display_name });
    try {
      localStorage.setItem(key, JSON.stringify(entries));
      setSaved({ key, people: entries });
      return true;
    } catch {
      return false;
    }
  }
  return { key, people, configure, permits: (contact: TrustedContact) => readTrusted(key).some(p => sameContact(p, contact)) };
}
export type ContactPreferences = ReturnType<typeof useTrustedContacts>;
