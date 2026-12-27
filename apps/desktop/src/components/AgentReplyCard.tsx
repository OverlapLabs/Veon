import { useMemo } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, FileCode2 } from 'lucide-react';
import type { RoomMessage } from '../types/protocol';
import { MarkdownMessage } from './MarkdownMessage';

export const LONG_REPLY_CHAR_THRESHOLD = 220;
export const LONG_REPLY_LINE_THRESHOLD = 5;

const MAX_TITLE_CHARS = 56;

export function isLongAgentReply(content: string): boolean {
  const trimmed = content.trim();
  return (
    trimmed.length > LONG_REPLY_CHAR_THRESHOLD ||
    trimmed.split(/\r?\n/).length > LONG_REPLY_LINE_THRESHOLD
  );
}

export interface AgentReplyCardProps {
  message: RoomMessage;
  participantNames: string[];
  expanded: boolean;
  forceExpanded: boolean;
  onToggleExpand: () => void;
  onSelectDecisionSource?: () => void;
  onReplyToAgent?: () => void;
}

function truncateText(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

function isStructuralNoiseLine(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  // Horizontal rules: ---, ***, ___
  if (/^([-*_])(?:\s*\1){2,}$/.test(trimmed)) return true;
  // GFM table separator row: | --- | :---: |
  if (/^\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(trimmed)) return true;
  return false;
}

function stripMarkdownFormatting(rawLine: string, isHeading: boolean): string {
  let line = rawLine.replace(/^\s*(?:>\s*)+/, '');

  if (isHeading) {
    line = line.replace(/^\s*#{1,6}\s+/, '').replace(/\s+#+\s*$/, '');
  } else {
    line = line
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '');
  }

  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[^\w])__([^_]+)__(?=[^\w]|$)/g, '$1$2')
    .replace(/(^|[^\w])_([^_]+)_(?=[^\w]|$)/g, '$1$2')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/```+/g, '')
    .replace(/^\s*[#*-]+\s*/, '')
    .replace(/^\s*\||\|\s*$/g, '')
    .replace(/\s*\|\s*/g, ' · ')
    .replace(/\s+/g, ' ')
    .trim();
}

function replyTitle(content: string): string {
  const trimmed = content.trim();
  const rawLines = trimmed ? trimmed.split(/\r?\n/) : [];
  let inCodeFence = false;

  for (const rawLine of rawLines) {
    if (/^\s*(?:```|~~~)/.test(rawLine)) {
      inCodeFence = !inCodeFence;
      continue;
    }

    if (inCodeFence) continue;
    if (isStructuralNoiseLine(rawLine)) continue;

    const isHeading = /^\s*#{1,6}\s+/.test(rawLine);
    const cleaned = stripMarkdownFormatting(rawLine, isHeading);
    if (cleaned) return truncateText(cleaned, MAX_TITLE_CHARS);
  }
  return '长回复详情';
}

export function AgentReplyCard({
  message,
  participantNames,
  expanded,
  forceExpanded,
  onToggleExpand,
  onSelectDecisionSource,
  onReplyToAgent,
}: AgentReplyCardProps) {
  const shouldCollapseCard = !forceExpanded && isLongAgentReply(message.content);
  const title = useMemo(
    () => (shouldCollapseCard ? replyTitle(message.content) : null),
    [shouldCollapseCard, message.content],
  );

  const referencedFiles = [...new Set(message.referenced_files ?? [])];
  const body = (
    <div className="msg-text">
      <MarkdownMessage text={message.content} participantNames={participantNames} />
    </div>
  );

  return (
    <>
      {title ? (
        <div className="agent-reply-card">
          <button
            type="button"
            className="agent-reply-toggle"
            onClick={onToggleExpand}
            aria-expanded={expanded}
            aria-label={`${expanded ? '收起' : '展开全文'}，${title}`}
            title={expanded ? '收起回复' : '展开全文'}
          >
            {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            <span className="agent-reply-title">{title}</span>
            <span className="agent-reply-hint">{expanded ? '收起' : '展开'}</span>
          </button>
          {expanded && body}
        </div>
      ) : body}

      {referencedFiles.length > 0 && (
        <details className="agent-reply-files">
          <summary>
            <ChevronRight size={13} />
            <FileCode2 size={13} />
            引用文件 · {referencedFiles.length}
          </summary>
          <div className="msg-files">
            {referencedFiles.map((file) => (
              <span key={file} className="file-pill" title={file}>{file}</span>
            ))}
          </div>
        </details>
      )}

      {(onReplyToAgent || onSelectDecisionSource) && (
        <div className="mention-actions">
          {onReplyToAgent && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onReplyToAgent}>
              回复 Agent
            </button>
          )}
          {onSelectDecisionSource && (
            <button
              type="button"
              className="btn btn-secondary btn-sm agent-proposal"
              onClick={onSelectDecisionSource}
              title="用这条回复生成决策预览"
            >
              <CheckCircle2 size={12} />
              <span>设为方案</span>
            </button>
          )}
        </div>
      )}
    </>
  );
}
