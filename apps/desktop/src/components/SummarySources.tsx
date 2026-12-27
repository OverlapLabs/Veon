import type { ParticipantSummary, RoomMessage, SynthesizedCheckpoint } from '../types/protocol';
import { decisionSource } from '../utils/decisionAgent';

interface SummarySourcesProps {
  draft: SynthesizedCheckpoint;
  messages: RoomMessage[];
  participants: ParticipantSummary[];
}

/** Keep the original input set even if other members post while the preview is open. */
export function SummarySources({ draft, messages, participants }: SummarySourcesProps) {
  const ids = new Set(draft.source_message_ids);
  const cited = messages.filter((m) => ids.has(m.id));
  const omitted = messages.length - cited.length;
  const hasImages = messages.some((m) => m.attachments.length > 0);
  const source = draft.ai_provenance;
  return (
    <details className="summary-sources">
      <summary>
        {decisionSource(source, participants)} · 引用 {cited.length} 条
        {omitted > 0 && <span> · 另 {omitted} 条未引用</span>}
        {!!draft.clipped_seqs?.length && <span> · {draft.clipped_seqs.length} 条有省略</span>}
        {hasImages && <span> · 未读图片</span>}
      </summary>
      <div>来源 {cited.map((m) => `#${m.seq}`).join('、')}</div>
      <div>{source.diff_summary}</div>
    </details>
  );
}
