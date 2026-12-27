import { CheckCircle2, Clock, XCircle } from 'lucide-react';
import type { DecisionAck, DecisionRecord } from '../types/protocol';

const consensus = { draft: '草案', confirmed: '已确认', superseded: '已替代' };
const handoff = {
  pending: '待送达', delivered: '已送达', adopted: '已采纳', rejected: '已拒绝', failed: '交接失败',
};
export const verification = {
  unknown: '未验收', pending: '待验收', verified: '验收通过', failed: '验收失败',
};

export function DecisionProgress({ decision }: { decision: DecisionRecord }) {
  const { status, version, acks, verification_status: result } = decision;
  const adopted = acks.filter((ack) => ack.status === 'adopted').length;
  return (
    <span className="decision-progress">
      <span className={`workflow-pill ${status === 'confirmed' ? 'blue' : status === 'draft' ? 'amber' : 'neutral'}`}>
        v{version} · {consensus[status]}
      </span>
      {status === 'confirmed' && (
        <>
          {acks.length > 0 && <span>{adopted}/{acks.length} 已采纳</span>}
          <span className={`verification-result ${result}`}>{verification[result]}</span>
        </>
      )}
    </span>
  );
}

export function HandoffChip({ name, ack }: { name: string; ack: DecisionAck }) {
  const Icon = ack.status === 'rejected' || ack.status === 'failed' ? XCircle
    : ack.status === 'adopted' ? CheckCircle2 : Clock;
  return (
    <span className={`ack-chip ${ack.status}`} title={ack.detail || name}>
      <Icon size={12} />
      <span>{name} · {handoff[ack.status]}</span>
    </span>
  );
}
