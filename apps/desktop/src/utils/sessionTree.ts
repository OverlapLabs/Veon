import type { AdapterKind, DiscoveredSession } from '../types/protocol';
import { adapterLabel } from '../components/Avatar';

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
  if (title.startsWith('/plan [Veon Group Alignment')) return true;
  if (title.startsWith('[Veon Group Alignment')) return true;
  if (title.startsWith('Veon Decision ·')) return true;
  if (!title && !session.preview.trim()) return true;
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

export function sessionDisplayTitle(session: DiscoveredSession): string {
  const title = session.title.trim();
  if (title) return title;
  const preview = session.preview.trim();
  if (preview) return preview.slice(0, 42);
  return `会话 ${session.session_id.slice(0, 8)}`;
}

const MAX_MENTION_TAG_CHARS = 24;

function truncateMentionTag(raw: string, maxChars = MAX_MENTION_TAG_CHARS): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) {
    return normalized;
  }

  const limit = Math.max(1, maxChars - 1);
  let slice = chars.slice(0, limit).join('');
  const nextChar = chars[limit] ?? '';
  const lastChar = chars[limit - 1] ?? '';

  // Avoid chopping mid-word on ASCII words when a clean boundary is reasonably close.
  if (/[A-Za-z0-9_-]/.test(lastChar) && /[A-Za-z0-9_-]/.test(nextChar)) {
    const minKeep = Math.floor(limit * 0.55);
    const lastSpace = slice.lastIndexOf(' ');
    if (lastSpace >= minKeep) {
      slice = slice.slice(0, lastSpace);
    }
  }

  const cleaned = slice.replace(/[\s·,:;、，。/\\-]+$/, '').trim() || slice.trim();
  return `${cleaned}…`;
}

/**
 * Generates a concise, human-friendly @mentionable name for a mounted agent conversation,
 * ensuring uniqueness even when multiple sessions from the same adapter join one room.
 */
export function suggestAgentMentionName(
  session: DiscoveredSession,
  existingNames: Set<string>,
): string {
  const baseTool = adapterLabel(session.adapter_kind);
  const rawTitle = session.title.trim();
  const project = extractProjectName(session.workspace_path);
  const shortTag = rawTitle
    ? truncateMentionTag(rawTitle)
    : project !== '未绑定工作区'
      ? truncateMentionTag(project)
      : session.session_id.slice(0, 6);

  const primary = `${baseTool}·${shortTag}`;
  if (!existingNames.has(primary.toLowerCase())) {
    return primary;
  }
  let suffix = 2;
  while (existingNames.has(`${primary}#${suffix}`.toLowerCase())) {
    suffix += 1;
  }
  return `${primary}#${suffix}`;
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
