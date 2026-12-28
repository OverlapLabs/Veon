import type {
  DecisionRecord,
  ParticipantSummary,
  RoomMessage,
  RoomSnapshotPayload,
} from '../types/protocol';
import { assignmentState, canReview } from './assignmentState.ts';
import { draftSignatures } from './decisionReviewers.ts';
import { handoffSignoffs, personalHandoffs } from './handoffSignoffs.ts';
import { originalQuestion, pendingQuestions } from './replyInbox.ts';

export type AttentionKind =
  | 'handoff_issue'
  | 'awaiting_reply'
  | 'awaiting_cosign'
  | 'awaiting_confirmation'
  | 'awaiting_review'
  | 'assigned_task';

export interface AttentionItem {
  key: string;
  kind: AttentionKind;
  badge: string;
  title: string;
  detail: string;
  roomId: string;
  overdue?: boolean;
  message?: RoomMessage;
  question?: RoomMessage;
  sender?: ParticipantSummary;
  decision?: DecisionRecord;
  participantId?: string;
  assignmentId?: string;
  dismissible?: boolean;
}

const DISMISSED_STORAGE_KEY = 'veon_dismissed_attention_keys_v1';

export function loadDismissedAttentionKeys(): Set<string> {
  try {
    const raw = globalThis.localStorage?.getItem(DISMISSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

export function saveDismissedAttentionKeys(keys: ReadonlySet<string>): void {
  try {
    const bounded = [...keys].slice(-300);
    globalThis.localStorage?.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota errors.
  }
}

function excerptLine(raw: string, maxLen = 68): string {
  const first = raw.replace(/\s+/g, ' ').trim();
  if (first.length <= maxLen) return first;
  return `${first.slice(0, maxLen - 1)}…`;
}

function deliveryIssueSummary(detail?: string | null): string {
  switch (detail) {
    case 'veon:busy':
      return '原会话正忙，尚未送达';
    case 'veon:no-session':
      return '原会话未找到，仅已写入工作区';
    case 'veon:unconfirmed':
      return '原会话送达待确认';
    case 'veon:write-failed':
      return '本地交接文件写入失败';
    case 'veon:file':
      return '已写入工作区，尚未送入原会话';
    default:
      return '交接尚未送达，需要处理';
  }
}

/**
 * Computes all actionable attention items waiting on `currentUserId` in a room.
 * Reading messages NEVER clears these items — only replying, signing, resolving,
 * skipping, or handing them off clears them.
 */
export function computeRoomAttention(
  snapshot: RoomSnapshotPayload | undefined,
  currentUserId: string,
  dismissedKeys?: ReadonlySet<string>,
  now = Date.now(),
): AttentionItem[] {
  if (!snapshot || !currentUserId || snapshot.room.state === 'archived') {
    return [];
  }

  const { room, participants, decisions, checkpoints } = snapshot;
  const participantById = new Map(participants.map((p) => [p.id, p]));
  const me = participants.find(
    (p) =>
      p.room_id === room.id &&
      p.kind === 'human' &&
      p.owner_user_id === currentUserId &&
      p.status !== 'detached',
  );
  const items: AttentionItem[] = [];
  const scopedKey = (key: string) => [currentUserId, room.id, key].join(':');

  // Each quote resolves one question. Unrelated messages never clear the queue.
  if (me) {
    for (const message of pendingQuestions(snapshot, me.id)) {
      const key = scopedKey('reply:' + message.id);
      if (dismissedKeys?.has(key)) continue;
      const question = originalQuestion(snapshot, message);
      const sender = participantById.get(question.sender_participant_id ?? '');
      const via = question !== message && participantById.get(message.sender_participant_id ?? '');
      items.push({
        key, kind: 'awaiting_reply', dismissible: true,
        badge: '等你回答',
        title: (sender?.display_name ?? '成员') + ' · #' + question.seq + (via ? ' · ' + via.display_name + ' 转交' : ''),
        detail: excerptLine(question.content), roomId: room.id, message, question, sender,
      });
    }
  }

  for (const draft of [...decisions].reverse()) {
    if (draft.room_id !== room.id || draft.status !== 'draft') continue;
    const sig = draftSignatures(snapshot, draft, currentUserId, now);
    if (!sig || (sig.label !== '待我会签' && sig.label !== '待我确认')) continue;
    const ready = sig.label === '待我确认';
    const key = `${ready ? 'confirm' : 'cosign'}:${draft.id}:${draft.draft_revision}`;
    const title = draft.title.trim() || excerptLine(draft.content, 40) || '未命名决策';
    items.push({
      key: scopedKey(key),
      kind: ready ? 'awaiting_confirmation' : 'awaiting_cosign',
      badge: ready ? '等你确认' : '等你会签',
      title: `${title} v${Math.max(1, draft.version)}`,
      detail: (ready ? '会签已齐 · ' : sig.overdue ? '已超时 · ' : '') + excerptLine(draft.content),
      roomId: room.id,
      overdue: sig.overdue,
      decision: draft,
    });
  }

  const confirmed = decisions.filter(
    (d) => d.room_id === room.id && d.status === 'confirmed',
  );
  const replacedIds = new Set(
    confirmed.map((d) => d.supersedes_decision_id).filter((id): id is string => Boolean(id)),
  );
  for (const decision of [...confirmed].reverse()) {
    if (replacedIds.has(decision.id) || decision.verification_status === 'verified') continue;
    const signoffs = handoffSignoffs(decision, participants, false);
    const mine = personalHandoffs(decision, participants, currentUserId, signoffs);
    const decLabel = `${decision.title.trim() || excerptLine(decision.content, 36)} v${Math.max(1, decision.version)}`;

    if (canReview(room, decision, currentUserId)) {
      const waiting = decision.agent_actions.filter((task) => {
        const state = assignmentState(decision, task, checkpoints);
        return state.pending && !state.blocker;
      });
      if (waiting.length) items.push({
        key: scopedKey('review:' + decision.id), kind: 'awaiting_review', badge: '待验收',
        title: decLabel, detail: waiting.map((task) => task.title || task.expected_output).join('、'),
        roomId: room.id, decision, assignmentId: waiting[0].id,
      });
    }
    // Multiple invitations to one person share a single signature and one drawer.
    const actionable = mine.flatMap((choice) => {
      const open = choice.actions.filter((task) => {
        const state = assignmentState(decision, task, checkpoints);
        const signed = choice.ack && signoffs.signed.has(currentUserId);
        return !state.pending && !state.blocker && (!signed || choice.needsHelp || state.evidence?.verification_status === 'failed');
      });
      if (!open.length) return [];
      const title = open.map((a) => a.title || a.expected_output).join('、');
      const assignmentId = open[0].id;
      if (!choice.needsHelp || !choice.delivery) return [{ choice, title, assignmentId }];
      items.push({
        key: scopedKey('delivery:' + decision.id + ':' + choice.id), kind: 'handoff_issue',
        badge: '交接待处理',
        title: deliveryIssueSummary(choice.delivery.detail),
        detail: title + ' · ' + choice.recipient, roomId: room.id, decision, participantId: choice.id, assignmentId,
      });
      return [];
    });
    if (actionable.length) {
      const signing = actionable.some(({ choice }) => choice.canSign);
      const label = signing ? '待签收' : '我的分工';
      const revision = actionable.flatMap(({ choice }) =>
        choice.actions.map((task) => assignmentState(decision, task).evidence?.id ?? task.id ?? choice.id));
      const key = scopedKey('task:' + decision.id + ':' + revision.join('/'));
      if (!signing && dismissedKeys?.has(key)) continue;
      items.push({
        key, kind: 'assigned_task', badge: label,
        title: excerptLine(actionable.map((a) => a.title).join('、'), 60) || decLabel,
        detail: decLabel + ' · ' + actionable.map((a) => a.choice.recipient).join('、'),
        roomId: room.id, decision,
        dismissible: !signing,
        participantId: actionable[0].choice.id,
        assignmentId: actionable[0].assignmentId,
      });
    }
  }
  const order: AttentionKind[] = ['handoff_issue', 'awaiting_reply', 'awaiting_cosign', 'awaiting_confirmation', 'awaiting_review', 'assigned_task'];
  return items.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

export function attentionSummary(items: readonly AttentionItem[]) {
  const first = items[0];
  if (!first) return '';
  if (items.length === 1) return first.badge;
  const label = items.every((item) => item.badge === first.badge) ? first.badge : '待处理';
  return label + ' · ' + items.length;
}
