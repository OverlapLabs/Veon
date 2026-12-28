import type {
  ContextPacket,
  ContextStalenessReport,
  ContextPacketDraft,
  PublishContextRequest,
} from '../types/protocol';

export type L0EditableField =
  | 'goal'
  | 'summary'
  | 'findings'
  | 'contracts'
  | 'rejected_options'
  | 'open_questions'
  | 'assumptions'
  | 'files';

export interface L0SharePolicy {
  excludedFiles: string[];
  editedFields: L0EditableField[];
  autoAddFiles: boolean;
}

export const DEFAULT_L0_SHARE_POLICY: L0SharePolicy = {
  excludedFiles: [],
  editedFields: [],
  autoAddFiles: true,
};

const STORAGE_PREFIX = 'veon_l0_share_policy::';

export function normalizeContextPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

export function uniqueNormalizedPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const trimmed = raw.trim();
    const norm = normalizeContextPath(trimmed);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
  }
  return out;
}

export function filterExcludedPaths(
  paths: readonly string[],
  excludedFiles: readonly string[],
): string[] {
  if (excludedFiles.length === 0) return uniqueNormalizedPaths(paths);
  const blocked = new Set(excludedFiles.map(normalizeContextPath).filter(Boolean));
  return uniqueNormalizedPaths(paths).filter(
    (item) => !blocked.has(normalizeContextPath(item)),
  );
}

export function loadL0SharePolicy(roomId: string, participantId: string): L0SharePolicy {
  try {
    const raw = globalThis.localStorage?.getItem(`${STORAGE_PREFIX}${roomId}::${participantId}`);
    if (!raw) return { ...DEFAULT_L0_SHARE_POLICY };
    const parsed = JSON.parse(raw) as Partial<L0SharePolicy>;
    return {
      excludedFiles: uniqueNormalizedPaths(parsed.excludedFiles ?? []),
      editedFields: Array.isArray(parsed.editedFields) ? parsed.editedFields : [],
      autoAddFiles: parsed.autoAddFiles ?? true,
    };
  } catch {
    return { ...DEFAULT_L0_SHARE_POLICY };
  }
}

export function saveL0SharePolicy(
  roomId: string,
  participantId: string,
  policy: L0SharePolicy,
): void {
  try {
    const normalized: L0SharePolicy = {
      excludedFiles: uniqueNormalizedPaths(policy.excludedFiles),
      editedFields: Array.from(new Set(policy.editedFields)),
      autoAddFiles: policy.autoAddFiles,
    };
    globalThis.localStorage?.setItem(
      `${STORAGE_PREFIX}${roomId}::${participantId}`,
      JSON.stringify(normalized),
    );
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function clearL0SharePolicy(roomId: string, participantId: string): void {
  try {
    globalThis.localStorage?.removeItem(`${STORAGE_PREFIX}${roomId}::${participantId}`);
  } catch {
    // Ignore storage access errors.
  }
}

export function toggleExcludedFile(
  excludedFiles: readonly string[],
  filePath: string,
  include: boolean,
): string[] {
  const norm = normalizeContextPath(filePath);
  if (!norm) return [...excludedFiles];
  const rest = excludedFiles.filter((item) => normalizeContextPath(item) !== norm);
  return include ? rest : [...rest, filePath.trim()];
}

// Git can discover paths even when the summary does not cite them. Apply the same
// policy to both lists, including already approved dirty-only paths.
export function sharedDirtyPaths(
  paths: readonly string[],
  base: Pick<ContextPacket, 'files' | 'dirty_files'>,
  policy: L0SharePolicy,
): string[] {
  const clean = filterExcludedPaths(paths, policy.excludedFiles);
  if (policy.autoAddFiles && !policy.editedFields.includes('files')) return clean;
  const allowed = new Set([...base.files, ...base.dirty_files].map(normalizeContextPath));
  return clean.filter(path => allowed.has(normalizeContextPath(path)));
}

export function scopedStaleness(ctx: ContextPacket, report: ContextStalenessReport, policy: L0SharePolicy): ContextStalenessReport {
  const paths = sharedDirtyPaths(report.current_dirty_files, ctx, policy);
  const previous = filterExcludedPaths(ctx.dirty_files, policy.excludedFiles);
  const changed = Boolean(ctx.head_commit) && !sameStringList(
    paths.map(normalizeContextPath).sort(), previous.map(normalizeContextPath).sort(),
  );
  const code = report.head_changed || changed;
  const session = report.reason === 'session_progressed' || report.reason === 'code_and_session_changed';
  return { ...report, current_dirty_files: paths, dirty_files_changed: changed, is_stale: code || session,
    reason: code ? (session ? 'code_and_session_changed' : 'code_changed') : session ? 'session_progressed' : 'fresh' };
}

export interface BackgroundL0MergeResult {
  request: PublishContextRequest;
  preservedEditedFields: L0EditableField[];
  skippedNewFiles: string[];
  skippedExcludedFiles: string[];
  hasAuthorizedUpdates: boolean;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Merges a background smart L0 summary into the mounted base context while enforcing:
 * 1. User-excluded file paths stay excluded from both `files` and `dirty_files`.
 * 2. Manually edited fields take priority over automated updates.
 * 3. Newly discovered files are only added when `policy.autoAddFiles` is authorized.
 * 4. `local_session_ref` is always preserved for session staleness tracking.
 */
export function mergeBackgroundL0Draft(
  baseContext: ContextPacket,
  draft: ContextPacketDraft,
  policy: L0SharePolicy,
  sessionId: string,
): BackgroundL0MergeResult {
  const edited = new Set<L0EditableField>(policy.editedFields);
  const blocked = new Set(policy.excludedFiles.map(normalizeContextPath).filter(Boolean));
  const preservedEditedFields: L0EditableField[] = [];

  const pickText = (field: 'goal' | 'summary', next: string, fallback: string) => {
    if (edited.has(field)) {
      preservedEditedFields.push(field);
      return fallback;
    }
    return next.trim() || fallback;
  };
  const pickList = (
    field: 'findings' | 'contracts' | 'rejected_options' | 'open_questions' | 'assumptions',
    next: readonly string[] | undefined,
    fallback: readonly string[] | undefined,
  ) => {
    if (edited.has(field)) {
      preservedEditedFields.push(field);
      return [...(fallback ?? [])];
    }
    return [...(next ?? [])];
  };

  const goal = pickText('goal', draft.goal, baseContext.goal);
  const summary = pickText('summary', draft.summary, baseContext.summary);
  const findings = pickList('findings', draft.findings, baseContext.findings);
  const contracts = pickList('contracts', draft.contracts, baseContext.contracts);
  const rejected_options = pickList(
    'rejected_options',
    draft.rejected_options,
    baseContext.rejected_options,
  );
  const open_questions = pickList(
    'open_questions',
    draft.open_questions,
    baseContext.open_questions,
  );
  const assumptions = pickList('assumptions', draft.assumptions, baseContext.assumptions);

  const baseFiles = filterExcludedPaths(baseContext.files ?? [], policy.excludedFiles);
  const baseFileNorms = new Set(baseFiles.map(normalizeContextPath));
  const draftFilesRaw = uniqueNormalizedPaths(draft.files ?? []);
  const skippedExcludedFiles: string[] = [];
  const candidateNewFiles: string[] = [];
  for (const file of draftFilesRaw) {
    const norm = normalizeContextPath(file);
    if (blocked.has(norm)) {
      skippedExcludedFiles.push(file);
    } else if (!baseFileNorms.has(norm)) {
      candidateNewFiles.push(file);
    }
  }

  let files: string[];
  let skippedNewFiles: string[] = [];
  if (!policy.autoAddFiles || edited.has('files')) {
    if (edited.has('files')) preservedEditedFields.push('files');
    files = baseFiles;
    skippedNewFiles = candidateNewFiles;
  } else {
    files = uniqueNormalizedPaths([...baseFiles, ...candidateNewFiles]);
  }

  const rawDirty = draft.dirty_files ?? baseContext.dirty_files ?? [];
  const dirty_files = sharedDirtyPaths(rawDirty, baseContext, policy);
  const allowedDirty = new Set(dirty_files.map(normalizeContextPath));
  const skipped = new Set(skippedNewFiles.map(normalizeContextPath));
  for (const file of rawDirty) {
    const norm = normalizeContextPath(file);
    if (!blocked.has(norm) && !allowedDirty.has(norm) && !skipped.has(norm)) {
      skippedNewFiles.push(file);
      skipped.add(norm);
    }
    if (blocked.has(norm) && !skippedExcludedFiles.some((f) => normalizeContextPath(f) === norm)) {
      skippedExcludedFiles.push(file);
    }
  }

  const hasAuthorizedUpdates =
    goal !== baseContext.goal ||
    summary !== baseContext.summary ||
    !sameStringList(findings, baseContext.findings ?? []) ||
    !sameStringList(contracts, baseContext.contracts ?? []) ||
    !sameStringList(rejected_options, baseContext.rejected_options ?? []) ||
    !sameStringList(open_questions, baseContext.open_questions ?? []) ||
    !sameStringList(assumptions, baseContext.assumptions ?? []) ||
    !sameStringList(files, baseContext.files ?? []) ||
    !sameStringList(dirty_files, baseContext.dirty_files ?? []);

  const request: PublishContextRequest = {
    expected_version: baseContext.version,
    participant_id: baseContext.participant_id,
    summary,
    goal,
    findings,
    contracts,
    rejected_options,
    open_questions,
    assumptions,
    files,
    tool_name: baseContext.tool_name,
    branch_name: draft.branch_name ?? baseContext.branch_name ?? undefined,
    repo_identifier: draft.repo_identifier ?? baseContext.repo_identifier ?? undefined,
    head_commit: draft.head_commit ?? baseContext.head_commit ?? undefined,
    dirty_files,
    local_session_ref: sessionId || baseContext.local_session_ref || undefined,
    source_session_updated_at:
      draft.source_session_updated_at ?? baseContext.source_session_updated_at ?? undefined,
    test_status: baseContext.test_status ?? undefined,
    build_status: baseContext.build_status ?? undefined,
  };

  return {
    request,
    preservedEditedFields,
    skippedNewFiles,
    skippedExcludedFiles,
    hasAuthorizedUpdates,
  };
}
