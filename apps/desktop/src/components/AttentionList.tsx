import { useState } from 'react';
import { Forward, X } from 'lucide-react';
import type { ParticipantSummary } from '../types/protocol';
import type { AttentionItem } from '../utils/attention';

export interface RoomAttention {
  items: AttentionItem[];
  editingReplyId?: string;
  teammates: ParticipantSummary[];
  onSelect: (item: AttentionItem) => void;
  onTransfer: (item: AttentionItem, teammate: ParticipantSummary) => Promise<void>;
  onDismiss: (key: string) => void;
}

const action = {
  awaiting_reply: '回复', awaiting_cosign: '审阅', awaiting_confirmation: '审阅',
  awaiting_review: '验收', assigned_task: '查看', handoff_issue: '处理',
};

export function AttentionList({ attention, close }: { attention: RoomAttention; close: () => void }) {
  const { items, teammates, onSelect, onTransfer, onDismiss } = attention;
  const [transfer, setTransfer] = useState<{ key: string; to: string }>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  async function submit(item: AttentionItem, recipient: ParticipantSummary) {
    if (sending) return;
    setSending(true);
    try {
      await onTransfer(item, recipient);
      close();
    } catch {
      setError('转交失败，请检查连接后重试。');
    } finally { setSending(false); }
  }
  return (
    <>
      <header><strong>需要我处理</strong><span>{items.length} 项</span></header>
      <ul className="activity-inbox-list">
        {items.map((item) => {
          const reply = item.kind === 'awaiting_reply';
          const others = teammates.filter((t) => t.id !== item.sender?.id && t.id !== item.message?.sender_participant_id);
          const recipient = transfer?.key === item.key ? others.find((t) => t.id === transfer.to) : undefined;
          return (
            <li key={item.key}>
              <div className="activity-inbox-item">
                <button type="button" className="activity-inbox-main" disabled={sending}
                  onClick={() => { close(); onSelect(item); }}>
                  <span>
                    <strong title={item.title}>{item.title}</strong>
                    <span title={item.detail}>{item.badge} · {item.detail}</span>
                  </span>
                  <small>{action[item.kind]}</small>
                </button>
                {reply && others.length > 0 && (
                  <button type="button" className="icon-btn" title="转交给成员" aria-label="转交给成员"
                    aria-expanded={!!recipient} disabled={sending} onClick={() => {
                      setTransfer(recipient ? undefined : { key: item.key, to: others[0].id });
                      setError('');
                    }}><Forward size={14} /></button>
                )}
                {item.dismissible && (
                  <button type="button" className="icon-btn" title="跳过这条提醒" aria-label="跳过这条提醒"
                    disabled={sending} onClick={() => onDismiss(item.key)}><X size={14} /></button>
                )}
              </div>
              {recipient && (
                <div className="attention-transfer">
                  <select className="select" aria-label="转交给" disabled={sending} value={recipient.id}
                    onChange={(e) => setTransfer({ key: item.key, to: e.target.value })}>
                    {others.map((t) => <option key={t.id} value={t.id}>@{t.display_name}</option>)}
                  </select>
                  <button type="button" className="btn btn-primary btn-sm" disabled={sending}
                    onClick={() => void submit(item, recipient)}>{sending ? '转交中…' : '发到群聊'}</button>
                  <span>请协助确认消息 #{item.message?.seq} 中的问题。</span>
                  {error && <span role="alert">{error}</span>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
