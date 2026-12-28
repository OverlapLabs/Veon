import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  GitBranch,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type {
  AdapterCliStatus,
  AdapterKind,
  ContextPacketDraft,
  DiscoveredSession,
  MountSessionArgs,
  ParticipantSummary,
  SessionAttachMode,
} from '../types/protocol';
import {
  extractProjectName,
  formatRelativeTime,
  groupSessionsByAgentAndProject,
  safeSessionGoalFallback,
  sessionDisplayTitle,
  sessionKey,
  shortenWorkspacePath,
  suggestAgentMentionName,
} from '../utils/sessionTree';
import { AdapterCliConfigBox } from './AdapterCliConfigBox';
import { Avatar, adapterLabel } from './Avatar';

interface SelectedInviteItem {
  key: string;
  session: DiscoveredSession;
  displayName: string;
  attachMode: SessionAttachMode;
  workspaceRoot: string;
  roleTag: string;
  goal: string;
  summary: string;
  findingsText: string;
  contracts: string[];
  rejectedOptions: string[];
  openQuestions: string[];
  assumptions: string[];
  branchName: string;
  repoIdentifier: string | null;
  headCommit: string | null;
  dirtyFiles: string[];
  sourceSessionUpdatedAt: string | null;
  allFiles: string[];
  selectedFiles: string[];
  redactions: ContextPacketDraft['redactions'];
  extractStatus: 'loading' | 'ready' | 'error';
  extractError: string | null;
  expanded: boolean;
}

interface InviteAgentModalProps {
  roomId: string;
  roomTitle: string;
  participants: ParticipantSummary[];
  localSessions: DiscoveredSession[];
  mountedSessionKeys: ReadonlySet<string>;
  cliStatuses: AdapterCliStatus[];
  discovering: boolean;
  defaultAttachMode: SessionAttachMode;
  initialSession?: DiscoveredSession | null;
  initialQuery?: string;
  onRefreshSessions: () => void;
  onConfigureCliPath: (
    adapterKind: AdapterKind,
    binaryPath: string | null,
  ) => Promise<AdapterCliStatus>;
  onMountBatch: (items: MountSessionArgs[]) => Promise<ParticipantSummary[]>;
  onClose: () => void;
  onMounted?: (mounted: ParticipantSummary[]) => void;
}

export function InviteAgentModal({
  roomId,
  roomTitle,
  participants,
  localSessions,
  mountedSessionKeys,
  cliStatuses,
  discovering,
  defaultAttachMode,
  initialSession,
  initialQuery,
  onRefreshSessions,
  onConfigureCliPath,
  onMountBatch,
  onClose,
  onMounted,
}: InviteAgentModalProps) {
  const [query, setQuery] = useState(initialQuery ?? '');
  const [activeAdapter, setActiveAdapter] = useState<AdapterKind | 'all'>('all');
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [collapsedMatches, setCollapsedMatches] = useState<Record<string, boolean>>({});
  const searchInput = useRef<HTMLInputElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<SelectedInviteItem[]>([]);
  const [manualMode, setManualMode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Manual fallback fields (useful in browser preview or custom adapters)
  const [manualAdapter, setManualAdapter] = useState<AdapterKind>('codex');
  const [manualName, setManualName] = useState('Codex·主会话');
  const [manualWorkspace, setManualWorkspace] = useState('/Users/james/repo/Veon/Veon');
  const [manualGoal, setManualGoal] = useState('');
  const [manualSummary, setManualSummary] = useState('');
  const [manualBranch, setManualBranch] = useState('');
  const [manualFilesText, setManualFilesText] = useState('');

  const existingNames = useMemo(() => {
    const names = new Set<string>();
    for (const p of participants) {
      if (p.status !== 'detached') names.add(p.display_name.toLowerCase());
    }
    for (const item of selected) {
      names.add(item.displayName.trim().toLowerCase());
    }
    return names;
  }, [participants, selected]);

  const allGroups = useMemo(() => groupSessionsByAgentAndProject(localSessions), [localSessions]);
  const search = query.trim();
  const matches = useMemo(
    () => search ? groupSessionsByAgentAndProject(localSessions, { query: search }) : allGroups,
    [allGroups, localSessions, search],
  );
  const matchCount = matches.reduce((sum, g) => sum + g.totalCount, 0);
  const currentGroup = allGroups.find((g) => g.adapterKind === activeAdapter);
  const currentAdapter = currentGroup?.adapterKind ?? 'all';
  const visibleGroups = currentAdapter === 'all' ? matches : matches.filter((g) => g.adapterKind === currentAdapter);

  useEffect(() => {
    if (tree.current) tree.current.scrollTop = 0;
  }, [search, currentAdapter]);

  const cliByAdapter = useMemo(
    () => new Map(cliStatuses.map((status) => [status.adapter_kind, status])),
    [cliStatuses],
  );

  const relevantCliStatuses = useMemo(() => {
    const kinds = new Set<AdapterKind>();
    if (manualMode) {
      kinds.add(manualAdapter);
    } else {
      for (const item of selected) {
        kinds.add(item.session.adapter_kind);
      }
    }
    const list: AdapterCliStatus[] = [];
    for (const kind of kinds) {
      const st = cliByAdapter.get(kind);
      if (st) list.push(st);
    }
    return list;
  }, [cliByAdapter, manualAdapter, manualMode, selected]);

  const visibleCliStatuses = useMemo(
    () =>
      relevantCliStatuses.filter(
        (st) => !st.available || st.adapter_kind === 'antigravity',
      ),
    [relevantCliStatuses],
  );

  const missingRequiredClis = useMemo(
    () => (isTauriRuntime() ? relevantCliStatuses.filter((st) => !st.available) : []),
    [relevantCliStatuses],
  );

  const loadSessionDraft = (key: string, session: DiscoveredSession) => {
    setSelected((prev) =>
      prev.map((item) =>
        item.key === key
          ? { ...item, extractStatus: 'loading', extractError: null }
          : item,
      ),
    );
    void veonClient
      .extractL0Draft(session.adapter_kind, session.session_id)
      .then((draft) => {
        const safeFallback = safeSessionGoalFallback(session);
        const resolvedGoal = (draft.goal ?? '').trim() || safeFallback;
        const resolvedSummary = (draft.summary ?? '').trim() || resolvedGoal;
        setSelected((prev) =>
          prev.map((item) =>
            item.key === key
              ? {
                  ...item,
                  goal: resolvedGoal,
                  summary: resolvedSummary,
                  findingsText: (draft.findings ?? []).join('\n'),
                  contracts: draft.contracts ?? [],
                  rejectedOptions: draft.rejected_options ?? [],
                  openQuestions: draft.open_questions ?? [],
                  assumptions: draft.assumptions ?? [],
                  branchName: draft.branch_name ?? item.branchName,
                  repoIdentifier: draft.repo_identifier ?? null,
                  headCommit: draft.head_commit ?? null,
                  dirtyFiles: draft.dirty_files ?? [],
                  sourceSessionUpdatedAt: draft.source_session_updated_at ?? item.session.updated_at ?? null,
                  allFiles: draft.files ?? [],
                  selectedFiles: draft.files ?? [],
                  redactions: draft.redactions ?? [],
                  extractStatus: 'ready',
                  extractError: null,
                  expanded: (draft.redactions?.length ?? 0) > 0 ? true : item.expanded,
                }
              : item,
          ),
        );
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        setSelected((prev) =>
          prev.map((item) =>
            item.key === key
              ? {
                  ...item,
                  goal: '',
                  summary: '',
                  findingsText: '',
                  contracts: [],
                  rejectedOptions: [],
                  openQuestions: [],
                  assumptions: [],
                  allFiles: [],
                  selectedFiles: [],
                  redactions: [],
                  extractStatus: 'error',
                  extractError: message || 'L0 提取失败',
                  expanded: false,
                }
              : item,
          ),
        );
      });
  };

  const addSessionToSelection = (session: DiscoveredSession) => {
    const key = sessionKey(session);
    if (selected.some((item) => item.key === key)) return;

    const suggested = suggestAgentMentionName(session, existingNames);
    const projectName = extractProjectName(session.workspace_path);
    const initialItem: SelectedInviteItem = {
      key,
      session,
      displayName: suggested,
      attachMode: session.recommended_attach_mode ?? defaultAttachMode,
      workspaceRoot: session.workspace_path ?? '',
      roleTag: projectName !== '未绑定工作区' ? projectName : '',
      goal: '',
      summary: '',
      findingsText: '',
      contracts: [],
      rejectedOptions: [],
      openQuestions: [],
      assumptions: [],
      branchName: session.git_branch ?? '',
      repoIdentifier: null,
      headCommit: null,
      dirtyFiles: [],
      sourceSessionUpdatedAt: session.updated_at ?? null,
      allFiles: [],
      selectedFiles: [],
      redactions: [],
      extractStatus: 'loading',
      extractError: null,
      expanded: false,
    };

    setSelected((prev) => [...prev, initialItem]);
    loadSessionDraft(key, session);
  };

  const preselectedKey = useRef<string | null>(null);
  useEffect(() => {
    if (initialSession && !mountedSessionKeys.has(sessionKey(initialSession)) &&
        preselectedKey.current !== sessionKey(initialSession)) {
      preselectedKey.current = sessionKey(initialSession);
      addSessionToSelection(initialSession);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSession]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const toggleSession = (session: DiscoveredSession) => {
    const key = sessionKey(session);
    if (selected.some((item) => item.key === key)) {
      setSelected((prev) => prev.filter((item) => item.key !== key));
    } else {
      addSessionToSelection(session);
    }
  };

  const updateSelected = (key: string, patch: Partial<SelectedInviteItem>) => {
    setSelected((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  };

  const toggleProjectCollapse = (collapseKey: string) => {
    const setCollapsed = search ? setCollapsedMatches : setCollapsedProjects;
    setCollapsed((prev) => ({ ...prev, [collapseKey]: !prev[collapseKey] }));
  };

  const changeQuery = (value: string) => {
    setQuery(value);
    setCollapsedMatches({});
    if (!value) searchInput.current?.focus();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (manualMode) {
      if (missingRequiredClis.length > 0) {
        setError(
          `请先安装或配置 ${missingRequiredClis.map((c) => c.cli_name).join('、')} CLI 后再接入`,
        );
        return;
      }
      if (!manualName.trim() || !manualGoal.trim() || !manualSummary.trim()) {
        setError('请填写 Agent 显示名、目标与分享摘要');
        return;
      }
      setSubmitting(true);
      try {
        const files = manualFilesText
          .split(/[,\n]/)
          .map((f) => f.trim())
          .filter(Boolean);
        const mounted = await onMountBatch([
          {
            room_id: roomId,
            display_name: manualName.trim(),
            adapter_kind: manualAdapter,
            capability_mode: 'active',
            attach_mode: defaultAttachMode,
            local_session_ref: null,
            workspace_root: manualWorkspace.trim(),
            role_tag: extractProjectName(manualWorkspace.trim()),
            summary: manualSummary.trim(),
            goal: manualGoal.trim(),
            findings: [],
            contracts: [],
            rejected_options: [],
            open_questions: [],
            assumptions: [],
            files,
            branch_name: manualBranch.trim() || null,
          },
        ]);
        onMounted?.(mounted);
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (selected.length === 0) {
      setError('请先从左侧选择至少一个 Agent 会话');
      return;
    }
    if (selected.some((item) => mountedSessionKeys.has(item.key))) {
      setError('已有所选会话加入了群聊，请从已选列表移除后重试');
      return;
    }
    if (selected.some((item) => !item.displayName.trim())) {
      setError('请填写群内 @ 名称');
      return;
    }
    if (selected.some((item) => item.extractStatus === 'loading')) {
      setError('正在提取并脱敏 L0 上下文，请稍候完成后再邀请');
      return;
    }
    if (selected.some((item) => item.extractStatus === 'error')) {
      setError('部分会话 L0 提取失败，请重试、改为手动填写或移除后再邀请');
      return;
    }
    if (selected.some((item) => !item.goal.trim() || !item.summary.trim())) {
      setError('请为每个已选会话填写目标与分享摘要后再邀请');
      return;
    }
    if (selected.some((item) => !item.workspaceRoot.trim())) {
      setError('所选会话没有可识别的原项目目录，无法接入');
      return;
    }
    if (missingRequiredClis.length > 0) {
      setError(
        `请先提供 ${missingRequiredClis.map((c) => c.cli_name).join('、')} CLI 路径或完成安装后再接入`,
      );
      return;
    }

    setSubmitting(true);
    try {
      const payload: MountSessionArgs[] = selected.map((item) => ({
        room_id: roomId,
        display_name: item.displayName.trim(),
        adapter_kind: item.session.adapter_kind,
        capability_mode: item.session.capability_mode,
        attach_mode: item.attachMode,
        local_session_ref: item.session.session_id,
        workspace_root: item.workspaceRoot.trim(),
        role_tag: item.roleTag.trim() || null,
        summary: item.summary.trim(),
        goal: item.goal.trim(),
        findings: item.findingsText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
        contracts: item.contracts,
        rejected_options: item.rejectedOptions,
        open_questions: item.openQuestions,
        assumptions: item.assumptions,
        files: item.selectedFiles,
        branch_name: item.branchName.trim() || null,
        repo_identifier: item.repoIdentifier,
        head_commit: item.headCommit,
        dirty_files: item.dirtyFiles,
        source_session_updated_at: item.sourceSessionUpdatedAt,
      }));
      const mounted = await onMountBatch(payload);
      onMounted?.(mounted);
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
        className="modal-card picker-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`接入 Agent · ${roomTitle}`}
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-head">
          <h3>接入 Agent · {roomTitle}</h3>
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

        {manualMode ? (
          <div className="modal-body">
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 14 }}>
              <strong style={{ fontSize: 13.5 }}>手动添加</strong>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setManualMode(false)}
              >
                返回列表
              </button>
            </div>
            <div className="field-row">
              <div className="field">
                <label htmlFor="mAdapter">Agent 类型</label>
                <select
                  id="mAdapter"
                  className="select"
                  value={manualAdapter}
                  onChange={(e) => setManualAdapter(e.target.value as AdapterKind)}
                >
                  <option value="antigravity">Antigravity</option>
                  <option value="codex">Codex</option>
                  <option value="claude_code">Claude Code</option>
                  <option value="cursor">Cursor</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="mName">群内 @名称</label>
                <input
                  id="mName"
                  className="input"
                  value={manualName}
                  onChange={(e) => setManualName(e.target.value)}
                  required
                />
              </div>
            </div>
            <div className="field-row">
              <div className="field">
                <label htmlFor="mWorkspace">项目路径</label>
                <input
                  id="mWorkspace"
                  className="input"
                  value={manualWorkspace}
                  onChange={(e) => setManualWorkspace(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="mBranch">Git 分支（可选）</label>
                <input
                  id="mBranch"
                  className="input"
                  value={manualBranch}
                  onChange={(e) => setManualBranch(e.target.value)}
                  placeholder="main"
                />
              </div>
            </div>
            <div className="field">
              <label htmlFor="mGoal">目标</label>
              <input
                id="mGoal"
                className="input"
                value={manualGoal}
                onChange={(e) => setManualGoal(e.target.value)}
                placeholder="目标"
                required
              />
            </div>
            <div className="field">
              <label htmlFor="mSummary">摘要</label>
              <textarea
                id="mSummary"
                className="textarea"
                value={manualSummary}
                onChange={(e) => setManualSummary(e.target.value)}
                placeholder="摘要"
                required
              />
            </div>
            <div className="field">
              <label htmlFor="mFiles">关联文件（可选）</label>
              <input
                id="mFiles"
                className="input"
                value={manualFilesText}
                onChange={(e) => setManualFilesText(e.target.value)}
                placeholder="api/feed.rs, web/useFeed.ts"
              />
            </div>
            {isTauriRuntime() && visibleCliStatuses.length > 0 && (
              <div className="picker-cli-stack">
                {visibleCliStatuses.map((status) => (
                  <AdapterCliConfigBox
                    key={status.adapter_kind}
                    status={status}
                    compact
                    onSavePath={onConfigureCliPath}
                    onRecheck={onRefreshSessions}
                  />
                ))}
              </div>
            )}
            {error && <div className="connect-error">{error}</div>}
          </div>
        ) : (
          <div className="picker-split">
            {/* Left pane: Agent tabs -> Project folders -> Clean conversation list */}
            <div className="picker-left">
              <div className="picker-search-bar">
                <div className="search-box" style={{ flex: 1 }}>
                  <Search size={14} />
                  <input
                    ref={searchInput}
                    value={query}
                    onChange={(e) => changeQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'Enter') e.preventDefault();
                      if (e.key === 'Escape' && query) {
                        e.stopPropagation();
                        changeQuery('');
                      }
                    }}
                    placeholder="搜索项目或会话"
                    aria-label="搜索项目或会话"
                    autoFocus
                  />
                  {query && (
                    <button type="button" className="icon-btn" aria-label="清空会话搜索"
                      title="清空会话搜索 (Esc)" onClick={() => changeQuery('')}>
                      <X size={14} />
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={onRefreshSessions}
                  disabled={discovering}
                  title="重新扫描本地会话"
                  aria-label="重新扫描本地会话"
                >
                  <RefreshCw size={15} className={discovering ? 'spin' : undefined} />
                </button>
              </div>

              <div className="agent-seg-bar" role="tablist" aria-label="按 Agent 筛选">
                <button
                  type="button"
                  role="tab"
                  aria-selected={currentAdapter === 'all'}
                  className={`agent-seg${currentAdapter === 'all' ? ' active' : ''}`}
                  onClick={() => setActiveAdapter('all')}
                >
                  <span>全部</span>
                  <span className="seg-count">{matchCount}</span>
                </button>
                {allGroups.map((g) => (
                  <button
                    key={g.adapterKind}
                    type="button"
                    role="tab"
                    aria-selected={currentAdapter === g.adapterKind}
                    className={`agent-seg${currentAdapter === g.adapterKind ? ' active' : ''}`}
                    onClick={() => setActiveAdapter(g.adapterKind)}
                  >
                    <Avatar name={g.label} kind="agent" adapterKind={g.adapterKind} size={16} round />
                    <span>{g.label}</span>
                    <span className="seg-count">
                      {matches.find((match) => match.adapterKind === g.adapterKind)?.totalCount ?? 0}
                    </span>
                  </button>
                ))}
              </div>

              <div className="picker-tree-scroll" ref={tree} aria-busy={discovering}>
                {visibleGroups.length === 0 ? (
                  <div className="picker-empty" role="status">
                    {discovering ? '正在扫描本地会话…' : matchCount > 0 ? (
                      <>
                        <p>{currentGroup?.label} 没有匹配的会话</p>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setActiveAdapter('all')}>
                          查看全部 {matchCount} 个结果
                        </button>
                      </>
                    ) : search ? (
                      <>
                        <p>没有匹配的项目或会话</p>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => changeQuery('')}>
                          清空搜索
                        </button>
                      </>
                    ) : '暂无本地会话'}
                  </div>
                ) : (
                  visibleGroups.map((agentGroup) => (
                    <div key={agentGroup.adapterKind} className="tree-agent-section">
                      {currentAdapter === 'all' && (
                        <div className="tree-agent-header">
                          <Avatar
                            name={agentGroup.label}
                            kind="agent"
                            adapterKind={agentGroup.adapterKind}
                            size={18}
                            round
                          />
                          <span>{agentGroup.label}</span>
                          <span className="tree-count">{agentGroup.totalCount}</span>
                        </div>
                      )}

                      {agentGroup.projects.map((proj) => {
                        const collapseKey = `${agentGroup.adapterKind}::${proj.projectKey}`;
                        const isCollapsed = (search ? collapsedMatches : collapsedProjects)[collapseKey] ?? false;
                        return (
                          <div key={collapseKey} className="tree-project-block">
                            <button
                              type="button"
                              className="tree-project-row"
                              aria-expanded={!isCollapsed}
                              onClick={() => toggleProjectCollapse(collapseKey)}
                            >
                              {isCollapsed ? (
                                <ChevronRight size={14} style={{ flex: 'none', color: 'var(--text-muted)' }} />
                              ) : (
                                <ChevronDown size={14} style={{ flex: 'none', color: 'var(--text-muted)' }} />
                              )}
                              <Folder size={14} style={{ flex: 'none', color: 'var(--accent-primary)' }} />
                              <span className="tree-project-name">{proj.projectName}</span>
                              <span className="tree-project-path" title={proj.workspacePath ?? undefined}>
                                {shortenWorkspacePath(proj.workspacePath)}
                              </span>
                              <span className="tree-count">{proj.sessions.length}</span>
                            </button>

                            {!isCollapsed && (
                              <div className="tree-session-list">
                                {proj.sessions.map((s) => {
                                  const key = sessionKey(s);
                                  const alreadyInRoom = mountedSessionKeys.has(key);
                                  const isChecked = selected.some((item) => item.key === key);
                                  return (
                                    <button
                                      key={key}
                                      type="button"
                                      disabled={alreadyInRoom}
                                      className={`tree-session-row${isChecked ? ' checked' : ''}${alreadyInRoom ? ' disabled' : ''}`}
                                      onClick={() => toggleSession(s)}
                                    >
                                      <span className={`check-box${isChecked ? ' checked' : ''}`}>
                                        {isChecked && <Check size={11} strokeWidth={3} />}
                                      </span>
                                      <span className="tree-session-main">
                                        <span className="tree-session-title" title={sessionDisplayTitle(s)}>
                                          {sessionDisplayTitle(s)}
                                        </span>
                                        <span className="tree-session-meta">
                                          {s.git_branch && (
                                            <span className="meta-inline">
                                              <GitBranch size={10} />
                                              {s.git_branch}
                                            </span>
                                          )}
                                          <span>{formatRelativeTime(s.updated_at)}</span>
                                          <span className="surface-tag">{s.surface.toUpperCase()}</span>
                                          {s.active_writer_detected && (
                                            <span
                                              className="meta-inline"
                                              style={{ color: 'var(--status-amber-text)' }}
                                              title="原窗口正在活跃写入，推荐 Fork 新会话"
                                            >
                                              <AlertTriangle size={10} />
                                              活跃
                                            </span>
                                          )}
                                        </span>
                                      </span>
                                      {alreadyInRoom && (
                                        <span className="in-room-tag">已在群中</span>
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>

            {/* Right pane: Selected conversations + inline L0 review */}
            <div className="picker-right">
              <div className="picker-right-head">
                <span>
                  已选 <strong>{selected.length}</strong>
                </span>
                {selected.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setSelected([])}
                  >
                    清空
                  </button>
                )}
              </div>

              <div className="picker-selected-scroll">
                {isTauriRuntime() && visibleCliStatuses.length > 0 && (
                  <div className="picker-cli-stack">
                    {visibleCliStatuses.map((status) => (
                      <AdapterCliConfigBox
                        key={status.adapter_kind}
                        status={status}
                        compact
                        onSavePath={onConfigureCliPath}
                        onRecheck={onRefreshSessions}
                      />
                    ))}
                  </div>
                )}
                {selected.length === 0 ? (
                  <div className="picker-empty" style={{ paddingTop: 72 }}>
                    <p style={{ margin: 0, fontSize: 13 }}>未选择会话</p>
                  </div>
                ) : (
                  selected.map((item) => (
                    <div key={item.key} className="selected-card">
                      <div className="selected-card-top">
                        <Avatar
                          name={adapterLabel(item.session.adapter_kind)}
                          kind="agent"
                          adapterKind={item.session.adapter_kind}
                          size={24}
                          round
                        />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <input
                            className="inline-name-input"
                            value={item.displayName}
                            onChange={(e) => updateSelected(item.key, { displayName: e.target.value })}
                            title="群内 @ 提及名称（可修改）"
                            aria-label="群内 @ 名称"
                          />
                          <div className="selected-card-sub">
                            {adapterLabel(item.session.adapter_kind)} ·{' '}
                            {extractProjectName(item.session.workspace_path)}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="icon-btn selected-card-remove"
                          onClick={() =>
                            setSelected((prev) => prev.filter((x) => x.key !== item.key))
                          }
                          title="移除"
                          aria-label={`移除 ${item.displayName}`}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>

                      <div className="selected-card-controls">
                        {item.session.adapter_kind === 'antigravity' &&
                        item.session.surface === 'gui' ? (
                          <span
                            className="role-tag"
                            title="Antigravity GUI 与 agy 使用独立会话库，群聊只读，不会修改原 GUI 会话"
                          >
                            只读讨论副本
                          </span>
                        ) : (
                          <select
                            className="mini-select"
                            aria-label={`${item.displayName} 接入方式`}
                            value={item.attachMode}
                            onChange={(e) =>
                              updateSelected(item.key, {
                                attachMode: e.target.value as SessionAttachMode,
                              })
                            }
                          >
                            {item.session.supported_attach_modes.includes('fork_new_session') && (
                              <option value="fork_new_session">Fork 新会话</option>
                            )}
                            {item.session.supported_attach_modes.includes('continue_in_place') && (
                              <option value="continue_in_place">原地继续</option>
                            )}
                          </select>
                        )}

                        <button
                          type="button"
                          className="btn btn-ghost btn-sm selected-l0-toggle"
                          aria-expanded={item.expanded}
                          disabled={item.extractStatus !== 'ready'}
                          onClick={() => updateSelected(item.key, { expanded: !item.expanded })}
                        >
                          <SlidersHorizontal size={12} />
                          <span>{item.expanded ? '收起' : 'L0'}</span>
                        </button>
                      </div>

                      {item.extractStatus === 'loading' ? (
                        <div className="l0-mini-status">正在提取并脱敏 L0 上下文...</div>
                      ) : item.extractStatus === 'error' ? (
                        <div className="l0-mini-error">
                          <div className="l0-mini-error-msg">
                            <AlertTriangle size={12} />
                            <span>提取失败：{item.extractError}</span>
                          </div>
                          <div className="l0-mini-error-actions">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => loadSessionDraft(item.key, item.session)}
                            >
                              重试提取
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() =>
                                updateSelected(item.key, {
                                  extractStatus: 'ready',
                                  extractError: null,
                                  goal: safeSessionGoalFallback(item.session),
                                  summary: '',
                                  expanded: true,
                                })
                              }
                            >
                              手动填写摘要
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          {item.redactions.length > 0 && (
                            <div className="l0-mini-alert">
                              <ShieldAlert size={12} />
                              <span>已脱敏 {item.redactions.length} 处</span>
                            </div>
                          )}
                          {!item.expanded ? (
                            <div className="l0-mini-preview" title={item.summary}>
                              {item.summary}
                            </div>
                          ) : (
                            <div className="l0-inline-editor">
                              <input
                                className="input"
                                value={item.goal}
                                onChange={(e) => updateSelected(item.key, { goal: e.target.value })}
                                placeholder="目标（Goal）"
                              />
                              <textarea
                                className="textarea"
                                value={item.summary}
                                onChange={(e) =>
                                  updateSelected(item.key, { summary: e.target.value })
                                }
                                placeholder="分享到群里的 L0 摘要"
                              />
                              {item.allFiles.length > 0 && (
                                <div className="file-toggle-grid">
                                  {item.allFiles.map((file) => {
                                    const on = item.selectedFiles.includes(file);
                                    return (
                                      <button
                                        key={file}
                                        type="button"
                                        className={`file-toggle${on ? ' selected' : ''}`}
                                        onClick={() =>
                                          updateSelected(item.key, {
                                            selectedFiles: on
                                              ? item.selectedFiles.filter((f) => f !== file)
                                              : [...item.selectedFiles, file],
                                          })
                                        }
                                      >
                                        <FileCode2 size={10} />
                                        <span>{file}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  ))
                )}
              </div>

              {error && (
                <div className="connect-error" style={{ margin: '0 14px 10px' }}>
                  {error}
                </div>
              )}
            </div>
          </div>
        )}

        <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
          <div>
            {!manualMode && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setManualMode(true)}
              >
                <Plus size={13} />
                <span>手动添加</span>
              </button>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={
                submitting ||
                missingRequiredClis.length > 0 ||
                (!manualMode &&
                  (selected.length === 0 ||
                    selected.some(
                      (item) =>
                        item.extractStatus !== 'ready' ||
                        !item.goal.trim() ||
                        !item.summary.trim(),
                    )))
              }
            >
              {submitting ? '邀请中...' : manualMode ? '邀请' : `邀请 (${selected.length})`}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
