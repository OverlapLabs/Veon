import type { L0SummarySource } from '../types/protocol';

export interface L0SourceBadge {
  label: string;
  tone: 'blue' | 'green' | 'neutral';
}

export function l0SummarySourceBadge(source?: L0SummarySource): L0SourceBadge {
  switch (source) {
    case 'agent_self_summary':
      return { label: 'Agent 已总结', tone: 'blue' };
    case 'cached_agent_summary':
      return { label: '已命中缓存', tone: 'green' };
    case 'rule_based':
    default:
      return { label: '快速摘要', tone: 'neutral' };
  }
}

export function splitNonEmptyLines(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function canSubmitInviteItems(
  items: ReadonlyArray<{
    extractStatus: 'loading' | 'ready' | 'error';
    goal: string;
    summary: string;
  }>,
): boolean {
  if (items.length === 0) return false;
  return items.every(
    (item) =>
      item.extractStatus === 'ready' &&
      item.goal.trim().length > 0 &&
      item.summary.trim().length > 0,
  );
}
