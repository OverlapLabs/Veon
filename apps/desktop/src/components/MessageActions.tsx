import { ArrowUpRight, Bot, Link2, UserPlus, Users, CheckSquare, CornerUpLeft, Ellipsis, NotebookPen, Sparkles, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { RoomMessage } from '../types/protocol';
import { isTauriRuntime } from '../api/veonClient';
import { messageLink } from '../utils/messageLink';
import { useDisclosure } from '../utils/useDisclosure';

interface Actions {
  onTake: (messages: RoomMessage[], onDone?: () => void) => void;
  onSummary?: (messages: RoomMessage[], onDone?: () => void) => void;
  onDraft?: (messages: RoomMessage[]) => void;
}

interface MessageActionsProps extends Actions {
  message: RoomMessage;
  onSelect: () => void;
  onReply?: () => void;
  onQuote?: () => void;
  onInvite?: () => void;
  onCheck?: () => void;
  onPair?: () => void;
  quoteInMenu?: boolean;
}

export function MessageActions({ message, onSelect, onReply, onQuote, onInvite, onCheck, onPair, quoteInMenu, onTake, onSummary, onDraft }: MessageActionsProps) {
  const { rootRef, triggerRef, toggle, open, close } = useDisclosure();
  const id = useId();
  const [above, setAbove] = useState(false);
  const [maxHeight, setMaxHeight] = useState<number>();
  const [copyState, setCopyState] = useState('复制消息链接');

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(messageLink(message));
      setCopyState('已复制，粘贴到搜索');
    } catch {
      setCopyState('复制失败，点击重试');
    }
  }

  function openMenu() {
    setCopyState('复制消息链接');
    const trigger = triggerRef.current;
    const bounds = trigger?.closest('.message-feed')?.getBoundingClientRect();
    if (trigger && bounds) {
      const { top, bottom } = trigger.getBoundingClientRect();
      const up = bounds.bottom - bottom < 320 && top - bounds.top > bounds.bottom - bottom;
      setAbove(up);
      setMaxHeight(Math.max(64, (up ? top - bounds.top : bounds.bottom - bottom) - 10));
    }
    toggle();
  }

  return (
    <div className="mention-actions" ref={rootRef}>
      {onReply && <button className="btn btn-ghost btn-sm" onClick={onReply}>回复</button>}
      {onQuote && !quoteInMenu && <button type="button" className="btn btn-ghost btn-sm" onClick={onQuote}>引用回复</button>}
      <button type="button" ref={triggerRef} className="icon-btn message-more"
        title="更多操作" aria-label={`消息 #${message.seq} 更多操作`} aria-expanded={open}
        aria-controls={open ? id : undefined} onClick={openMenu}>
        <Ellipsis size={17} />
      </button>
      {open && (
        <div id={id} role="group" aria-label="消息操作" style={{ maxHeight }}
          className={`feishu-dropdown message-menu${above ? ' above' : ''}`}>
          {onQuote && quoteInMenu && (
            <button type="button" className="feishu-dropdown-item" onClick={() => { close(); onQuote(); }}>
              <CornerUpLeft size={15} />引用回复
            </button>
          )}
          <button type="button" className="feishu-dropdown-item" onClick={() => { close(); onSelect(); }}>
            <CheckSquare size={15} />多选
          </button>
          {!message.is_interrupted && (message.kind === 'chat' || message.kind === 'opening_card') && (
            <button type="button" className="feishu-dropdown-item" onClick={() => void copyLink()}
              title="仅群成员可查看 · 将链接粘贴到 Veon 群聊搜索">
              <Link2 size={15} /><span aria-live="polite">{copyState}</span>
            </button>
          )}
          {onInvite && (
            <button type="button" className="feishu-dropdown-item" onClick={() => { close(); onInvite(); }}>
              <UserPlus size={15} />请其他人一起聊
            </button>
          )}
          {onPair && (
            <button type="button" className="feishu-dropdown-item" onClick={() => { close(); onPair(); }}>
              <Users size={15} />让双方核对一次
            </button>
          )}
          {onCheck && isTauriRuntime() && (
            <button type="button" className="feishu-dropdown-item" onClick={() => { close(); onCheck(); }}>
              <Bot size={15} />让我的 Agent 核对一次
            </button>
          )}
          <button type="button" className="feishu-dropdown-item" onClick={() => { close(); onTake([message]); }}>
            <ArrowUpRight size={15} />带回我的 Agent
          </button>
          {onSummary && (
            <button type="button" className="feishu-dropdown-item" onClick={() => { close(); onSummary([message]); }}>
              <NotebookPen size={15} />保存小结
            </button>
          )}
          {onDraft && (
            <button type="button" className="feishu-dropdown-item" onClick={() => { close(); onDraft([message]); }}>
              <Sparkles size={15} />提炼为结论
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function SelectionBar({ messages, onCancel, onTake, onSummary, onDraft }: Actions & {
  messages: RoomMessage[];
  onCancel: () => void;
}) {
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !document.querySelector('[aria-modal="true"], dialog[open]')) {
        onCancel();
      }
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [onCancel]);
  return (
    <div className="message-selection" role="group" aria-label="所选消息操作">
      <span aria-live="polite">已选 {messages.length} 条</span>
      <button type="button" className="btn btn-primary btn-sm" title="带回我的 Agent" aria-label="带回我的 Agent"
        disabled={!messages.length} onClick={() => onTake(messages, onCancel)}>
        <ArrowUpRight size={15} /><span>带回我的 Agent</span><span className="short-label">带回</span>
      </button>
      {onSummary && <button type="button" className="btn btn-secondary btn-sm" title="保存小结" aria-label="保存小结"
        disabled={!messages.length} onClick={() => onSummary(messages, onCancel)}>
        <NotebookPen size={14} /><span>保存小结</span><span className="short-label">小结</span>
      </button>}
      {onDraft && <button type="button" className="btn btn-secondary btn-sm" title="提炼为结论" aria-label="提炼为结论"
        disabled={!messages.length} onClick={() => onDraft(messages)}>
        <Sparkles size={14} /><span>提炼为结论</span><span className="short-label">结论</span>
      </button>}
      <button type="button" className="icon-btn" title="取消多选" aria-label="取消多选" onClick={onCancel}>
        <X size={16} />
      </button>
    </div>
  );
}
