import { CheckCircle2, Clock, FileCheck2, MessageSquare, XCircle } from 'lucide-react';
import { assignmentState } from '../utils/assignmentState';
import type { HandoffSignoffs } from '../utils/handoffSignoffs';
import type { DecisionAck, DecisionDelivery, DecisionRecord } from '../types/protocol';

const consensus = { draft: '草案', confirmed: '已确认', superseded: '已替代' };
// Delivered means a local file exists. Only an explicit adapter receipt confirms a session update.
const deliveryReceipts = new Map([
  ['veon:original', { label: '原会话已接收', detail: '已写入文件并同步到原会话。' }],
  ['veon:runtime', { label: '运行会话已接收', detail: '已写入文件并同步到运行会话，原会话未更新。' }],
  ['veon:new', { label: '已创建新会话', detail: '已写入文件并创建交接会话，原会话未更新。' }],
  ['veon:busy', { label: '会话忙', detail: '文件已写入。可稍后带回，或复制指令。', manual: true }],
  ['veon:no-session', { label: '未绑定会话', detail: '文件已写入。没有可用会话，请复制指令后手动继续。', manual: true }],
  ['veon:unconfirmed', { label: '未确认送达', detail: '文件已写入。请先检查会话，若未收到，请复制指令后手动继续。', manual: true }],
  ['veon:file', { label: '仅写入文件', detail: '请复制交接指令，粘贴到要继续的会话。', manual: true }],
]);

export function handoffReceipt(ack: DecisionAck | DecisionDelivery) {
  const detail = ack.detail ?? '';
  switch (ack.status) {
    case 'pending':
      return { label: '待签收', detail: '尚未收到本地回执。' };
    case 'delivered':
      return deliveryReceipts.get(detail) ?? {
        label: '已写入文件', detail: '没有会话同步回执，请检查会话后继续。', manual: true,
      };
    case 'failed':
      return detail === 'veon:no-workspace'
        ? { label: '未绑定工作区', detail: '请在当前设备重新接入 Agent，或复制交接指令。' }
        : { label: '交接失败', detail: '请检查本地工作区及写入权限，或复制指令手动继续。' };
    case 'adopted':
      return { label: '已采纳', detail: detail.replace(/ \(strategy: \w+\)$/, '') };
    case 'rejected':
      return { label: '已拒绝', detail };
  }
}

export const verification = {
  unknown: '未验收', pending: '待验收', verified: '验收通过', failed: '验收失败',
};

function needsAttention(ack: DecisionAck) {
  const receipt = handoffReceipt(ack);
  return ack.status === 'failed' || ack.status === 'rejected' || ('manual' in receipt && receipt.manual);
}

// The shared project ledger contains no room membership or private receipts.
export function DecisionProgress({ decision, signoffs }: { decision: DecisionRecord; signoffs?: HandoffSignoffs }) {
  const { status, version, verification_status: result } = decision;
  const tasks = decision.agent_actions?.filter((task) => task.id) ?? [];
  const passed = tasks.filter((task) => assignmentState(decision, task).verified).length;
  const progress = signoffs?.open && signoffs.total ? signoffs : undefined;
  const attention = progress ? [...progress.unsigned.values()].filter((acks) => acks.some(needsAttention)).length : 0;
  return (
    <span className="decision-progress">
      <span className={`workflow-pill ${status === 'confirmed' ? 'blue' : status === 'draft' ? 'amber' : 'neutral'}`}>
        v{version} · {consensus[status]}
      </span>
      {status === 'confirmed' && (
        <>
          {progress && <span>{progress.signed.size}/{progress.total} 人已签收</span>}
          {attention > 0 && <span className="handoff-attention">{attention} 人需关注</span>}
          {result !== 'unknown' && <span className={`verification-result ${result}`}>{passed > 0 && passed < tasks.length ? passed + '/' + tasks.length + ' 已验收' + (result === 'failed' ? ' · 需修改' : '') : verification[result]}</span>}
        </>
      )}
    </span>
  );
}

export function HandoffChip({ name, ack }: { name: string; ack: DecisionAck }) {
  const receipt = handoffReceipt(ack);
  const manual = 'manual' in receipt && receipt.manual;
  const Icon = ack.status === 'rejected' || ack.status === 'failed' ? XCircle
    : ack.status === 'adopted' ? CheckCircle2
    : ack.status === 'pending' ? Clock
    : manual ? FileCheck2 : MessageSquare;
  return (
    <span className={`ack-chip ${ack.status}${manual ? ' manual' : ''}`} title={`${name} · ${receipt.detail || receipt.label}`}>
      <Icon size={12} />
      <span className="ack-name">{name}</span>
      <span>{receipt.label}</span>
    </span>
  );
}
