import { useState } from 'react';
import { FileText, Flag, Plus } from 'lucide-react';
import { discussionForDraft } from '../utils/round';
import { veonClient } from '../api/veonClient';
import { SummarySources } from './SummarySources';
import type { Checkpoint, CheckpointKind, RoomMessage, RoomSnapshotPayload, SynthesizedCheckpoint } from '../types/protocol';

interface CheckpointEditorProps {
  snapshot: RoomSnapshotPayload;
  onCheckpointSaved: (checkpoint: Checkpoint) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function CheckpointEditor({ snapshot, onCheckpointSaved, onToast }: CheckpointEditorProps) {
  const { room, participants, checkpoints } = snapshot;
  const isArchived = room.state === 'archived';
  const [cpFormOpen, setCpFormOpen] = useState(false);
  const [cpKind, setCpKind] = useState<CheckpointKind>('manual_checkpoint');
  const [cpTitle, setCpTitle] = useState('');
  const [cpSummary, setCpSummary] = useState('');
  const [preview, setPreview] = useState<{ draft: SynthesizedCheckpoint; messages: RoomMessage[] }>();
  const [synthesizing, setSynthesizing] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const pin = cpKind === 'blocked' || cpKind === 'artifact';
  const discussion = discussionForDraft(snapshot);
  const handleSynthesizeCheckpoint = async () => {
    if (!discussion.messages.length) return;
    setSynthesizing(true);
    try {
      const synth = await veonClient.synthesizeCheckpointSummary({
        kind: cpKind,
        ...discussion,
        messages: discussion.messages.map((m) => ({ ...m, attachments: [] })),
        participants,
      }, room.id);
      setCpTitle(synth.title);
      setCpSummary(synth.summary);
      setPreview({ draft: synth, messages: discussion.messages });
    } catch (err) {
      onToast('error', `生成检查点摘要失败：${String(err)}`);
    } finally {
      setSynthesizing(false);
    }
  };

  const handleCreateCheckpoint = async () => {
    if (!cpTitle.trim() || !cpSummary.trim()) {
      onToast('error', '请填写检查点标题与摘要');
      return;
    }
    setSubmitting(true);
    try {
      const created = await veonClient.createCheckpoint(room.id, {
        kind: cpKind,
        title: cpTitle.trim(),
        summary: cpSummary.trim(),
        source_message_ids: preview?.draft.source_message_ids ?? [],
        ai_provenance: preview?.draft.ai_provenance,
      });
      onCheckpointSaved(created);
      setCpTitle('');
      setCpSummary('');
      setPreview(undefined);
      setCpFormOpen(false);
      onToast(
        'success',
        created.resets_context ? '已创建封口检查点，后续讨论开启新轮次' : '已钉选检查点信号',
      );
    } catch (err) {
      onToast('error', `创建检查点失败：${String(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="drawer-section-head">
        <div className="drawer-section-title">检查点时间线 ({checkpoints.length})</div>
        {!isArchived && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-expanded={cpFormOpen}
            onClick={() => setCpFormOpen((v) => !v)}
          >
            {!cpFormOpen && <Plus size={12} />}
            <span>{cpFormOpen ? '取消' : '新建检查点'}</span>
          </button>
        )}
      </div>

      {cpFormOpen && !isArchived && (
        <div className="drawer-card checkpoint-form-card">
          <div className="checkpoint-controls">
            <select
              className="select"
              aria-label="检查点类型" disabled={synthesizing || submitting} value={cpKind}
              onChange={(e) => setCpKind(e.target.value as CheckpointKind)}
            >
              <option value="manual_checkpoint">阶段摘要</option>
              <option value="scope_change">范围变更</option>
              <option value="handoff">阶段交接</option>
              <option value="blocked">置顶阻塞</option>
              <option value="artifact">置顶工件</option>
            </select>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={synthesizing || submitting || !discussion.messages.length}
              onClick={() => void handleSynthesizeCheckpoint()}
              title={discussion.messages.length ? '按本地规则摘录本轮文字，不调用 Agent' : '本轮暂无讨论，可手动填写'}
            >
              <FileText size={13} />
              <span>{synthesizing ? '生成中' : '生成摘要'}</span>
            </button>
          </div>
          {preview && <SummarySources draft={preview.draft} messages={preview.messages} participants={participants} />}
          <input
            className="input"
            disabled={synthesizing || submitting} value={cpTitle}
            onChange={(e) => setCpTitle(e.target.value)}
            aria-label="检查点标题" placeholder="检查点标题"
          />
          <textarea
            className="textarea"
            rows={4}
            disabled={synthesizing || submitting} value={cpSummary}
            onChange={(e) => setCpSummary(e.target.value)}
            aria-label="检查点摘要" placeholder="记录当前轮次已收敛结论或阻塞说明…"
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={synthesizing || submitting || !cpTitle.trim() || !cpSummary.trim()}
            onClick={() => void handleCreateCheckpoint()}
          >
            <Flag size={12} />
            <span>{submitting ? '发布中…' : pin ? '置顶到群聊' : '发布并结束本轮'}</span>
          </button>
        </div>
      )}
    </>
  );
}
