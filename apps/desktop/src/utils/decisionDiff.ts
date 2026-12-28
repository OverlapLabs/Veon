import type {
  AgentActionItem,
  DecisionKind,
  DecisionRecord,
  RejectedOption,
} from '../types/protocol';

export interface AssignmentDiffEntry {
  previous: AgentActionItem;
  current: AgentActionItem;
  changedFields: string[];
}

export interface DecisionRevisionDiff {
  previousVersion: number;
  currentVersion: number;
  titleChanged: { from: string; to: string } | null;
  contentChanged: { from: string; to: string } | null;
  kindChanged: { from: DecisionKind; to: DecisionKind } | null;
  addedRejected: RejectedOption[];
  removedRejected: RejectedOption[];
  addedFiles: string[];
  removedFiles: string[];
  addedActions: AgentActionItem[];
  removedActions: AgentActionItem[];
  changedActions: AssignmentDiffEntry[];
  hasChanges: boolean;
}

type DiffableDecision = Pick<
  DecisionRecord,
  | 'version'
  | 'title'
  | 'content'
  | 'decision_kind'
  | 'rejected_options'
  | 'referenced_files'
  | 'agent_actions'
>;

function normalizeText(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function normalizeModules(modules: readonly string[] | undefined): string[] {
  return (modules ?? [])
    .map((m) => m.trim())
    .filter(Boolean);
}

function assignmentFallbackKey(action: AgentActionItem): string {
  const title = normalizeText(action.title).toLowerCase();
  if (title) return `title:${title}`;
  return `out:${normalizeText(action.expected_output).toLowerCase()}`;
}

function assignmentMatchKey(action: AgentActionItem): string {
  const id = normalizeText(action.id);
  if (id) return `id:${id}`;
  return assignmentFallbackKey(action);
}

function rejectedKey(item: RejectedOption): string {
  return `${normalizeText(item.option).toLowerCase()}::${normalizeText(item.reason).toLowerCase()}`;
}

function diffActionFields(prev: AgentActionItem, next: AgentActionItem): string[] {
  const changed: string[] = [];
  if (normalizeText(prev.title) !== normalizeText(next.title)) {
    changed.push('任务标题');
  }
  if (
    prev.participant_id !== next.participant_id ||
    prev.owner_user_id !== next.owner_user_id
  ) {
    changed.push('负责人');
  }
  if (
    JSON.stringify(normalizeModules(prev.target_modules)) !==
    JSON.stringify(normalizeModules(next.target_modules))
  ) {
    changed.push('负责模块');
  }
  if (normalizeText(prev.expected_output) !== normalizeText(next.expected_output)) {
    changed.push('预期产出');
  }
  if (normalizeText(prev.boundary) !== normalizeText(next.boundary)) {
    changed.push('改动边界');
  }
  if ((prev.track_in_roadmap !== false) !== (next.track_in_roadmap !== false)) {
    changed.push('路线图跟踪');
  }
  return changed;
}

export function computeDecisionRevisionDiff(
  previous: DiffableDecision,
  current: DiffableDecision,
): DecisionRevisionDiff {
  const prevTitle = normalizeText(previous.title);
  const currTitle = normalizeText(current.title);
  const titleChanged = prevTitle !== currTitle ? { from: prevTitle, to: currTitle } : null;

  const prevContent = normalizeText(previous.content);
  const currContent = normalizeText(current.content);
  const contentChanged =
    prevContent !== currContent ? { from: prevContent, to: currContent } : null;

  const kindChanged =
    previous.decision_kind !== current.decision_kind
      ? { from: previous.decision_kind, to: current.decision_kind }
      : null;

  const prevRejMap = new Map(
    (previous.rejected_options ?? []).map((item) => [rejectedKey(item), item]),
  );
  const currRejMap = new Map(
    (current.rejected_options ?? []).map((item) => [rejectedKey(item), item]),
  );
  const addedRejected = [...currRejMap.entries()]
    .filter(([key]) => !prevRejMap.has(key))
    .map(([, item]) => item);
  const removedRejected = [...prevRejMap.entries()]
    .filter(([key]) => !currRejMap.has(key))
    .map(([, item]) => item);

  const prevFiles = new Set((previous.referenced_files ?? []).map((f) => f.trim()).filter(Boolean));
  const currFiles = new Set((current.referenced_files ?? []).map((f) => f.trim()).filter(Boolean));
  const addedFiles = [...currFiles].filter((f) => !prevFiles.has(f));
  const removedFiles = [...prevFiles].filter((f) => !currFiles.has(f));

  const prevActions = previous.agent_actions ?? [];
  const currActions = current.agent_actions ?? [];

  const prevByKey = new Map<string, AgentActionItem>();
  const prevByFallback = new Map<string, AgentActionItem>();
  for (const act of prevActions) {
    prevByKey.set(assignmentMatchKey(act), act);
    prevByFallback.set(assignmentFallbackKey(act), act);
  }

  const matchedPrev = new Set<AgentActionItem>();
  const addedActions: AgentActionItem[] = [];
  const changedActions: AssignmentDiffEntry[] = [];

  for (const act of currActions) {
    const byId = prevByKey.get(assignmentMatchKey(act));
    const match =
      byId && !matchedPrev.has(byId)
        ? byId
        : (() => {
            const fb = prevByFallback.get(assignmentFallbackKey(act));
            return fb && !matchedPrev.has(fb) ? fb : undefined;
          })();
    if (!match) {
      addedActions.push(act);
      continue;
    }
    matchedPrev.add(match);
    const changedFields = diffActionFields(match, act);
    if (changedFields.length > 0) {
      changedActions.push({ previous: match, current: act, changedFields });
    }
  }

  const removedActions = prevActions.filter((act) => !matchedPrev.has(act));

  const hasChanges = Boolean(
    titleChanged ||
      contentChanged ||
      kindChanged ||
      addedRejected.length ||
      removedRejected.length ||
      addedFiles.length ||
      removedFiles.length ||
      addedActions.length ||
      removedActions.length ||
      changedActions.length,
  );

  return {
    previousVersion: previous.version,
    currentVersion: current.version,
    titleChanged,
    contentChanged,
    kindChanged,
    addedRejected,
    removedRejected,
    addedFiles,
    removedFiles,
    addedActions,
    removedActions,
    changedActions,
    hasChanges,
  };
}
