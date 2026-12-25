import { useEffect, useState, type FormEvent } from 'react';
import { FileCode2, RefreshCw, ShieldAlert, X } from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type {
  AdapterKind,
  ContextPacket,
  DiscoveredSession,
  MountSessionArgs,
  ParticipantSummary,
  SecretFinding,
  SessionAttachMode,
} from '../types/protocol';
import { adapterLabel } from './Avatar';

interface AttachSessionModalProps {
  roomId: string;
  roomTitle: string;
  localSessions: DiscoveredSession[];
  defaultAttachMode: SessionAttachMode;
  preselectedSession?: DiscoveredSession | null;
  editingAgent?: { participant: ParticipantSummary; context?: ContextPacket } | null;
  onRefreshSessions: () => void;
  onMount: (args: MountSessionArgs) => Promise<void>;
  onUpdateContext: (
    participantId: string,
    payload: {
      summary: string;
      goal: string;
      findings: string[];
      files: string[];
      branch_name: string | null;
    },
  ) => Promise<void>;
  onClose: () => void;
}

export function AttachSessionModal({
  roomId,
  roomTitle,
  localSessions,
  defaultAttachMode,
  preselectedSession,
  editingAgent,
  onRefreshSessions,
  onMount,
  onUpdateContext,
  onClose,
}: AttachSessionModalProps) {
  const isEditing = Boolean(editingAgent);

  const [selectedKey, setSelectedKey] = useState<string>(() =>
    preselectedSession
      ? `${preselectedSession.adapter_kind}:${preselectedSession.session_id}`
      : localSessions[0]
        ? `${localSessions[0].adapter_kind}:${localSessions[0].session_id}`
        : 'manual',
  );
  const [adapterKind, setAdapterKind] = useState<AdapterKind>(
    editingAgent?.participant.adapter_kind ?? preselectedSession?.adapter_kind ?? 'antigravity',
  );
  const [displayName, setDisplayName] = useState(
    editingAgent?.participant.display_name ??
      adapterLabel(preselectedSession?.adapter_kind ?? 'antigravity'),
  );
  const [attachMode, setAttachMode] = useState<SessionAttachMode>(
    preselectedSession?.recommended_attach_mode ?? defaultAttachMode,
  );
  const [roleTag, setRoleTag] = useState(editingAgent?.participant.role_tag ?? '');
  const [sessionRef, setSessionRef] = useState(
    editingAgent?.participant.local_session_ref ?? preselectedSession?.session_id ?? '',
  );
  const [workspaceRoot, setWorkspaceRoot] = useState(
    preselectedSession?.workspace_path ?? '/Users/james/repo/Veon/Veon',
  );
  const [goal, setGoal] = useState(editingAgent?.context?.goal ?? '');
  const [summary, setSummary] = useState(editingAgent?.context?.summary ?? '');
  const [findingsText, setFindingsText] = useState(
    editingAgent?.context?.findings.join('\n') ?? '',
  );
  const [branchName, setBranchName] = useState(editingAgent?.context?.branch_name ?? '');
  const [allFiles, setAllFiles] = useState<string[]>(editingAgent?.context?.files ?? []);
  const [selectedFiles, setSelectedFiles] = useState<string[]>(editingAgent?.context?.files ?? []);
  const [customFile, setCustomFile] = useState('');
  const [redactions, setRedactions] = useState<SecretFinding[]>([]);
  const [extracting, setExtracting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDraftForSession = async (session: DiscoveredSession) => {
    setAdapterKind(session.adapter_kind);
    setDisplayName(adapterLabel(session.adapter_kind));
    setSessionRef(session.session_id);
    setAttachMode(session.recommended_attach_mode);
    if (session.workspace_path) setWorkspaceRoot(session.workspace_path);
    if (session.git_branch) setBranchName(session.git_branch);

    setExtracting(true);
    setError(null);
    try {
      const draft = await veonClient.extractL0Draft(session.adapter_kind, session.session_id);
      setGoal(draft.goal);
      setSummary(draft.summary);
      setFindingsText(draft.findings.join('\n'));
      setAllFiles(draft.files);
      setSelectedFiles(draft.files);
      if (draft.branch_name) setBranchName(draft.branch_name);
      setRedactions(draft.redactions);
    } catch {
      setGoal(session.title || '协作排查');
      setSummary(session.preview || session.title || '准备与队友的 Agent 对照上下文');
      setRedactions([]);
    } finally {
      setExtracting(false);
    }
  };

  useEffect(() => {
    if (isEditing) return;
    if (selectedKey === 'manual') return;
    const match = localSessions.find(
      (s) => `${s.adapter_kind}:${s.session_id}` === selectedKey,
    );
    if (match) {
      void loadDraftForSession(match);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, isEditing]);

  const toggleFile = (file: string) => {
    setSelectedFiles((prev) =>
      prev.includes(file) ? prev.filter((f) => f !== file) : [...prev, file],
    );
  };

  const addCustomFile = () => {
    const trimmed = customFile.trim();
    if (!trimmed) return;
    if (!allFiles.includes(trimmed)) setAllFiles((prev) => [...prev, trimmed]);
    if (!selectedFiles.includes(trimmed)) setSelectedFiles((prev) => [...prev, trimmed]);
    setCustomFile('');
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanGoal = goal.trim();
    const cleanSummary = summary.trim();
    if (!cleanGoal || !cleanSummary) {
      setError('请填写目标（Goal）和分享摘要（Summary）');
      return;
    }

    const findings = findingsText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    setSubmitting(true);
    setError(null);
    try {
      if (editingAgent) {
        await onUpdateContext(editingAgent.participant.id, {
          summary: cleanSummary,
          goal: cleanGoal,
          findings,
          files: selectedFiles,
          branch_name: branchName.trim() || null,
        });
      } else {
        await onMount({
          room_id: roomId,
          display_name: displayName.trim() || adapterLabel(adapterKind),
          adapter_kind: adapterKind,
          capability_mode: 'active',
          attach_mode: attachMode,
          local_session_ref: sessionRef.trim() || null,
          workspace_root: workspaceRoot.trim(),
          role_tag: roleTag.trim() || null,
          summary: cleanSummary,
          goal: cleanGoal,
          findings,
          contracts: [],
          assumptions: [],
          files: selectedFiles,
          branch_name: branchName.trim() || null,
        });
      }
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
        className="modal-card wide"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-head">
          <h3>
            {isEditing
              ? `更新 ${editingAgent?.participant.display_name} 的 L0 摘要`
              : `挂载本地会话到「${roomTitle}」`}
          </h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          {!isEditing && (
            <>
              <div className="field">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <label htmlFor="sessionSelect">1. 选择本机发现的 AI 会话</label>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={onRefreshSessions}
                  >
                    <RefreshCw size={12} />
                    <span>刷新列表</span>
                  </button>
                </div>
                <select
                  id="sessionSelect"
                  className="select"
                  value={selectedKey}
                  onChange={(e) => setSelectedKey(e.target.value)}
                >
                  {localSessions.map((s) => (
                    <option
                      key={`${s.adapter_kind}:${s.session_id}`}
                      value={`${s.adapter_kind}:${s.session_id}`}
                    >
                      [{adapterLabel(s.adapter_kind)} · {s.surface.toUpperCase()}] {s.title || s.session_id}
                    </option>
                  ))}
                  <option value="manual">手动填写会话信息（无本地扫描或自定义）</option>
                </select>
              </div>

              <div className="field-row">
                <div className="field">
                  <label htmlFor="agentName">群内显示名称（用于 @提及）</label>
                  <input
                    id="agentName"
                    className="input"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="如 Codex / Antigravity"
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="attachMode">附着模式</label>
                  <select
                    id="attachMode"
                    className="select"
                    value={attachMode}
                    onChange={(e) => setAttachMode(e.target.value as SessionAttachMode)}
                  >
                    <option value="fork_new_session">Fork 新会话（推荐，不污染原对话）</option>
                    <option value="continue_in_place">原地继续（追加到原会话）</option>
                  </select>
                </div>
              </div>

              <div className="field-row">
                <div className="field">
                  <label htmlFor="workspaceRoot">本地工作区根目录（严格只读沙箱边界）</label>
                  <input
                    id="workspaceRoot"
                    className="input"
                    value={workspaceRoot}
                    onChange={(e) => setWorkspaceRoot(e.target.value)}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="roleTag">角色标签（可选）</label>
                  <input
                    id="roleTag"
                    className="input"
                    value={roleTag}
                    onChange={(e) => setRoleTag(e.target.value)}
                    placeholder="如 backend / frontend / infra"
                  />
                </div>
              </div>

              {selectedKey === 'manual' && (
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="adapterKind">Adapter 类型</label>
                    <select
                      id="adapterKind"
                      className="select"
                      value={adapterKind}
                      onChange={(e) => setAdapterKind(e.target.value as AdapterKind)}
                    >
                      <option value="antigravity">Antigravity</option>
                      <option value="codex">Codex</option>
                      <option value="claude_code">Claude Code</option>
                      <option value="cursor">Cursor</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="sessionRef">本地 Session ID（可选）</label>
                    <input
                      id="sessionRef"
                      className="input"
                      value={sessionRef}
                      onChange={(e) => setSessionRef(e.target.value)}
                      placeholder="conversation / thread id"
                    />
                  </div>
                </div>
              )}
            </>
          )}

          <div
            style={{
              borderTop: isEditing ? 'none' : '1px solid var(--border-subtle)',
              paddingTop: isEditing ? 0 : 14,
              marginTop: isEditing ? 0 : 4,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 650, marginBottom: 10 }}>
              {isEditing ? '审阅并更新 L0 摘要' : '2. 3 秒 L0 摘要审阅（仅上传经你确认的摘要，完整私聊留在本地）'}
              {extracting && (
                <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--accent-primary)' }}>
                  正在自动提取并脱敏...
                </span>
              )}
            </div>

            {redactions.length > 0 && (
              <div className="redaction-alert">
                <ShieldAlert size={16} style={{ flex: 'none', marginTop: 1 }} />
                <div>
                  <strong>已自动脱敏 {redactions.length} 处敏感信息：</strong>
                  {redactions.map((r) => r.description).join('、')}。请确认下方文本无密钥残留后再分享。
                </div>
              </div>
            )}

            <div className="field">
              <label htmlFor="l0Goal">当前目标（Goal）</label>
              <input
                id="l0Goal"
                className="input"
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                placeholder="例如：对齐首页游标分页 API 契约"
                required
              />
            </div>

            <div className="field">
              <label htmlFor="l0Summary">2-4 行分享摘要（将展示为群内 L0 卡片）</label>
              <textarea
                id="l0Summary"
                className="textarea"
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                placeholder="简要说明你和 AI 已经查到什么、需要跟队友对齐什么..."
                required
              />
            </div>

            <div className="field-row">
              <div className="field">
                <label htmlFor="l0Findings">关键发现（每行一条，可选）</label>
                <textarea
                  id="l0Findings"
                  className="textarea"
                  style={{ minHeight: 68 }}
                  value={findingsText}
                  onChange={(e) => setFindingsText(e.target.value)}
                  placeholder="- 服务端首屏保留 total&#10;- 后续翻页需传 next_cursor"
                />
              </div>
              <div className="field">
                <label htmlFor="l0Branch">Git 分支（可选）</label>
                <input
                  id="l0Branch"
                  className="input"
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  placeholder="main"
                />
                <label style={{ marginTop: 8 }}>添加引用文件（仅路径，不传内容）</label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="input"
                    value={customFile}
                    onChange={(e) => setCustomFile(e.target.value)}
                    placeholder="src/api/feed.rs"
                  />
                  <button type="button" className="btn btn-secondary btn-sm" onClick={addCustomFile}>
                    添加
                  </button>
                </div>
              </div>
            </div>

            {allFiles.length > 0 && (
              <div className="field">
                <label>点击勾选要分享的引用文件路径</label>
                <div className="file-toggle-grid">
                  {allFiles.map((file) => {
                    const selected = selectedFiles.includes(file);
                    return (
                      <button
                        key={file}
                        type="button"
                        className={`file-toggle${selected ? ' selected' : ''}`}
                        onClick={() => toggleFile(file)}
                      >
                        <FileCode2 size={12} />
                        <span>{file}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {error && <div className="connect-error">{error}</div>}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting || extracting}>
            {submitting ? '提交中...' : isEditing ? '发布新版本 L0' : '确认摘要并接入群聊'}
          </button>
        </div>
      </form>
    </div>
  );
}
