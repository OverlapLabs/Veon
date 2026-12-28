import type { AdapterKind, DiscoveredSession, ParticipantSummary } from '../types/protocol';
import { adapterLabel } from './adapterLabel.ts';

export interface ProjectSessionGroup {
  projectKey: string;
  projectName: string;
  workspacePath: string | null;
  latestUpdatedAt: string;
  sessions: DiscoveredSession[];
}

export interface AgentSessionGroup {
  adapterKind: AdapterKind;
  label: string;
  totalCount: number;
  projects: ProjectSessionGroup[];
}

const ADAPTER_ORDER: AdapterKind[] = [
  'antigravity',
  'codex',
  'claude_code',
  'cursor',
  'open_code',
  'custom',
];

/** Filters out internal shadow/decision threads spawned by Veon itself so the picker stays clean. */
export function isInternalVeonSession(session: DiscoveredSession): boolean {
  const title = session.title.trim();
  const preview = session.preview.trim();
  if (title.startsWith('/plan [Veon Group Alignment')) return true;
  if (title.startsWith('[Veon Group Alignment')) return true;
  if (title.startsWith('[Veon L0 Summary]') || preview.startsWith('[Veon L0 Summary]')) return true;
  if (title.startsWith('Veon Decision ·')) return true;
  if (!title && !preview && !session.name?.trim()) return true;
  return false;
}

export function extractProjectName(workspacePath: string | null): string {
  if (!workspacePath || !workspacePath.trim()) return '未绑定工作区';
  const cleaned = workspacePath.trim().replace(/\/+$/, '');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || cleaned;
}

export function shortenWorkspacePath(workspacePath: string | null): string {
  if (!workspacePath) return '无本地项目目录';
  return workspacePath.replace(/^\/Users\/[^/]+/, '~');
}

export function formatRelativeTime(iso: string): string {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} 天前`;
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function sessionKey(s: DiscoveredSession): string {
  return `${s.adapter_kind}:${s.session_id}`;
}

/** A conversation is local to one adapter on one owner's device. Labels can change. */
export function localSessionBindings(
  participants: ParticipantSummary[], sessions: DiscoveredSession[], userId?: string, deviceId?: string,
) {
  const byKey = new Map(sessions.map((s) => [sessionKey(s), s]));
  const bindings = new Map<string, DiscoveredSession>();
  if (!userId || !deviceId) return bindings;
  for (const p of participants) {
    if (p.kind !== 'agent' || p.status === 'detached' || p.owner_user_id !== userId ||
        p.device_id !== deviceId || !p.local_session_ref || !p.adapter_kind) continue;
    const session = byKey.get(`${p.adapter_kind}:${p.local_session_ref}`);
    if (session) bindings.set(p.id, session);
  }
  return bindings;
}

function readableLabel(session: DiscoveredSession, value?: string | null): string {
  const label = value?.replace(/\s+/g, ' ').trim() ?? '';
  const id = session.session_id.toLowerCase();
  if (!label || label.toLowerCase() === id ||
      label.toLowerCase() === `${adapterLabel(session.adapter_kind).toLowerCase()} · ${id}`) return '';
  return label;
}

function unnamedSession(session: DiscoveredSession): string {
  const project = session.workspace_path?.trim() ? extractProjectName(session.workspace_path) : '未命名会话';
  return `${adapterLabel(session.adapter_kind)}·${project}`;
}

export function sessionDisplayTitle(session: DiscoveredSession): string {
  return readableLabel(session, session.name) || readableLabel(session, session.title) ||
    Array.from(readableLabel(session, session.preview)).slice(0, 42).join('') || unnamedSession(session);
}

/** Safe outbound title fallback that never leaks raw private session preview text. */
export function safeSessionGoalFallback(session: DiscoveredSession): string {
  const name = readableLabel(session, session.name);
  if (name) return name;
  const title = readableLabel(session, session.title);
  const preview = readableLabel(session, session.preview);
  const isPreviewExcerpt = Boolean(
    title && preview && preview.startsWith(title.replace(/(?:\.\.\.|…)$/, '')),
  );
  if (title && !isPreviewExcerpt) return title;
  return unnamedSession(session);
}

/** A fallback prompt may help identify the session locally. Never publish it as an alias. */
export function suggestAgentMentionName(session: DiscoveredSession, existingNames: Set<string>): string {
  const name = readableLabel(session, session.name);
  const legacyTitle = session.name === undefined ? readableLabel(session, session.title) : '';
  const preview = readableLabel(session, session.preview);
  const isExcerpt = preview && preview.startsWith(legacyTitle.replace(/(?:\.\.\.|…)$/, ''));
  const primary = name || (legacyTitle && !isExcerpt ? legacyTitle : unnamedSession(session));
  let candidate = primary;
  for (let n = 2; existingNames.has(candidate.toLowerCase()); n += 1) {
    candidate = `${primary}#${n}`;
  }
  return candidate;
}

/**
 * Organizes discovered local sessions into the 3-level hierarchy:
 * Agent (`adapter_kind`) -> Project (`workspace_path`) -> Conversations (`updated_at` DESC).
 */
export function groupSessionsByAgentAndProject(
  sessions: DiscoveredSession[],
  options?: { query?: string; includeInternal?: boolean },
): AgentSessionGroup[] {
  const q = (options?.query ?? '').trim().toLowerCase();
  const includeInternal = options?.includeInternal ?? false;

  const filtered = sessions.filter((s) => {
    if (!includeInternal && isInternalVeonSession(s)) return false;
    if (!q) return true;
    const project = extractProjectName(s.workspace_path).toLowerCase();
    return (
      sessionDisplayTitle(s).toLowerCase().includes(q) ||
      s.title.toLowerCase().includes(q) ||
      s.preview.toLowerCase().includes(q) ||
      project.includes(q) ||
      (s.workspace_path ?? '').toLowerCase().includes(q) ||
      (s.git_branch ?? '').toLowerCase().includes(q) ||
      adapterLabel(s.adapter_kind).toLowerCase().includes(q)
    );
  });

  const byAdapter = new Map<AdapterKind, Map<string, ProjectSessionGroup>>();

  for (const session of filtered) {
    let projectMap = byAdapter.get(session.adapter_kind);
    if (!projectMap) {
      projectMap = new Map();
      byAdapter.set(session.adapter_kind, projectMap);
    }
    const projectKey = session.workspace_path?.trim() || '__unbound__';
    let group = projectMap.get(projectKey);
    if (!group) {
      group = {
        projectKey,
        projectName: extractProjectName(session.workspace_path),
        workspacePath: session.workspace_path,
        latestUpdatedAt: session.updated_at,
        sessions: [],
      };
      projectMap.set(projectKey, group);
    }
    group.sessions.push(session);
    if (session.updated_at > group.latestUpdatedAt) {
      group.latestUpdatedAt = session.updated_at;
    }
  }

  const result: AgentSessionGroup[] = [];
  for (const kind of ADAPTER_ORDER) {
    const projectMap = byAdapter.get(kind);
    if (!projectMap || projectMap.size === 0) continue;

    const projects = Array.from(projectMap.values())
      .map((g) => ({
        ...g,
        sessions: [...g.sessions].sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
      }))
      .sort((a, b) => {
        if (a.projectKey === '__unbound__') return 1;
        if (b.projectKey === '__unbound__') return -1;
        return b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
      });

    result.push({
      adapterKind: kind,
      label: adapterLabel(kind),
      totalCount: projects.reduce((sum, p) => sum + p.sessions.length, 0),
      projects,
    });
  }

  return result;
}
