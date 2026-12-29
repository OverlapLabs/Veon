import { Plus, X } from 'lucide-react';
import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import { newCreationId } from '../utils/writeRecovery';
import type { DirectoryPerson } from '../types/protocol';
import { CallRecipientPicker } from './CallRecipientPicker';

export interface RecipientChoice {
  key: string;
  query: string;
  expectedId?: string | null;
  person: DirectoryPerson | null;
}

export function choice(query = '', expectedId?: string | null): RecipientChoice {
  return { key: newCreationId(), query, expectedId, person: null };
}

export function resolvedRecipients(choices: RecipientChoice[]): DirectoryPerson[] {
  const people = choices.flatMap(c => c.person ? [c.person] : []);
  return new Set(people.map(p => p.user_id)).size === choices.length ? people : [];
}

interface Props {
  choices: RecipientChoice[];
  setChoices: Dispatch<SetStateAction<RecipientChoice[]>>;
  onChosen: () => void;
  onEdit: () => void;
  onError: (message: string) => void;
  aliasEditing: boolean;
  setAliasEditing: Dispatch<SetStateAction<boolean>>;
}

export function CallRecipients({ choices, setChoices, onChosen, onEdit, onError, aliasEditing, setAliasEditing }: Props) {
  const [editing, setEditing] = useState(choices[0].key);
  const matched = useCallback((key: string, person: DirectoryPerson | null) => {
    setChoices(prev => prev.map(item => item.key === key ? { ...item, person } : item));
  }, [setChoices]);
  const valid = resolvedRecipients(choices).length > 0;

  function edit(key: string) {
    setEditing(key);
    setAliasEditing(false);
  }

  function add() {
    const next = choice();
    setChoices(prev => [...prev, next]);
    edit(next.key);
    onEdit();
  }

  function remove(key: string) {
    const next = choices.filter(item => item.key !== key);
    setChoices(next);
    if (key === editing) edit(next[0].key);
    onEdit();
  }

  return (
    <div className="call-field">
      {choices.length > 1 && (
        <div className="call-targets" aria-label="收件人">
          {choices.map(item => {
            const label = item.person ? item.person.display_name + ' · @' + item.person.handle
              : '待确认' + (item.query ? ' · ' + item.query : '');
            return (
              <div key={item.key} className="call-target">
                <button type="button" className="btn btn-ghost btn-xs" title={label} aria-pressed={editing === item.key}
                  onClick={() => edit(item.key)}>{label}</button>
                <button type="button" className="icon-btn" title={'移除 ' + label} aria-label={'移除 ' + label}
                  onClick={() => remove(item.key)}><X size={13} /></button>
              </div>
            );
          })}
        </div>
      )}
      {choices.map(item => (
        <div key={item.key} hidden={item.key !== editing}>
          <CallRecipientPicker slot={item} onMatch={matched} onEdit={onEdit} onError={onError}
            onChosen={person => {
              const next = choices.map(other => other.key === item.key ? { ...item, person } : other);
              if (resolvedRecipients(next).length) onChosen();
            }}
            aliasEditing={aliasEditing && item.key === editing} setAliasEditing={setAliasEditing} />
        </div>
      ))}
      <div className="call-field-row">
        {choices.length < 8 && <button type="button" className="btn btn-ghost btn-sm" disabled={!valid}
          onClick={add}><Plus size={14} />再加一人</button>}
        {valid && choices.length > 1 && <span className="call-muted">同一群聊 · {choices.length} 份独立邀请</span>}
        {!valid && choices.every(c => c.person) && <span className="form-error">已选择过这位队友</span>}
      </div>
    </div>
  );
}
