import { useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { DecisionRecord, ReportHandoffAckRequest, RoomSnapshotPayload } from '../types/protocol';
import { inspectHandoffAnswer } from '../utils/handoffSignoffs';

interface Props {
  decision: DecisionRecord;
  currentUserId: string;
  onRefresh: (snapshot: RoomSnapshotPayload) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
}

// Keep the receipt separate from local writes and clipboard operations.
// A failed acknowledgement must never run either of them again on retry.
export function useHandoffAnswer({ decision, currentUserId, onRefresh, onDecisionSaved, onToast }: Props) {
  const [pending, setPending] = useState<{ request: ReportHandoffAckRequest; checked: boolean }>();

  async function check(request: ReportHandoffAckRequest) {
    try {
      const latest = await veonClient.getRoomSnapshot(decision.room_id);
      const result = inspectHandoffAnswer(latest, decision, currentUserId, request);
      onRefresh(latest);
      if (result === 'retry') {
        setPending({ request, checked: true });
        return false;
      }
      setPending(undefined);
      onToast('info', {
        recorded: request.status === 'adopted' ? '已核对，本版分工已签收。' : '已核对，拒绝原因已记录。',
        answered: '此会话已有其他回应，已保留原记录。',
        signed: '已通过其他会话签收，无需重复操作。',
        closed: '此邀请已结束或不可用，请查看交接记录。',
      }[result]);
      return false;
    } catch {
      setPending({ request, checked: false });
      return false;
    }
  }

  async function report(request: ReportHandoffAckRequest) {
    try {
      const updated = await veonClient.reportHandoffAck(decision.room_id, decision.id, request);
      onDecisionSaved(updated);
      setPending(undefined);
      return true;
    } catch {
      return check(request);
    }
  }

  return { pending, report, check, cancel: () => setPending(undefined) };
}
