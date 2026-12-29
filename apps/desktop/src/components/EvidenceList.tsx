import type { AgentActionItem, EvidenceRecord, ParticipantSummary } from '../types/protocol';
import { evidenceDetails } from '../utils/evidenceDetails';
import { verification } from './DecisionProgress';

interface EvidenceListProps {
  records: readonly EvidenceRecord[];
  people: readonly ParticipantSummary[];
  assignments?: readonly AgentActionItem[];
}

export function EvidenceList({ records, people, assignments }: EvidenceListProps) {
  const assignmentTitleById = new Map(
    (assignments ?? [])
      .filter((act): act is AgentActionItem & { id: string } => Boolean(act.id))
      .map((act) => [act.id, act.title.trim() || act.expected_output.trim()]),
  );
  const latestFirst = [...records].reverse();
  const rows = (entries: EvidenceRecord[]) => (
    <ul className="evidence-list">
      {entries.map((ev) => {
        const { label, reference } = evidenceDetails(ev, people);
        const assignmentLabel = ev.assignment_id ? assignmentTitleById.get(ev.assignment_id) : undefined;
        const state = ev.verification_status;
        const date = new Date(ev.created_at);
        return (
          <li key={ev.id}>
            <div className="evidence-meta">
              <span className={`verification-result ${state}`}>
                {verification[state]}
              </span>
              <span>{label}</span>
              {assignmentLabel && (
                <span title={`对应分工：${assignmentLabel}`}>
                  {assignmentLabel}
                </span>
              )}
              <time dateTime={ev.created_at} title={date.toLocaleString('zh-CN')}>
                {date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </time>
            </div>
            <div className="evidence-summary">{ev.summary}</div>
            {reference && <code>{reference}</code>}
          </li>
        );
      })}
    </ul>
  );
  return (
    <>
      {rows(latestFirst.slice(0, 3))}
      {latestFirst.length > 3 && (
        <details className="decision-subblock">
          <summary>更早的证据 ({latestFirst.length - 3})</summary>
          {rows(latestFirst.slice(3))}
        </details>
      )}
    </>
  );
}
