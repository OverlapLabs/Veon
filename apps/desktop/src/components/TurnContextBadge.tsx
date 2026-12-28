import { AlertTriangle, Layers } from 'lucide-react';
import type {
  ContextPacket,
  ContextStalenessReport,
  DecisionRecord,
  TurnContextSummary,
} from '../types/protocol';
import { inspectTurnContextFreshness } from '../utils/turnSync';

interface TurnContextBadgeProps {
  summary?: TurnContextSummary | null;
  currentContexts: readonly ContextPacket[];
  currentDecisions: readonly DecisionRecord[];
  stalenessByParticipant?: Record<string, ContextStalenessReport>;
  onInspectContext?: () => void;
}

export function TurnContextBadge({
  summary,
  currentContexts,
  currentDecisions,
  stalenessByParticipant,
  onInspectContext,
}: TurnContextBadgeProps) {
  if (!summary) return null;
  const count = summary.contexts.length + summary.decisions.length;
  if (!count && !summary.checkpoint_round) return null;

  const freshness = inspectTurnContextFreshness(
    summary,
    currentContexts,
    currentDecisions,
    stalenessByParticipant,
  );

  const parts: string[] = [];
  if (summary.contexts.length > 0) {
    parts.push(
      summary.contexts
        .map((c) => `${c.display_name} L0 v${c.version}`)
        .join(' · '),
    );
  }
  if (summary.decisions.length > 0) {
    parts.push(
      summary.decisions
        .map((d) => `决策「${d.title}」v${d.version}`)
        .join(' · '),
    );
  }
  if (summary.checkpoint_round && summary.checkpoint_round > 0) {
    parts.push(`R${summary.checkpoint_round} 封口后`);
  }

  const staleDetail = [
    ...freshness.staleContextNames.map((name) => `摘要已变化：${name}`),
    ...freshness.staleDecisionTitles.map((title) => `决策已更新：${title}`),
  ].join('；');

  return (
    <details className={`turn-context-meta${freshness.hasStaleInfo ? ' stale' : ''}`}
      onToggle={({ currentTarget }) => {
        if (currentTarget.open) currentTarget.scrollIntoView({ block: 'nearest' });
      }}>
      <summary title={staleDetail || parts.join(' · ')}>
        {freshness.hasStaleInfo ? <AlertTriangle size={12} /> : <Layers size={12} />}
        {freshness.hasStaleInfo ? '依据已变化' : '本轮依据'}
        {count > 0 && <span>· {count}</span>}
      </summary>
      <div>{parts.join(' · ')}</div>
      {staleDetail && <div>{staleDetail}</div>}
      {onInspectContext && <button type="button" className="btn btn-ghost btn-sm"
        onClick={onInspectContext}>查看当前上下文</button>}
    </details>
  );
}
