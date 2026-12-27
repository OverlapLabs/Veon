import { CheckSquare, Ellipsis, Sparkles, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { RoomMessage } from '../types/protocol';
import { useDisclosure } from '../utils/useDisclosure';

interface Actions {
  onDraft?: (messages: RoomMessage[]) => void;
}

interface MessageActionsProps extends Actions {
  message: RoomMessage;
  onSelect: () => void;
  onReply?: () => void;
}

export function MessageActions({ message, onSelect, onReply, onDraft }: MessageActionsProps) {
  const { rootRef, triggerRef, toggle, open, close } = useDisclosure();
  const id = useId();
  const [above, setAbove] = useState(false);

  function openMenu() {
    const trigger = triggerRef.current;
    const bounds = trigger?.closest('.message-feed')?.getBoundingClientRect();
    if (trigger && bounds) {
      const { top, bottom } = trigger.getBoundingClientRect();
      setAbove(bounds.bottom - bottom < 216 && top - bounds.top > bounds.bottom - bottom);
    }
    toggle();
  }

  return (
    <div className="mention-actions" ref={rootRef}>
      {onReply && <button className="btn btn-secondary btn-sm" onClick={onReply}>回复 Agent</button>}
      <button type="button" ref={triggerRef} className="icon-btn message-more"
        title="更多操作" aria-label={`消息 #${message.seq} 更多操作`} aria-expanded={open}
        aria-controls={open ? id : undefined} onClick={openMenu}>
        <Ellipsis size={17} />
      </button>
      {open && (
        <div id={id} role="group" aria-label="消息操作"
          className={`feishu-dropdown message-menu${above ? ' above' : ''}`}>
          <button type="button" className="feishu-dropdown-item" onClick={() => { close(); onSelect(); }}>
            <CheckSquare size={15} />多选
          </button>
          {onDraft && (
            <button type="button" className="feishu-dropdown-item" onClick={() => { close(); onDraft([message]); }}>
              <Sparkles size={15} />提炼为决策
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function SelectionBar({ messages, onCancel, onDraft }: Actions & {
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
      {onDraft && <button type="button" className="btn btn-secondary btn-sm"
        disabled={!messages.length} onClick={() => onDraft(messages)}>
        <Sparkles size={14} />提炼为决策
      </button>}
      <button type="button" className="icon-btn" title="取消多选" aria-label="取消多选" onClick={onCancel}>
        <X size={16} />
      </button>
    </div>
  );
}
