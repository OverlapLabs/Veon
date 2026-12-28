import type { DecisionRecord, RoomSnapshotPayload } from '../types/protocol';
import { assignmentState, canReview, nextAssignment, nextRecipient, type InspectDecision } from '../utils/assignmentState';
import { handoffSignoffs, personalHandoffs } from '../utils/handoffSignoffs';
import { handoffReceipt } from './DecisionProgress';
import type { ExecutionFeedbackSeed } from './ExecutionFeedbackDialog';

interface Props {
  snapshot: RoomSnapshotPayload;
  decision: DecisionRecord;
  currentUserId: string;
  onInspect: InspectDecision;
  onFeedback: (seed: ExecutionFeedbackSeed) => void;
}

export function AssignmentSummary({ snapshot, decision: d, currentUserId, onInspect, onFeedback }: Props) {
  const { participants, room, checkpoints } = snapshot;
  const waiting = canReview(room, d, currentUserId) && d.agent_actions.find((task) => {
    const state = assignmentState(d, task, checkpoints);
    return state.pending && !state.blocker;
  });
  const mine = personalHandoffs(d, participants, currentUserId, handoffSignoffs(d, participants));
  const choice = nextRecipient(d, mine, checkpoints);
  const task = waiting || (choice && nextAssignment(d, choice.actions, checkpoints));
  if (!task) return null;
  const state = assignmentState(d, task, checkpoints);
  const count = mine.reduce((n, c) => n + c.actions.length, 0);
  const agent = choice?.targetId && participants.find((p) => p.id === choice.targetId);
  const receipt = choice?.delivery && handoffReceipt(choice.delivery);
  const owner = participants.find((p) => p.kind === 'human' && p.owner_user_id === task.owner_user_id);
  const status = waiting ? '' : state.blocker || state.evidence ? state.label
    : receipt?.label ?? (choice.canSign ? '待签收' : agent ? agent.display_name : '');
  const update = !waiting && mine.length === 1 && !choice.canSign && !choice.needsHelp && !!task.id;
  const label = waiting ? '验收分工' : update ? '更新分工' : choice.needsHelp ? '核对送达'
    : choice.canSign ? '查看并签收' : '查看分工';
  return (
    <div className="assignment-summary">
      <span>
        <small>{waiting ? (owner?.display_name ?? '成员') + ' 提交了结果' : '我的分工'}{status && ' · ' + status}</small>
        <span title={task.title || task.expected_output}>{task.title || task.expected_output}
          {!waiting && count > 1 && ' 等 ' + count + ' 项'}
        </span>
      </span>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
        if (update) onFeedback({
          mode: 'progress', decision: d, participant: agent || undefined, assignmentId: task.id,
        });
        else onInspect(d.id, { review: !!waiting, participantId: waiting ? undefined : choice.id, assignmentId: task.id });
      }}>{label}</button>
    </div>
  );
}
