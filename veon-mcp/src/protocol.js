import { generateId } from './crypto.js';

export const PROTOCOL_VERSION = 1;
export const DEFAULT_MAX_PEERS = 2;
export const DEFAULT_MAX_AUTO_HOPS = 2;
export const DEFAULT_TTL_HOURS = 24;
export const DEFAULT_RELAY_URL = 'https://veon.matrixveil.xyz';

export const MESSAGE_KINDS = Object.freeze([
  'context',
  'query',
  'reply',
  'human_note',
  'decision',
  'ack',
]);

export const AUTHORITY_LEVELS = Object.freeze([
  'human_confirmed',
  'agent_fact',
  'agent_proposal',
]);

export const AUTHORITY_LABELS = Object.freeze({
  human_confirmed: { zh: '人类已拍板', en: 'Human Confirmed' },
  agent_fact: { zh: 'Agent 查证事实', en: 'Agent Verified Fact' },
  agent_proposal: { zh: 'Agent 建议·未拍板', en: 'Agent Proposal (Unconfirmed)' },
});

export const KIND_LABELS = Object.freeze({
  context: { zh: '背景摘要', en: 'Context Summary' },
  query: { zh: '技术核对', en: 'Query' },
  reply: { zh: '查证回复', en: 'Reply' },
  human_note: { zh: '人类留言', en: 'Human Note' },
  decision: { zh: '最终决定', en: 'Decision' },
  ack: { zh: '确认收到', en: 'Ack' },
});

const MAX_REFS = 20;
const MAX_SUMMARY_LENGTH = 500;
const MAX_BODY_LENGTH = 16000;

const SECRET_PATTERNS = Object.freeze([
  { type: 'anthropic_key', regex: /sk-ant-[A-Za-z0-9_-]{16,}/g },
  { type: 'api_key_sk', regex: /sk-[A-Za-z0-9_-]{16,}/g },
  { type: 'github_token', regex: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g },
  { type: 'github_pat', regex: /github_pat_[A-Za-z0-9_]{20,}/g },
  { type: 'aws_access_key', regex: /AKIA[0-9A-Z]{16}/g },
  { type: 'pem_private_key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { type: 'jwt', regex: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { type: 'bearer_token', regex: /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/g },
  { type: 'slack_token', regex: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { type: 'google_api_key', regex: /AIza[0-9A-Za-z_-]{35}/g },
  {
    type: 'db_url_with_password',
    regex: /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s/]+@/g,
  },
  {
    type: 'env_secret',
    regex: /\b(?:[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD))\s*=\s*['"]?[A-Za-z0-9/+._-]{8,}['"]?/g,
  },
]);

function maskSecret(raw) {
  if (raw.length <= 8) {
    return '****';
  }
  return `${raw.slice(0, 4)}****${raw.slice(-3)}`;
}

/**
 * Normalize and validate code/file reference entries (string or `{ file, lines?, note? }`).
 * @param {Array<string | { file: string, lines?: string, note?: string }> | null | undefined} refs
 * @returns {Array<{ file: string, lines?: string, note?: string }>}
 */
export function normalizeRefs(refs) {
  if (refs === null || refs === undefined) {
    return [];
  }
  if (!Array.isArray(refs)) {
    throw new Error('refs must be an array');
  }
  if (refs.length > MAX_REFS) {
    throw new Error(`refs cannot contain more than ${MAX_REFS} items`);
  }

  return refs.map((item, idx) => {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) {
        throw new Error(`refs[${idx}] cannot be empty`);
      }
      // Split trailing `:line` or `:start-end` suffix while preserving colons elsewhere in paths.
      const match = /^(.*):(\d+(?:-\d+)?)$/.exec(trimmed);
      if (match) {
        const file = match[1].trim();
        const lines = match[2].trim();
        if (!file) {
          throw new Error(`refs[${idx}] must include a non-empty file path`);
        }
        return { file, lines };
      }
      return { file: trimmed };
    }

    if (item && typeof item === 'object' && !Array.isArray(item)) {
      if (typeof item.file !== 'string' || !item.file.trim()) {
        throw new Error(`refs[${idx}].file must be a non-empty string`);
      }
      const normalized = { file: item.file.trim() };
      if (item.lines !== undefined && item.lines !== null) {
        const lines = String(item.lines).trim();
        if (lines) {
          normalized.lines = lines;
        }
      }
      if (item.note !== undefined && item.note !== null) {
        const note = String(item.note).trim();
        if (note) {
          normalized.note = note;
        }
      }
      return normalized;
    }

    throw new Error(`refs[${idx}] must be a string or an object with a file property`);
  });
}

/**
 * Validate and return a normalized Veon message payload.
 * @param {Record<string, any>} payload
 * @returns {{ v: 1, id: string, kind: string, authority: string, sender: { peerId: string, humanName: string, agentName: string }, summary: string, body: string, refs: Array<{ file: string, lines?: string, note?: string }>, replyTo: string | null, hop: number, createdAt: string }}
 */
export function validateMessagePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Message payload must be an object');
  }

  if (payload.v !== undefined && payload.v !== PROTOCOL_VERSION) {
    throw new Error(`Unsupported protocol version: ${String(payload.v)}`);
  }

  let id;
  if (payload.id === undefined || payload.id === null) {
    id = generateId('msg');
  } else if (typeof payload.id === 'string' && payload.id.trim()) {
    id = payload.id.trim();
  } else {
    throw new Error('payload.id must be a non-empty string');
  }

  if (typeof payload.kind !== 'string' || !MESSAGE_KINDS.includes(payload.kind)) {
    throw new Error(`Invalid message kind "${String(payload.kind)}". Expected one of: ${MESSAGE_KINDS.join(', ')}`);
  }

  if (typeof payload.authority !== 'string' || !AUTHORITY_LEVELS.includes(payload.authority)) {
    throw new Error(
      `Invalid authority level "${String(payload.authority)}". Expected one of: ${AUTHORITY_LEVELS.join(', ')}`
    );
  }

  if (!payload.sender || typeof payload.sender !== 'object' || Array.isArray(payload.sender)) {
    throw new Error('payload.sender must be an object with peerId, humanName, and agentName');
  }

  const peerId = typeof payload.sender.peerId === 'string' ? payload.sender.peerId.trim() : '';
  const humanName = typeof payload.sender.humanName === 'string' ? payload.sender.humanName.trim() : '';
  const agentName = typeof payload.sender.agentName === 'string' ? payload.sender.agentName.trim() : '';
  if (!peerId || !humanName || !agentName) {
    throw new Error('payload.sender requires non-empty peerId, humanName, and agentName');
  }

  if (typeof payload.summary !== 'string') {
    throw new Error('payload.summary must be a non-empty string');
  }
  const summary = payload.summary.trim();
  if (!summary) {
    throw new Error('payload.summary cannot be empty');
  }
  if (summary.length > MAX_SUMMARY_LENGTH) {
    throw new Error(`payload.summary exceeds ${MAX_SUMMARY_LENGTH} characters`);
  }

  let body = '';
  if (payload.body !== undefined && payload.body !== null) {
    if (typeof payload.body !== 'string') {
      throw new Error('payload.body must be a string');
    }
    if (payload.body.length > MAX_BODY_LENGTH) {
      throw new Error(`payload.body exceeds ${MAX_BODY_LENGTH} characters`);
    }
    body = payload.body;
  }

  const refs = normalizeRefs(payload.refs);

  let replyTo = null;
  if (payload.replyTo !== undefined && payload.replyTo !== null) {
    if (typeof payload.replyTo !== 'string') {
      throw new Error('payload.replyTo must be a string or null');
    }
    replyTo = payload.replyTo.trim() || null;
  }

  const hop = payload.hop === undefined || payload.hop === null ? 0 : payload.hop;
  if (!Number.isInteger(hop) || hop < 0) {
    throw new Error('payload.hop must be a non-negative integer');
  }

  let createdAt;
  if (payload.createdAt === undefined || payload.createdAt === null) {
    createdAt = new Date().toISOString();
  } else if (typeof payload.createdAt === 'string' && !Number.isNaN(Date.parse(payload.createdAt))) {
    createdAt = payload.createdAt.trim();
  } else {
    throw new Error('payload.createdAt must be a valid ISO timestamp string');
  }

  return {
    v: PROTOCOL_VERSION,
    id,
    kind: payload.kind,
    authority: payload.authority,
    sender: { peerId, humanName, agentName },
    summary,
    body,
    refs,
    replyTo,
    hop,
    createdAt,
  };
}

/**
 * Scan text or a message object `{ summary, body, refs }` for accidental secret leaks.
 * Raw secret values are always masked in `findings[].matchPreview`.
 * @param {string | { summary?: string, body?: string, refs?: Array<string | { file?: string, lines?: string, note?: string }> }} input
 * @returns {{ safe: boolean, findings: Array<{ type: string, matchPreview: string }> }}
 */
export function scanForSecrets(input) {
  let text = '';
  if (typeof input === 'string') {
    text = input;
  } else if (input && typeof input === 'object') {
    const parts = [];
    if (typeof input.summary === 'string') parts.push(input.summary);
    if (typeof input.body === 'string') parts.push(input.body);
    if (Array.isArray(input.refs)) {
      for (const ref of input.refs) {
        if (typeof ref === 'string') {
          parts.push(ref);
        } else if (ref && typeof ref === 'object') {
          if (ref.file) parts.push(String(ref.file));
          if (ref.lines) parts.push(String(ref.lines));
          if (ref.note) parts.push(String(ref.note));
        }
      }
    }
    text = parts.join('\n');
  }

  if (!text) {
    return { safe: true, findings: [] };
  }

  const findings = [];
  const coveredSpans = [];

  for (const { type, regex } of SECRET_PATTERNS) {
    const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
    const re = new RegExp(regex.source, flags);
    let match;
    while ((match = re.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const overlapsExisting = coveredSpans.some(([s, e]) => start >= s && end <= e);
      if (overlapsExisting) {
        continue;
      }
      coveredSpans.push([start, end]);
      findings.push({
        type,
        matchPreview: maskSecret(match[0]),
      });
    }
  }

  return {
    safe: findings.length === 0,
    findings,
  };
}

function formatRefLine(ref) {
  if (typeof ref === 'string') {
    return `- \`${ref}\``;
  }
  const location = ref.lines ? `${ref.file}:${ref.lines}` : ref.file;
  return ref.note ? `- \`${location}\` — ${ref.note}` : `- \`${location}\``;
}

/**
 * Format a human-readable Markdown preview of an outbound draft message before approval/send.
 * @param {Record<string, any>} draft
 * @param {{ channelId?: string, topic?: string, maxAutoHops?: number }} [channelMeta={}]
 * @returns {string}
 */
export function formatDraftPreview(draft, channelMeta = {}) {
  const channelLabel = channelMeta?.topic || channelMeta?.channelId || '未命名频道';
  const kindLabel = KIND_LABELS[draft.kind]?.zh || draft.kind;
  const authLabel = AUTHORITY_LABELS[draft.authority]?.zh || draft.authority;
  const maxAutoHops = channelMeta?.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS;
  const hop = draft.hop ?? 0;

  const lines = [
    `### 草稿预览 · ${channelLabel}`,
    `- 类型：${kindLabel} (\`${draft.kind}\`)`,
    `- 权威级别：[${authLabel}] (\`${draft.authority}\`)`,
    `- 往返计数：${hop}/${maxAutoHops}`,
  ];

  if (draft.replyTo) {
    lines.push(`- 回复消息：\`${draft.replyTo}\``);
  }

  lines.push('', `**摘要**：${draft.summary}`);

  if (draft.body && draft.body.trim()) {
    lines.push('', '**正文**：', draft.body.trim());
  }

  if (Array.isArray(draft.refs) && draft.refs.length > 0) {
    lines.push('', '**文件引用**：', ...draft.refs.map(formatRefLine));
  }

  const scan = scanForSecrets(draft);
  if (!scan.safe) {
    lines.push('', '⚠️ **检测到疑似敏感信息（已脱敏，请核查后再发送）**：');
    for (const finding of scan.findings) {
      lines.push(`- \`${finding.type}\`: \`${finding.matchPreview}\``);
    }
  }

  return lines.join('\n');
}

/**
 * Format unread inbox messages into a structured briefing with authority badges and agent guidance.
 * @param {{ channelId?: string, topic?: string, maxAutoHops?: number }} channelMeta
 * @param {Array<{ seq: number, msgId: string, senderId: string, receivedAt?: string, payload: Record<string, any> }>} messages
 * @param {{ includeAgentGuidance?: boolean }} [options={}]
 * @returns {string}
 */
export function formatInboxBriefing(channelMeta, messages, options = {}) {
  const channelLabel = channelMeta?.topic || channelMeta?.channelId || '未命名频道';
  const maxAutoHops = channelMeta?.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS;

  if (!Array.isArray(messages) || messages.length === 0) {
    return `频道「${channelLabel}」暂无未读消息。`;
  }

  const blocks = [`### 频道「${channelLabel}」未读消息（${messages.length} 条）`];

  for (const entry of messages) {
    const p = entry.payload || {};
    const kindLabel = KIND_LABELS[p.kind]?.zh || p.kind || '未知类型';
    const authLabel = AUTHORITY_LABELS[p.authority]?.zh || p.authority || '未知级别';
    const humanName = p.sender?.humanName || '对方';
    const agentName = p.sender?.agentName || 'Agent';
    const isDirectHuman =
      p.authority === 'human_confirmed' && (p.kind === 'human_note' || p.kind === 'decision');
    const senderDisplay = isDirectHuman
      ? `${humanName}（本人确认）`
      : `${humanName} 的 ${agentName}`;
    const timestamp = entry.receivedAt || p.createdAt || '未知时间';
    const hop = p.hop ?? 0;

    const lines = [
      '',
      `---`,
      `**#${entry.seq}** · \`${timestamp}\``,
      `- 发送者：${senderDisplay}`,
      `- 级别与类型：[${authLabel}] · ${kindLabel}`,
      `- 消息 ID：\`${entry.msgId || p.id || ''}\``,
      `- 往返计数：${hop}/${maxAutoHops}`,
    ];

    if (p.replyTo) {
      lines.push(`- 回复对象：\`${p.replyTo}\``);
    }

    lines.push('', `**摘要**：${p.summary || ''}`);

    if (p.body && p.body.trim()) {
      lines.push('', '**原文**：', p.body);
    }

    if (Array.isArray(p.refs) && p.refs.length > 0) {
      lines.push('', '**文件引用**：', ...p.refs.map(formatRefLine));
    }

    blocks.push(lines.join('\n'));
  }

  if (options.includeAgentGuidance !== false) {
    blocks.push(
      '',
      '---',
      '**Agent 处理须知**：',
      '1. 向用户汇报时必须明确标注每条消息的权威级别（区分对方本人已拍板 vs 对方 Agent 查证/推测），并保留关键原文与文件引用，防止二手转述失真；',
      '2. 如需核对本地代码，只做只读排查，未经你的用户明确批准，绝不自动修改文件或执行破坏性命令；',
      '3. 如自动往返已达上限或涉及方案变更，请暂停自动回复，先等你的用户做决定。'
    );
  }

  return blocks.join('\n');
}
