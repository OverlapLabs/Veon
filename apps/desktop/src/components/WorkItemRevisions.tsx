import type { DecisionRecord, RoomSummary } from '../types/protocol';
import type { WorkItemRevision } from '../utils/projectQueue';

function Version({ decision, label }: { decision: DecisionRecord; label: string }) {
  return (
    <div>
      <strong>{label} · v{decision.version}</strong>
      <p>{decision.content}</p>
      {decision.rejected_options.map(({ option, reason }, index) => (
        <p className="muted" key={index}>已否决「{option}」 · {reason}</p>
      ))}
    </div>
  );
}

interface Props {
  revisions: WorkItemRevision[];
  rooms: RoomSummary[];
  disabled: boolean;
  onReview?: (decision: DecisionRecord) => void;
}

export function WorkItemRevisions({ revisions, rooms, disabled, onReview }: Props) {
  return revisions.map(({ linkedId, linked, latest }) => {
    const contract = latest ?? linked;
    const room = rooms.find((r) => r.id === contract?.room_id);
    return (
      <details className="work-revision" key={linkedId}>
        <summary>
          上游决策已修订 · {contract?.title || '共享契约'}&ensp;
          <span>{linked ? `v${linked.version}` : '旧版'} → {latest ? `v${latest.version}` : '待核对'}</span>
        </summary>
        <div className="work-revision-body">
          <span className="muted">{room?.title || '仅共享结论'}</span>
          {linked && <Version label="工单关联" decision={linked} />}
          {latest ? <Version label="当前生效" decision={latest} />
            : <p>暂时无法确定生效版本，请刷新项目或联系负责人核对。</p>}
          {latest && onReview && (
            <button type="button" className="btn btn-secondary btn-sm" disabled={disabled}
              title={disabled ? '请先完成当前工单操作' : '审阅本工单的目标与验收标准'}
              onClick={() => onReview(latest)}>审阅新版</button>
          )}
        </div>
      </details>
    );
  });
}
