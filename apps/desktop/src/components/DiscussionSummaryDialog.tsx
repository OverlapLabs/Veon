import { ArrowUpRight, PencilLine, Send, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { ParticipantSummary, RoomMessage, SynthesizedCheckpoint } from '../types/protocol';
import { summaryMessages } from '../utils/discussionSummary';
import { SummarySources } from './SummarySources';
import { MarkdownMessage } from './MarkdownMessage';
import { DiscardChanges, useDiscardChanges } from './DiscardChanges';

export interface SummarySeed {
  roomId: string;
  messages: RoomMessage[];
  participants: ParticipantSummary[];
  onDone?: () => void;
}

interface Props {
  seed: SummarySeed;
  archived: boolean;
  onClose: () => void;
  onShared: () => void;
  onTake: (summary: string) => void;
}

export function DiscussionSummaryDialog({ seed, archived, onClose, onShared, onTake }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<SynthesizedCheckpoint>();
  const [original, setOriginal] = useState('');
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const summary = draft?.summary.trim() ?? '';
  const disabled = !summary || !draft?.source_message_ids.length || saving;
  const close = useDiscardChanges(dialog, !!draft && draft.summary !== original, saving, onClose);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    let ignore = false;
    setError('');
    void veonClient.synthesizeCheckpointSummary({
      kind: 'manual_checkpoint', source_checkpoint_id: null,
      messages: summaryMessages(seed.messages).map((m) => ({ ...m, attachments: [] })),
      participants: seed.participants,
    }, seed.roomId).then((preview) => {
      if (ignore) return;
      setOriginal(preview.summary);
      setDraft(preview);
    }).catch(() => {
      if (!ignore) setError('未能生成小结，请重试。');
    });
    return () => { ignore = true; };
  }, [seed, attempt]);

  async function publish() {
    if (!draft || disabled || archived) return;
    setSaving(true);
    setError('');
    try {
      await veonClient.publishSummary(seed.roomId, { summary, source_message_ids: draft.source_message_ids });
      onShared();
    } catch {
      setError('未能确认发布结果，请核对本群消息后再试。');
      setSaving(false);
    }
  }

  return (
    <dialog className="discussion-dialog summary-dialog" aria-labelledby="summary-title" ref={dialog}
      onCancel={(event) => { event.preventDefault(); close.cancel(); }}
      onClick={(event) => { if (event.target === event.currentTarget) close.requestClose(); }}>
      <div className="modal-card">
        <header className="modal-head">
          <h3 id="summary-title">讨论小结</h3>
          <button type="button" className="icon-btn" aria-label="关闭" title="关闭 (Esc)" disabled={saving || close.confirming}
            onClick={close.requestClose}><X size={17} /></button>
        </header>
        <div className="modal-body" inert={close.confirming} onFocusCapture={close.rememberField}>
          {!draft && !error && <p role="status">正在本地整理…</p>}
          {draft && (
            <>
              <div className="summary-meta">
                <SummarySources draft={draft} messages={seed.messages} participants={seed.participants} />
                <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={() => setEditing(!editing)}>
                  <PencilLine size={14} />{editing ? '预览' : '编辑'}
                </button>
              </div>
              {editing ? (
                <textarea aria-label="编辑小结" className="textarea" rows={10} maxLength={8000} value={draft.summary}
                  disabled={saving} onChange={(e) => setDraft({ ...draft, summary: e.target.value })} />
              ) : (
                <div className="msg-text"><MarkdownMessage text={summary} participantNames={[]} /></div>
              )}
              <p className="discussion-private">发到本群会保留消息来源，不会结束本轮或创建决策。</p>
            </>
          )}
          {error && <p role="alert">{error}</p>}
          {!draft && error && <button className="btn btn-secondary" onClick={() => setAttempt(attempt + 1)}>重试</button>}
        </div>
        {close.confirming ? <DiscardChanges onResume={close.resume} onDiscard={onClose} /> : (
          <footer className="modal-footer">
            <button type="button" className="btn btn-ghost" disabled={saving} onClick={close.requestClose}>取消</button>
            <button type="button" className="btn btn-secondary" disabled={disabled} onClick={() => onTake(summary)}>
              <ArrowUpRight size={15} />仅带回自己
            </button>
            <button type="button" className="btn btn-primary" disabled={disabled || archived} onClick={publish}>
              <Send size={14} />{archived ? '已归档' : saving ? '发布中…' : '发到本群'}
            </button>
          </footer>
        )}
      </div>
    </dialog>
  );
}
