import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  ArrowUp,
  AtSign,
  ChevronUp,
  CornerUpLeft,
  FastForward,
  FolderPlus,
  ImagePlus,
  Play,
  SkipForward,
  Square,
  X,
  Zap,
} from 'lucide-react';
import { useDisclosure } from '../utils/useDisclosure';
import { RoundTools } from './RoundTools';
import { cancelReply, replyOptions, shortAnswer, type singleQuestion } from '../utils/reply';
import { computeComposerIntent } from '../utils/composerIntent';
import { editMentionDraft, selectedMentionIds } from '../utils/draftMentions';
import type { RoomDraft } from '../store/useVeonStore';
import type {
  DiscoveredSession,
  MessageAttachment,
  ParticipantSummary,
  RoomSnapshotPayload,
  StreamingTurnState,
} from '../types/protocol';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_MESSAGE_ATTACHMENTS,
  attachmentDataUrl,
  formatBytes,
  prepareImageAttachments,
} from '../utils/imageAttachment';
import {
  extractProjectName,
  isInternalVeonSession,
  sessionDisplayTitle,
  sessionKey,
} from '../utils/sessionTree';
import { Avatar, adapterLabel, ownerNameForParticipant } from './Avatar';

interface PendingMention {
  seq: number;
  participants: ParticipantSummary[];
}

interface ComposerProps {
  snapshot: RoomSnapshotPayload;
  answerCandidate: ReturnType<typeof singleQuestion>;
  streaming: StreamingTurnState | null;
  currentUserId: string;
  decisionTarget: string;
  localSessions: DiscoveredSession[];
  mountedSessionKeys: ReadonlySet<string>;
  draft: RoomDraft;
  pendingMention: PendingMention | null;
  onUpdateDraft: (
    roomId: string,
    updater: Partial<RoomDraft> | ((prev: RoomDraft) => RoomDraft),
  ) => void;
  onClearDraft: (roomId: string, sent: RoomDraft) => void;
  onConsumePendingMention: () => void;
  onSendMessage: (
    content: string,
    mentions: string[],
    attachments: MessageAttachment[],
    replyToSeq?: number | null,
  ) => Promise<void>;
  onStopTurn?: (target?: { participantId?: string; turnRunId?: string }) => Promise<void>;
  onNotifyError?: (message: string) => void;
  onStartAlignment: () => Promise<void>;
  onContinueAlignment: (extraTurns: number) => Promise<void>;
  onOpenInviteModal: (options?: {
    fromMention?: boolean;
    query?: string;
    preselected?: DiscoveredSession;
  }) => void;
  onSummary: (messages: import('../types/protocol').RoomMessage[]) => void;
  onOpenStructuredDraft: (autoSynthesize: boolean, text?: string) => void;
  onOpenDecisions: () => void;
  onOpenCheckpoints: () => void;
}

type MentionOption =
  | { kind: 'human'; person: ParticipantSummary }
  | { kind: 'in_room'; agent: ParticipantSummary }
  | { kind: 'invite_local'; session: DiscoveredSession }
  | { kind: 'browse_all' };

interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

function parseActiveMentionTrigger(value: string, caretPos: number): MentionTrigger | null {
  const safeCaret = Math.max(0, Math.min(caretPos, value.length));
  let i = safeCaret - 1;
  while (i >= 0) {
    const ch = value[i];
    if (ch === '@') {
      if (i > 0 && /[A-Za-z0-9_]/.test(value[i - 1])) {
        return null;
      }
      return {
        start: i,
        end: safeCaret,
        query: value.slice(i + 1, safeCaret),
      };
    }
    if (/\s/.test(ch)) {
      return null;
    }
    i -= 1;
  }
  return null;
}

function hasDraggedFiles(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  return Array.from(dt.types).includes('Files');
}

function isLikelyImageFile(file: File): boolean {
  return (
    file.type.startsWith('image/') ||
    /\.(png|jpe?g|webp|gif|svg)$/i.test(file.name)
  );
}

function computeMentionInsertion(
  prev: string,
  curPos: number,
  tags: string,
): { nextText: string; nextCaret: number; tagStart: number } {
  const safePos = Math.max(0, Math.min(curPos, prev.length));
  const trigger = parseActiveMentionTrigger(prev, safePos);
  if (trigger) {
    const after = prev.slice(trigger.end);
    const trailingSpace = after.startsWith(' ') ? '' : ' ';
    const insert = `${tags}${trailingSpace}`;
    return {
      tagStart: trigger.start,
      nextText: `${prev.slice(0, trigger.start)}${insert}${after}`,
      nextCaret: trigger.start + insert.length + (after.startsWith(' ') ? 1 : 0),
    };
  }
  const before = prev.slice(0, safePos);
  const after = prev.slice(safePos);
  const leadingSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const trailingSpace = after.startsWith(' ') ? '' : ' ';
  const insert = `${leadingSpace}${tags}${trailingSpace}`;
  return {
    tagStart: safePos + leadingSpace.length,
    nextText: `${before}${insert}${after}`,
    nextCaret: safePos + insert.length + (after.startsWith(' ') ? 1 : 0),
  };
}

export function Composer({
  snapshot,
  answerCandidate,
  streaming,
  currentUserId,
  decisionTarget,
  localSessions,
  mountedSessionKeys,
  draft,
  pendingMention,
  onUpdateDraft,
  onClearDraft,
  onConsumePendingMention,
  onSendMessage,
  onStopTurn,
  onNotifyError,
  onStartAlignment,
  onContinueAlignment,
  onOpenInviteModal,
  onSummary,
  onOpenStructuredDraft,
  onOpenDecisions,
  onOpenCheckpoints,
}: ComposerProps) {
  const { text, attachments } = draft;
  const sendOptions = useDisclosure();
  const [caretPos, setCaretPos] = useState(() => draft.text.length);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [hasNavigatedPopover, setHasNavigatedPopover] = useState(false);
  const [processingImages, setProcessingImages] = useState(false);
  const [draggingImages, setDraggingImages] = useState(false);
  const [aligning, setAligning] = useState(false);
  const [busy, setBusy] = useState(false);

  const composerBoxRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastSeqRef = useRef(0);
  const isComposingRef = useRef(false);
  const lastCompositionEndRef = useRef(0);
  const dragDepthRef = useRef(0);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const popoverPointerOriginRef = useRef<{ x: number; y: number } | null>(null);
  const hasPointerMovedInPopoverRef = useRef(false);
  const popoverOpenRef = useRef(false);
  const draftRef = useRef<RoomDraft>(draft);
  draftRef.current = draft;

  const { room, participants } = snapshot;
  const roomIdRef = useRef(room.id);
  roomIdRef.current = room.id;
  const isArchived = room.state === 'archived';
  const intent = useMemo(
    () => computeComposerIntent(snapshot, draft, streaming),
    [snapshot, draft, streaming],
  );
  const { isSpeaking, hasActiveLiveAgent } = intent;
  const reply = draft.replyTarget;
  const inferred = !isSpeaking && shortAnswer(draft, answerCandidate);
  const quote = reply ?? (inferred ? {
    senderName: inferred.sender.display_name, seq: inferred.message.seq, excerpt: inferred.question.content,
    question: { seq: inferred.question.seq, text: inferred.question.content },
  } : null);
  const replies = useMemo(() => {
    if (!reply || !participants.some((p) => p.id === reply.senderId && p.kind === 'agent' && p.status === 'live')) return [];
    return replyOptions(reply.question?.text ?? reply.excerpt);
  }, [reply, participants]);
  const bareReply = !!reply && text.trim() === '@' + reply.senderName && !attachments.length;

  const roomAgents = useMemo(
    () => participants.filter((p) => p.kind === 'agent' && p.status !== 'detached'),
    [participants],
  );
  const roomHumans = useMemo(
    () => participants.filter((p) => p.kind === 'human' && p.status !== 'detached'),
    [participants],
  );

  const activeTrigger = useMemo(
    () => parseActiveMentionTrigger(text, caretPos),
    [text, caretPos],
  );
  const filterQuery = (activeTrigger?.query ?? '').trim().toLowerCase();

  const matchingRoomAgents = useMemo(() => {
    if (!filterQuery) return roomAgents;
    return roomAgents.filter(
      (a) =>
        a.display_name.toLowerCase().includes(filterQuery) ||
        adapterLabel(a.adapter_kind).toLowerCase().includes(filterQuery) ||
        (a.role_tag ?? '').toLowerCase().includes(filterQuery),
    );
  }, [roomAgents, filterQuery]);

  const matchingRoomHumans = useMemo(() => {
    if (!filterQuery) return roomHumans;
    return roomHumans.filter((person) =>
      person.display_name.toLowerCase().includes(filterQuery),
    );
  }, [roomHumans, filterQuery]);

  const matchingLocalToInvite = useMemo(() => {
    const matches: DiscoveredSession[] = [];
    for (const session of localSessions) {
      if (isInternalVeonSession(session) || mountedSessionKeys.has(sessionKey(session))) continue;
      if (filterQuery &&
          !sessionDisplayTitle(session).toLowerCase().includes(filterQuery) &&
          !extractProjectName(session.workspace_path).toLowerCase().includes(filterQuery) &&
          !adapterLabel(session.adapter_kind).toLowerCase().includes(filterQuery)) continue;
      matches.push(session);
      if (matches.length === 4) break;
    }
    return matches;
  }, [localSessions, mountedSessionKeys, filterQuery]);

  const options = useMemo<MentionOption[]>(() => {
    return [
      ...matchingRoomHumans.map((person): MentionOption => ({ kind: 'human', person })),
      ...matchingRoomAgents.map((agent): MentionOption => ({ kind: 'in_room', agent })),
      ...matchingLocalToInvite.map((session): MentionOption => ({ kind: 'invite_local', session })),
      { kind: 'browse_all' },
    ];
  }, [matchingRoomAgents, matchingRoomHumans, matchingLocalToInvite]);

  const highlightedOption = options[highlightIdx] ?? options[0];
  const willEnterSelectMention =
    popoverOpen &&
    options.length > 0 &&
    (hasNavigatedPopover ||
      (activeTrigger !== null &&
        activeTrigger.query.length > 0 &&
        highlightedOption?.kind !== 'browse_all'));

  const focusAndPlaceCaret = useCallback((nextPos: number) => {
    setCaretPos(nextPos);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const clamped = Math.max(0, Math.min(nextPos, el.value.length));
      el.setSelectionRange(clamped, clamped);
    });
  }, []);

  useEffect(() => {
    if (reply) focusAndPlaceCaret(draftRef.current.text.length);
  }, [reply, focusAndPlaceCaret]);

  // Reset transient popover/drag state on room switch while preserving each room's stored draft.
  useEffect(() => {
    setPopoverOpen(false);
    setHasNavigatedPopover(false);
    setProcessingImages(false);
    setDraggingImages(false);
    dragDepthRef.current = 0;
    setCaretPos(draftRef.current.text.length);
  }, [room.id]);

  // Track the latest pointer coordinates so mounting or filtering the mention
  // popover under a stationary cursor never falsely arms hover selection.
  useEffect(() => {
    const recordPointer = (x: number, y: number, allowArmMove: boolean) => {
      const next = { x, y };
      lastPointerPosRef.current = next;
      if (!popoverOpenRef.current) return;
      const origin = popoverPointerOriginRef.current;
      if (!origin) {
        popoverPointerOriginRef.current = next;
        return;
      }
      if (allowArmMove && (origin.x !== x || origin.y !== y)) {
        hasPointerMovedInPopoverRef.current = true;
      }
    };
    const handleWindowMouseMove = (event: MouseEvent) => {
      recordPointer(event.clientX, event.clientY, true);
    };
    const handleWindowMouseDown = (event: MouseEvent) => {
      recordPointer(event.clientX, event.clientY, false);
    };
    window.addEventListener('mousemove', handleWindowMouseMove, { passive: true });
    window.addEventListener('mousedown', handleWindowMouseDown, { passive: true });
    return () => {
      window.removeEventListener('mousemove', handleWindowMouseMove);
      window.removeEventListener('mousedown', handleWindowMouseDown);
    };
  }, []);

  // Snapshot pointer origin synchronously before paint when the popover opens
  // or its query changes so a stationary cursor cannot arm hover.
  useLayoutEffect(() => {
    const visible = popoverOpen;
    popoverOpenRef.current = visible;
    popoverPointerOriginRef.current =
      visible && lastPointerPosRef.current ? { ...lastPointerPosRef.current } : null;
    hasPointerMovedInPopoverRef.current = false;
  }, [popoverOpen, filterQuery]);

  // Reset popover highlight & navigation state whenever popover opens or query changes.
  useEffect(() => {
    setHighlightIdx(0);
    setHasNavigatedPopover(false);
  }, [filterQuery, popoverOpen]);

  // Auto-resize textarea height smoothly to fit multi-line content (44px..160px).
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(160, Math.max(44, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > 160 ? 'auto' : 'hidden';
  }, [text, room.id]);

  // Close popover when clicking outside the composer.
  useEffect(() => {
    if (!popoverOpen) return;
    const handleOutsideMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && composerBoxRef.current?.contains(target)) return;
      setPopoverOpen(false);
      setHasNavigatedPopover(false);
    };
    document.addEventListener('mousedown', handleOutsideMouseDown);
    return () => document.removeEventListener('mousedown', handleOutsideMouseDown);
  }, [popoverOpen]);

  const updateText = useCallback((value: string, caret: number, inserted?: { start: number; people: ParticipantSummary[] }) => {
    const current = draftRef.current;
    const answerCandidateId = !current.text && !current.replyTarget && !current.attachments.length
      ? answerCandidate?.message.id : current.answerCandidateId;
    const next = { ...editMentionDraft(current, value, caret, inserted), answerCandidateId };
    draftRef.current = { ...draftRef.current, ...next };
    onUpdateDraft(room.id, (cur) => ({ ...cur, ...next }));
  }, [onUpdateDraft, room.id, answerCandidate?.message.id]);

  // Insert newly invited or drawer-triggered @mentions cleanly into the active room's draft.
  useEffect(() => {
    if (!pendingMention || pendingMention.seq === lastSeqRef.current) return;
    lastSeqRef.current = pendingMention.seq;
    const validParticipants = pendingMention.participants.filter(
      (p) => p.room_id === room.id && p.status !== 'detached',
    );
    if (validParticipants.length === 0) {
      onConsumePendingMention();
      return;
    }

    const tags = validParticipants.map((p) => `@${p.display_name}`).join(' ');
    const prev = draftRef.current.text;
    const el = textareaRef.current;
    const curPos =
      el && document.activeElement === el ? (el.selectionStart ?? prev.length) : prev.length;
    const { nextText, nextCaret, tagStart } = computeMentionInsertion(prev, curPos, tags);
    updateText(nextText, nextCaret, { start: tagStart, people: validParticipants });
    setPopoverOpen(false);
    setHasNavigatedPopover(false);
    focusAndPlaceCaret(nextCaret);
    onConsumePendingMention();
  }, [focusAndPlaceCaret, onConsumePendingMention, updateText, pendingMention, room.id]);

  const insertMentionParticipant = (participant: ParticipantSummary) => {
    const tag = `@${participant.display_name}`;
    const prev = draftRef.current.text;
    const el = textareaRef.current;
    const curPos = el?.selectionStart ?? caretPos;
    const { nextText, nextCaret, tagStart } = computeMentionInsertion(prev, curPos, tag);
    updateText(nextText, nextCaret, { start: tagStart, people: [participant] });
    setPopoverOpen(false);
    setHasNavigatedPopover(false);
    focusAndPlaceCaret(nextCaret);
  };

  const handleOptionMouseMove = (idx: number, event: ReactMouseEvent<HTMLButtonElement>) => {
    const x = event.clientX;
    const y = event.clientY;
    const origin = popoverPointerOriginRef.current;

    if (!hasPointerMovedInPopoverRef.current) {
      if (!origin) {
        popoverPointerOriginRef.current = { x, y };
        lastPointerPosRef.current = { x, y };
        return;
      }
      if (origin.x === x && origin.y === y) {
        return;
      }
      hasPointerMovedInPopoverRef.current = true;
    }

    lastPointerPosRef.current = { x, y };
    if (highlightIdx !== idx) setHighlightIdx(idx);
    if (!hasNavigatedPopover) setHasNavigatedPopover(true);
  };

  const handleSelectOption = (option: MentionOption) => {
    if (option.kind === 'human') {
      insertMentionParticipant(option.person);
    } else if (option.kind === 'in_room') {
      insertMentionParticipant(option.agent);
    } else if (option.kind === 'invite_local') {
      setPopoverOpen(false);
      setHasNavigatedPopover(false);
      onOpenInviteModal({ fromMention: true, preselected: option.session });
    } else {
      setPopoverOpen(false);
      setHasNavigatedPopover(false);
      onOpenInviteModal({ fromMention: true, query: activeTrigger?.query });
    }
  };

  const addImageFiles = useCallback(
    async (files: File[]) => {
      if (isArchived || files.length === 0) return;
      const targetRoomId = roomIdRef.current;
      setProcessingImages(true);
      try {
        const { added, errors } = await prepareImageAttachments(files, draftRef.current.attachments);
        if (added.length > 0) {
          onUpdateDraft(targetRoomId, (cur) => ({
            ...cur,
            attachments: [...cur.attachments, ...added].slice(0, MAX_MESSAGE_ATTACHMENTS),
          }));
        }
        if (errors.length > 0 && roomIdRef.current === targetRoomId) {
          onNotifyError?.(errors.join('；'));
        }
      } catch (err) {
        if (roomIdRef.current !== targetRoomId) return;
        onNotifyError?.(`处理图片失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (roomIdRef.current === targetRoomId) {
          setProcessingImages(false);
        }
      }
    },
    [isArchived, onNotifyError, onUpdateDraft],
  );

  const removeAttachment = (index: number) => {
    onUpdateDraft(room.id, (cur) => ({
      ...cur,
      attachments: cur.attachments.filter((_, i) => i !== index),
    }));
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const imageFiles: File[] = [];
    if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (file && isLikelyImageFile(file)) {
          imageFiles.push(file);
        }
      }
    }
    if (imageFiles.length === 0 && dt.files && dt.files.length > 0) {
      for (const file of Array.from(dt.files)) {
        if (isLikelyImageFile(file)) {
          imageFiles.push(file);
        }
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void addImageFiles(imageFiles);
    }
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (isArchived || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setDraggingImages(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (isArchived || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    if (!draggingImages) setDraggingImages(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDraggingImages(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDraggingImages(false);
    if (isArchived) return;
    const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (files.length > 0) {
      void addImageFiles(files);
    }
  };

  const isImeEvent = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const native = e.nativeEvent;
    const legacyKeyCode = (native as unknown as { keyCode?: number }).keyCode;
    return (
      isComposingRef.current ||
      native.isComposing ||
      e.key === 'Process' ||
      legacyKeyCode === 229 ||
      performance.now() - lastCompositionEndRef.current < 80
    );
  };

  const stopCurrent = async () => {
    if (!onStopTurn) return;
    const current = streaming ?? snapshot.active_turns?.[0]?.turn ?? snapshot.active_turn;
    if (!current) throw new Error('当前发言已变化，请重试');
    await onStopTurn({ participantId: current.participant_id, turnRunId: 'turn_run_id' in current ? current.turn_run_id : current.id });
  };

  const submitDraft = async (mode: 'plain' | 'answer' | 'discuss' | 'interrupt_and_ask') => {
    if (busy || processingImages || isArchived || bareReply) return;
    const targetRoomId = room.id;
    const curDraft = draftRef.current;
    const trimmed = curDraft.text.trim();

    if (trimmed === '@' && curDraft.attachments.length === 0) {
      setPopoverOpen(false);
      setHasNavigatedPopover(false);
      onNotifyError?.('请选择要 @ 的成员，或继续输入消息内容');
      return;
    }

    if (!trimmed && curDraft.attachments.length === 0) return;

    setBusy(true);
    try {
      const resolvedIds = selectedMentionIds(curDraft, participants, targetRoomId);
      const implicit = mode === 'answer' && shortAnswer(curDraft, answerCandidate);
      if (mode === 'answer' && !implicit) throw new Error('原问题已变化，请重新核对');
      if (implicit) resolvedIds.push(implicit.sender.id);
      const replyToSeq = curDraft.replyTarget?.seq ?? (implicit ? implicit.message.seq : null);
      if (mode === 'interrupt_and_ask') await stopCurrent();
      await onSendMessage(trimmed, resolvedIds, curDraft.attachments, replyToSeq);
      onClearDraft(targetRoomId, curDraft);
      if (roomIdRef.current === targetRoomId && draftRef.current === curDraft) {
        setCaretPos(0);
        setPopoverOpen(false);
        setHasNavigatedPopover(false);
      }
      const needsAlignmentTrigger =
        (mode === 'discuss' || mode === 'interrupt_and_ask') &&
        intent.mentionedLiveAgents.length === 0 &&
        hasActiveLiveAgent;
      if (needsAlignmentTrigger) {
        try {
          if (intent.continuing) await onContinueAlignment(room.default_turn_limit);
          else await onStartAlignment();
        } catch {
          onNotifyError?.('消息已发送，未能启动讨论。可单独重试讨论。');
        }
      }
    } catch (err) {
      onNotifyError?.(`发送消息失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const submit = () => submitDraft(inferred ? 'answer' : 'plain');

  const stop = async (advance: boolean) => {
    if (aligning || busy) return;
    setAligning(true);
    try {
      await stopCurrent();
      if (advance) await onContinueAlignment(room.default_turn_limit);
    } catch (err) {
      onNotifyError?.(String(err));
    } finally { setAligning(false); }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeEvent(e)) return;

    // Cmd+Enter / Ctrl+Enter: close popover and send immediately.
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      setPopoverOpen(false);
      setHasNavigatedPopover(false);
      void submit();
      return;
    }

    // Shift+Enter: insert newline natively and close popover.
    if (e.key === 'Enter' && e.shiftKey) {
      if (popoverOpen) {
        setPopoverOpen(false);
        setHasNavigatedPopover(false);
      }
      return;
    }

    if (popoverOpen && options.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!willEnterSelectMention) {
          setHighlightIdx(0);
        } else {
          setHighlightIdx((i) => (i + 1) % options.length);
        }
        popoverPointerOriginRef.current = lastPointerPosRef.current
          ? { ...lastPointerPosRef.current }
          : null;
        hasPointerMovedInPopoverRef.current = false;
        setHasNavigatedPopover(true);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!willEnterSelectMention) {
          setHighlightIdx(options.length - 1);
        } else {
          setHighlightIdx((i) => (i - 1 + options.length) % options.length);
        }
        popoverPointerOriginRef.current = lastPointerPosRef.current
          ? { ...lastPointerPosRef.current }
          : null;
        hasPointerMovedInPopoverRef.current = false;
        setHasNavigatedPopover(true);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        handleSelectOption(highlightedOption);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setPopoverOpen(false);
        setHasNavigatedPopover(false);
        return;
      }
      if (e.key === 'Enter' && !e.altKey) {
        e.preventDefault();
        if (willEnterSelectMention) {
          handleSelectOption(highlightedOption);
        } else {
          setPopoverOpen(false);
          setHasNavigatedPopover(false);
          void submit();
        }
        return;
      }
    }

    if (e.key === 'Enter' && !e.altKey) {
      e.preventDefault();
      void submit();
    }
  };

  const syncCaretFromTarget = (el: HTMLTextAreaElement, syncPopover: boolean) => {
    const pos = el.selectionStart ?? el.value.length;
    setCaretPos(pos);
    if (syncPopover) {
      const trigger = parseActiveMentionTrigger(el.value, pos);
      setPopoverOpen(Boolean(trigger));
    }
  };

  const handleChange = (val: string, selectionStart: number) => {
    updateText(val, selectionStart);
    setCaretPos(selectionStart);
    const trigger = parseActiveMentionTrigger(val, selectionStart);
    setPopoverOpen(Boolean(trigger));
  };

  const handleMentionButtonClick = () => {
    const el = textareaRef.current;
    const curPos = el?.selectionStart ?? caretPos;
    const safePos = Math.max(0, Math.min(curPos, text.length));
    const currentTrigger = parseActiveMentionTrigger(text, safePos);

    if (popoverOpen) {
      // Closing via toolbar button: clean up a bare empty '@' at caret so nothing gets stuck.
      if (currentTrigger && currentTrigger.query === '') {
        const nextText = `${text.slice(0, currentTrigger.start)}${text.slice(currentTrigger.end)}`;
        updateText(nextText, currentTrigger.start);
        setPopoverOpen(false);
        setHasNavigatedPopover(false);
        focusAndPlaceCaret(currentTrigger.start);
      } else {
        setPopoverOpen(false);
        setHasNavigatedPopover(false);
        el?.focus();
      }
      return;
    }

    if (currentTrigger) {
      setPopoverOpen(true);
      setHasNavigatedPopover(false);
      el?.focus();
      return;
    }

    const before = text.slice(0, safePos);
    const after = text.slice(safePos);
    const needsLeadingSpace = before.length > 0 && /[A-Za-z0-9_]$/.test(before);
    const insert = `${needsLeadingSpace ? ' ' : ''}@`;
    const nextText = `${before}${insert}${after}`;
    const nextPos = safePos + insert.length;
    updateText(nextText, nextPos);
    setPopoverOpen(true);
    setHasNavigatedPopover(false);
    focusAndPlaceCaret(nextPos);
  };

  if (isArchived) {
    return (
      <div className="composer-wrap">
        <div className="composer-archived">已归档</div>
      </div>
    );
  }

  const canSubmit = intent.hasDraft && !bareReply;
  const continuing = intent.continuing;
  const alignLabel = aligning ? '启动中…' : continuing ? '继续讨论' : '发起讨论';
  const align = async () => {
    if (aligning) return;
    setAligning(true);
    try {
      if (continuing) await onContinueAlignment(room.default_turn_limit);
      else await onStartAlignment();
    } catch (err) {
      onNotifyError?.(`启动对齐失败：${String(err)}`);
    } finally {
      setAligning(false);
    }
  };

  const disabled = busy || processingImages || aligning;
  const sendActions = [
    ...(inferred ? [{ title: '仅发送', icon: ArrowUp, run: () => submitDraft('plain') }] : []),
    ...(!inferred && intent.showSecondaryDiscussSend ? [{ title: '发送并讨论', icon: Play, run: () => submitDraft('discuss') }] : []),
    ...(intent.showInterruptAndAsk ? [{ title: '打断并追问', icon: Zap, run: () => submitDraft('interrupt_and_ask') }] : []),
    ...(intent.canHandOffToNext ? [{ title: '让下一位回答', icon: SkipForward, run: () => stop(true) }] : []),
    ...(isSpeaking && canSubmit ? [{ title: '停止发言', icon: Square, run: () => stop(false) }] : []),
  ];
  const sending = busy ? '发送中' : processingImages ? '图片处理中'
    : inferred || (reply && intent.primary.kind === 'send_mentions' && intent.primary.agentCount === 1) ? '发送回复'
    : intent.primary.label;
  const plain = intent.primary.kind === 'send_only' && !inferred;
  let runningIndex = 0;

  return (
    <div className="composer-wrap">
      <div
        ref={composerBoxRef}
        className={`composer-box${draggingImages ? ' dragging-images' : ''}`}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept={ALLOWED_IMAGE_MIME_TYPES.join(',')}
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            const files = e.target.files ? Array.from(e.target.files) : [];
            e.target.value = '';
            if (files.length > 0) void addImageFiles(files);
          }}
        />

        {popoverOpen && (
          <div className="mention-popover" role="listbox" aria-label="提及成员或接入 Agent 会话">
            {matchingRoomHumans.length > 0 && (
              <>
                <div className="mention-group-label">群成员</div>
                {matchingRoomHumans.map((person) => {
                  const idx = runningIndex;
                  runningIndex += 1;
                  const isCurrentUser = person.owner_user_id === currentUserId;
                  const isHighlighted = willEnterSelectMention && highlightIdx === idx;
                  return (
                    <button
                      key={person.id}
                      type="button"
                      className={`mention-option${isHighlighted ? ' highlighted' : ''}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseMove={(e) => handleOptionMouseMove(idx, e)}
                      onClick={() => insertMentionParticipant(person)}
                    >
                      <Avatar name={person.display_name} kind="human" size={22} round />
                      <span className="mention-opt-main">
                        <span className="mention-opt-name">{person.display_name}</span>
                        <span className="mention-opt-sub">
                          {isCurrentUser ? '你' : '人类成员'}
                        </span>
                      </span>
                      <span className="mention-person-pill">人类</span>
                    </button>
                  );
                })}
              </>
            )}

            {matchingRoomAgents.length > 0 && (
              <>
                <div className="mention-group-label">群内 Agent</div>
                {matchingRoomAgents.map((agent) => {
                  const idx = runningIndex;
                  runningIndex += 1;
                  const owner = ownerNameForParticipant(agent, participants);
                  const isHighlighted = willEnterSelectMention && highlightIdx === idx;
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      className={`mention-option${isHighlighted ? ' highlighted' : ''}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseMove={(e) => handleOptionMouseMove(idx, e)}
                      onClick={() => insertMentionParticipant(agent)}
                    >
                      <Avatar
                        name={agent.display_name}
                        kind="agent"
                        adapterKind={agent.adapter_kind}
                        size={22}
                        round
                      />
                      <span className="mention-opt-main">
                        <span className="mention-opt-name">{agent.display_name}</span>
                        <span className="mention-opt-sub">
                          {owner}的 {adapterLabel(agent.adapter_kind)}
                          {agent.role_tag ? ` · ${agent.role_tag}` : ''}
                        </span>
                      </span>
                      <i
                        className={`status-dot${agent.status === 'live' ? '' : ' offline'}`}
                        style={{ marginLeft: 'auto' }}
                      />
                    </button>
                  );
                })}
              </>
            )}

            {matchingLocalToInvite.length > 0 && (
              <>
                <div className="mention-group-label">本地 Agent 会话</div>
                {matchingLocalToInvite.map((session) => {
                  const idx = runningIndex;
                  runningIndex += 1;
                  const isHighlighted = willEnterSelectMention && highlightIdx === idx;
                  return (
                    <button
                      key={sessionKey(session)}
                      type="button"
                      className={`mention-option${isHighlighted ? ' highlighted' : ''}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseMove={(e) => handleOptionMouseMove(idx, e)}
                      onClick={() =>
                        handleSelectOption({ kind: 'invite_local', session })
                      }
                    >
                      <Avatar
                        name={adapterLabel(session.adapter_kind)}
                        kind="agent"
                        adapterKind={session.adapter_kind}
                        size={22}
                        round
                      />
                      <span className="mention-opt-main">
                        <span className="mention-opt-name" title={sessionDisplayTitle(session)}>{sessionDisplayTitle(session)}</span>
                        <span className="mention-opt-sub">
                          {adapterLabel(session.adapter_kind)} ›{' '}
                          {extractProjectName(session.workspace_path)}
                        </span>
                      </span>
                      <span className="invite-pill-mini">+ 邀请</span>
                    </button>
                  );
                })}
              </>
            )}

            {Boolean(activeTrigger?.query.trim()) &&
              matchingRoomHumans.length === 0 &&
              matchingRoomAgents.length === 0 &&
              matchingLocalToInvite.length === 0 && (
                <div className="mention-empty-state">未找到匹配成员或会话</div>
              )}

            {(() => {
              const idx = runningIndex;
              const isHighlighted = willEnterSelectMention && highlightIdx === idx;
              return (
                <button
                  type="button"
                  className={`mention-option mention-browse-btn${isHighlighted ? ' highlighted' : ''}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={(e) => handleOptionMouseMove(idx, e)}
                  onClick={() => handleSelectOption({ kind: 'browse_all' })}
                >
                  <FolderPlus size={15} style={{ color: 'var(--accent-primary)', flex: 'none' }} />
                  <span>更多 Agent 会话...</span>
                </button>
              );
            })()}
          </div>
        )}

        {attachments.length > 0 && (
          <div className="composer-attachments" aria-label="待发送图片">
            {attachments.map((att, index) => (
              <div
                key={`${att.file_name}-${att.size_bytes}-${index}`}
                className="composer-attachment-item"
                title={`${att.file_name}（${formatBytes(att.size_bytes)}${att.width && att.height ? ` · ${att.width}×${att.height}` : ''}）`}
              >
                <img
                  className="composer-attachment-thumb"
                  src={attachmentDataUrl(att)}
                  alt={att.file_name}
                />
                <div className="composer-attachment-meta">
                  <span>{att.file_name}</span>
                  <span>
                    {formatBytes(att.size_bytes)}
                    {att.width && att.height ? ` · ${att.width}×${att.height}` : ''}
                  </span>
                </div>
                <button
                  type="button"
                  className="composer-attachment-remove"
                  onClick={() => removeAttachment(index)}
                  aria-label={`移除 ${att.file_name}`}
                  title="移除图片"
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        {quote && (
          <div className="composer-reply-banner" role="status">
            <CornerUpLeft size={13} aria-hidden />
            <span className="composer-reply-banner-text" title={quote.question?.text ?? quote.excerpt}>
              <strong>回复 @{quote.senderName}</strong>
              <span className="composer-reply-seq">#{quote.question?.seq ?? quote.seq}</span>
              <span className="composer-reply-excerpt">{quote.excerpt}</span>
            </span>
            {reply?.saved && <small>已保留草稿</small>}
            <button
              type="button"
              className="icon-btn"
              aria-label={reply?.saved ? '取消回复并恢复草稿' : '取消关联回复'}
              title={reply?.saved ? '取消回复并恢复草稿' : '取消关联回复'}
              disabled={busy}
              onClick={() => onUpdateDraft(room.id, inferred ? { answerCandidateId: undefined } : cancelReply)}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {bareReply && replies.length > 0 && (
          <div className="reply-options" role="group" aria-label="填入回复草稿">
            {replies.map((option) => (
              <button type="button" key={option.label} className="btn btn-secondary btn-sm"
                title={'填入回复 · ' + option.label}
                onClick={() => {
                  const next = text.trimEnd() + ' ' + option.text;
                  updateText(next, next.length);
                  focusAndPlaceCaret(next.length);
                }}><span>{option.label}</span></button>
            ))}
          </div>
        )}

        {intent.speakerOrderNames.length > 1 && (
          <div className="composer-speaker-order" role="status" title={intent.speakerOrderNames.join(' → ')}>
            依次回答 · {intent.speakerOrderNames.join(' → ')}
          </div>
        )}

        <div className="composer-input-row">
          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            value={text}
            onChange={(e) => handleChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
            onClick={(e) => syncCaretFromTarget(e.currentTarget, popoverOpen)}
            onSelect={(e) => syncCaretFromTarget(e.currentTarget, false)}
            onKeyUp={(e) => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
                syncCaretFromTarget(e.currentTarget, popoverOpen);
              }
            }}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              lastCompositionEndRef.current = performance.now();
              syncCaretFromTarget(e.currentTarget, true);
            }}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
            aria-label="群聊消息"
            title="Enter 发送，Shift + Enter 换行"
            placeholder={
              isSpeaking
                ? '输入补充信息（不打断），或点击「打断并追问」…'
                : hasActiveLiveAgent
                  ? '发消息，@ Agent 让它回答'
                  : '发消息，@ 成员或 Agent'
            }
          />
        </div>
        <div className="composer-toolbar">
          <div className="toolbar-group">
            <button
              type="button"
              className={`tool-btn${popoverOpen ? ' active-blue' : ''}`}
              onClick={handleMentionButtonClick}
              title="提及成员或 Agent"
              aria-label="提及成员或 Agent"
              aria-expanded={popoverOpen}
            >
              <AtSign size={17} />
            </button>
            <button
              type="button"
              className="tool-btn"
              disabled={processingImages || attachments.length >= MAX_MESSAGE_ATTACHMENTS}
              onClick={() => fileInputRef.current?.click()}
              title={`添加图片（最多 ${MAX_MESSAGE_ATTACHMENTS} 张，可粘贴或拖拽）`}
              aria-label="添加图片"
            >
              <ImagePlus size={17} />
            </button>
            <RoundTools
              key={room.id}
              snapshot={snapshot}
              text={text}
              onOpen={() => setPopoverOpen(false)}
              decisionTarget={decisionTarget}
              onSummary={onSummary}
              onDraft={onOpenStructuredDraft}
              onDecisions={onOpenDecisions}
              onCheckpoints={onOpenCheckpoints}
            />
          </div>
          <div className="toolbar-group composer-actions-group" ref={sendOptions.rootRef}>
            {sendActions.length > 0 && (
              <>
                <button type="button" ref={sendOptions.triggerRef} className="tool-btn"
                  title="更多发送方式" aria-label="更多发送方式" aria-expanded={sendOptions.open}
                  disabled={disabled} onClick={sendOptions.toggle}><ChevronUp size={15} /></button>
                {sendOptions.open && (
                  <div className="feishu-dropdown" role="group" aria-label="发送方式">
                    {sendActions.map(({ title, icon: Icon, run }) => (
                      <button type="button" className="feishu-dropdown-item" key={title} disabled={disabled}
                        onClick={() => { sendOptions.close(); void run(); }}>
                        <Icon size={14} />{title}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
            {isSpeaking && !canSubmit ? (
              <button type="button" className="btn btn-secondary composer-send" disabled={disabled}
                onClick={() => void stop(false)} title="停止发言" aria-label="停止发言">
                <Square size={12} fill="currentColor" />
              </button>
            ) : intent.primary.kind === 'discuss' ? (
              <button type="button" className="btn btn-primary btn-sm align-action"
                aria-label={alignLabel} disabled={disabled} onClick={() => void align()}
                title={alignLabel + ' · 只读，最多 ' + room.default_turn_limit + ' 轮'}>
                {continuing ? <FastForward size={14} /> : <Play size={13} />}<span>{alignLabel}</span>
              </button>
            ) : (
              <button type="button" className={plain ? 'btn btn-primary composer-send' : 'btn btn-primary btn-sm align-action'}
                disabled={disabled || !canSubmit} title={sending + ' (Enter)'} aria-label={sending}
                onClick={() => void submit()}>
                <ArrowUp size={plain ? 18 : 15} strokeWidth={2.3} />{!plain && <span>{sending}</span>}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
