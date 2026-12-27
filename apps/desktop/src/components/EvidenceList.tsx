import type { EvidenceRecord, ParticipantSummary, ProjectMember } from '../types/protocol';
import { evidenceDetails } from '../utils/evidenceDetails';
import { isVerifiedEvidence } from '../utils/workItemProgress';
import { verification } from './DecisionProgress';

interface EvidenceListProps {
  records: readonly EvidenceRecord[];
  people: readonly ParticipantSummary[] | readonly ProjectMember[];
  workItem?: boolean;
}

export function EvidenceList({ records, people, workItem }: EvidenceListProps) {
  const latestFirst = [...records].reverse();
  const rows = (entries: EvidenceRecord[]) => (
    <ul className="evidence-list">
      {entries.map((ev) => {
        const { label, reference } = evidenceDetails(ev, people);
        const state = workItem && !isVerifiedEvidence(ev) && ev.verification_status !== 'failed'
          ? 'pending' : ev.verification_status;
        const date = new Date(ev.created_at);
        return (
          <li key={ev.id}>
            <div className="evidence-meta">
              <span className={`verification-result ${state}`}>
                {workItem ? (state === 'verified' ? '有效' : state === 'failed' ? '未通过' : '待复核') : verification[state]}
              </span>
              <span>{label}</span>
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
