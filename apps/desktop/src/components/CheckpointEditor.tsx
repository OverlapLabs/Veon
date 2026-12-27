import { useState } from 'react';
import { Flag, Plus, Sparkles } from 'lucide-react';
import { discussionForDraft } from '../utils/round';
import { veonClient } from '../api/veonClient';
import type { AiProvenance, Checkpoint, CheckpointKind, RoomSnapshotPayload } from '../types/protocol';

interface CheckpointEditorProps {
  snapshot: RoomSnapshotPayload;
  currentUserId: string;
  onCheckpointSaved: (checkpoint: Checkpoint) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function CheckpointEditor({ snapshot, currentUserId, onCheckpointSaved, onToast }: CheckpointEditorProps) {
  const { room, participants, checkpoints } = snapshot;
  const isArchived = room.state === 'archived';
  const [cpFormOpen, setCpFormOpen] = useState(false);
  const [cpKind, setCpKind] = useState<CheckpointKind>('manual_checkpoint');
  const [cpTitle, setCpTitle] = useState('');
  const [cpSummary, setCpSummary] = useState('');
  const [cpSourceIds, setCpSourceIds] = useState<string[]>([]);
  const [cpProvenance, setCpProvenance] = useState<AiProvenance | null>(null);
  const [synthesizing, setSynthesizing] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const discussion = discussionForDraft(snapshot);
  const handleSynthesizeCheckpoint = async () => {
    if (!discussion.messages.length) return;
    setSynthesizing(true);
    try {
      const localAgent = participants.find(
        (p) => p.kind === 'agent' && p.status === 'live' && p.owner_user_id === currentUserId,
      );
      const synth = await veonClient.synthesizeCheckpointSummary(
        {
          kind: cpKind,
          ...discussion,
          participants,
        },
        room.id,
        localAgent?.id ?? null,
      );
      setCpTitle(synth.title);
      setCpSummary(synth.summary);
      setCpSourceIds(synth.source_message_ids);
      setCpProvenance(synth.ai_provenance);
      onToast('success', '已由本地 Runner 生成检查点摘要，确认后发布');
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
        source_message_ids: cpSourceIds,
        ai_provenance: cpProvenance ?? undefined,
      });
      onCheckpointSaved(created);
      setCpTitle('');
      setCpSummary('');
      setCpSourceIds([]);
      setCpProvenance(null);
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
            <Plus size={12} />
            <span>{cpFormOpen ? '取消' : '新建检查点'}</span>
          </button>
        )}
      </div>

      {cpFormOpen && !isArchived && (
        <div className="drawer-card checkpoint-form-card">
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <select
              className="select"
              aria-label="检查点类型" disabled={synthesizing || submitting} value={cpKind}
              onChange={(e) => setCpKind(e.target.value as CheckpointKind)}
            >
              <option value="manual_checkpoint">阶段摘要（封口）</option>
              <option value="scope_change">范围变更（封口）</option>
              <option value="handoff">交接换棒（封口）</option>
              <option value="blocked">阻塞钉选（不封口）</option>
              <option value="artifact">关键工件（不封口）</option>
            </select>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={synthesizing || submitting || !discussion.messages.length}
              onClick={() => void handleSynthesizeCheckpoint()}
              title={discussion.messages.length ? '汇总本轮讨论' : '本轮暂无讨论，可手动填写'}
            >
              <Sparkles size={12} />
              <span>{synthesizing ? '生成中' : 'AI 摘要'}</span>
            </button>
          </div>
          <input
            className="input"
            style={{ marginBottom: 6 }}
            disabled={synthesizing || submitting} value={cpTitle}
            onChange={(e) => setCpTitle(e.target.value)}
            aria-label="检查点标题" placeholder="检查点标题"
          />
          <textarea
            className="textarea"
            style={{ minHeight: 68, marginBottom: 8 }}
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
            <span>{submitting ? '发布中…' : '发布检查点'}</span>
          </button>
        </div>
      )}
    </>
  );
}
