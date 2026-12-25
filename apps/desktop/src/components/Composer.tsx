import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  AtSign,
  CheckCircle2,
  FastForward,
  Play,
  Plus,
  Send,
  Square,
  Zap,
} from 'lucide-react';
import type { ParticipantSummary, RoomSnapshotPayload, StreamingTurnState } from '../types/protocol';
import { Avatar, adapterLabel } from './Avatar';

interface ComposerProps {
  snapshot: RoomSnapshotPayload;
  streaming: StreamingTurnState | null;
  onSendMessage: (content: string, mentions: string[]) => Promise<void>;
  onCreateDecision: (content: string) => Promise<void>;
  onStartAlignment: () => Promise<void>;
  onContinueAlignment: (extraTurns: number) => Promise<void>;
  onStopTurn: () => Promise<void>;
  onOpenAttachModal: () => void;
}

export function Composer({
  snapshot,
  streaming,
  onSendMessage,
  onCreateDecision,
  onStartAlignment,
  onContinueAlignment,
  onStopTurn,
  onOpenAttachModal,
}: ComposerProps) {
  const [text, setText] = useState('');
  const [decisionMode, setDecisionMode] = useState(false);
  const [showMentions, setShowMentions] = useState(false);
  const [busy, setBusy] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const { room, participants } = snapshot;
  const isArchived = room.state === 'archived';
  const isSpeaking = room.state === 'agent_speaking' || Boolean(streaming);

  const liveAgents = useMemo(
    () =>
      participants.filter(
        (p) => p.kind === 'agent' && p.status !== 'detached',
      ),
    [participants],
  );
  const hasActiveLiveAgent = liveAgents.some(
    (a) => a.status === 'live' && a.capability_mode === 'active',
  );

  const insertMention = (agent: ParticipantSummary) => {
    const token = `@${agent.display_name} `;
    setText((prev) => {
      if (prev.endsWith('@')) return prev.slice(0, -1) + token;
      const needsSpace = prev.length > 0 && !prev.endsWith(' ') && !prev.endsWith('\n');
      return `${prev}${needsSpace ? ' ' : ''}${token}`;
    });
    setShowMentions(false);
    textareaRef.current?.focus();
  };

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed || busy || isArchived) return;
    setBusy(true);
    try {
      if (decisionMode) {
        await onCreateDecision(trimmed);
        setDecisionMode(false);
      } else {
        await onSendMessage(trimmed, []);
      }
      setText('');
    } finally {
      setBusy(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    } else if (e.key === 'Escape' && showMentions) {
      setShowMentions(false);
    }
  };

  const handleChange = (val: string) => {
    setText(val);
    if (val.endsWith('@') && liveAgents.length > 0 && !decisionMode) {
      setShowMentions(true);
    } else if (!val.includes('@')) {
      setShowMentions(false);
    }
  };

  if (isArchived) {
    return (
      <div className="composer-wrap">
        <div
          className="composer-box"
          style={{
            padding: '13px 16px',
            textAlign: 'center',
            color: 'var(--text-muted)',
            background: 'var(--bg-subtle)',
          }}
        >
          该群聊已归档，当前为只读状态。
        </div>
      </div>
    );
  }

  return (
    <div className="composer-wrap">
      <div className={`composer-box${decisionMode ? ' decision-mode' : ''}`}>
        {showMentions && liveAgents.length > 0 && (
          <div className="mention-popover" role="listbox" aria-label="选择要提及的 Agent">
            {liveAgents.map((agent) => (
              <button
                key={agent.id}
                type="button"
                className="mention-option"
                onClick={() => insertMention(agent)}
              >
                <Avatar
                  name={agent.display_name}
                  kind="agent"
                  adapterKind={agent.adapter_kind}
                  size={24}
                  round
                />
                <span style={{ fontWeight: 600 }}>{agent.display_name}</span>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)', marginLeft: 'auto' }}>
                  {adapterLabel(agent.adapter_kind)}
                  {agent.status !== 'live' ? ' · 离线' : ''}
                </span>
              </button>
            ))}
          </div>
        )}

        <div className="composer-toolbar">
          <div className="toolbar-group">
            <button
              type="button"
              className="tool-btn"
              onClick={() => setShowMentions((v) => !v)}
              disabled={liveAgents.length === 0 || decisionMode}
              title="提及群内 Agent"
            >
              <AtSign size={14} />
              <span>提及 Agent</span>
            </button>
            <button
              type="button"
              className="tool-btn"
              onClick={onOpenAttachModal}
              title="挂载或更新你的本地会话"
            >
              <Plus size={14} />
              <span>挂载会话</span>
            </button>
            <button
              type="button"
              className={`tool-btn${decisionMode ? ' active' : ''}`}
              onClick={() => {
                setDecisionMode((v) => !v);
                setShowMentions(false);
                textareaRef.current?.focus();
              }}
              title="发送一条团队决策，自动同步到本地 .veon/rooms/.../decision.md"
            >
              <CheckCircle2 size={14} />
              <span>{decisionMode ? '正在起草决策' : '发起决策'}</span>
            </button>
          </div>

          <div className="toolbar-group">
            {isSpeaking ? (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => void onStopTurn()}
              >
                <Square size={12} fill="currentColor" />
                <span>立即停止</span>
              </button>
            ) : (
              <>
                {room.state === 'awaiting_human' && hasActiveLiveAgent && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void onContinueAlignment(room.default_turn_limit)}
                  >
                    <FastForward size={13} />
                    <span>继续 +{room.default_turn_limit} 轮</span>
                  </button>
                )}
                {hasActiveLiveAgent && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void onStartAlignment()}
                  >
                    <Play size={13} />
                    <span>开始对齐</span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        <div className="composer-input-row">
          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={2}
            value={text}
            onChange={(e) => handleChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              decisionMode
                ? '写下团队确认的最终决定（发送后将自动同步回所有在线 Agent 的本地工作区）...'
                : isSpeaking
                  ? 'Agent 正在发言：直接发送消息将立即打断并收回发言权...'
                  : '发消息给队友，或输入 @Agent 发起对齐讨论（Enter 发送，Shift+Enter 换行）'
            }
          />
          <button
            type="button"
            className={decisionMode ? 'btn btn-primary' : 'btn btn-primary'}
            style={
              decisionMode
                ? { background: 'var(--status-green)', borderColor: 'transparent' }
                : undefined
            }
            onClick={() => void submit()}
            disabled={busy || !text.trim()}
          >
            {decisionMode ? <CheckCircle2 size={15} /> : <Send size={15} />}
            <span>{decisionMode ? '确认并同步' : '发送'}</span>
          </button>
        </div>

        <div className="composer-hint">
          {isSpeaking ? (
            <span className="interrupt-banner" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <Zap size={12} />
              人类最高优先级：发送任意消息会立刻中断当前 Agent 的只读执行进程
            </span>
          ) : decisionMode ? (
            <span style={{ color: 'var(--status-green-text)' }}>
              决策回写模式：仅写入 <code>.veon/rooms/&lt;id&gt;/decision.md</code>，绝不自动改源码
            </span>
          ) : (
            <span>不 @Agent 时为纯人类讨论，Agent 保持安静</span>
          )}
          <span>默认每轮最多 {room.default_turn_limit} 次自动回复</span>
        </div>
      </div>
    </div>
  );
}
