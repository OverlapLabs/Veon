import type { RoomInvitation } from '../types/protocol';

const prefix = 'veon.invitation-draft.v1:';

// The browser creates a new device ID on reload. Server, authenticated user and invitation
// are stable across reconnects and never share a draft between accounts.
export function invitationDraftKey(server: string, invite: RoomInvitation) {
  return prefix + JSON.stringify([server.replace(/\/+$/, ''), invite.recipient_id, invite.id]);
}

export function saveInvitationDraft(key: string, expires: string, text: string) {
  try {
    if (text) localStorage.setItem(key, JSON.stringify({ expires, text }));
    else localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function loadInvitationDraft(key: string): string {
  try {
    const draft = JSON.parse(localStorage.getItem(key) || 'null');
    if (draft && Date.parse(draft.expires) > Date.now() && typeof draft.text === 'string') return draft.text;
  } catch { /* Storage may be unavailable. */ }
  return '';
}

export function discardExpiredDrafts() {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(prefix) && !loadInvitationDraft(key)) localStorage.removeItem(key);
    }
  } catch { /* Keep the editor available when storage is disabled. */ }
}
