import { BookmarkCheck, ChevronUp, FilePenLine, ListChecks, NotebookPen, Sparkles } from 'lucide-react';
import { useId, useMemo } from 'react';
import { summaryMessages } from '../utils/discussionSummary';
import type { RoomMessage, RoomSnapshotPayload } from '../types/protocol';
import { discussionForDraft } from '../utils/round';
import { useDisclosure } from '../utils/useDisclosure';

interface RoundToolsProps {
  snapshot: RoomSnapshotPayload;
  text: string;
  decisionTarget: string;
  onSummary: (messages: RoomMessage[]) => void;
  onDraft: (auto: boolean, text?: string) => void;
  onDecisions: () => void;
  onCheckpoints: () => void;
  onOpen: () => void;
}

export function RoundTools({
  snapshot, text, decisionTarget, onSummary, onDraft, onDecisions, onCheckpoints, onOpen,
}: RoundToolsProps) {
  const { open, rootRef, triggerRef, toggle, close } = useDisclosure();
  const panelId = useId();
  const { messages } = useMemo(() => discussionForDraft(snapshot), [snapshot.messages, snapshot.checkpoints]);
  const notes = useMemo(() => summaryMessages(messages), [messages]);
  const longRound = messages.length >= 10 || messages.reduce((n, m) => n + m.content.length, 0) >= 6000;
  const count = snapshot.decisions.filter((d) => d.status === 'draft').length;

  return (
    <div className="round-tools" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`tool-btn${open ? ' active-blue' : ''}`}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title="整理小结、提炼结论与查看草案"
        aria-label="整理讨论"
        onClick={() => {
          if (!open) onOpen();
          toggle();
        }}
      >
        <ListChecks size={16} />
        <span>整理讨论</span>
        {longRound && <small>本轮 {messages.length} 条</small>}
        <ChevronUp size={12} />
      </button>
      {open && (
        <div id={panelId} className="feishu-dropdown" role="group" aria-label="整理讨论">
          <div className="dropdown-section-label" title={messages.length ? `提炼方式 · ${decisionTarget}` : undefined}>
            {messages.length ? `本轮 ${messages.length} 条讨论 · ${decisionTarget}` : '本轮暂无讨论'}
          </div>
          <button type="button" className="feishu-dropdown-item" disabled={!notes.length}
            onClick={() => { close(); onSummary(notes); }}>
            <NotebookPen size={15} />整理小结
          </button>
          <button type="button" className="feishu-dropdown-item" disabled={!messages.length}
            onClick={() => { close(); onDraft(true); }}>
            <Sparkles size={15} />提炼本轮结论
          </button>
          <button type="button" className="feishu-dropdown-item"
            onClick={() => { close(); onDraft(false, text.trim()); }}>
            <FilePenLine size={15} />{text.trim() ? '用输入内容起草' : '手动起草'}
          </button>
          <div className="dropdown-divider" />
          <button type="button" className="feishu-dropdown-item"
            onClick={() => { close(); onDecisions(); }}>
            <ListChecks size={15} />查看结论{count > 0 && ` · ${count} 份草案`}
          </button>
          <button type="button" className="feishu-dropdown-item"
            onClick={() => { close(); onCheckpoints(); }}>
            <BookmarkCheck size={15} />上下文与检查点
          </button>
        </div>
      )}
    </div>
  );
}
