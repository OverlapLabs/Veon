import { Tag } from 'lucide-react';
import { useEffect, useState } from 'react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type { DirectoryPerson, StagedCallEventPayload } from '../types/protocol';
import { exactRecipient } from '../utils/callPeople';
import { Avatar } from './Avatar';

interface Props {
  staged?: StagedCallEventPayload | null;
  recipient: DirectoryPerson | null;
  onMatch: (recipient: DirectoryPerson | null) => void;
  aliasEditing: boolean;
  setAliasEditing: (value: boolean | ((previous: boolean) => boolean)) => void;
  onEdit: () => void;
  onError: (text: string) => void;
}

export function CallRecipientPicker({
  staged, recipient, onMatch, aliasEditing, setAliasEditing, onEdit, onError,
}: Props) {
  const desktop = isTauriRuntime();
  const [people, setPeople] = useState<DirectoryPerson[]>([]);
  const [aliases, setAliases] = useState<Record<string, string[]>>({});
  const [loadingPeople, setLoadingPeople] = useState(true);
  const [query, setQuery] = useState(staged?.request.to ?? '');
  const recipientId = recipient?.user_id;
  const [directoryError, setDirectoryError] = useState('');
  const [retry, setRetry] = useState(0);
  const [aliasInput, setAliasInput] = useState('');

  useEffect(() => {
    let active = true;
    setLoadingPeople(true);
    setDirectoryError('');
    const timer = window.setTimeout(() => {
      void Promise.all([veonClient.listPeople(query), veonClient.listContactAliases()])
        .then(([dir, aliasMap]) => {
          if (!active) return;
          setPeople(dir.people);
          setAliases(aliasMap);
          const hint = query === staged?.request.to ? staged.request.recipient_id : null;
          onMatch(exactRecipient(query, dir.people, aliasMap, hint));
        })
        .catch((err) => {
          if (active) setDirectoryError(String(err));
        })
        .finally(() => {
          if (active) setLoadingPeople(false);
        });
    }, query ? 140 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query, retry, staged, onMatch]);

  async function saveAlias() {
    if (!recipient) return;
    const next = aliasInput
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    await veonClient.saveContactAliases(recipient.user_id, next);
    setAliases((prev) => ({ ...prev, [recipient.user_id]: next }));
    setAliasEditing(false);
  }

  return (
    <div className="call-field">
      <div className="call-field-row">
        <label htmlFor="call-recipient-search">呼叫</label>
        {recipient && desktop && (
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => {
              setAliasInput((aliases[recipient.user_id] ?? []).join(' '));
              setAliasEditing((v) => !v);
            }}
          >
            <Tag size={12} /> 别名
          </button>
        )}
      </div>
      {recipient && aliasEditing && (
        <div className="call-alias-row">
          <input
            className="input"
            value={aliasInput}
            onChange={(e) => setAliasInput(e.target.value)}
            placeholder="小周 客户端"
            aria-label="本地别名"
          />
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void saveAlias().catch((err) => onError(String(err)))}>
            保存
          </button>
        </div>
      )}
      <input
        id="call-recipient-search"
        className="input"
        value={query}
        onChange={(e) => {
          onEdit();
          onMatch(null);
          setPeople([]);
          setQuery(e.target.value);
          setLoadingPeople(true);
          setAliasEditing(false);
        }}
        placeholder="搜索队友或别名"
      />
      {directoryError && <div className="form-error">{directoryError}</div>}
      {!recipientId && people.length > 1 && query.trim() && (
        <span className="call-muted">有多位匹配，请按账号选择队友</span>
      )}
      <div className="call-people-pills" role="radiogroup" aria-label="队友列表">
        {loadingPeople ? (
          <span className="call-muted">加载中…</span>
        ) : directoryError ? (
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setRetry(retry + 1)}>
            查找失败，重试
          </button>
        ) : people.length === 0 ? (
          <span className="call-muted">暂无可呼叫队友</span>
        ) : (
          people.map((p) => {
            const selected = p.user_id === recipientId;
            const personAliases = aliases[p.user_id] ?? [];
            return (
              <button
                key={p.user_id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`call-person-chip${selected ? ' selected' : ''}`}
                onClick={() => { onEdit(); onMatch(p); setAliasEditing(false); }}
              >
                <Avatar name={p.display_name} kind="human" size={20} round />
                <span>{p.display_name} · @{p.handle}</span>
                {personAliases[0] && <small>{personAliases[0]}</small>}
                <i className={`status-dot${p.online ? '' : ' offline'}`} />
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
