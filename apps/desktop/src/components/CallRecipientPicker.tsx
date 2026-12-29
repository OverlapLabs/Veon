import { Tag } from 'lucide-react';
import { useEffect, useState } from 'react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type { RecipientChoice } from './CallRecipients';
import type { DirectoryPerson } from '../types/protocol';
import { exactRecipient } from '../utils/callPeople';
import { Avatar } from './Avatar';

interface Props {
  slot: RecipientChoice;
  onMatch: (key: string, recipient: DirectoryPerson | null) => void;
  onChosen?: (person: DirectoryPerson) => void;
  aliasEditing: boolean;
  setAliasEditing: (value: boolean | ((previous: boolean) => boolean)) => void;
  onEdit: () => void;
  onError: (text: string) => void;
}

export function CallRecipientPicker({
  slot, onMatch, onChosen, aliasEditing, setAliasEditing, onEdit, onError,
}: Props) {
  const desktop = isTauriRuntime();
  const [people, setPeople] = useState<DirectoryPerson[]>([]);
  const [aliases, setAliases] = useState<Record<string, string[]>>({});
  const [loadingPeople, setLoadingPeople] = useState(true);
  const [query, setQuery] = useState(slot.query);
  const { key, query: initial, expectedId, person: recipient } = slot;
  const recipientId = recipient?.user_id;
  const [directoryError, setDirectoryError] = useState('');
  const directoryDisabled = directoryError.includes('same-server people directory is disabled');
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
          const hint = query === initial ? expectedId : null;
          onMatch(key, exactRecipient(query, dir.people, aliasMap, hint));
        })
        .catch((err) => {
          if (active) setDirectoryError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (active) setLoadingPeople(false);
        });
    }, query ? 140 : 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query, retry, key, initial, expectedId, onMatch]);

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
        <label htmlFor={'call-recipient-search-' + key}>发给</label>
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
        id={'call-recipient-search-' + key}
        className="input"
        disabled={directoryDisabled}
        value={query}
        autoFocus={!initial}
        onChange={(e) => {
          onEdit();
          onMatch(key, null);
          setPeople([]);
          setQuery(e.target.value);
          setLoadingPeople(true);
          setAliasEditing(false);
        }}
        placeholder="搜索队友或别名"
      />
      {directoryError && !directoryDisabled && <div className="form-error" role="alert">{directoryError}</div>}
      {!recipientId && people.length > 1 && query.trim() && (
        <span className="call-muted">有多位匹配，请按账号选择队友</span>
      )}
      <div className="call-people-pills" role="radiogroup" aria-label="队友列表">
        {loadingPeople ? (
          <span className="call-muted">加载中…</span>
        ) : directoryDisabled ? (
          <span className="call-muted" role="status">服务器已关闭通讯录。可在群内邀请最近合作的队友，或分享邀请码。</span>
        ) : directoryError ? (
          <button type="button" className="btn btn-ghost btn-xs" onClick={() => setRetry(retry + 1)}>
            查找失败，重试
          </button>
        ) : people.length === 0 ? (
          <span className="call-muted">未找到队友，请尝试账号或别名</span>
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
                onClick={() => {
                  if (!selected) {
                    onEdit();
                    onMatch(key, p);
                  }
                  setAliasEditing(false);
                  onChosen?.(p);
                }}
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
