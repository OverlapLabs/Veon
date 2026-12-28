import { useEffect, useState, type FormEvent } from 'react';
import { GitCommitHorizontal, X } from 'lucide-react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type {
  Checkpoint, DecisionRecord, ParticipantSummary, RoomSnapshotPayload, ScrubPreviewResult,
} from '../types/protocol';
import { assignmentState, nextAssignment } from '../utils/assignmentState';
import { filterExcludedPaths, loadL0SharePolicy } from '../utils/l0Auth';
import { useEditorDialog } from './useEditorDialog';

const modes = {
  progress: { label: '分享进展', hint: '完成了什么，接下来准备做什么？', submit: '发到群聊' },
  blocker: { label: '报告阻塞', hint: '卡在哪里，需要谁提供什么帮助？', submit: '置顶阻塞' },
  result: { label: '提交结果', hint: '交付了什么，如何验证？', submit: '提交并请验收' },
};
type Mode = keyof typeof modes;
export interface ExecutionFeedbackSeed {
  mode: Mode;
  decision: DecisionRecord;
  participant?: ParticipantSummary;
  assignmentId?: string;
}

interface UnconfirmedUpdate {
  mode: 'blocker' | 'result';
  assignmentId: string;
  kind: string;
  header: string;
  summary: string;
  previousIds: Set<string>;
}

interface Props {
  suspended: boolean;
  snapshot: RoomSnapshotPayload;
  seed: ExecutionFeedbackSeed;
  currentUserId: string;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onCheckpointSaved: (checkpoint: Checkpoint) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
  onClose: () => void;
}

const empty = { summary: '', title: '', reference: '', kind: 'test', git: '', notify: '' };

export function ExecutionFeedbackDialog({
  suspended, snapshot, seed, currentUserId, onDecisionSaved, onCheckpointSaved, onToast, onClose,
}: Props) {
  const dialog = useEditorDialog(suspended);
  const { room, participants } = snapshot;
  const decision = snapshot.decisions.find((d) => d.id === seed.decision.id && d.status === 'confirmed'
    && d.room_id === room.id && d.version === seed.decision.version);
  const targetId = seed.participant?.id ?? null;
  const agent = participants.find((p) => p.id === targetId && p.kind === 'agent'
    && p.status !== 'detached' && p.owner_user_id === currentUserId);
  const tasks = decision?.agent_actions.filter((a) => a.owner_user_id === currentUserId
    && a.participant_id === targetId && !assignmentState(decision, a).verified) ?? [];
  const [mode, setMode] = useState(seed.mode);
  const [id, setId] = useState(() => seed.assignmentId ??
    (decision && nextAssignment(decision, tasks, snapshot.checkpoints)?.id) ?? '');
  const task = tasks.find((a) => a.id === id);
  const title = task?.title || task?.expected_output || '';
  const state = task && decision && assignmentState(decision, task, snapshot.checkpoints);
  const invalid = !decision || !task || !id || decision.acks.some((ack) => ack.participant_id === targetId && ack.status === 'rejected') || (targetId && !agent) || room.state === 'archived';
  const issue = invalid ? '分工已变更或无法更新，请重新查看决策。'
    : mode === 'blocker' && state?.blocker ? '已有置顶阻塞，请先解除。' : '';
  const [drafts, setDrafts] = useState<Record<string, typeof empty>>({});
  const slot = JSON.stringify([id, mode]);
  const draft = drafts[slot] ?? empty;
  const [busy, setBusy] = useState<'submit' | 'git' | 'check'>();
  const [pending, setPending] = useState<UnconfirmedUpdate>();
  const locked = !!busy || !!pending;
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ key: string; parts: ScrubPreviewResult[] }>();
  const update = (patch: Partial<typeof empty>) => {
    setDrafts((prev) => ({ ...prev, [slot]: { ...prev[slot] ?? empty, ...patch } }));
    setError('');
  };
  const people = participants.filter((p) => p.kind === 'human' && p.status !== 'detached' && p.owner_user_id !== currentUserId);
  const notify = people.find((p) => p.id === draft.notify);
  const taskNumber = decision && task && decision.agent_actions.length > 1
    ? '分工 ' + (decision.agent_actions.indexOf(task) + 1) + ' · ' : '';
  const heading = mode === 'blocker' ? draft.title.trim() || title
    : mode === 'progress' ? `${notify ? '@' + notify.display_name + ' ' : ''}进展 · ${taskNumber}${title.replaceAll('@', '＠')}`
    : draft.reference.trim();
  const message = mode === 'progress' ? draft.summary.trim().replaceAll('@', '＠') : draft.summary.trim();
  const body = [message, draft.git].filter(Boolean).join('\n');
  // The preview and the write use the exact same separately scrubbed fields.
  const key = JSON.stringify([slot, heading, body]);
  const parts = preview?.key === key ? preview.parts : undefined;
  const findings = parts?.reduce((n, p) => n + p.findings.length, 0) ?? 0;
  const ready = !!draft.summary.trim() && !!heading && !issue;
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    const timer = setTimeout(() => {
      void Promise.all([heading, body].map((text) => veonClient.scrubOutboundPreview(text)))
        .then((parts) => { if (!disposed) setPreview({ key, parts }); })
        .catch(() => { if (!disposed) setError('无法检查分享内容，请修改后重试。'); });
    }, 160);
    return () => { disposed = true; clearTimeout(timer); };
  }, [heading, body, ready, key]);

  async function capture() {
    if (busy || !agent) return;
    setBusy('git');
    try {
      const git = await veonClient.captureParticipantGitState(room.id, agent.id);
      if (!git) throw new Error('当前设备未绑定此工作区');
      const policy = loadL0SharePolicy(room.id, agent.id);
      const count = filterExcludedPaths(git.dirty_files, policy.excludedFiles).length;
      update({ git: [git.branch_name, git.head_commit?.slice(0, 8), `可分享的变更文件 ${count} 个`].filter(Boolean).join(' · ') });
    } catch (err) { setError(String(err)); }
    finally { setBusy(undefined); }
  }

  // A live update may arrive before the HTTP response is lost. Match against
  // the IDs at submit time so an older, identical result cannot count as new.
  async function check(attempt: UnconfirmedUpdate) {
    setBusy('check');
    const latest = await veonClient.getRoomSnapshot(room.id, { limit: 0 }).catch(() => null);
    setBusy(undefined);
    if (!latest) {
      setPending(attempt);
      setError('尚未确认是否提交成功，请恢复连接后核对。');
      return;
    }
    setPending(undefined);
    const { mode, assignmentId, previousIds, header, summary, kind } = attempt;
    const updated = latest.decisions.find((d) => d.id === seed.decision.id);
    if (updated) onDecisionSaved(updated);
    const pin = latest.checkpoints.find((c) => c.assignment?.decision_id === seed.decision.id
      && c.assignment.assignment_id === assignmentId && !previousIds.has(c.id)
      && c.kind === 'blocked' && c.title === header && c.summary === summary);
    const result = updated?.evidences.some((e) => e.assignment_id === assignmentId
      && !previousIds.has(e.id) && e.verification_status === 'pending'
      && e.kind === kind && e.reference === header && e.summary === summary);
    if (mode === 'blocker' && pin) onCheckpointSaved(pin);
    if (mode === 'blocker' ? pin : result) {
      onToast('success', mode === 'blocker' ? '已核对，阻塞已记录' : '已核对，结果已提交');
      onClose();
    } else {
      setError('未查到本次更新，已保留填写内容。请核对后重试。');
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (pending) return check(pending);
    if (!ready || !parts || !decision || !task) return;
    setBusy('submit');
    setError('');
    const [header, summary] = parts.map((p) => p.redacted_text);
    try {
      if (mode === 'progress') {
        const anchor = snapshot.messages.find((m) => m.decision_id === decision.id && m.kind === 'decision');
        await veonClient.sendMessage(room.id, header + '\n' + summary, notify ? [notify.id] : [], [], anchor?.seq ?? null);
        onToast('success', '已分享分工进展');
      } else if (mode === 'blocker') {
        const cp = await veonClient.createCheckpoint(room.id, {
          kind: 'blocked', title: header, summary, source_message_ids: [],
          assignment: { decision_id: decision.id, assignment_id: id },
        });
        onCheckpointSaved(cp);
        onToast('info', '已在群聊置顶此分工的阻塞');
      } else {
        const updated = await veonClient.verifyDecision(room.id, decision.id, {
          expected_evidence_count: decision.evidences.length,
          evidences: [{ kind: draft.kind, reference: header, summary, assignment_id: id, verification_status: 'pending' }],
        });
        onDecisionSaved(updated);
        onToast('success', state?.blocker ? '已提交结果，解除阻塞后可验收' : '已提交结果，等待验收');
      }
      onClose();
    } catch (err) {
      if (mode === 'progress') setError(String(err));
      else await check({
        mode, assignmentId: id, kind: draft.kind, header: header.trim(), summary: summary.trim(),
        previousIds: new Set((mode === 'blocker' ? snapshot.checkpoints : decision.evidences).map((entry) => entry.id)),
      });
    }
    finally { setBusy(undefined); }
  }

  if (suspended) return null;
  return (
    <dialog className="discussion-dialog feedback-dialog" ref={dialog} aria-labelledby="feedback-title"
      onCancel={(e) => { e.preventDefault(); if (!busy) onClose(); }}>
      <form className="modal-card" onSubmit={submit}>
        <header className="modal-head">
          <div>
            <h3 id="feedback-title">更新分工</h3>
            <p className="modal-sub">{seed.decision.title || '团队决策'} · {agent?.display_name ?? '我本人'}</p>
          </div>
          <button className="icon-btn" type="button" aria-label="关闭" title="关闭" onClick={onClose} disabled={!!busy}><X size={16} /></button>
        </header>
        <div className="modal-body">
          {tasks.length > 1 ? (
            <select className="select" aria-label="选择要更新的分工" value={id} disabled={locked}
              onChange={(e) => { setId(e.target.value); setError(''); }}>
              {tasks.map((a) => <option key={a.id} value={a.id}>
                {a.title || a.expected_output} · {decision && assignmentState(decision, a, snapshot.checkpoints).label}
              </option>)}
            </select>
          ) : <strong>{title}</strong>}
          <div className="room-entry-tabs" role="group" aria-label="更新方式">
            {(Object.keys(modes) as Mode[]).map((k) => (
              <button type="button" key={k} className={`btn btn-sm ${mode === k ? 'btn-secondary' : 'btn-ghost'}`}
                aria-pressed={mode === k} disabled={locked} onClick={() => { setMode(k); setError(''); }}>{modes[k].label}</button>
            ))}
          </div>
          {mode === 'blocker' && (
            <input className="input" aria-label="阻塞标题" placeholder={'阻塞标题 · ' + title}
              value={draft.title} disabled={locked} onChange={(e) => update({ title: e.target.value })} />
          )}
          <textarea autoFocus className="textarea" aria-label={modes[mode].label + '说明'} rows={4}
            placeholder={modes[mode].hint} value={draft.summary} disabled={locked} required
            onChange={(e) => update({ summary: e.target.value })} />
          {mode === 'result' && (
            <div className="feedback-evidence">
              <select className="select" aria-label="证据类型" value={draft.kind} disabled={locked}
                onChange={(e) => update({ kind: e.target.value })}>
                <option value="test">测试记录</option>
                <option value="commit">代码提交</option>
                <option value="pr">合并请求</option>
                <option value="artifact">交付物</option>
              </select>
              <input className="input" aria-label="验证引用" placeholder="命令、提交号或链接" required
                value={draft.reference} disabled={locked} onChange={(e) => update({ reference: e.target.value })} />
            </div>
          )}
          {mode === 'progress' && people.length > 0 && (
            <select aria-label="通知成员" className="select" value={draft.notify} disabled={locked}
              onChange={(e) => update({ notify: e.target.value })}>
              <option value="">通知成员（可选）</option>
              {people.map((p) => <option key={p.id} value={p.id}>@{p.display_name}</option>)}
            </select>
          )}
          {agent && isTauriRuntime() && (
            <button className="btn btn-ghost btn-sm" type="button" disabled={locked}
              onClick={() => draft.git ? update({ git: '' }) : void capture()}>
              <GitCommitHorizontal size={13} />{draft.git ? draft.git + ' · 移除' : busy === 'git' ? '读取中…' : '附加 Git 状态'}
            </button>
          )}
          {parts && ready && (
            <details className="feedback-preview" key={findings > 0 ? 'redacted' : 'plain'} open={findings > 0}>
              <summary>{findings ? `已脱敏 ${findings} 处 · 核对内容` : '预览分享内容'} · 群成员可见</summary>
              <pre>{parts.map((p) => p.redacted_text).join('\n')}</pre>
            </details>
          )}
          {(issue || error) && <span role="alert">{pending ? error : issue || error}</span>}
        </div>
        <footer className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={!!busy}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={!!busy || (!pending && (!ready || !parts))}>
            {busy === 'check' ? '核对中…' : pending ? '核对提交结果' : busy === 'submit' ? '提交中…'
              : mode === 'result' && state?.blocker ? '提交结果并保留阻塞' : modes[mode].submit}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
