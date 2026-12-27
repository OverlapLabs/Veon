import { useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { DecisionRecord } from '../types/protocol';

interface DecisionVerificationProps {
  roomId: string;
  decision: DecisionRecord;
  currentUserId: string;
  busyKey: string | null;
  setBusyKey: (key: string | null) => void;
  onClose: () => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

export function DecisionVerification({
  roomId, decision, currentUserId, busyKey, setBusyKey, onClose, onDecisionSaved, onToast,
}: DecisionVerificationProps) {
  const [evKind, setEvKind] = useState('human_signoff');
  const [passed, setPassed] = useState(true);
  const [evRef, setEvRef] = useState('');
  const [evSummary, setEvSummary] = useState('');

  const handleVerify = async (decisionId: string) => {
    if ((evKind !== 'human_signoff' && !evRef.trim()) || !evSummary.trim()) {
      onToast('error', '请填写证据引用与摘要（如测试命令 / PR 链接）');
      return;
    }
    setBusyKey(`verify:${decisionId}`);
    try {
      const updated = await veonClient.verifyDecision(roomId, decisionId, {
        evidences: [
          {
            kind: evKind,
            reference: evKind === 'human_signoff' ? `user:${currentUserId}` : evRef.trim(),
            summary: evSummary.trim(),
            verification_status: passed ? 'verified' : 'failed',
          },
        ],
      });
      onDecisionSaved(updated);
      onClose();
      onToast('success', passed ? '已记录验收通过' : '已记录验收失败，等待重新验收');
    } catch (err) {
      onToast('error', `记录验收结果失败：${String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="inline-verify-box">
      <select className="select" aria-label="验收方式" value={evKind}
        onChange={(e) => setEvKind(e.target.value)}>
        <option value="human_signoff">人工验收</option>
        <option value="test">测试记录</option>
        <option value="build">构建记录</option>
        <option value="pr">合并请求</option>
        <option value="artifact">交付物</option>
      </select>
      <select className="select" aria-label="验收结果" value={passed ? 'verified' : 'failed'}
        onChange={(e) => setPassed(e.target.value === 'verified')}>
        <option value="verified">验收通过</option>
        <option value="failed">验收失败</option>
      </select>
      {evKind !== 'human_signoff' && (
        <input className="input" value={evRef} onChange={(e) => setEvRef(e.target.value)}
          placeholder="链接、命令或提交号" aria-label="证据引用" />
      )}
      <input
        className="input"
        value={evSummary}
        onChange={(e) => setEvSummary(e.target.value)}
        aria-label="验收说明"
        placeholder={passed ? '说明通过了哪些验收标准' : '记录未通过的原因'}
      />
      <div className="decision-action-row">
        <button type="button" className="btn btn-ghost btn-sm" disabled={Boolean(busyKey)}
          onClick={onClose}>取消</button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={Boolean(busyKey) || !evSummary.trim() || (evKind !== 'human_signoff' && !evRef.trim())}
          onClick={() => void handleVerify(decision.id)}
        >
          记录验收结果
        </button>
      </div>
    </div>
  );
}
