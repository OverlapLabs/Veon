import { useEffect, useMemo, useRef, useState } from 'react';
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
import { draftReview } from '../utils/draftReview';
import { discussionForDraft } from '../utils/round';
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
  supersedesDecisionId?: string;
}

interface DecisionDraftModalProps {
  snapshot: RoomSnapshotPayload;
  currentUserId: string;
  decisionAgent: DecisionAgent;
  seed: DecisionDraftModalSeed;
  onDecisionSaved: (decision: DecisionRecord) => void;
  onToast: (kind: 'error' | 'success' | 'info', message: string) => void;
  onClose: () => void;
}

const DECISION_KIND_LABELS: Record<DecisionKind, string> = {
  implementation: '实现方案 (Implementation)',
  api_contract: '接口契约 (API Contract)',
  architecture_migration: '架构 / 迁移 (Architecture)',
};

const FIELD_LABELS: Record<string, string> = {
  title: '标题', content: '核心结论', decision_kind: '决策类型',
  rejected_options: '否决方案', agent_actions: '行动项', referenced_files: '关联文件',
};

export function DecisionDraftModal({
  snapshot,
  currentUserId,
  decisionAgent,
  seed,
  onDecisionSaved,
  onToast,
  onClose,
}: DecisionDraftModalProps) {
  const { room, participants, contexts } = snapshot;
  const humans = useMemo(() => participants.filter((p) => p.kind === 'human'), [participants]);
  const { agents: activeAgents, target, localId, reason } = decisionAgent;
  const discussion = useMemo(
    () => discussionForDraft(snapshot, seed.anchors),
    [snapshot.messages, snapshot.checkpoints, seed.anchors],
  );
  const canSynthesize = discussion.messages.length > 0;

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

  const [savedDraft, setSavedDraft] = useState(seed.existingDecision);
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
  const [requiredApprovers, setRequiredApprovers] = useState<string[]>(
    seed.existingDecision?.required_approver_user_ids ??
      room.governance_policy.required_reviewer_user_ids ??
      [],
  );
  const [aiProvenance, setAiProvenance] = useState<AiProvenance | null>(
    seed.existingDecision?.ai_provenance ?? null,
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

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const isSingleHuman = humans.length <= 1;
  const driUserId = room.dri_user_id ?? room.created_by;
  const isDriOrDelegate =
    currentUserId === driUserId || currentUserId === room.governance_policy.delegate_user_id;
  const canEmergencyOverride =
    currentUserId === driUserId || room.governance_policy.emergency_override_user_ids.includes(currentUserId);
  const request: UpsertDecisionDraftRequest = {
    decision_id: decisionId,
    title: title.trim() || content.trim().split('\n')[0].slice(0, 64),
    content: content.trim(),
    decision_kind: decisionKind,
    source_message_ids: sourceMessageIds,
    referenced_files: selectedFiles,
    rejected_options: rejectedOptions.filter((o) => o.option.trim() || o.reason.trim()),
    agent_actions: agentActions.filter((a) => a.title.trim() || a.expected_output.trim()),
    required_approver_user_ids: requiredApprovers,
    ai_provenance: aiProvenance ?? undefined,
    supersedes_decision_id:
      seed.supersedesDecisionId ?? seed.existingDecision?.supersedes_decision_id ?? undefined,
  };
  const liveDraft = snapshot.decisions.find((decision) => decision.id === decisionId);
  const { signed, edited, stale, pending, canSign } = draftReview(savedDraft, liveDraft, request, currentUserId);
  const canConfirm = isSingleHuman || (isDriOrDelegate && pending.length === 0);
  const disabled = submitting || synthesizing || stale || !content.trim();
  const inferredSet = useMemo(
    () => new Set(aiProvenance?.inferred_fields ?? []),
    [aiProvenance],
  );

  const matchedCodeowners = useMemo(() => {
    const matched = new Set<string>();
    for (const rule of room.governance_policy.codeowner_rules) {
      if (selectedFiles.some((f) => f.startsWith(rule.path_prefix))) {
        for (const uid of rule.required_reviewer_user_ids) {
          matched.add(uid);
        }
      }
    }
    return Array.from(matched);
  }, [room.governance_policy.codeowner_rules, selectedFiles]);

  const handleSynthesize = async () => {
    if (!canSynthesize) return;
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
      setTitle(synth.title);
      setContent(synth.content);
      setDecisionKind(synth.decision_kind);
      setSourceMessageIds(synth.source_message_ids);
      setAllFiles(Array.from(new Set([...allFiles, ...synth.referenced_files])));
      setSelectedFiles(synth.referenced_files);
      setRejectedOptions(synth.rejected_options);
      setAgentActions(synth.agent_actions);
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
    if (!seed.autoSynthesize || autoStarted.current) return;
    autoStarted.current = true;
    void handleSynthesize();
  }, [seed]);

  const addFile = () => {
    const trimmed = newFileInput.trim();
    if (!trimmed) return;
    if (!allFiles.includes(trimmed)) setAllFiles((prev) => [...prev, trimmed]);
    if (!selectedFiles.includes(trimmed)) setSelectedFiles((prev) => [...prev, trimmed]);
    setNewFileInput('');
  };

  const saveDraft = async (): Promise<DecisionRecord> => {
    if (!content.trim()) {
      throw new Error('决策核心结论不能为空');
    }
    const saved = await veonClient.upsertDecisionDraft(room.id, request);
    setSavedDraft(saved);
    setRequiredApprovers(saved.required_approver_user_ids);
    onDecisionSaved(saved);
    return saved;
  };

  const handleSaveDraftOnly = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await saveDraft();
      onToast('success', '已保存结构化决策草案');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprove = async () => {
    if (!decisionId || !canSign) return;
    setSubmitting(true);
    setError(null);
    try {
      const updated = await veonClient.approveDecisionDraft(room.id, decisionId);
      setSavedDraft(updated);
      onDecisionSaved(updated);
      onToast('success', '已完成会签同意');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirm = async (override = false) => {
    if (override && !emergencyReason.trim()) {
      setError('紧急变更覆盖必须填写审计原因');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const draft = await saveDraft();
      if (!override && !isSingleHuman && draft.required_approver_user_ids.some(
        (id) => id !== currentUserId && !draft.approved_by_user_ids.includes(id),
      )) {
        onToast('info', '草案已保存，等待其他成员会签');
        onClose();
        return;
      }
      const confirmed = await veonClient.confirmDecision(room.id, draft.id, {
        emergency_override: override,
        emergency_reason: override ? emergencyReason.trim() : undefined,
      });
      onDecisionSaved(confirmed);
      onToast(
        'success',
        override ? '已通过紧急变更覆盖确认决策并下发交接' : '已拍板确认决策并创建检查点封口',
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const nameForUser = (uid: string) =>
    humans.find((h) => h.owner_user_id === uid)?.display_name ?? uid.slice(0, 8);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card modal-card-wide"
        role="dialog"
        aria-modal="true"
        aria-label="结构化决策草案审阅"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <h3>{decisionId ? '编辑 / 拍板决策草案' : '起草结构化决策'}</h3>
            {isSingleHuman && <span className="workflow-pill green">单人快捷拍板</span>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              title={reason ? `${reason}，使用本地规则` : `使用 ${target} 只读提炼，可在群信息的成员页更换`}
              disabled={synthesizing || submitting || stale || !canSynthesize}
              onClick={() => void handleSynthesize()}
            >
              <Sparkles size={13} />
              {canSynthesize && !synthesizing && <span className="draft-target">{target}</span>}
              <span>{synthesizing ? '提炼中…' : seed.anchors ? '提炼所选消息' : '提炼本轮'}</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label="关闭"
              title="关闭 (Esc)"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {error && <div className="connect-error" role="alert">{error}</div>}
        <fieldset className="modal-body modal-body-scroll draft-fields" disabled={synthesizing || submitting || stale}>
          {synthesizing && <p role="status">{progressText}</p>}
          {!canSynthesize && !decisionId && (
            <p className="draft-empty">本轮暂无讨论，可直接填写决策。</p>
          )}
          {!synthesizing && aiProvenance && (
            <div className="ai-provenance-box">
              <div className="ai-provenance-head">
                <span className="ai-provenance-badge">
                  <Sparkles size={12} />
                  来源：{decisionSource(aiProvenance, participants)}
                </span>
                {aiProvenance.synthesizer !== 'local_runner' && (
                  <span className="workflow-pill neutral">
                    置信度 {Math.round(aiProvenance.confidence * 100)}%
                  </span>
                )}
                <span className="workflow-pill neutral">
                  引用 {aiProvenance.source_message_ids.length} 条消息
                </span>
              </div>
              {fallbackNote && <p className="ai-provenance-summary" role="status">{fallbackNote}，已使用本地规则。</p>}
              {aiProvenance.diff_summary && (
                <p className="ai-provenance-summary">{aiProvenance.diff_summary}</p>
              )}
              {aiProvenance.inferred_fields.length > 0 && (
                <div className="ai-inferred-row">
                  <span>请核对推断字段</span>
                  {aiProvenance.inferred_fields.map((field) => (
                    <span key={field} className="workflow-pill amber">
                      {FIELD_LABELS[field] ?? field}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="field-row">
            <div className="field" style={{ flex: 2 }}>
              <label htmlFor="decTitle">决策标题</label>
              <input
                id="decTitle"
                className="input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：Feed API 采用游标分页契约"
              />
            </div>
            <div className="field" style={{ flex: 1 }}>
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
          </div>

          <div className="field">
            <label htmlFor="decContent">1. 团队公共契约与核心结论</label>
            <textarea
              id="decContent"
              className="textarea"
              style={{ minHeight: 96 }}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="明确最终采用的方案、API / 数据模型契约和核心约束…"
            />
          </div>

          <div className="field">
            <div className="workflow-section-head">
              <label>
                2. 明确否决方案（防止后续 Agent 走回头路）
                {inferredSet.has('rejected_options') && (
                  <span className="inferred-dot">推断</span>
                )}
              </label>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  setRejectedOptions((prev) => [...prev, { option: '', reason: '' }])
                }
              >
                <Plus size={12} />
                <span>添加否决项</span>
              </button>
            </div>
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
                  aria-label="移除否决项"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>

          <div className="field">
            <div className="workflow-section-head">
              <label>
                3. 分 Agent 定向行动与改动边界
                {inferredSet.has('agent_actions') && <span className="inferred-dot">推断</span>}
              </label>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  setAgentActions((prev) => [
                    ...prev,
                    {
                      participant_id: activeAgents[0]?.id ?? null,
                      owner_user_id: activeAgents[0]?.owner_user_id ?? null,
                      title: '',
                      target_modules: [],
                      expected_output: '',
                      boundary: '仅修改本 Agent 负责模块',
                    },
                  ])
                }
              >
                <Plus size={12} />
                <span>添加行动项</span>
              </button>
            </div>
            {agentActions.map((act, idx) => (
              <div key={idx} className="workflow-action-card">
                <div className="field-row">
                  <select
                    className="select"
                    value={act.participant_id ?? ''}
                    onChange={(e) => {
                      const pid = e.target.value || null;
                      const matched = activeAgents.find((a) => a.id === pid);
                      setAgentActions((prev) =>
                        prev.map((row, i) =>
                          i === idx
                            ? {
                                ...row,
                                participant_id: pid,
                                owner_user_id: matched?.owner_user_id ?? null,
                              }
                            : row,
                        ),
                      );
                    }}
                  >
                    <option value="">全体 Agent</option>
                    {activeAgents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.display_name}
                      </option>
                    ))}
                  </select>
                  <input
                    className="input"
                    value={act.title}
                    onChange={(e) =>
                      setAgentActions((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, title: e.target.value } : row)),
                      )
                    }
                    placeholder="行动项标题"
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => setAgentActions((prev) => prev.filter((_, i) => i !== idx))}
                    aria-label="移除行动项"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
                <div className="field-row" style={{ marginTop: 6 }}>
                  <input
                    className="input"
                    value={act.target_modules.join(', ')}
                    onChange={(e) =>
                      setAgentActions((prev) =>
                        prev.map((row, i) =>
                          i === idx
                            ? {
                                ...row,
                                target_modules: e.target.value
                                  .split(',')
                                  .map((s) => s.trim())
                                  .filter(Boolean),
                              }
                            : row,
                        ),
                      )
                    }
                    placeholder="目标模块（逗号分隔，如 crates/veon-server）"
                  />
                  <input
                    className="input"
                    value={act.expected_output}
                    onChange={(e) =>
                      setAgentActions((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, expected_output: e.target.value } : row,
                        ),
                      )
                    }
                    placeholder="预期产出"
                  />
                </div>
                <input
                  className="input"
                  style={{ marginTop: 6 }}
                  value={act.boundary ?? ''}
                  onChange={(e) =>
                    setAgentActions((prev) =>
                      prev.map((row, i) =>
                        i === idx ? { ...row, boundary: e.target.value || null } : row,
                      ),
                    )
                  }
                  placeholder="防越界约束（例如：勿修改前端状态层）"
                />
              </div>
            ))}
          </div>

          <div className="field">
            <label>4. 关联文件（可勾选剔除无关文件，影响 Codeowners 匹配）</label>
            <div style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
              <input
                className="input"
                value={newFileInput}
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
              <label>
                5. 会签审批人（DRI：{nameForUser(driUserId)}
                {matchedCodeowners.length > 0
                  ? ` · Codeowners 自动命中 ${matchedCodeowners.map(nameForUser).join('、')}`
                  : ''}
                ）
              </label>
              <div className="file-toggle-grid">
                {humans.map((h) => {
                  const selected = requiredApprovers.includes(h.owner_user_id);
                  const approved = signed.includes(h.owner_user_id);
                  return (
                    <button
                      key={h.owner_user_id}
                      type="button"
                      className={`file-toggle${selected ? ' selected' : ''}`}
                      onClick={() =>
                        setRequiredApprovers((prev) =>
                          selected
                            ? prev.filter((id) => id !== h.owner_user_id)
                            : [...prev, h.owner_user_id],
                        )
                      }
                    >
                      <span>{h.display_name}</span>
                      {approved && <span className="workflow-pill green">已会签</span>}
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
                    disabled={submitting || !emergencyReason.trim()}
                    onClick={() => void handleConfirm(true)}
                  >
                    <AlertTriangle size={13} />
                    <span>紧急拍板</span>
                  </button>
                </div>
              )}
            </div>
          )}

        </fieldset>

        <div className="modal-footer draft-footer">
          {stale ? (
            <span role="alert">草案已更新，请关闭后重新审阅。</span>
          ) : !isSingleHuman && edited && requiredApprovers.length > 0 ? (
            <span role="status">内容已改动，保存后需重新会签。</span>
          ) : !isSingleHuman && pending.length > 0 ? (
            <span role="status" title={pending.map(nameForUser).join('、')}>待 {pending.length} 人会签</span>
          ) : null}
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className={canConfirm || canSign ? 'btn btn-secondary' : 'btn btn-primary'}
            disabled={disabled}
            onClick={() => void handleSaveDraftOnly()}
          >
            保存草案
          </button>
          {canSign && (
            <button
              type="button"
              className={canConfirm ? 'btn btn-secondary' : 'btn btn-primary'}
              disabled={disabled}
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
              disabled={disabled}
              title="确认决策并封口当前讨论轮次"
              onClick={() => void handleConfirm(false)}
            >
              <CheckCircle2 size={14} />
              <span>{submitting ? '处理中…' : '确认拍板并下发'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
