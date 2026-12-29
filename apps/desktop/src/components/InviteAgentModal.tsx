import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  GitBranch,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { isTauriRuntime, veonClient } from '../api/veonClient';
import type {
  AdapterCliStatus,
  AdapterKind,
  DiscoveredSession,
  L0ExtractionMode,
  MountBatchOptions,
  MountSessionArgs,
  ParticipantSummary,
  SessionAttachMode,
} from '../types/protocol';
import {
  canSubmitInviteItems,
  splitNonEmptyLines,
} from '../utils/l0Draft';
import { filterExcludedPaths, sharedDirtyPaths, uniqueNormalizedPaths } from '../utils/l0Auth';
import {
  extractWorkspaceName,
  formatRelativeTime,
  groupSessionsByAgentAndWorkspace,
  safeSessionGoalFallback,
  sessionDisplayTitle,
  sessionKey,
  shortenWorkspacePath,
  suggestAgentMentionName,
} from '../utils/sessionTree';
import { AdapterCliConfigBox } from './AdapterCliConfigBox';
import { Avatar, adapterLabel } from './Avatar';
import { requiresGrokCli } from './GrokRuntime';
import { InviteSelectedCard, type SelectedInviteItem } from './InviteSelectedCard';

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
  onMountBatch: (
    items: MountSessionArgs[],
    options?: MountBatchOptions,
  ) => Promise<ParticipantSummary[]>;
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
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
  const [collapsedMatches, setCollapsedMatches] = useState<Record<string, boolean>>({});
  const searchInput = useRef<HTMLInputElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const extractRequestIds = useRef<Map<string, number>>(new Map());
  const nextExtractId = useRef(1);
  const [selected, setSelected] = useState<SelectedInviteItem[]>([]);
  const [manualMode, setManualMode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Manual fallback fields (useful in browser preview or custom adapters)
  const [manualAdapter, setManualAdapter] = useState<AdapterKind>('codex');
  const [manualName, setManualName] = useState('Codex·主会话');
  const [manualWorkspace, setManualWorkspace] = useState('');
  const [manualGoal, setManualGoal] = useState('');
  const [manualSummary, setManualSummary] = useState('');
  const [manualBranch, setManualBranch] = useState('');
  const [manualFilesText, setManualFilesText] = useState('');
  const newGrok = manualAdapter === 'grok_build';
  const chatOnly = newGrok && !manualWorkspace.trim();

  const changeManualAdapter = (kind: AdapterKind) => {
    const defaults = (adapter: AdapterKind) => adapter === 'grok_build' ? 'Grok Build' : adapterLabel(adapter) + '·主会话';
    if (manualName === defaults(manualAdapter)) setManualName(defaults(kind));
    if (kind === 'grok_build' && !newGrok) {
      // A fresh discussion never inherits another adapter's workspace or paths.
      setManualWorkspace('');
      setManualBranch('');
      setManualFilesText('');
      setManualGoal(roomTitle);
      setManualSummary('根据群内问题进行只读讨论');
    }
    setManualAdapter(kind);
    setError(null);
  };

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

  const allGroups = useMemo(() => groupSessionsByAgentAndWorkspace(localSessions), [localSessions]);
  const search = query.trim();
  const matches = useMemo(
    () => search ? groupSessionsByAgentAndWorkspace(localSessions, { query: search }) : allGroups,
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
  const grok = cliByAdapter.get('grok_build');
  const needsGrokCli = !manualMode && !grok?.resolved_path &&
    selected.some(item => requiresGrokCli(item.session));
  const sdkEligible = manualMode ? manualAdapter === 'grok_build' :
    selected.some(item => item.session.adapter_kind === 'grok_build' && item.session.surface === 'gui');
  const grokUnavailable = isTauriRuntime() && sdkEligible && !grok;
  const noGrokHistory = !allGroups.some(g => g.adapterKind === 'grok_build');
  const offerInAll = search ? search.toLowerCase().includes('grok') : noGrokHistory;
  const showNewGrok = grok && !selected.length &&
    (currentAdapter === 'all' ? offerInAll : currentAdapter === 'grok_build' && !search);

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
        (st) => !st.available || st.adapter_kind === 'antigravity' || (st.adapter_kind === 'grok_build' && sdkEligible),
      ),
    [relevantCliStatuses, sdkEligible],
  );

  const missingRuntimes = useMemo(
    () => (isTauriRuntime() ? relevantCliStatuses.filter((st) => !st.available) : []),
    [relevantCliStatuses],
  );
  const runtimeConfig = grokUnavailable ? (
    <div className="cli-config-row">
      <span className="settings-meta">{discovering ? '正在检测 Grok Build…' : '暂时无法读取 Grok Build 状态'}</span>
      <button type="button" className="btn btn-secondary btn-sm" disabled={discovering} onClick={onRefreshSessions}>重新检测</button>
    </div>
  ) : isTauriRuntime() && visibleCliStatuses.length > 0 && (
    <div className="picker-cli-stack">
      {visibleCliStatuses.map(status => (
        <AdapterCliConfigBox key={status.adapter_kind} status={status} compact
          onSavePath={onConfigureCliPath} onRecheck={onRefreshSessions} />
      ))}
    </div>
  );

  const loadSessionDraft = (
    key: string,
    session: DiscoveredSession,
    mode: L0ExtractionMode,
    forceRefresh = false,
  ) => {
    const reqId = nextExtractId.current++;
    extractRequestIds.current.set(key, reqId);
    setSelected((prev) =>
      prev.map((item) =>
        item.key === key
          ? {
              ...item,
              requestedMode: mode,
              backgroundSummary: false,
              autoAddFiles: false,
              extractStatus: 'loading',
              extractError: null,
            }
          : item,
      ),
    );
    const options =
      mode === 'quick' && !forceRefresh ? undefined : { mode, forceRefresh };
    void veonClient
      .extractL0Draft(session.adapter_kind, session.session_id, options)
      .then((draft) => {
        if (extractRequestIds.current.get(key) !== reqId) return;
        const safeFallback = safeSessionGoalFallback(session);
        const resolvedGoal = (draft.goal ?? '').trim() || safeFallback;
        const resolvedSummary = (draft.summary ?? '').trim() || resolvedGoal;
        setSelected((prev) =>
          prev.map((item) => {
            if (item.key !== key) return item;
            const excluded = item.excludedFiles;
            const edited = new Set(item.editedFields);
            const rawDirty = uniqueNormalizedPaths(draft.dirty_files ?? []);
            const rawFiles = uniqueNormalizedPaths(draft.files ?? []);
            return {
              ...item,
              goal: edited.has('goal') ? item.goal : resolvedGoal,
              summary: edited.has('summary') ? item.summary : resolvedSummary,
              findingsText: edited.has('findings')
                ? item.findingsText
                : (draft.findings ?? []).join('\n'),
              contractsText: edited.has('contracts')
                ? item.contractsText
                : (draft.contracts ?? []).join('\n'),
              rejectedOptionsText: edited.has('rejected_options')
                ? item.rejectedOptionsText
                : (draft.rejected_options ?? []).join('\n'),
              openQuestionsText: edited.has('open_questions')
                ? item.openQuestionsText
                : (draft.open_questions ?? []).join('\n'),
              assumptionsText: edited.has('assumptions')
                ? item.assumptionsText
                : (draft.assumptions ?? []).join('\n'),
              branchName: draft.branch_name ?? item.branchName,
              repoIdentifier: draft.repo_identifier ?? null,
              headCommit: draft.head_commit ?? null,
              allDirtyFiles: rawDirty,
              dirtyFiles: sharedDirtyPaths(rawDirty, { files: item.selectedFiles, dirty_files: item.dirtyFiles }, item),
              sourceSessionUpdatedAt:
                draft.source_session_updated_at ?? item.session.updated_at ?? null,
              allFiles: uniqueNormalizedPaths([...item.allFiles, ...rawFiles]),
              selectedFiles: edited.has('files') || !item.autoAddFiles
                ? filterExcludedPaths(item.selectedFiles, excluded)
                : filterExcludedPaths(rawFiles, excluded),
              redactions: draft.redactions ?? [],
              summarySource:
                draft.summary_source ??
                (mode === 'agent_summary' ? 'agent_self_summary' : 'rule_based'),
              extractStatus: 'ready',
              extractError: null,
              expanded: mode === 'agent_summary' || (draft.redactions?.length ?? 0) > 0 || item.expanded,
            };
          }),
        );
      })
      .catch((err: unknown) => {
        if (extractRequestIds.current.get(key) !== reqId) return;
        const message = err instanceof Error ? err.message : String(err);
        setSelected((prev) =>
          prev.map((item) =>
            item.key === key
              ? {
                  ...item,
                  extractStatus: 'error',
                  extractError: message || 'L0 提取失败',
                }
              : item,
          ),
        );
      });
  };

  const handleCancelSummary = (key: string, session: DiscoveredSession) => {
    // Invalidate the in-flight agent_summary request and fall back to fast scrubbed extraction.
    loadSessionDraft(key, session, 'quick');
  };

  const addSessionToSelection = (session: DiscoveredSession) => {
    const key = sessionKey(session);
    if (selected.some((item) => item.key === key)) return;

    const suggested = suggestAgentMentionName(session, existingNames);
    const workspaceName = extractWorkspaceName(session.workspace_path);
    const initialItem: SelectedInviteItem = {
      key,
      session,
      displayName: suggested,
      attachMode: session.recommended_attach_mode ?? defaultAttachMode,
      workspaceRoot: session.workspace_path ?? '',
      roleTag: workspaceName !== '未绑定工作区' ? workspaceName : '',
      goal: '',
      summary: '',
      findingsText: '',
      contractsText: '',
      rejectedOptionsText: '',
      openQuestionsText: '',
      assumptionsText: '',
      branchName: session.git_branch ?? '',
      repoIdentifier: null,
      headCommit: null,
      dirtyFiles: [],
      allDirtyFiles: [],
      sourceSessionUpdatedAt: session.updated_at ?? null,
      allFiles: [],
      selectedFiles: [],
      excludedFiles: [],
      editedFields: [],
      autoAddFiles: false,
      backgroundSummary: false,
      redactions: [],
      summarySource: 'rule_based',
      requestedMode: 'quick',
      extractStatus: 'loading',
      extractError: null,
      expanded: false,
    };

    setSelected((prev) => [...prev, initialItem]);
    // Each new selection starts with a local preview and no permission to add more paths.
    loadSessionDraft(key, session, 'quick');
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

  const toggleWorkspaceCollapse = (collapseKey: string) => {
    const setCollapsed = search ? setCollapsedMatches : setCollapsedWorkspaces;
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

    if (grokUnavailable) return;
    if (needsGrokCli) {
      setError('接入 Grok 原终端会话需要 CLI，请改用窗口会话或新建讨论。');
      return;
    }
    if (missingRuntimes.length > 0) {
      setError('请先配置 ' + missingRuntimes.map(c => adapterLabel(c.adapter_kind)).join('、'));
      return;
    }
    if (manualMode) {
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
            attach_mode: manualAdapter === 'grok_build' ? 'fork_new_session' : defaultAttachMode,
            local_session_ref: null,
            workspace_root: manualWorkspace.trim(),
            role_tag: chatOnly ? null : extractWorkspaceName(manualWorkspace.trim()),
            summary: manualSummary.trim(),
            goal: manualGoal.trim(),
            findings: [],
            contracts: [],
            rejected_options: [],
            open_questions: [],
            assumptions: [],
            files: chatOnly ? [] : files,
            dirty_files: [],
            dirty_files_reviewed: true,
            auto_add_files: false,
            branch_name: chatOnly ? null : manualBranch.trim() || null,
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
      setError('所选会话没有可识别的本地工作区，无法接入');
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
        findings: splitNonEmptyLines(item.findingsText),
        contracts: splitNonEmptyLines(item.contractsText),
        rejected_options: splitNonEmptyLines(item.rejectedOptionsText),
        open_questions: splitNonEmptyLines(item.openQuestionsText),
        assumptions: splitNonEmptyLines(item.assumptionsText),
        files: filterExcludedPaths(item.selectedFiles, item.excludedFiles),
        branch_name: item.branchName.trim() || null,
        repo_identifier: item.repoIdentifier,
        head_commit: item.headCommit,
        dirty_files: filterExcludedPaths(item.dirtyFiles, item.excludedFiles),
        excluded_files: item.excludedFiles,
        dirty_files_reviewed: true,
        edited_fields: item.editedFields,
        auto_add_files: item.autoAddFiles,
        source_session_updated_at: item.sourceSessionUpdatedAt,
      }));
      const backgroundSummaryIndices = new Set<number>();
      selected.forEach((item, index) => {
        if (item.backgroundSummary && item.summarySource === 'rule_based') {
          backgroundSummaryIndices.add(index);
        }
      });
      const mounted = await onMountBatch(payload, { backgroundSummaryIndices });
      onMounted?.(mounted);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const manualContext = manualMode && (
    <>
      <div className={chatOnly ? undefined : 'field-row'}>
        <div className="field">
          <label htmlFor="mWorkspace">本地工作区路径{newGrok && '（可选）'}</label>
          <input
            id="mWorkspace"
            className="input"
            value={manualWorkspace}
            placeholder={newGrok ? '留空，仅使用群聊内容' : '本机目录的绝对路径'}
            onChange={(e) => {
              setManualWorkspace(e.target.value);
              if (newGrok && !e.target.value.trim()) {
                setManualBranch('');
                setManualFilesText('');
              }
            }}
            required={!newGrok}
          />
          {newGrok && <span className="field-hint">留空只使用群聊内容。需要只读查证本地文件时，填写已有目录的绝对路径。</span>}
        </div>
        {!chatOnly && <div className="field">
          <label htmlFor="mBranch">Git 分支（可选）</label>
          <input
            id="mBranch"
            className="input"
            value={manualBranch}
            onChange={(e) => setManualBranch(e.target.value)}
            placeholder="main"
          />
        </div>}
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
      {!chatOnly && <div className="field">
        <label htmlFor="mFiles">共享文件路径（可选）</label>
        <input
          id="mFiles"
          className="input"
          value={manualFilesText}
          onChange={(e) => setManualFilesText(e.target.value)}
          placeholder="api/feed.rs, web/useFeed.ts"
        />
        <span className="field-hint">仅共享填写的路径。群内还会看到摘要和 Git 版本信息。</span>
      </div>}
    </>
  );

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card picker-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`接入 Agent · ${roomTitle}`}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.target instanceof HTMLInputElement) {
            e.preventDefault();
          }
        }}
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
              <strong style={{ fontSize: 13.5 }}>{newGrok ? '新建 Grok Build 讨论' : '手动添加'}</strong>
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
                  onChange={(e) => changeManualAdapter(e.target.value as AdapterKind)}
                >
                  <option value="antigravity">Antigravity</option>
                  <option value="codex">Codex</option>
                  <option value="claude_code">Claude Code</option>
                  <option value="grok_build">Grok Build</option>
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
            {runtimeConfig}
            {newGrok && (
              <div className="field">
                <strong className="settings-label">{chatOnly ? '仅使用群聊内容' : '只读本地工作区 · ' + manualWorkspace.trim()}</strong>
                <span className="settings-meta">群内共享 · {manualGoal} · {manualSummary}</span>
              </div>
            )}
            {newGrok ? (
              <details className="l0-more-fields">
                <summary>本地工作区与分享内容（可选）</summary>
                {manualContext}
              </details>
            ) : manualContext}
            {error && <div className="connect-error">{error}</div>}
          </div>
        ) : (
          <div className="picker-split">
            {/* Left pane: Agent tabs -> Workspace folders -> Clean conversation list */}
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
                    placeholder="搜索工作区或会话"
                    aria-label="搜索工作区或会话"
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
                {showNewGrok && (
                  <button type="button" className="tree-workspace-row" aria-label="新建 Grok Build 讨论" onClick={() => {
                    changeManualAdapter('grok_build');
                    setManualMode(true);
                  }}>
                    <Avatar name="Grok Build" kind="agent" adapterKind="grok_build" size={18} round />
                    <span className="tree-workspace-name">新建 Grok Build 讨论</span>
                    <Plus size={14} />
                  </button>
                )}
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
                        <p>没有匹配的工作区或会话</p>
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

                      {agentGroup.workspaces.map((workspace) => {
                        const collapseKey = `${agentGroup.adapterKind}::${workspace.key}`;
                        const isCollapsed = (search ? collapsedMatches : collapsedWorkspaces)[collapseKey] ?? false;
                        return (
                          <div key={collapseKey} className="tree-workspace-block">
                            <button
                              type="button"
                              className="tree-workspace-row"
                              aria-expanded={!isCollapsed}
                              onClick={() => toggleWorkspaceCollapse(collapseKey)}
                            >
                              {isCollapsed ? (
                                <ChevronRight size={14} style={{ flex: 'none', color: 'var(--text-muted)' }} />
                              ) : (
                                <ChevronDown size={14} style={{ flex: 'none', color: 'var(--text-muted)' }} />
                              )}
                              <Folder size={14} style={{ flex: 'none', color: 'var(--accent-primary)' }} />
                              <span className="tree-workspace-name">{workspace.name}</span>
                              {workspace.path && (
                                <span className="tree-workspace-path" title={workspace.path}>
                                  {shortenWorkspacePath(workspace.path)}
                                </span>
                              )}
                              <span className="tree-count">{workspace.sessions.length}</span>
                            </button>

                            {!isCollapsed && (
                              <div className="tree-session-list">
                                {workspace.sessions.map((s) => {
                                  const key = sessionKey(s);
                                  const alreadyInRoom = mountedSessionKeys.has(key);
                                  const isChecked = selected.some((item) => item.key === key);
                                  const needsCli = requiresGrokCli(s) && !grok?.resolved_path && !isChecked;
                                  return (
                                    <button
                                      key={key}
                                      type="button"
                                      disabled={alreadyInRoom || needsCli}
                                      className={`tree-session-row${isChecked ? ' checked' : ''}${alreadyInRoom || needsCli ? ' disabled' : ''}`}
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
                                          {needsCli && <span>原终端会话需要 Grok CLI</span>}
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
                  已选 <strong>{selected.length}</strong> · 核对分享内容
                </span>
                {selected.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      extractRequestIds.current.clear();
                      setSelected([]);
                    }}
                  >
                    清空
                  </button>
                )}
              </div>

              <p className="picker-share-hint">
                群内 Agent 只读。共享摘要、版本信息和所选路径，源码与完整对话留在本机。
              </p>

              <div className="picker-selected-scroll">
                {runtimeConfig}
                {needsGrokCli && <div className="connect-error">原终端会话需要 Grok CLI，请改用窗口会话或新建讨论。</div>}
                {selected.length === 0 ? (
                  <div className="picker-empty" style={{ paddingTop: 72 }}>
                    <p style={{ margin: 0, fontSize: 13 }}>未选择会话</p>
                  </div>
                ) : (
                  selected.map((item) => (
                    <InviteSelectedCard
                      key={item.key}
                      item={item}
                      onUpdate={updateSelected}
                      onRemove={(key) => {
                        extractRequestIds.current.delete(key);
                        setSelected((prev) => prev.filter((x) => x.key !== key));
                      }}
                      onExtract={loadSessionDraft}
                      onCancelSummary={handleCancelSummary}
                    />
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
                needsGrokCli || grokUnavailable || missingRuntimes.length > 0 ||
                (!manualMode && (!canSubmitInviteItems(selected) ||
                  selected.some((item) => item.session.adapter_kind === 'grok_build' && !item.workspaceRoot.trim())))
              }
            >
              {submitting ? '接入中…' : manualMode || !selected.length ? '确认接入' : `确认接入 (${selected.length})`}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
