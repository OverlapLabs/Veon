import { useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { DecisionRecord, RoomSnapshotPayload } from '../types/protocol';
import { inspectDraftWrite, type DraftWrite } from '../utils/draftRecovery';
import { uncertainWrite } from '../utils/writeRecovery';

interface Props {
  roomId: string;
  userId: string;
  onRefresh: (snapshot: RoomSnapshotPayload) => void;
  onSaved: (record: DecisionRecord) => void;
  onClose: (id: string) => void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
  onToast: (kind: 'info' | 'success', message: string) => void;
}

const labels = { save: '保存', approve: '会签', confirm: '发布' };
const retry = {
  save: '尚未查到本次保存。内容已保留，可以重试。',
  approve: '尚未记录本次会签，请核对后重试。',
  confirm: '草案已保存，尚未确认。请核对后重试。',
};

export function useDraftRecovery({ roomId, userId, onRefresh, onSaved, onClose, onError, onNotice, onToast }: Props) {
  const [pending, setPending] = useState<{ write: DraftWrite; conflict?: 'changed' | 'ambiguous' }>();

  async function check(write: DraftWrite) {
    const snapshot = await veonClient.getRoomSnapshot(roomId).catch(() => undefined);
    const result = snapshot && inspectDraftWrite(snapshot, roomId, userId, write);
    if (!result || result.state === 'unknown') {
      setPending({ write });
      onError('暂时无法核对提交结果。已保留填写内容。');
      return;
    }
    onRefresh(snapshot);
    if (result.state === 'ambiguous' || result.state === 'changed') {
      setPending({ write, conflict: result.state });
      return;
    }
    setPending(undefined);
    if (result.state === 'retry') {
      onNotice(retry[write.kind]);
      return;
    }
    if (result.state === 'published' || result.state === 'confirmed') {
      const count = result.record.acks.length;
      onToast('info', result.state === 'published' ? '此版本已有发布记录，请查看实际结论和交接记录。'
        : count ? `已核对，结论已确认，已邀请 ${count} 个会话。` : '已核对，结论已确认。');
      onClose(result.record.id);
      return;
    }
    onSaved(result.record);
    if (write.kind === 'approve') {
      onNotice('已核对，会签已记录。');
    } else if (write.kind === 'save' && write.forConfirmation) {
      // Only the draft write was attempted. A successful lookup never publishes a decision.
      onNotice('草案已保存，请核对后再次确认结论。');
    } else {
      onToast('success', '已核对，草案已保存。');
      onClose(result.record.id);
    }
  }

  async function submit(write: DraftWrite, send: () => Promise<DecisionRecord>) {
    onNotice('');
    try {
      return await send();
    } catch (error) {
      if (!uncertainWrite(error)) throw error;
      await check(write);
    }
  }

  return {
    submit, check, pending: pending?.write, conflict: pending?.conflict,
    label: pending && `核对${labels[pending.write.kind]}结果`,
  };
}
