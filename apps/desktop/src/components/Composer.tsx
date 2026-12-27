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
  FastForward,
  FolderPlus,
  ImagePlus,
  Play,
  X,
} from 'lucide-react';
import { RoundTools } from './RoundTools';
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
} from '../utils/sessionTree';
import { Avatar, adapterLabel, ownerNameForParticipant } from './Avatar';

interface PendingMention {
  seq: number;
  participants: ParticipantSummary[];
}

interface ComposerProps {
  snapshot: RoomSnapshotPayload;
  streaming: StreamingTurnState | null;
  currentUserId: string;
  decisionTarget: string;
  localSessions: DiscoveredSession[];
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
  ) => Promise<void>;
  onNotifyError?: (message: string) => void;
  onStartAlignment: () => Promise<void>;
  onContinueAlignment: (extraTurns: number) => Promise<void>;
  onOpenInviteModal: (options?: {
    fromMention?: boolean;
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
): { nextText: string; nextCaret: number } {
  const safePos = Math.max(0, Math.min(curPos, prev.length));
  const trigger = parseActiveMentionTrigger(prev, safePos);
  if (trigger) {
    const after = prev.slice(trigger.end);
    const trailingSpace = after.startsWith(' ') ? '' : ' ';
    const insert = `${tags}${trailingSpace}`;
    return {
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
    nextText: `${before}${insert}${after}`,
    nextCaret: safePos + insert.length + (after.startsWith(' ') ? 1 : 0),
  };
}

export function Composer({
  snapshot,
  streaming,
  currentUserId,
  decisionTarget,
  localSessions,
  draft,
  pendingMention,
  onUpdateDraft,
  onClearDraft,
  onConsumePendingMention,
  onSendMessage,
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
  const isSpeaking = room.state === 'agent_speaking' || Boolean(streaming);

  const roomAgents = useMemo(
    () => participants.filter((p) => p.kind === 'agent' && p.status !== 'detached'),
    [participants],
  );
  const roomHumans = useMemo(
    () => participants.filter((p) => p.kind === 'human' && p.status !== 'detached'),
    [participants],
  );
  const hasActiveLiveAgent = roomAgents.some(
    (a) => a.status === 'live' && a.capability_mode === 'active',
  );

  const mountedSessionRefs = useMemo(
    () =>
      new Set(
        roomAgents
          .map((a) => a.local_session_ref)
          .filter((ref): ref is string => Boolean(ref)),
      ),
    [roomAgents],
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
    const clean = localSessions.filter(
      (s) => !isInternalVeonSession(s) && !mountedSessionRefs.has(s.session_id),
    );
    const filtered = filterQuery
      ? clean.filter((s) => {
          const project = extractProjectName(s.workspace_path).toLowerCase();
          return (
            s.title.toLowerCase().includes(filterQuery) ||
            project.includes(filterQuery) ||
            adapterLabel(s.adapter_kind).toLowerCase().includes(filterQuery)
          );
        })
      : clean;
    return filtered.slice(0, 4);
  }, [localSessions, mountedSessionRefs, filterQuery]);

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
    const { nextText, nextCaret } = computeMentionInsertion(prev, curPos, tags);
    const addedMentions: Record<string, string> = {};
    for (const p of validParticipants) {
      addedMentions[p.display_name] = p.id;
    }
    draftRef.current = {
      ...draftRef.current,
      text: nextText,
      explicitMentions: {
        ...draftRef.current.explicitMentions,
        ...addedMentions,
      },
    };
    onUpdateDraft(room.id, (cur) => ({
      ...cur,
      text: nextText,
      explicitMentions: {
        ...cur.explicitMentions,
        ...addedMentions,
      },
    }));
    setPopoverOpen(false);
    setHasNavigatedPopover(false);
    focusAndPlaceCaret(nextCaret);
    onConsumePendingMention();
  }, [focusAndPlaceCaret, onConsumePendingMention, onUpdateDraft, pendingMention, room.id]);

  const insertMentionParticipant = (participant: ParticipantSummary) => {
    const tag = `@${participant.display_name}`;
    const prev = draftRef.current.text;
    const el = textareaRef.current;
    const curPos = el?.selectionStart ?? caretPos;
    const { nextText, nextCaret } = computeMentionInsertion(prev, curPos, tag);
    draftRef.current = {
      ...draftRef.current,
      text: nextText,
      explicitMentions: {
        ...draftRef.current.explicitMentions,
        [participant.display_name]: participant.id,
      },
    };
    onUpdateDraft(room.id, (cur) => ({
      ...cur,
      text: nextText,
      explicitMentions: {
        ...cur.explicitMentions,
        [participant.display_name]: participant.id,
      },
    }));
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
      onOpenInviteModal({ fromMention: true });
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

  const submit = async () => {
    if (busy || processingImages || isArchived) return;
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
      // Filter/validate mentions strictly against the current room's active participants
      // so stale cross-room or detached participant IDs can never be submitted.
      const activeParticipantById = new Map(
        participants
          .filter((p) => p.room_id === targetRoomId && p.status !== 'detached')
          .map((p) => [p.id, p]),
      );
      const lowerText = trimmed.toLowerCase();
      const resolvedIds: string[] = [];
      const candidates = Object.entries(curDraft.explicitMentions)
        .map(([name, id]) => {
          const participant = activeParticipantById.get(id);
          if (!participant) return null;
          const lowerName = name.toLowerCase();
          if (participant.display_name.toLowerCase() !== lowerName) return null;
          const idx = lowerText.indexOf(`@${lowerName}`);
          if (idx === -1) return null;
          return { id, idx };
        })
        .filter((entry): entry is { id: string; idx: number } => entry !== null)
        .sort((a, b) => a.idx - b.idx);
      for (const c of candidates) {
        if (!resolvedIds.includes(c.id)) resolvedIds.push(c.id);
      }

      await onSendMessage(trimmed, resolvedIds, curDraft.attachments);
      onClearDraft(targetRoomId, curDraft);
      if (roomIdRef.current === targetRoomId && draftRef.current === curDraft) {
        setCaretPos(0);
        setPopoverOpen(false);
        setHasNavigatedPopover(false);
      }
    } catch (err) {
      onNotifyError?.(`发送消息失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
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
    draftRef.current = { ...draftRef.current, text: val };
    onUpdateDraft(room.id, (cur) => ({ ...cur, text: val }));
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
        draftRef.current = { ...draftRef.current, text: nextText };
        onUpdateDraft(room.id, (cur) => ({ ...cur, text: nextText }));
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
    draftRef.current = { ...draftRef.current, text: nextText };
    onUpdateDraft(room.id, (cur) => ({ ...cur, text: nextText }));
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

  const trimmedText = text.trim();
  const canSubmit = attachments.length > 0 || (trimmedText.length > 0 && trimmedText !== '@');
  const continuing = room.state === 'awaiting_human';
  const alignLabel = aligning ? '启动中…' : continuing ? `继续 ${room.default_turn_limit} 轮` : '对齐';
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
                      key={`${session.adapter_kind}:${session.session_id}`}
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
                        <span className="mention-opt-name">{sessionDisplayTitle(session)}</span>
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
            placeholder={isSpeaking ? '发消息，Agent 发言结束后处理…' : '发消息，@ 成员或 Agent'}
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
          <div className="toolbar-group">
            {!isSpeaking && hasActiveLiveAgent && (
              <button
                type="button"
                className="tool-btn align-action"
                aria-label={alignLabel}
                disabled={aligning}
                onClick={() => void align()}
                title={`${continuing ? '继续' : '发起'} Agent 只读对齐，最多 ${room.default_turn_limit} 轮`}
              >
                {continuing ? <FastForward size={14} /> : <Play size={13} />}
                <span>{alignLabel}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary composer-send"
              onClick={() => void submit()}
              disabled={busy || processingImages || !canSubmit}
              title="发送消息 (Enter)"
              aria-label={busy ? '发送中' : processingImages ? '图片处理中' : '发送消息'}
            >
              <ArrowUp size={18} strokeWidth={2.3} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
