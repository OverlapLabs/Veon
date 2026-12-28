import { useEffect, useMemo, useRef, useState } from 'react';
import { useEditorDialog } from './useEditorDialog';
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  Plus,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { decisionSource, type DecisionAgent } from '../utils/decisionAgent';
import { computeDecisionRevisionDiff } from '../utils/decisionDiff';
import { DecisionAssignments } from './DecisionAssignments';
import { handoffTargets } from '../utils/handoff';
import { decisionReviewers } from '../utils/decisionReviewers';
import { draftReview, draftOrigin } from '../utils/draftReview';
import { DECISION_KIND_LABELS, draftEditKey, draftInputIssue, draftNotes, unavailableAssignee } from '../utils/draftEdits';
import { latestRevision } from '../utils/decisionMessage';
import { DraftConflict } from './DraftConflict';
import { DiscardChanges, useDiscardChanges } from './DiscardChanges';
import { useDraftRecovery } from './useDraftRecovery';
import { newCreationId } from '../utils/writeRecovery';
import { discussionForDraft, discussionPosition, discussionUpdates } from '../utils/round';
import { DraftUpdates } from './DraftUpdates';
import { veonClient } from '../api/veonClient';
import type {
  AgentActionItem,
  AiProvenance,
  DecisionKind,
  DecisionRecord,
  RejectedOption,
  RoomMessage,
  RoomSnapshotPayload,
  UpsertDecisionDraftRequest,
} from '../types/protocol';

export interface DecisionDraftModalSeed {
  existingDecision?: DecisionRecord;
  anchors?: RoomMessage[];
  roomId: string;
  autoSynthesize?: boolean;
  text?: string;
}

interface DecisionDraftModalProps {
  suspended: boolean;
  snapshot: RoomSnapshotPayload;
  currentUserId: string;
  decisionAgent: DecisionAgent;
  seed: DecisionDraftModalSeed;
  onRefresh: (snapshot: RoomSnapshotPayload) => void;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
  onClose: (savedId?: string) => void;
  onInspect: (id?: string) => void;
}

const FIELD_LABELS: Record<string, string> = {
  title: '标题', content: '核心结论', decision_kind: '决策类型',
  rejected_options: '否决方案', agent_actions: '行动项', referenced_files: '关联文件',
};

export function DecisionDraftModal({
  suspended,
  snapshot,
  currentUserId,
  decisionAgent,
  seed,
  onRefresh,
  onDecisionSaved,
  onToast,
  onClose,
  onInspect,
}: DecisionDraftModalProps) {
  const { room, participants, contexts } = snapshot;
  const humans = useMemo(() => participants.filter((p) => p.kind === 'human'), [participants]);
  const { target, localId, reason } = decisionAgent;
  const discussion = useMemo(
    () => discussionForDraft(snapshot, seed.anchors),
    [snapshot.messages, snapshot.checkpoints, seed.anchors],
  );
  const canSynthesize = discussion.messages.length > 0;

  const { saved, baseId } = draftOrigin(seed.existingDecision);
  const [reviewed, setReviewed] = useState(() => saved?.discussion_review ?? discussionPosition(snapshot));
  const updates = useMemo(() => discussionUpdates(snapshot, reviewed),
    [snapshot.messages, snapshot.checkpoints, reviewed]);
  const answering = room.state === 'agent_speaking' || snapshot.active_turns.length > 0 || Boolean(snapshot.active_turn);
  const [replacePrompt, setReplacePrompt] = useState(false);
  const base = baseId ? snapshot.decisions.find((d) => d.id === baseId) : undefined;
  const baseChanged = Boolean(baseId && base?.status !== 'confirmed');
  const initialTitle =
    seed.existingDecision?.title ??
    (seed.anchors?.[0]?.content.split('\n')[0].slice(0, 64) ?? '');
  const initialContent =
    seed.existingDecision?.content ??
    seed.anchors?.map((message) => message.content).join('\n\n') ??
    seed.text ??
    '';
  const initialKind: DecisionKind =
    seed.existingDecision?.decision_kind ??
    'implementation';
  const initialSourceIds =
    seed.existingDecision?.source_message_ids ??
    (seed.anchors?.map((m) => m.id) ?? []);
  const initialFiles = useMemo(() => {
    const raw =
      seed.existingDecision?.referenced_files ??
      Array.from(
        new Set([
          ...discussion.messages.flatMap((message) => message.referenced_files),
        ]),
      ).slice(0, 24);
    return Array.from(new Set(raw));
  }, [discussion.messages, seed.existingDecision]);

  const [savedDraft, setSavedDraft] = useState(saved);
  const [creationId] = useState(newCreationId);
  const decisionId = savedDraft?.id;
  const [title, setTitle] = useState(initialTitle);
  const [content, setContent] = useState(initialContent);
  const [decisionKind, setDecisionKind] = useState<DecisionKind>(initialKind);
  const [sourceMessageIds, setSourceMessageIds] = useState<string[]>(initialSourceIds);
  const [allFiles, setAllFiles] = useState<string[]>(initialFiles);
  const [selectedFiles, setSelectedFiles] = useState<string[]>(initialFiles);
  const [newFileInput, setNewFileInput] = useState('');
  const [rejectedOptions, setRejectedOptions] = useState<RejectedOption[]>(
    seed.existingDecision?.rejected_options ?? [],
  );
  const [agentActions, setAgentActions] = useState<AgentActionItem[]>(
    seed.existingDecision?.agent_actions ?? [],
  );
  const [invitations, setInvitations] = useState<string[]>([]);
  const [suggestedActions, setSuggestedActions] = useState<AgentActionItem[]>([]);
  const [inviteReset, setInviteReset] = useState(false);
  const [chosenReviewers, setChosenReviewers] = useState(seed.existingDecision?.required_approver_user_ids ?? []);
  const { required: requiredApprovers, reasons } = decisionReviewers(
    room.governance_policy, decisionKind, selectedFiles, chosenReviewers,
  );
  const [aiProvenance, setAiProvenance] = useState<AiProvenance | null>(
    saved?.ai_provenance ?? null,
  );
  const progress = `正在用 ${target} 提炼 ${discussion.messages.length} 条消息…`;
  const [progressText, setProgressText] = useState(seed.autoSynthesize && canSynthesize ? progress : '');
  const synthesizing = Boolean(progressText);
  const [fallbackNote, setFallbackNote] = useState('');
  const autoStarted = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  const [emergencyReason, setEmergencyReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const fields = {
    title, content, decision_kind: decisionKind, referenced_files: selectedFiles,
    rejected_options: rejectedOptions, agent_actions: agentActions,
  };
  const editKey = draftEditKey(fields);
  const [original, setOriginal] = useState({ editKey, reviewers: chosenReviewers });
  const changed = editKey !== original.editKey || !!newFileInput.trim() || !!emergencyReason.trim() ||
    invitations.length > 0 || JSON.stringify(chosenReviewers) !== JSON.stringify(original.reviewers);

  const dialog = useEditorDialog(suspended);

  const isSingleHuman = humans.length <= 1;
  const driUserId = room.dri_user_id ?? room.created_by;
  const isDriOrDelegate =
    currentUserId === driUserId || currentUserId === room.governance_policy.delegate_user_id;
  const canEmergencyOverride =
    currentUserId === driUserId || room.governance_policy.emergency_override_user_ids.includes(currentUserId);
  const request: UpsertDecisionDraftRequest = {
    creation_id: decisionId ? undefined : creationId,
    decision_id: decisionId,
    expected_revision: savedDraft?.draft_revision,
    discussion_review: reviewed,
    title: title.trim() || content.trim().split('\n')[0].slice(0, 64),
    content: content.trim(),
    decision_kind: decisionKind,
    source_message_ids: sourceMessageIds,
    referenced_files: selectedFiles,
    rejected_options: rejectedOptions.filter((o) => o.option.trim() || o.reason.trim()),
    agent_actions: agentActions.filter((a) => a.title.trim() || a.expected_output.trim()).map((a) => ({
      ...a, target_modules: a.target_modules.map((name) => name.trim()).filter(Boolean),
    })),
    required_approver_user_ids: requiredApprovers,
    ai_provenance: aiProvenance ?? undefined,
    supersedes_decision_id: baseId,
  };
  const targets = handoffTargets(request.agent_actions, participants, room.id);
  const invited = targets.filter((p) => invitations.includes(p.id)).map((p) => p.id);
  const liveDraft = snapshot.decisions.find((decision) => decision.id === decisionId);
  const review = draftReview(savedDraft, liveDraft, request, currentUserId);
  const { signed, edited, pending, needsSave } = review;
  const archived = room.state === 'archived';
  const stale = review.stale || baseChanged || archived;
  const close = useDiscardChanges(dialog, changed, submitting, onClose,
    replacePrompt && !stale ? () => setReplacePrompt(false) : undefined);
  const canSign = !stale && review.canSign;
  const canConfirm = isSingleHuman || (isDriOrDelegate && pending.length === 0);
  const issue = draftInputIssue(agentActions, newFileInput);
  const done = !canSign && !canConfirm && !needsSave && !issue && !replacePrompt && !changed;
  const unavailable = unavailableAssignee(agentActions, participants);
  const recovery = useDraftRecovery({
    roomId: room.id, userId: currentUserId, onRefresh, onClose, onToast,
    onSaved: acceptDraft, onError: setError, onNotice: setNotice,
  });
  const conflict = recovery.conflict === 'ambiguous' ? '发现相似的新记录，请到列表核对。'
    : recovery.conflict === 'changed' ? '记录与本次填写不一致，请核对最新内容。'
    : recovery.pending || !stale ? ''
    : archived ? '群聊已归档，暂时无法提交。'
    : baseChanged ? '原版本已失效，请从最新结论发起修订。'
    : liveDraft?.status === 'draft' ? '草案已更新，请重新审阅。' : '这份草案已经发布。';
  const record = recovery.conflict === 'ambiguous' ? undefined
    : baseChanged ? base : liveDraft ?? snapshot.decisions.find((d) => d.id === creationId && d.room_id === room.id);
  const latest = record && (latestRevision(record, snapshot.decisions) ?? record);
  const disabled = submitting || !!recovery.pending || synthesizing || stale || !!issue || !content.trim();
  const reviewDisabled = disabled || unavailable >= 0 || updates.pending || replacePrompt;
  const confirmDisabled = reviewDisabled || answering;
  const inferredSet = useMemo(
    () => new Set(aiProvenance?.inferred_fields ?? []),
    [aiProvenance],
  );
  const amendmentDiff = useMemo(() => {
    if (!base || baseChanged) return null;
    return computeDecisionRevisionDiff(base, {
      version: base.version + 1,
      title,
      content,
      decision_kind: decisionKind,
      rejected_options: rejectedOptions,
      referenced_files: selectedFiles,
      agent_actions: agentActions,
    });
  }, [base, baseChanged, title, content, decisionKind, rejectedOptions, selectedFiles, agentActions]);

  const changeAssignments = (items: AgentActionItem[]) => {
    setAgentActions(items);
    if (invitations.length) {
      setInvitations([]);
      setInviteReset(true);
    }
  };

  const handleSynthesize = async () => {
    if (!canSynthesize) return;
    const position = discussionPosition(snapshot);
    setReplacePrompt(false);
    setProgressText(progress);
    setError(null);
    try {
      const synth = await veonClient.synthesizeDecisionDraft(
        {
          room_title: room.title,
          ...discussion,
          messages: discussion.messages.map((m) => ({ ...m, attachments: [] })),
          participants,
          contexts: seed.anchors ? [] : contexts,
          anchor_message_ids: seed.anchors?.map((m) => m.id) ?? [],
        },
        room.id,
        localId,
      );
      // A selected excerpt never silently expands to include new room messages.
      const covered = !updates.changed && updates.messages.every((m) =>
        !m.attachments.length && discussion.messages.some((included) => included.id === m.id));
      if (!seed.anchors && covered && !/裁剪|不可用/.test(synth.ai_provenance.diff_summary)) {
        setReviewed(position);
      }
      setTitle(synth.title);
      setContent(synth.content);
      setDecisionKind(synth.decision_kind);
      setSourceMessageIds(synth.source_message_ids);
      setAllFiles(Array.from(new Set([...allFiles, ...synth.referenced_files])));
      setSelectedFiles(synth.referenced_files);
      setRejectedOptions(synth.rejected_options);
      // Standalone conclusions never turn AI suggestions into people's tasks by default.
      const optional = !room.project_id && !decisionId && !baseId;
      const actions = optional ? [] : synth.agent_actions;
      setSuggestedActions(optional ? synth.agent_actions.map((a) => ({ ...a, track_in_roadmap: false })) : []);
      changeAssignments(actions);
      setOriginal((previous) => ({ ...previous, editKey: draftEditKey({ ...synth, agent_actions: actions }) }));
      setAiProvenance(synth.ai_provenance);
      setFallbackNote(synth.ai_provenance.synthesizer === 'local_runner'
        ? reason || `${target} 未返回可用草案` : '');
    } catch (err) {
      setError(`提炼失败，可重试或手动填写。${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProgressText('');
    }
  };

  // An explicit toolbar action starts exactly one request, including under StrictMode.
  useEffect(() => {
    if (suspended || !seed.autoSynthesize || autoStarted.current) return;
    autoStarted.current = true;
    void handleSynthesize();
  }, [seed, suspended]);

  const addFile = () => {
    const trimmed = newFileInput.trim();
    if (!trimmed) return;
    if (!allFiles.includes(trimmed)) setAllFiles((prev) => [...prev, trimmed]);
    if (!selectedFiles.includes(trimmed)) setSelectedFiles((prev) => [...prev, trimmed]);
    setNewFileInput('');
  };

  const refreshReview = async () => {
    setSubmitting(true);
    try {
      if (recovery.pending) {
        setError(null);
        await recovery.check(recovery.pending);
        return;
      }
      onRefresh(await veonClient.getRoomSnapshot(room.id));
      setError(null);
    } catch {
      setError('刷新失败，当前草案已保留。请检查连接后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  function acceptDraft(saved: DecisionRecord) {
    setSavedDraft(saved);
    setChosenReviewers(saved.required_approver_user_ids);
    setOriginal({ editKey, reviewers: saved.required_approver_user_ids });
    onDecisionSaved(saved);
  }

  const saveDraft = async (forConfirmation: boolean) => {
    if (!content.trim()) throw new Error('请填写结论');
    const draft = await recovery.submit({
      kind: 'save', request, forConfirmation, known: new Set(snapshot.decisions.map((d) => d.id)),
    }, () => veonClient.upsertDecisionDraft(room.id, request));
    if (draft) acceptDraft(draft);
    return draft;
  };

  const handleSaveDraftOnly = async () => {
    if (!needsSave || disabled || replacePrompt) return;
    setSubmitting(true);
    setError(null);
    try {
      const draft = await saveDraft(false);
      if (!draft) return;
      onToast('success', '已保存结论草案');
      onClose(draft.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprove = async () => {
    if (!savedDraft || !canSign || reviewDisabled) return;
    setSubmitting(true);
    setError(null);
    try {
      const updated = await recovery.submit({ kind: 'approve', draft: savedDraft },
        () => veonClient.approveDecisionDraft(room.id, savedDraft.id, {
          expected_revision: savedDraft.draft_revision,
          discussion_review: reviewed,
        }));
      if (!updated) return;
      setSavedDraft(updated);
      onDecisionSaved(updated);
      setNotice('已完成会签同意。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirm = async (override = false) => {
    if (confirmDisabled) return;
    const editor = dialog.current;
    if (override && !emergencyReason.trim()) {
      setError('紧急变更覆盖必须填写审计原因');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const draft = review.ready ?? await saveDraft(true);
      if (!draft) return;
      if (!editor?.open || editor !== dialog.current) {
        setNotice('连接已变化，草案已保存。请核对后再次确认。');
        return;
      }
      if (!override && !isSingleHuman && draft.required_approver_user_ids.some(
        (id) => id !== currentUserId && !draft.approved_by_user_ids.includes(id),
      )) {
        onToast('info', '草案已保存，等待其他成员会签');
        onClose(draft.id);
        return;
      }
      const eligible = handoffTargets(draft.agent_actions, participants, room.id);
      if (invited.some((id) => !eligible.some((agent) => agent.id === id))) {
        throw new Error('分工已变化，请重新核对收件人。');
      }
      const publication = {
        expected_revision: draft.draft_revision,
        discussion_review: reviewed,
        handoff_participant_ids: invited,
        emergency_override: override,
        emergency_reason: override ? emergencyReason.trim() : undefined,
      };
      const confirmed = await recovery.submit({ kind: 'confirm', draft, request: publication },
        () => veonClient.confirmDecision(room.id, draft.id, publication));
      if (!confirmed) return;
      onDecisionSaved(confirmed);
      onToast(
        'success',
        confirmed.acks.length ? `结论已确认，已邀请 ${confirmed.acks.length} 个会话接收分工` : '结论已确认，已开启新一轮讨论',
      );
      onClose(confirmed.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const nameForUser = (uid: string) =>
    humans.find((h) => h.owner_user_id === uid)?.display_name ?? '原成员';

  if (suspended) return null;
  return (
    <dialog
      ref={dialog}
      className="draft-dialog"
      aria-labelledby="draft-title"
      onCancel={(event) => {
        event.preventDefault();
        close.cancel();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close.requestClose();
      }}
    >
      <div className="modal-card modal-card-wide">
        <div className="modal-head" inert={close.confirming}>
          <h3 id="draft-title">{baseId ? '修订结论' : decisionId ? '审阅结论' : '起草结论'}</h3>
          <div className="draft-tools">
            {canSynthesize && <button
              type="button"
              className="btn btn-secondary btn-sm"
              title={reason ? `${reason}，使用本地规则` : `使用 ${target} 只读提炼，可在群信息的成员页更换`}
              disabled={synthesizing || submitting || !!recovery.pending || stale || replacePrompt || !canSynthesize}
              onClick={() => {
                if (changed || title.trim() || content.trim() || agentActions.length || rejectedOptions.length || decisionId) {
                  setReplacePrompt(true);
                } else {
                  void handleSynthesize();
                }
              }}
            >
              <Sparkles size={13} />
              {canSynthesize && !synthesizing && <span className="draft-target">{target}</span>}
              <span>{synthesizing ? '提炼中…' : seed.anchors ? '提炼所选消息' : '提炼本轮'}</span>
            </button>}
            <button
              type="button"
              className="icon-btn"
              onClick={close.requestClose}
              disabled={submitting}
              aria-label="关闭"
              title="关闭 (Esc)"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {error && !recovery.pending && !conflict && (
          <div className="connect-error" role="alert" inert={close.confirming}>
            {error}
            <button type="button" className="btn btn-ghost btn-sm" disabled={submitting}
              onClick={() => void refreshReview()}>刷新群聊</button>
          </div>
        )}
        {replacePrompt && !stale && (
          <div className="draft-replace" role="group" aria-label="重新提炼">
            <span>将替换当前结论、分工与来源，清空邀请选择。</span>
            <button type="button" className="btn btn-secondary btn-sm"
              onClick={() => setReplacePrompt(false)}>保留当前内容</button>
            <button type="button" className="btn btn-primary btn-sm" disabled={submitting || !canSynthesize}
              onClick={() => void handleSynthesize()}>替换并重新提炼</button>
          </div>
        )}
        {updates.pending && !stale && !replacePrompt && !recovery.pending && (
          <DraftUpdates updates={updates} snapshot={snapshot} disabled={synthesizing || submitting || close.confirming}
            onReviewed={() => { setReviewed(discussionPosition(snapshot)); setError(null); }} />
        )}
        <fieldset className="modal-body modal-body-scroll draft-fields" inert={close.confirming}
          onChangeCapture={() => setNotice('')}
          onFocusCapture={close.rememberField} disabled={synthesizing || submitting || !!recovery.pending || stale || replacePrompt}>
          {synthesizing && <p role="status">{progressText}</p>}
          {base && !baseChanged && (
            <p className="draft-empty">v{base.version} 仍生效，确认后由 v{base.version + 1} 替代。</p>
          )}
          {amendmentDiff && amendmentDiff.hasChanges && (
            <details className="draft-source decision-revision-diff">
              <summary>
                与 v{amendmentDiff.previousVersion} 的改动摘要
                {amendmentDiff.addedActions.length > 0 && ` · +${amendmentDiff.addedActions.length} 分工`}
                {amendmentDiff.changedActions.length > 0 && ` · ~${amendmentDiff.changedActions.length} 分工`}
                {amendmentDiff.removedActions.length > 0 && ` · -${amendmentDiff.removedActions.length} 分工`}
              </summary>
              <ul>
                {amendmentDiff.titleChanged && (
                  <li>标题：{amendmentDiff.titleChanged.from || '（空）'} → {amendmentDiff.titleChanged.to || '（空）'}</li>
                )}
                {amendmentDiff.contentChanged && <li>核心结论内容已更新</li>}
                {amendmentDiff.addedActions.map((act, idx) => (
                  <li key={`a-${act.id ?? idx}`}>新增分工：{act.title || act.expected_output}</li>
                ))}
                {amendmentDiff.changedActions.map((entry, idx) => (
                  <li key={`c-${entry.current.id ?? idx}`}>
                    调整分工：{entry.current.title || entry.current.expected_output}（{entry.changedFields.join('、')}）
                  </li>
                ))}
                {amendmentDiff.removedActions.map((act, idx) => (
                  <li key={`r-${act.id ?? idx}`}>移除分工：{act.title || act.expected_output}</li>
                ))}
              </ul>
            </details>
          )}
          {!synthesizing && aiProvenance && (
            <details className="draft-source">
              <summary>
                {decisionSource(aiProvenance, participants)} · 引用 {aiProvenance.source_message_ids.length} 条消息
                {fallbackNote && ` · ${fallbackNote}`}
                {/裁剪|不可用/.test(aiProvenance.diff_summary) && <span className="inferred-dot">部分摘录</span>}
              </summary>
              {aiProvenance.diff_summary && <p>{aiProvenance.diff_summary}</p>}
              {aiProvenance.synthesizer !== 'local_runner' && (
                <p>置信度 {Math.round(aiProvenance.confidence * 100)}%</p>
              )}
              {aiProvenance.inferred_fields.length > 0 && (
                <p>请核对推断的{aiProvenance.inferred_fields.map((f) => FIELD_LABELS[f] ?? f).join('、')}</p>
              )}
            </details>
          )}

          <div className="field">
            <label htmlFor="decTitle">标题</label>
            <input id="decTitle" className="input" value={title}
              onChange={(e) => setTitle(e.target.value)} placeholder="留空时使用结论首行" />
          </div>

          <div className="field">
            <label htmlFor="decContent">结论</label>
            <textarea
              id="decContent"
              className="textarea"
              rows={4}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="写下大家同意的做法、原因和仍需确认的事"
            />
          </div>

          <details className="draft-section draft-extra" open={Boolean(issue || unavailable >= 0 || agentActions.length || requiredApprovers.length)}>
            <summary>
              更多选项
              {agentActions.length > 0 && ` · ${agentActions.length} 项分工`}
              {requiredApprovers.length > 0 && ` · ${requiredApprovers.length} 人会签`}
              {rejectedOptions.length > 0 && ` · ${rejectedOptions.length} 项未采纳`}
              {selectedFiles.length > 0 && ` · ${selectedFiles.length} 个文件`}
              {suggestedActions.length > 0 && ' · 有建议分工'}
            </summary>
          {suggestedActions.length > 0 && <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
            changeAssignments([...agentActions, ...suggestedActions]);
            setSuggestedActions([]);
          }}>填入 {suggestedActions.length} 项建议分工供核对</button>}
          <DecisionAssignments projectLinked={!!room.project_id} currentUserId={currentUserId} actions={agentActions} participants={participants}
            inferred={inferredSet.has('agent_actions')}
            targets={canConfirm || (canEmergencyOverride && emergencyOpen) ? targets : []}
            invited={invited} reset={inviteReset} onChange={changeAssignments}
            onInvite={(ids) => { setInvitations(ids); setInviteReset(false); }} />

          <details className="draft-section">
            <summary>否决方案 · {rejectedOptions.length}
              {rejectedOptions.length > 0 && inferredSet.has('rejected_options') && <span className="inferred-dot">请核对</span>}
            </summary>
            {rejectedOptions.map((item, idx) => (
              <div key={idx} className="workflow-inline-card">
                <input
                  className="input"
                  value={item.option}
                  onChange={(e) =>
                    setRejectedOptions((prev) =>
                      prev.map((row, i) => (i === idx ? { ...row, option: e.target.value } : row)),
                    )
                  }
                  placeholder="被否决方案（例如 Offset 分页）"
                />
                <input
                  className="input"
                  value={item.reason}
                  onChange={(e) =>
                    setRejectedOptions((prev) =>
                      prev.map((row, i) => (i === idx ? { ...row, reason: e.target.value } : row)),
                    )
                  }
                  placeholder="否决原因（例如实时插入会漂移）"
                />
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setRejectedOptions((prev) => prev.filter((_, i) => i !== idx))}
                  aria-label="移除否决项" title="移除否决项"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
            <button type="button" className="btn btn-ghost btn-sm"
              onClick={() => setRejectedOptions((prev) => [...prev, { option: '', reason: '' }])}>
              <Plus size={12} />添加否决项
            </button>
          </details>

          <details className="draft-section">
            <summary>
              {DECISION_KIND_LABELS[decisionKind]} · {selectedFiles.length} 个文件{!isSingleHuman && ' · 会签设置'}
              {newFileInput.trim() && <span className="inferred-dot">路径待添加</span>}
            </summary>
            <div className="field">
              <label htmlFor="decKind">
                决策类型
                {inferredSet.has('decision_kind') && (
                  <span className="inferred-dot" title="提炼时推断的字段">
                    推断
                  </span>
                )}
              </label>
              <select
                id="decKind"
                className="select"
                value={decisionKind}
                onChange={(e) => setDecisionKind(e.target.value as DecisionKind)}
              >
                {Object.entries(DECISION_KIND_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="decFile">关联文件</label>
              <div style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
                <input
                  className="input"
                  id="decFile" value={newFileInput}
                  onChange={(e) => setNewFileInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && newFileInput.trim()) {
                      e.preventDefault();
                      addFile();
                    }
                  }}
                  placeholder="手动补充文件路径，例如 crates/veon-protocol/src/lib.rs"
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={addFile}
                  disabled={!newFileInput.trim()}
                >
                  添加
                </button>
              </div>
              {allFiles.length > 0 && (
                <div className="file-toggle-grid">
                  {allFiles.map((file) => {
                    const on = selectedFiles.includes(file);
                    return (
                      <button
                        key={file}
                        type="button"
                        className={`file-toggle${on ? ' selected' : ''}`}
                        onClick={() =>
                          setSelectedFiles((prev) =>
                            on ? prev.filter((f) => f !== file) : [...prev, file],
                          )
                        }
                      >
                        <FileCode2 size={12} />
                        <span>{file}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {!isSingleHuman && (
              <div className="field">
                <label>会签人 · 由 {nameForUser(driUserId)} 或代理人确认</label>
                <div className="file-toggle-grid">
                  {humans.map((h) => {
                    const selected = requiredApprovers.includes(h.owner_user_id);
                    const approved = selected && signed.includes(h.owner_user_id);
                    const rules = reasons.get(h.owner_user_id);
                    const reason = rules && [...rules].join('、');
                    return (
                      <button
                        key={h.owner_user_id}
                        type="button"
                        className={`file-toggle${selected ? ' selected' : ''}`}
                        disabled={!!rules}
                        aria-pressed={selected}
                        title={reason ? reason + '要求会签' : undefined}
                        onClick={() =>
                          setChosenReviewers((prev) =>
                            selected
                              ? prev.filter((id) => id !== h.owner_user_id)
                              : [...prev, h.owner_user_id],
                          )
                        }
                      >
                        <span>{h.display_name}</span>
                        {approved ? <span className="workflow-pill green">已会签</span>
                          : reason && <small>{reason}必签</small>}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {!isSingleHuman && canEmergencyOverride && (
              <div className="workflow-emergency-box">
                <button
                  type="button"
                  className="drawer-inline-toggle"
                  onClick={() => setEmergencyOpen((v) => !v)}
                >
                  <ShieldAlert size={13} />
                  <span>{emergencyOpen ? '收起紧急变更通道' : '紧急变更覆盖（需审计原因）'}</span>
                </button>
                {emergencyOpen && (
                  <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
                    <input
                      className="input"
                      value={emergencyReason}
                      onChange={(e) => setEmergencyReason(e.target.value)}
                      placeholder="填写紧急跳过会签的审计原因（例如 P0 线上故障止血）"
                    />
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={confirmDisabled || !emergencyReason.trim()}
                      onClick={() => void handleConfirm(true)}
                    >
                      <AlertTriangle size={13} />
                      <span>紧急确认{invited.length > 0 && `并邀请 ${invited.length} 个会话`}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </details>
          </details>
          {!isSingleHuman && !isDriOrDelegate && <p>由 {nameForUser(driUserId)} 或代理人确认</p>}
        </fieldset>

        {close.discard ? <DiscardChanges onResume={close.resume} onDiscard={close.discard}
          readOnly={!!conflict || !!recovery.pending} /> : conflict && !submitting ? (
          <DraftConflict message={conflict} hasRecord={!!latest}
            notes={changed || !decisionId ? draftNotes(fields, participants, newFileInput) : ''}
            onInspect={() => close.requestAction(() => onInspect(latest?.id))} />
        ) : recovery.pending ? (
          <div className="modal-footer draft-footer">
            <span role="alert">{error}</span>
            <button type="button" className="btn btn-secondary" disabled={submitting}
              onClick={close.requestClose}>取消</button>
            <button type="button" className="btn btn-primary" disabled={submitting}
              onClick={() => void refreshReview()}>{submitting ? '核对中…' : recovery.label}</button>
          </div>
        ) : (
          <div className="modal-footer draft-footer">
            <div className="draft-impact">
              {notice && !stale && !error && <div role="status">{notice}</div>}
              {canConfirm && !stale && !issue && unavailable < 0 && !answering && !updates.pending && (
                <div>
                  确认后发到群里，结束本轮讨论。
                  {request.agent_actions.length > 0 && '负责人会收到分工提醒。'}
                  {room.project_id && '项目成员可见标题、结论、否决理由和版本信息。'}
                </div>
              )}
              {stale ? null : issue ? (
                <span role="alert">{issue}</span>
              ) : unavailable >= 0 ? (
                <span role="alert">分工 {unavailable + 1} 的负责人不可用，{needsSave ? '可先保存草案。' : '请重新指定。'}</span>
              ) : answering && (canConfirm || canEmergencyOverride) ? (
                <span role="status">Agent 仍在回答，{needsSave ? '可先保存草案。' : '结束后可确认。'}</span>
              ) : !isSingleHuman && edited && requiredApprovers.length > 0 ? (
                <span role="status">内容已改动，保存后需重新会签。</span>
              ) : !isSingleHuman && pending.length > 0 ? (
                <span role="status" title={pending.map(nameForUser).join('、')}>
                  待 {pending.length === 1 ? nameForUser(pending[0]) : pending.length + ' 人'} 会签
                </span>
              ) : !notice && done && requiredApprovers.includes(currentUserId) && signed.includes(currentUserId) ? (
                <span role="status">你已会签。</span>
              ) : null}
            </div>
            <button type="button" className={done ? 'btn btn-primary' : 'btn btn-secondary'}
              disabled={submitting} onClick={close.requestClose}>
              {done ? '完成' : '取消'}
            </button>
            {needsSave && (
              <button
                type="button"
                className={canConfirm || canSign ? 'btn btn-secondary' : 'btn btn-primary'}
                disabled={disabled || replacePrompt}
                onClick={() => void handleSaveDraftOnly()}
              >
                保存草案
              </button>
            )}
            {canSign && (
              <button
                type="button"
                className={canConfirm ? 'btn btn-secondary' : 'btn btn-primary'}
                disabled={reviewDisabled}
                onClick={() => void handleApprove()}
              >
                <CheckCircle2 size={14} />
                <span>会签同意</span>
              </button>
            )}
            {canConfirm && (
              <button
                type="button"
                className="btn btn-decision"
                disabled={confirmDisabled}
                title="确认结论，开启新一轮讨论"
                onClick={() => void handleConfirm(false)}
              >
                <CheckCircle2 size={14} />
                <span>{submitting ? '处理中…' : invited.length ? `确认并邀请 ${invited.length} 个会话` : '确认结论'}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}
