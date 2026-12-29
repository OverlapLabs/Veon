import { Copy, Reply, ArrowUpRight, Bot, Link2, UserPlus, Users, CheckSquare, CornerUpLeft, Ellipsis, NotebookPen, Sparkles, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { RoomMessage } from '../types/protocol';
import { isTauriRuntime } from '../api/veonClient';
import { messageLink } from '../utils/messageLink';
import { ContextMenu, MenuItems, type MenuAction, type useContextTarget } from './ContextMenu';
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
  menu: ReturnType<typeof useContextTarget>;
  pendingReply?: boolean;
}

export function MessageActions({ menu, pendingReply, message, onSelect, onReply, onQuote, onInvite, onCheck, onPair, quoteInMenu, onTake, onSummary, onDraft }: MessageActionsProps) {
  const { rootRef, triggerRef, toggle, open, close } = useDisclosure();
  const id = useId();
  const [above, setAbove] = useState(false);
  const [maxHeight, setMaxHeight] = useState<number>();
  const anchor = menu.target?.id === message.id ? menu.target : null;
  const actions: MenuAction[] = [];
  if (anchor && onReply) actions.push({ label: '回复', icon: Reply, run: onReply });
  if (onQuote && (quoteInMenu || anchor)) actions.push({ label: '引用回复', icon: CornerUpLeft, run: onQuote });
  actions.push({ label: '复制消息', icon: Copy, copy: message.content });
  if (!message.is_interrupted && (message.kind === 'chat' || message.kind === 'opening_card')) {
    actions.push({ label: '复制消息链接', icon: Link2, copy: messageLink(message), hint: '已复制，粘贴到搜索' });
  }
  actions.push({ label: '多选', icon: CheckSquare, run: onSelect });
  if (onInvite) actions.push({ label: '请其他人一起聊', icon: UserPlus, run: onInvite });
  if (onPair) actions.push({ label: '让双方核对一次', icon: Users, run: onPair });
  if (onCheck && isTauriRuntime()) actions.push({ label: '让我的 Agent 核对一次', icon: Bot, run: onCheck });
  actions.push({ label: '带回我的 Agent', icon: ArrowUpRight, run: () => onTake([message]) });
  if (onSummary) actions.push({ label: '保存小结', icon: NotebookPen, run: () => onSummary([message]) });
  if (onDraft) actions.push({ label: '提炼为结论', icon: Sparkles, run: () => onDraft([message]) });

  function openMenu() {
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
      {onReply && !pendingReply && <button className="btn btn-ghost btn-sm" onClick={onReply}>回复</button>}
      {onQuote && !quoteInMenu && <button type="button" className="btn btn-ghost btn-sm" onClick={onQuote}>引用回复</button>}
      <button type="button" ref={triggerRef} className="icon-btn message-more"
        title="更多操作" aria-label={`消息 #${message.seq} 更多操作`} aria-expanded={open}
        aria-controls={open ? id : undefined} onClick={openMenu}>
        <Ellipsis size={17} />
      </button>
      {anchor && <ContextMenu anchor={anchor} dismiss={menu.dismiss} actions={actions} label="消息操作" />}
      {!anchor && open && (
        <div id={id} role="group" aria-label="消息操作" style={{ maxHeight }}
          className={`feishu-dropdown message-menu${above ? ' above' : ''}`}>
          <MenuItems actions={actions} close={close} />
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
