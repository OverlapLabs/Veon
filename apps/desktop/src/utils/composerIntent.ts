import type {
  ParticipantSummary,
  RoomSnapshotPayload,
  StreamingTurnState,
} from '../types/protocol';
import { mentionPattern, type MentionDraft } from './draftMentions.ts';
import { canResumeDiscussion } from './round.ts';

export type ComposerPrimaryAction =
  | { kind: 'discuss'; label: string; continuing: boolean }
  | { kind: 'send_mentions'; label: string; agentCount: number }
  | { kind: 'send_and_discuss'; label: string; continuing: boolean }
  | { kind: 'send_only'; label: string }
  | { kind: 'supplement'; label: string };

export interface ComposerIntentPlan {
  hasDraft: boolean;
  isSpeaking: boolean;
  hasActiveLiveAgent: boolean;
  continuing: boolean;
  mentionedLiveAgents: ParticipantSummary[];
  mentionedHumans: ParticipantSummary[];
  speakerOrderNames: string[];
  primary: ComposerPrimaryAction;
  showSecondaryPlainSend: boolean;
  showSecondaryDiscussSend: boolean;
  showInterruptAndAsk: boolean;
  canHandOffToNext: boolean;
  nextSpeakerName: string | null;
}

/**
 * Resolves all mentioned active participants in exact left-to-right text order,
 * combining explicit picker mentions and typed `@Name` occurrences.
 */
export function resolveOrderedMentions(
  draft: MentionDraft,
  participants: readonly ParticipantSummary[],
  roomId: string,
): ParticipantSummary[] {
  const active = participants.filter(
    (p) => p.room_id === roomId && p.status !== 'detached',
  ).sort((a, b) => Number(b.status === 'live') - Number(a.status === 'live'));
  if (!active.length || !draft.text.includes('@')) return [];

  const byId = new Map(active.map((p) => [p.id, p]));
  const explicitByStart = new Map(draft.explicitMentions.map((t) => [t.start, t]));
  const pattern = mentionPattern(active.map((p) => p.display_name));
  if (!pattern) return [];

  const seen = new Set<string>();
  const ordered: ParticipantSummary[] = [];
  for (const match of draft.text.matchAll(pattern)) {
    const start = match.index ?? -1;
    const explicit = explicitByStart.get(start);
    let person: ParticipantSummary | undefined;
    if (explicit && explicit.label === match[0]) {
      person = byId.get(explicit.id);
    }
    if (!person) {
      const targetName = match[0].slice(1).toLowerCase();
      person = active.find((p) => p.display_name.toLowerCase() === targetName);
    }
    if (person && !seen.has(person.id)) {
      seen.add(person.id);
      ordered.push(person);
    }
  }
  return ordered;
}

export function computeComposerIntent(
  snapshot: RoomSnapshotPayload,
  draft: MentionDraft & { attachments: readonly unknown[]; replyTarget?: { seq: number } | null },
  streaming: StreamingTurnState | null,
): ComposerIntentPlan {
  const { room, participants } = snapshot;
  const trimmed = draft.text.trim();
  const hasDraft = draft.attachments.length > 0 || (trimmed.length > 0 && trimmed !== '@');
  const isSpeaking = room.state === 'agent_speaking' || Boolean(streaming);

  const liveActiveAgents = participants.filter(
    (p) =>
      p.room_id === room.id &&
      p.kind === 'agent' &&
      p.status === 'live' &&
      p.capability_mode === 'active',
  );
  const hasActiveLiveAgent = liveActiveAgents.length > 0;
  const continuing = canResumeDiscussion(snapshot);

  const orderedMentions = resolveOrderedMentions(draft, participants, room.id);
  const mentionedLiveAgents = orderedMentions.filter(
    (p) => p.kind === 'agent' && p.status === 'live' && p.capability_mode === 'active',
  );
  const mentionedHumans = orderedMentions.filter((p) => p.kind === 'human');
  const speakerOrderNames = mentionedLiveAgents.map((a) => a.display_name);

  const activeSpeakerId =
    streaming?.participant_id ??
    snapshot.active_turns?.[0]?.turn.participant_id ??
    snapshot.active_turn?.participant_id ??
    null;

  let nextSpeakerName: string | null = null;
  if (isSpeaking) {
    const queuedCandidate = (snapshot.queued_turns ?? [])
      .map((q) => liveActiveAgents.find((a) => a.id === q.participant_id))
      .find((a): a is ParticipantSummary => Boolean(a && a.id !== activeSpeakerId));
    if (queuedCandidate) {
      nextSpeakerName = queuedCandidate.display_name;
    } else if (liveActiveAgents.length >= 2) {
      const idx = liveActiveAgents.findIndex((a) => a.id === activeSpeakerId);
      const next =
        idx >= 0
          ? liveActiveAgents[(idx + 1) % liveActiveAgents.length]
          : liveActiveAgents[0];
      if (next && next.id !== activeSpeakerId) {
        nextSpeakerName = next.display_name;
      }
    }
  }
  const canHandOffToNext = isSpeaking && Boolean(nextSpeakerName);

  const base = {
    hasDraft, isSpeaking, hasActiveLiveAgent, continuing, mentionedLiveAgents, mentionedHumans, speakerOrderNames,
    showSecondaryPlainSend: false, showSecondaryDiscussSend: false, showInterruptAndAsk: false,
    canHandOffToNext, nextSpeakerName,
  };
  if (isSpeaking) return {
    ...base, primary: { kind: 'supplement', label: mentionedLiveAgents.length ? '排入补充追问' : '补充信息' },
    showInterruptAndAsk: hasDraft && (!orderedMentions.length || mentionedLiveAgents.length > 0),
  };
  if (!hasDraft && hasActiveLiveAgent) return {
    ...base, primary: { kind: 'discuss', label: continuing ? '继续讨论' : '发起讨论', continuing },
  };
  if (mentionedLiveAgents.length) return {
    ...base, primary: {
      kind: 'send_mentions', agentCount: mentionedLiveAgents.length,
      label: mentionedLiveAgents.length > 1 ? '发送并依次回答' : '发送并讨论',
    },
  };
  if (hasDraft && !orderedMentions.length && !draft.replyTarget && hasActiveLiveAgent) return {
    ...base, primary: { kind: 'send_and_discuss', label: '发送并讨论', continuing }, showSecondaryPlainSend: true,
  };
  return {
    ...base, primary: { kind: 'send_only', label: '发送消息' },
    showSecondaryDiscussSend: hasActiveLiveAgent && mentionedHumans.length > 0,
  };
}
