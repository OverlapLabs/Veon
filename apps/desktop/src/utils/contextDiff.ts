import type { ContextPacket } from '../types/protocol';

export interface ComparableContextFields {
  goal: string;
  summary: string;
  findings: string[];
  contracts: string[];
  rejected_options: string[];
  open_questions: string[];
  assumptions: string[];
  files: string[];
  branch_name: string | null;
  head_commit: string | null;
  test_status: string | null;
  build_status: string | null;
}

export interface ScalarContextDiff {
  field: string;
  label: string;
  before: string;
  after: string;
}

export interface ListContextDiff {
  field: string;
  label: string;
  added: string[];
  removed: string[];
}

export interface ContextDiffSummary {
  hasChanges: boolean;
  scalarChanges: ScalarContextDiff[];
  listChanges: ListContextDiff[];
}

function norm(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function diffList(prev: string[] | undefined, next: string[]): { added: string[]; removed: string[] } {
  const prevClean = (prev ?? []).map((v) => v.trim()).filter(Boolean);
  const nextClean = next.map((v) => v.trim()).filter(Boolean);
  const prevSet = new Set(prevClean);
  const nextSet = new Set(nextClean);
  return {
    added: nextClean.filter((item) => !prevSet.has(item)),
    removed: prevClean.filter((item) => !nextSet.has(item)),
  };
}

export function computeContextDiff(
  existing: ContextPacket | undefined,
  next: ComparableContextFields,
): ContextDiffSummary {
  if (!existing) {
    return { hasChanges: false, scalarChanges: [], listChanges: [] };
  }

  const scalarPairs: Array<[string, string, string, string]> = [
    ['goal', '目标', norm(existing.goal), norm(next.goal)],
    ['summary', '摘要', norm(existing.summary), norm(next.summary)],
    ['branch_name', '分支', norm(existing.branch_name), norm(next.branch_name)],
    ['head_commit', 'HEAD', norm(existing.head_commit), norm(next.head_commit)],
    ['test_status', '测试状态', norm(existing.test_status), norm(next.test_status)],
    ['build_status', '构建状态', norm(existing.build_status), norm(next.build_status)],
  ];

  const scalarChanges: ScalarContextDiff[] = [];
  for (const [field, label, before, after] of scalarPairs) {
    if (before !== after) {
      scalarChanges.push({ field, label, before, after });
    }
  }

  const listPairs: Array<[string, string, string[] | undefined, string[]]> = [
    ['findings', '关键发现', existing.findings, next.findings],
    ['contracts', '接口契约', existing.contracts, next.contracts],
    ['rejected_options', '已排除方案', existing.rejected_options, next.rejected_options],
    ['open_questions', '待讨论问题', existing.open_questions, next.open_questions],
    ['assumptions', '前提假设', existing.assumptions, next.assumptions],
    ['files', '关联文件', existing.files, next.files],
  ];

  const listChanges: ListContextDiff[] = [];
  for (const [field, label, prevItems, nextItems] of listPairs) {
    const { added, removed } = diffList(prevItems, nextItems);
    if (added.length > 0 || removed.length > 0) {
      listChanges.push({ field, label, added, removed });
    }
  }

  return {
    hasChanges: scalarChanges.length > 0 || listChanges.length > 0,
    scalarChanges,
    listChanges,
  };
}
