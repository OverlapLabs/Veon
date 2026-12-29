import { useEffect, useRef, useState } from 'react';
import { newCreationId } from '../utils/writeRecovery';
import { veonClient } from '../api/veonClient';
import type { ContactPreferences } from '../store/useTrustedContacts';
import type { CreateCallResponse } from '../types/protocol';
import { exactRecipient } from '../utils/callPeople';
import { directQuestion, sameContact } from '../utils/directQuestion';
import type { NewDiscussion } from './InviteWithQuestionDialog';

interface Props {
  contacts: ContactPreferences;
  onSent: (created: CreateCallResponse) => void;
  onReview: (draft: NewDiscussion) => void;
}

export function DirectQuestion({ contacts, onSent, onReview }: Props) {
  const [target, setTarget] = useState(contacts.people[0]?.user_id);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const typed = useRef(true);
  const alive = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const attempt = useRef<string | null>(null);
  const sending = useRef(false);
  const contact = contacts.people.find(p => p.user_id === target);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  function review(question = text) {
    if (!contact) return;
    onReview({ to: '@' + contact.handle, recipientId: contact.user_id, question });
    reset();
  }

  function reset() {
    setText('');
    setError('');
    typed.current = true;
    attempt.current = null;
  }

  async function send() {
    if (!contact || !text.trim() || sending.current) return;
    const request = directQuestion(contact, text, attempt.current ??= newCreationId());
    if (!typed.current || !request) return review();
    setError('');
    setBusy(true);
    sending.current = true;
    try {
      const [directory, scrub] = await Promise.all([
        veonClient.listPeople('@' + contact.handle), veonClient.scrubOutboundPreview(text),
      ]);
      if (!alive.current) return;
      const result = exactRecipient('@' + contact.handle, directory.people, {}, contact.user_id);
      if (!result || !sameContact(result, contact) || !contacts.permits(contact)) {
        throw new Error('账号或授权已变化，请重新核对。');
      }
      if (scrub.redacted_text !== text || scrub.findings.length) return review(scrub.redacted_text);
      const created = await veonClient.createCall(request);
      if (alive.current) {
        reset();
        onSent(created);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <details className="direct-question" onToggle={e => { if (e.currentTarget.open) field.current?.focus(); }}>
      <summary>直发原话 · {contacts.people.length} 人可选</summary>
      <div className="call-field">
        <select className="select" aria-label="本机信任的账号" value={contact?.user_id ?? ''} disabled={busy || !!text}
          onChange={e => { reset(); setTarget(e.target.value); }}>
          {!contact && <option value="">请选择联系人</option>}
          {contacts.people.map(p => <option key={p.user_id} value={p.user_id}>{p.display_name} · @{p.handle}</option>)}
        </select>
        <input className="input" ref={field} aria-label="本人原话" autoComplete="off" disabled={!contact || busy}
          placeholder="只发一句原话，另开新群" value={text} maxLength={300}
          onPaste={() => { typed.current = false; }} onDrop={() => { typed.current = false; }}
          onChange={e => {
            if (!e.target.value) typed.current = true;
            else if (!e.nativeEvent.isTrusted) typed.current = false;
            attempt.current = null;
            setText(e.target.value);
            setError('');
          }}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.isTrusted) {
              e.preventDefault();
              void send();
            }
          }} />
        {error && <span role="alert" className="form-error">{error}</span>}
        <div className="call-field-row">
          <button type="button" className="btn btn-ghost btn-xs" disabled={busy || (!contact && !text)}
            onClick={() => {
              if (text) reset();
              else if (contact && !contacts.configure(contact, false)) setError('无法更新本机授权');
            }}>{text ? '清空' : '移除授权'}</button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !text.trim() || !contact}
            onClick={e => { if (e.nativeEvent.isTrusted) void send(); }}>{busy ? '核对中…' : '直发到新群'}</button>
        </div>
      </div>
    </details>
  );
}
