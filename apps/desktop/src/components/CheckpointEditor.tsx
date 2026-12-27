import { useMemo, useState } from 'react';
import { FileText, Flag, Pin, Plus } from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type { Checkpoint, CheckpointKind, RoomMessage, RoomSnapshotPayload, SynthesizedCheckpoint } from '../types/protocol';
import { checkpointReview, discussionForDraft, discussionPosition } from '../utils/round';
import { DraftUpdates } from './DraftUpdates';
import { SummarySources } from './SummarySources';

interface CheckpointEditorProps {
  snapshot: RoomSnapshotPayload;
  onRefresh: (snapshot: RoomSnapshotPayload) => void;
  onCheckpointSaved: (checkpoint: Checkpoint) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function CheckpointEditor({ snapshot, onRefresh, onCheckpointSaved, onToast }: CheckpointEditorProps) {
  const { room, participants, checkpoints } = snapshot;
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<CheckpointKind>('manual_checkpoint');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [preview, setPreview] = useState<{ draft: SynthesizedCheckpoint; messages: RoomMessage[] }>();
  const [reviewed, setReviewed] = useState(() => discussionPosition(snapshot));
  const [busy, setBusy] = useState<'generating' | 'saving' | 'refreshing'>();
  const [replace, setReplace] = useState(false);
  const [error, setError] = useState('');
  const writing = Boolean(title.trim() || summary.trim());
  const discussion = useMemo(() => discussionForDraft(snapshot), [snapshot.messages, checkpoints]);
  const { pin, updates, needsReview, answering } = checkpointReview(snapshot, reviewed, kind);
  const canPublish = !busy && !replace && !needsReview && !answering && !!title.trim() && !!summary.trim();
  const edited = writing && (title !== preview?.draft.title || summary !== preview?.draft.summary);

  function toggle() {
    if (!open && !writing) {
      setReviewed(discussionPosition(snapshot));
      setPreview(undefined);
      setError('');
    }
    setOpen(!open);
    setReplace(false);
  }

  async function generate() {
    if (!discussion.messages.length || busy) return;
    setBusy('generating');
    setError('');
    setReplace(false);
    try {
      const draft = await veonClient.synthesizeCheckpointSummary({
        kind, ...discussion,
        messages: discussion.messages.map((m) => ({ ...m, attachments: [] })),
        participants,
      }, room.id);
      setTitle(draft.title);
      setSummary(draft.summary);
      setPreview({ draft, messages: discussion.messages });
    } catch {
      onToast('error', '生成失败，可重试或手动填写。');
    } finally {
      setBusy(undefined);
    }
  }

  async function refresh() {
    setBusy('refreshing');
    try {
      onRefresh(await veonClient.getRoomSnapshot(room.id));
      setError('');
    } catch {
      setError('刷新失败，已保留编辑内容。请检查连接后重试。');
    } finally {
      setBusy(undefined);
    }
  }

  async function publish() {
    if (!canPublish) return;
    setBusy('saving');
    setError('');
    try {
      const created = await veonClient.createCheckpoint(room.id, {
        kind, title: title.trim(), summary: summary.trim(),
        discussion_review: reviewed,
        source_message_ids: preview?.draft.source_message_ids ?? [],
        ai_provenance: preview?.draft.ai_provenance,
      });
      onCheckpointSaved(created);
      setTitle('');
      setSummary('');
      setKind('manual_checkpoint');
      setPreview(undefined);
      setOpen(false);
      onToast('success', created.resets_context ? '已结束本轮讨论' : '已置顶到群聊');
    } catch {
      setError('未能确认发布结果，请刷新核对后再试。');
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <>
      <div className="drawer-section-head">
        <div className="drawer-section-title">检查点时间线 ({checkpoints.length})</div>
        {room.state !== 'archived' && (
          <button type="button" className="btn btn-secondary btn-sm" aria-expanded={open}
            disabled={!!busy} onClick={toggle}>
            {!open && !writing && <Plus size={12} />}
            <span>{open ? (writing ? '收起' : '取消') : (writing ? '继续编辑' : '新建检查点')}</span>
          </button>
        )}
      </div>
      {open && room.state !== 'archived' && (
        <div className="drawer-card checkpoint-form-card">
          <div className="checkpoint-controls">
            <select className="select" aria-label="检查点类型" disabled={!!busy || replace} value={kind}
              onChange={(e) => setKind(e.target.value as CheckpointKind)}>
              <option value="manual_checkpoint">阶段摘要</option>
              <option value="scope_change">范围变更</option>
              <option value="handoff">阶段交接</option>
              <option value="blocked">置顶阻塞</option>
              <option value="artifact">置顶工件</option>
            </select>
            <button type="button" className="btn btn-secondary btn-sm"
              disabled={!!busy || replace || !discussion.messages.length}
              onClick={() => edited ? setReplace(true) : void generate()}
              title={discussion.messages.length ? '按本地规则摘录本轮文字，不调用 Agent' : '本轮暂无文字，可手动填写'}>
              <FileText size={13} />
              <span>{busy === 'generating' ? '生成中…' : '生成摘要'}</span>
            </button>
          </div>
          {replace && (
            <div className="draft-replace" role="group" aria-label="重新生成摘要">
              <span>将替换已编辑的标题、摘要和来源。</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setReplace(false)}>保留</button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void generate()}>替换并生成</button>
            </div>
          )}
          {preview && <SummarySources draft={preview.draft} messages={preview.messages} participants={participants} />}
          <input className="input" disabled={!!busy || replace} value={title} onChange={(e) => setTitle(e.target.value)}
            aria-label="检查点标题" placeholder="检查点标题" />
          <textarea className="textarea" rows={4} disabled={!!busy || replace} value={summary}
            onChange={(e) => {
              setSummary(e.target.value);
              if (!e.target.value.trim()) setPreview(undefined);
            }} aria-label="检查点摘要"
            placeholder={pin ? '说明阻塞原因或工件用途…' : '记录本轮结论和仍需确认的问题…'} />
          {needsReview && !replace && (
            <DraftUpdates updates={updates} snapshot={snapshot} disabled={!!busy} confirmLabel="已核对，保留内容"
              onReviewed={() => { setReviewed(discussionPosition(snapshot)); setError(''); }} />
          )}
          {answering && <span role="status">Agent 正在回答，结束后可发布。</span>}
          {error && (
            <div role="alert">
              {error}
              <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => void refresh()}>
                {busy === 'refreshing' ? '刷新中…' : '刷新群聊'}
              </button>
            </div>
          )}
          <button type="button" className="btn btn-primary btn-sm" disabled={!canPublish} onClick={() => void publish()}>
            {pin ? <Pin size={12} /> : <Flag size={12} />}
            <span>{busy === 'saving' ? '发布中…' : pin ? '置顶到群聊' : '发布并结束本轮'}</span>
          </button>
        </div>
      )}
    </>
  );
}
