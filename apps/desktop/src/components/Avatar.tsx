import { adapterLabel } from '../utils/adapterLabel';
import antigravityIcon from '../assets/agents/antigravity.svg';
import claudeIcon from '../assets/agents/claudecode.svg';
import codexIcon from '../assets/agents/codex.svg';
import grokIcon from '../assets/agents/grok.svg';
import cursorIcon from '../assets/agents/cursor.svg';
import veonIcon from '../assets/veon.svg';
import type { AdapterKind, ParticipantSummary } from '../types/protocol';

const AGENT_ICONS: Partial<Record<AdapterKind, string>> = {
  antigravity: antigravityIcon,
  claude_code: claudeIcon,
  codex: codexIcon,
  grok_build: grokIcon,
  cursor: cursorIcon,
};

export { adapterLabel };

export function AgentAttribution({ agent, participants }: {
  agent: ParticipantSummary;
  participants: ParticipantSummary[];
}) {
  const owner = ownerNameForParticipant(agent, participants);
  const tool = adapterLabel(agent.adapter_kind);
  const label = owner + '的 ' + (agent.display_name === tool ? 'Agent' : tool);
  return <span className="msg-attribution" title={label}>{label}</span>;
}

export function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export function stableOwnerTone(userId: string, currentUserId?: string): 'cool' | 'warm' {
  if (currentUserId && userId === currentUserId) return 'cool';
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = (hash * 31 + userId.charCodeAt(i)) % 997;
  }
  return hash % 2 === 0 ? 'cool' : 'warm';
}

function humanVariant(name: string): string {
  let sum = 0;
  for (let i = 0; i < name.length; i += 1) sum += name.charCodeAt(i);
  return `human-${sum % 3}`;
}

function initials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  return trimmed.slice(0, 1).toUpperCase();
}

interface AvatarProps {
  name: string;
  kind?: 'human' | 'agent';
  adapterKind?: AdapterKind | null;
  size?: number;
  round?: boolean;
}

export function Avatar({ name, kind = 'human', adapterKind, size = 36, round = false }: AvatarProps) {
  const style = { width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.42)) };

  if (kind === 'agent') {
    const src = (adapterKind && AGENT_ICONS[adapterKind]) || veonIcon;
    return (
      <span className={`avatar-box agent${round ? ' round' : ''}`} style={style} title={name}>
        <img src={src} alt={name} />
      </span>
    );
  }

  return (
    <span
      className={`avatar-box ${humanVariant(name)}${round ? ' round' : ''}`}
      style={style}
      title={name}
    >
      {initials(name)}
    </span>
  );
}

interface GroupAvatarProps {
  title: string;
  participants?: ParticipantSummary[];
  size?: number;
  archived?: boolean;
}

/** Feishu-inspired 2x2 mosaic group avatar combining human members and invited agents. */
export function GroupAvatar({
  title,
  participants = [],
  size = 38,
  archived = false,
}: GroupAvatarProps) {
  const active = participants.filter((p) => p.status !== 'detached');
  const humans = active.filter((p) => p.kind === 'human');
  const agents = active.filter((p) => p.kind === 'agent');
  const tiles = [...humans.slice(0, 2), ...agents.slice(0, 2)].slice(0, 4);

  if (tiles.length <= 1) {
    return (
      <span
        className={`group-avatar-single${archived ? ' archived' : ''}`}
        style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}
        title={title}
      >
        {initials(title)}
      </span>
    );
  }

  const tileSize = Math.floor((size - 8) / 2);

  return (
    <span
      className={`group-avatar-grid${archived ? ' archived' : ''}`}
      style={{ width: size, height: size }}
      title={title}
    >
      {tiles.map((p) => (
        <Avatar
          key={p.id}
          name={p.display_name}
          kind={p.kind}
          adapterKind={p.adapter_kind}
          size={tileSize}
          round
        />
      ))}
    </span>
  );
}

export function ownerNameForParticipant(
  participant: ParticipantSummary,
  participants: ParticipantSummary[],
): string {
  const owner = participants.find(
    (p) => p.kind === 'human' && p.owner_user_id === participant.owner_user_id,
  );
  return owner?.display_name ?? '队友';
}
