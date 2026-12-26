import { useMemo, type KeyboardEvent } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, FileCode2 } from 'lucide-react';
import type { RoomMessage } from '../types/protocol';
import { MarkdownMessage } from './MarkdownMessage';

export const LONG_REPLY_CHAR_THRESHOLD = 220;
export const LONG_REPLY_LINE_THRESHOLD = 5;

const MAX_TITLE_CHARS = 56;
const MAX_PREVIEW_CHARS = 320;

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

interface ReplySummary {
  title: string;
  preview: string;
  charCount: number;
  lineCount: number;
}

function extractReplySummary(content: string): ReplySummary {
  const trimmed = content.trim();
  const rawLines = trimmed ? trimmed.split(/\r?\n/) : [];
  const charCount = trimmed.length;
  const lineCount = rawLines.length;

  const proseLines: Array<{ text: string; isHeading: boolean }> = [];
  const codeFallbackLines: string[] = [];
  let inCodeFence = false;

  for (const rawLine of rawLines) {
    if (/^\s*(?:```|~~~)/.test(rawLine)) {
      inCodeFence = !inCodeFence;
      continue;
    }

    if (inCodeFence) {
      const cleanedCode = rawLine.replace(/\s+/g, ' ').trim();
      if (cleanedCode) codeFallbackLines.push(cleanedCode);
      continue;
    }

    if (isStructuralNoiseLine(rawLine)) continue;

    const isHeading = /^\s*#{1,6}\s+/.test(rawLine);
    const cleaned = stripMarkdownFormatting(rawLine, isHeading);
    if (cleaned) {
      proseLines.push({ text: cleaned, isHeading });
    }
  }

  const rawTitle = proseLines[0]?.text ?? codeFallbackLines[0] ?? '长回复详情';
  const title = truncateText(rawTitle, MAX_TITLE_CHARS);

  let rawPreview = '';
  if (proseLines.length > 1 && proseLines[0].isHeading) {
    rawPreview = proseLines
      .slice(1)
      .map((item) => item.text)
      .join(' ');
  } else if (proseLines.length === 1 && proseLines[0].isHeading && codeFallbackLines.length > 0) {
    rawPreview = codeFallbackLines.join(' ');
  } else if (proseLines.length > 0) {
    rawPreview = proseLines.map((item) => item.text).join(' ');
  } else if (codeFallbackLines.length > 0) {
    rawPreview = codeFallbackLines.join(' ');
  } else {
    rawPreview = rawTitle;
  }

  return {
    title,
    preview: truncateText(rawPreview, MAX_PREVIEW_CHARS),
    charCount,
    lineCount,
  };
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
  const summary = useMemo(
    () => (shouldCollapseCard ? extractReplySummary(message.content) : null),
    [shouldCollapseCard, message.content],
  );

  const referencedFiles = message.referenced_files ?? [];

  const renderFiles = () =>
    referencedFiles.length > 0 ? (
      <div className="msg-files">
        {referencedFiles.map((file) => (
          <span key={file} className="file-pill" title={file}>
            <FileCode2 size={12} />
            {file}
          </span>
        ))}
      </div>
    ) : null;

  if (!shouldCollapseCard || !summary) {
    return (
      <div className="agent-reply-card compact-reply">
        <div className="msg-text">
          <MarkdownMessage text={message.content} participantNames={participantNames} />
        </div>
        {renderFiles()}
        {(onSelectDecisionSource || onReplyToAgent) && (
          <div className="mention-actions">
            {onSelectDecisionSource && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onSelectDecisionSource}
                title="把这条人类或 Agent 消息带入决策预览"
              >
                <CheckCircle2 size={12} />
                <span>设为方案</span>
              </button>
            )}
            {onReplyToAgent && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onReplyToAgent}
              >
                回复 Agent
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const handlePreviewKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onToggleExpand();
    }
  };

  return (
    <div className={`agent-reply-card${expanded ? ' expanded' : ''}`}>
      <div className="agent-reply-head">
        <button
          type="button"
          className="agent-reply-toggle"
          onClick={onToggleExpand}
          aria-expanded={expanded}
        >
          {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          <span className="agent-reply-title">{summary.title}</span>
        </button>

        <div className="agent-reply-meta">
          <span>
            约 {summary.charCount} 字 · {summary.lineCount} 行
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onToggleExpand}
          >
            {expanded ? '收起' : '展开全文'}
          </button>
        </div>
      </div>

      {!expanded ? (
        <div
          className="agent-reply-preview"
          role="button"
          tabIndex={0}
          onClick={onToggleExpand}
          onKeyDown={handlePreviewKeyDown}
          title="点击展开全文"
        >
          {summary.preview}
        </div>
      ) : (
        <div className="agent-reply-full">
          <div className="msg-text">
            <MarkdownMessage text={message.content} participantNames={participantNames} />
          </div>
        </div>
      )}

      {renderFiles()}

      <div className="agent-reply-footer">
        {onSelectDecisionSource && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onSelectDecisionSource}
            title="把这条人类或 Agent 消息带入决策预览"
          >
            <CheckCircle2 size={12} />
            <span>设为方案</span>
          </button>
        )}
        {onReplyToAgent && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onReplyToAgent}
          >
            回复 Agent
          </button>
        )}
        {expanded && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onToggleExpand}
          >
            收起
          </button>
        )}
      </div>
    </div>
  );
}
