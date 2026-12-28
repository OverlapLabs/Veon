import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  FileCode2,
  GitCommitHorizontal,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type { ContextPacket, ParticipantSummary } from '../types/protocol';
import { computeContextDiff } from '../utils/contextDiff';
import { splitNonEmptyLines } from '../utils/l0Draft';

export interface EditContextPayload {
  summary: string;
  goal: string;
  findings: string[];
  contracts: string[];
  rejected_options: string[];
  open_questions: string[];
  assumptions: string[];
  files: string[];
  branch_name: string | null;
  repo_identifier: string | null;
  head_commit: string | null;
  dirty_files: string[];
  source_session_updated_at: string | null;
  test_status: string | null;
  build_status: string | null;
}

interface EditContextModalProps {
  roomId: string;
  agent: ParticipantSummary;
  existingContext?: ContextPacket;
  onSave: (payload: EditContextPayload) => Promise<void>;
  onClose: () => void;
}

export function EditContextModal({
  roomId,
  agent,
  existingContext,
  onSave,
  onClose,
}: EditContextModalProps) {
  const [goal, setGoal] = useState(existingContext?.goal ?? '');
  const [summary, setSummary] = useState(existingContext?.summary ?? '');
  const [findingsText, setFindingsText] = useState(existingContext?.findings.join('\n') ?? '');
  const [contractsText, setContractsText] = useState(existingContext?.contracts.join('\n') ?? '');
  const [rejectedOptionsText, setRejectedOptionsText] = useState(
    (existingContext?.rejected_options ?? []).join('\n'),
  );
  const [openQuestionsText, setOpenQuestionsText] = useState(
    (existingContext?.open_questions ?? []).join('\n'),
  );
  const [assumptionsText, setAssumptionsText] = useState(
    existingContext?.assumptions.join('\n') ?? '',
  );
  const [sourceSessionUpdatedAt, setSourceSessionUpdatedAt] = useState<string | null>(
    existingContext?.source_session_updated_at ?? null,
  );
  const [branchName, setBranchName] = useState(existingContext?.branch_name ?? '');
  const [repoIdentifier, setRepoIdentifier] = useState(existingContext?.repo_identifier ?? '');
  const [headCommit, setHeadCommit] = useState(existingContext?.head_commit ?? '');
  const [dirtyFiles, setDirtyFiles] = useState<string[]>(existingContext?.dirty_files ?? []);
  const [testStatus, setTestStatus] = useState(existingContext?.test_status ?? '');
  const [buildStatus, setBuildStatus] = useState(existingContext?.build_status ?? '');
  const [allFiles, setAllFiles] = useState<string[]>(existingContext?.files ?? []);
  const [selectedFiles, setSelectedFiles] = useState<string[]>(existingContext?.files ?? []);
  const [customFile, setCustomFile] = useState('');
  const [capturingGit, setCapturingGit] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [redactionCount, setRedactionCount] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionRef = existingContext?.local_session_ref || agent.local_session_ref || null;
  const canResummarize = Boolean(isTauriRuntime() && agent.adapter_kind && sessionRef);

  const contextDiff = useMemo(
    () =>
      computeContextDiff(existingContext, {
        goal,
        summary,
        findings: splitNonEmptyLines(findingsText),
        contracts: splitNonEmptyLines(contractsText),
        rejected_options: splitNonEmptyLines(rejectedOptionsText),
        open_questions: splitNonEmptyLines(openQuestionsText),
        assumptions: splitNonEmptyLines(assumptionsText),
        files: selectedFiles,
        branch_name: branchName.trim() || null,
        head_commit: headCommit.trim() || null,
        test_status: testStatus.trim() || null,
        build_status: buildStatus.trim() || null,
      }),
    [
      assumptionsText,
      branchName,
      buildStatus,
      contractsText,
      existingContext,
      findingsText,
      goal,
      headCommit,
      openQuestionsText,
      rejectedOptionsText,
      selectedFiles,
      summary,
      testStatus,
    ],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleCaptureGit = async () => {
    setCapturingGit(true);
    setError(null);
    try {
      const git = await veonClient.captureParticipantGitState(roomId, agent.id);
      if (!git) {
        setError('当前设备未绑定该 Agent 的本地工作区，无法捕获 Git 状态');
        return;
      }
      if (git.branch_name) setBranchName(git.branch_name);
      if (git.repo_identifier) setRepoIdentifier(git.repo_identifier);
      if (git.head_commit) setHeadCommit(git.head_commit);
      setDirtyFiles(git.dirty_files);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCapturingGit(false);
    }
  };

  const handleResummarize = async () => {
    if (!agent.adapter_kind || !sessionRef) return;
    setSummarizing(true);
    setError(null);
    try {
      const draft = await veonClient.extractL0Draft(agent.adapter_kind, sessionRef, {
        mode: 'agent_summary',
        forceRefresh: true,
      });
      if (draft.goal.trim()) setGoal(draft.goal);
      if (draft.summary.trim()) setSummary(draft.summary);
      setFindingsText((draft.findings ?? []).join('\n'));
      setContractsText((draft.contracts ?? []).join('\n'));
      setRejectedOptionsText((draft.rejected_options ?? []).join('\n'));
      setOpenQuestionsText((draft.open_questions ?? []).join('\n'));
      setAssumptionsText((draft.assumptions ?? []).join('\n'));
      if (draft.branch_name) setBranchName(draft.branch_name);
      if (draft.repo_identifier) setRepoIdentifier(draft.repo_identifier);
      if (draft.head_commit) setHeadCommit(draft.head_commit);
      if (draft.dirty_files) setDirtyFiles(draft.dirty_files);
      if (draft.source_session_updated_at) {
        setSourceSessionUpdatedAt(draft.source_session_updated_at);
      }
      const mergedFiles = Array.from(new Set([...allFiles, ...(draft.files ?? [])]));
      setAllFiles(mergedFiles);
      setSelectedFiles(draft.files ?? []);
      setRedactionCount(draft.redactions?.length ?? 0);
    } catch (err) {
      setError(`重新总结原会话失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSummarizing(false);
    }
  };

  const addFile = () => {
    const trimmed = customFile.trim();
    if (!trimmed) return;
    if (!allFiles.includes(trimmed)) setAllFiles((prev) => [...prev, trimmed]);
    if (!selectedFiles.includes(trimmed)) setSelectedFiles((prev) => [...prev, trimmed]);
    setCustomFile('');
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!goal.trim() || !summary.trim()) {
      setError('目标与分享摘要不能为空');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSave({
        goal: goal.trim(),
        summary: summary.trim(),
        findings: splitNonEmptyLines(findingsText),
        contracts: splitNonEmptyLines(contractsText),
        rejected_options: splitNonEmptyLines(rejectedOptionsText),
        open_questions: splitNonEmptyLines(openQuestionsText),
        assumptions: splitNonEmptyLines(assumptionsText),
        files: selectedFiles,
        branch_name: branchName.trim() || null,
        repo_identifier: repoIdentifier.trim() || null,
        head_commit: headCommit.trim() || null,
        dirty_files: dirtyFiles,
        source_session_updated_at: sourceSessionUpdatedAt,
        test_status: testStatus.trim() || null,
        build_status: buildStatus.trim() || null,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card modal-card-wide"
        role="dialog"
        aria-modal="true"
        aria-label={`更新 ${agent.display_name} 的共享摘要`}
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-head">
          <h3>更新 {agent.display_name} 的共享摘要（L0）</h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {canResummarize && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={summarizing || capturingGit}
                onClick={() => void handleResummarize()}
                title="通过原会话临时只读分叉重新生成最新 L0 摘要，审核变更后再发布"
              >
                <Sparkles size={12} />
                <span>{summarizing ? '正在总结原会话…' : '重新总结原会话'}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={capturingGit || summarizing}
              onClick={() => void handleCaptureGit()}
              title="从本地 Git 仓库零 Token 捕获最新分支、HEAD 与脏文件"
            >
              <RefreshCw size={12} />
              <span>{capturingGit ? '捕获中…' : '刷新本地 Git 状态'}</span>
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

        <div className="modal-body modal-body-scroll">
          <div className="field">
            <label htmlFor="editGoal">当前目标</label>
            <input
              id="editGoal"
              className="input"
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="editSummary">分享摘要</label>
            <textarea
              id="editSummary"
              className="textarea"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              required
            />
          </div>

          <div className="field-row">
            <div className="field">
              <label htmlFor="editFindings">关键发现（每行一条）</label>
              <textarea
                id="editFindings"
                className="textarea"
                style={{ minHeight: 64 }}
                value={findingsText}
                onChange={(e) => setFindingsText(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="editContracts">接口契约 / 约束（每行一条）</label>
              <textarea
                id="editContracts"
                className="textarea"
                style={{ minHeight: 64 }}
                value={contractsText}
                onChange={(e) => setContractsText(e.target.value)}
              />
            </div>
          </div>

          <div className="field-row">
            <div className="field">
              <label htmlFor="editRejected">已排除方案及原因（每行一条）</label>
              <textarea
                id="editRejected"
                className="textarea"
                style={{ minHeight: 54 }}
                value={rejectedOptionsText}
                onChange={(e) => setRejectedOptionsText(e.target.value)}
                placeholder="如：Offset 分页 — 新增记录时会出现重复行"
              />
            </div>
            <div className="field">
              <label htmlFor="editOpenQuestions">待群内讨论 / 阻塞问题（每行一条）</label>
              <textarea
                id="editOpenQuestions"
                className="textarea"
                style={{ minHeight: 54 }}
                value={openQuestionsText}
                onChange={(e) => setOpenQuestionsText(e.target.value)}
                placeholder="如：末页 next_cursor 返回 null 还是空字符串？"
              />
            </div>
          </div>

          <div className="field-row">
            <div className="field">
              <label htmlFor="editAssumptions">前提假设（每行一条）</label>
              <textarea
                id="editAssumptions"
                className="textarea"
                style={{ minHeight: 54 }}
                value={assumptionsText}
                onChange={(e) => setAssumptionsText(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="editBranch">Git 分支 / 仓库标识 / HEAD</label>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  id="editBranch"
                  className="input"
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  placeholder="main"
                />
                <input
                  className="input"
                  value={headCommit}
                  onChange={(e) => setHeadCommit(e.target.value)}
                  placeholder="HEAD SHA"
                  style={{ width: 112, flex: 'none' }}
                />
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                <input
                  className="input"
                  value={testStatus}
                  onChange={(e) => setTestStatus(e.target.value)}
                  placeholder="测试状态（如 pass）"
                />
                <input
                  className="input"
                  value={buildStatus}
                  onChange={(e) => setBuildStatus(e.target.value)}
                  placeholder="构建状态（如 green）"
                />
              </div>
              {(repoIdentifier || dirtyFiles.length > 0) && (
                <div className="governance-summary-pills" style={{ marginTop: 6 }}>
                  {repoIdentifier && (
                    <span className="workflow-pill neutral">
                      <GitCommitHorizontal size={11} />
                      {repoIdentifier}
                    </span>
                  )}
                  {dirtyFiles.length > 0 && (
                    <span className="workflow-pill amber">
                      已捕获 {dirtyFiles.length} 个未提交文件
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="field">
            <label htmlFor="editCustomFile">引用文件</label>
            <div style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
              <input
                id="editCustomFile"
                className="input"
                value={customFile}
                onChange={(e) => setCustomFile(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && customFile.trim()) {
                    e.preventDefault();
                    addFile();
                  }
                }}
                placeholder="src/api/feed.rs"
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={addFile}
                disabled={!customFile.trim()}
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

          {redactionCount > 0 && (
            <div className="l0-mini-alert" style={{ marginBottom: 10 }}>
              <ShieldAlert size={12} />
              <span>重新总结时已自动脱敏 {redactionCount} 处敏感信息，请审核变更后发布</span>
            </div>
          )}

          {existingContext && contextDiff.hasChanges && (
            <div className="l0-diff-box">
              <div className="l0-diff-title">
                变更对比预览（v{existingContext.version} → v{existingContext.version + 1}）
              </div>
              {contextDiff.scalarChanges.map((change) => (
                <div key={change.field} className="l0-diff-row">
                  <strong>{change.label}：</strong>
                  {change.before && <span className="l0-diff-del">{change.before}</span>}
                  {change.before && <span className="l0-diff-arrow">→</span>}
                  <span className="l0-diff-add">{change.after || '（清空）'}</span>
                </div>
              ))}
              {contextDiff.listChanges.map((change) => (
                <div key={change.field} className="l0-diff-row">
                  <strong>{change.label}：</strong>
                  <div className="l0-diff-pills">
                    {change.added.map((item) => (
                      <span key={`+${item}`} className="l0-diff-add">
                        + {item}
                      </span>
                    ))}
                    {change.removed.map((item) => (
                      <span key={`-${item}`} className="l0-diff-del">
                        - {item}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {error && <div className="connect-error">{error}</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? '发布中...' : '发布新版本 L0'}
          </button>
        </div>
      </form>
    </div>
  );
}
