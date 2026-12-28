import {
  AlertTriangle,
  ChevronRight,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  ContextPacketDraft,
  DiscoveredSession,
  L0ExtractionMode,
  L0SummarySource,
  SessionAttachMode,
} from '../types/protocol';
import { l0SummarySourceBadge } from '../utils/l0Draft';
import {
  filterExcludedPaths,
  normalizeContextPath,
  toggleExcludedFile,
  uniqueNormalizedPaths,
  type L0EditableField,
} from '../utils/l0Auth';
import { extractProjectName, safeSessionGoalFallback } from '../utils/sessionTree';
import { Avatar, adapterLabel } from './Avatar';

export interface SelectedInviteItem {
  key: string;
  session: DiscoveredSession;
  displayName: string;
  attachMode: SessionAttachMode;
  workspaceRoot: string;
  roleTag: string;
  goal: string;
  summary: string;
  findingsText: string;
  contractsText: string;
  rejectedOptionsText: string;
  openQuestionsText: string;
  assumptionsText: string;
  branchName: string;
  repoIdentifier: string | null;
  headCommit: string | null;
  dirtyFiles: string[];
  allDirtyFiles: string[];
  sourceSessionUpdatedAt: string | null;
  allFiles: string[];
  selectedFiles: string[];
  excludedFiles: string[];
  editedFields: L0EditableField[];
  autoAddFiles: boolean;
  redactions: ContextPacketDraft['redactions'];
  summarySource: L0SummarySource;
  requestedMode: L0ExtractionMode;
  extractStatus: 'loading' | 'ready' | 'error';
  extractError: string | null;
  expanded: boolean;
}

interface InviteSelectedCardProps {
  item: SelectedInviteItem;
  extractMode: L0ExtractionMode;
  onUpdate: (key: string, patch: Partial<SelectedInviteItem>) => void;
  onRemove: (key: string) => void;
  onExtract: (
    key: string,
    session: DiscoveredSession,
    mode: L0ExtractionMode,
    forceRefresh?: boolean,
  ) => void;
  onCancelSummary: (key: string, session: DiscoveredSession) => void;
}

export function InviteSelectedCard({
  item,
  extractMode,
  onUpdate,
  onRemove,
  onExtract,
  onCancelSummary,
}: InviteSelectedCardProps) {
  const badge = l0SummarySourceBadge(item.summarySource);
  const willSummarizeInBackground =
    extractMode === 'agent_summary' && item.summarySource === 'rule_based';
  const markEdited = (field: L0EditableField): L0EditableField[] =>
    item.editedFields.includes(field) ? item.editedFields : [...item.editedFields, field];
  const candidateFiles = uniqueNormalizedPaths([...item.allFiles, ...item.allDirtyFiles]);
  const dirtyNormSet = new Set(item.allDirtyFiles.map(normalizeContextPath));
  const selectedNormSet = new Set([
    ...item.selectedFiles.map(normalizeContextPath),
    ...item.dirtyFiles.map(normalizeContextPath),
  ]);
  const handleToggleFile = (file: string) => {
    const norm = normalizeContextPath(file);
    const currentlyIncluded = selectedNormSet.has(norm);
    const nextExcluded = toggleExcludedFile(item.excludedFiles, file, !currentlyIncluded);
    const nextSelected = currentlyIncluded
      ? item.selectedFiles.filter((f) => normalizeContextPath(f) !== norm)
      : uniqueNormalizedPaths([...item.selectedFiles, file]);
    const nextDirty = currentlyIncluded
      ? item.dirtyFiles.filter((f) => normalizeContextPath(f) !== norm)
      : dirtyNormSet.has(norm)
        ? uniqueNormalizedPaths([...item.dirtyFiles, file])
        : item.dirtyFiles;
    onUpdate(item.key, {
      selectedFiles: filterExcludedPaths(nextSelected, nextExcluded),
      dirtyFiles: filterExcludedPaths(nextDirty, nextExcluded),
      excludedFiles: nextExcluded,
      editedFields: markEdited('files'),
      autoAddFiles: currentlyIncluded ? false : item.autoAddFiles,
    });
  };

  return (
    <div className="selected-card">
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
            onChange={(e) => onUpdate(item.key, { displayName: e.target.value })}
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
          onClick={() => onRemove(item.key)}
          title="移除"
          aria-label={`移除 ${item.displayName}`}
        >
          <Trash2 size={14} />
        </button>
      </div>

      {item.extractStatus === 'loading' ? (
        <div className="l0-loading-row">
          <div className="l0-mini-status">
            <RefreshCw size={12} className="spin" />
            <span>
              {item.requestedMode === 'agent_summary'
                ? '正在整理原会话上下文…'
                : '正在提取并脱敏 L0 上下文…'}
            </span>
          </div>
          {item.requestedMode === 'agent_summary' && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onCancelSummary(item.key, item.session)}
            >
              取消总结
            </button>
          )}
        </div>
      ) : item.extractStatus === 'error' ? (
        <div className="l0-mini-error">
          <div className="l0-mini-error-msg">
            <AlertTriangle size={12} style={{ flex: 'none', marginTop: 2 }} />
            <span>
              {item.requestedMode === 'agent_summary' ? '智能总结失败：' : '提取失败：'}
              {item.extractError}
            </span>
          </div>
          <div className="l0-mini-error-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onExtract(item.key, item.session, item.requestedMode, true)}
            >
              {item.requestedMode === 'agent_summary' ? '重试总结' : '重试提取'}
            </button>
            {item.requestedMode === 'agent_summary' && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onExtract(item.key, item.session, 'quick')}
              >
                改用快速摘要
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                onUpdate(item.key, {
                  extractStatus: 'ready',
                  extractError: null,
                  summarySource: 'rule_based',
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
            <div
              className="l0-mini-alert"
              title={item.redactions.map((r) => `${r.description} (${r.sample_preview})`).join('\n')}
            >
              <ShieldAlert size={12} />
              <span>已自动脱敏 {item.redactions.length} 处敏感信息，请审核后共享</span>
            </div>
          )}

          {!item.expanded ? (
            <div className="l0-mini-preview" title={item.summary}>
              {item.summary}
            </div>
          ) : (
            <div className="l0-inline-editor">
              <div className="l0-layer-meta">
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
                      onUpdate(item.key, {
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
                {item.branchName && (
                  <span className="workflow-pill neutral">
                    <GitBranch size={10} />
                    {item.branchName}
                  </span>
                )}
                {item.headCommit && (
                  <span className="workflow-pill neutral">
                    <GitCommitHorizontal size={10} />
                    {item.headCommit.slice(0, 7)}
                  </span>
                )}
                {item.dirtyFiles.length > 0 && (
                  <span className="workflow-pill amber">
                    {item.dirtyFiles.length} 个未提交变更
                  </span>
                )}
              </div>

              <label className="l0-mini-field">
                <span>目标 (Goal)</span>
                <input
                  className="input"
                  value={item.goal}
                  onChange={(e) =>
                    onUpdate(item.key, { goal: e.target.value, editedFields: markEdited('goal') })
                  }
                  placeholder="当前正在解决的核心问题"
                />
              </label>

              <label className="l0-mini-field">
                <span>共享摘要 (Summary)</span>
                <textarea
                  className="textarea"
                  value={item.summary}
                  onChange={(e) =>
                    onUpdate(item.key, {
                      summary: e.target.value,
                      editedFields: markEdited('summary'),
                    })
                  }
                  placeholder="2-3 句当前进展与职责边界"
                />
              </label>

              <label className="l0-mini-field">
                <span>已确认发现（每行一条）</span>
                <textarea
                  className="textarea l0-mini-textarea"
                  value={item.findingsText}
                  onChange={(e) =>
                    onUpdate(item.key, {
                      findingsText: e.target.value,
                      editedFields: markEdited('findings'),
                    })
                  }
                  placeholder="已验证的事实或根因"
                />
              </label>

              <label className="l0-mini-field">
                <span>接口契约与约束（每行一条）</span>
                <textarea
                  className="textarea l0-mini-textarea"
                  value={item.contractsText}
                  onChange={(e) =>
                    onUpdate(item.key, {
                      contractsText: e.target.value,
                      editedFields: markEdited('contracts'),
                    })
                  }
                  placeholder="已确定的字段、协议或限制"
                />
              </label>

              <label className="l0-mini-field">
                <span>已排除方案及原因（每行一条）</span>
                <textarea
                  className="textarea l0-mini-textarea"
                  value={item.rejectedOptionsText}
                  onChange={(e) =>
                    onUpdate(item.key, {
                      rejectedOptionsText: e.target.value,
                      editedFields: markEdited('rejected_options'),
                    })
                  }
                  placeholder="如：Offset 分页 — 新增记录会导致重复"
                />
              </label>

              <label className="l0-mini-field">
                <span>待群内讨论 / 阻塞问题（每行一条）</span>
                <textarea
                  className="textarea l0-mini-textarea"
                  value={item.openQuestionsText}
                  onChange={(e) =>
                    onUpdate(item.key, {
                      openQuestionsText: e.target.value,
                      editedFields: markEdited('open_questions'),
                    })
                  }
                  placeholder="希望其他 Agent 一起确认的问题"
                />
              </label>

              <label className="l0-mini-field">
                <span>未验证假设（每行一条）</span>
                <textarea
                  className="textarea l0-mini-textarea"
                  value={item.assumptionsText}
                  onChange={(e) =>
                    onUpdate(item.key, {
                      assumptionsText: e.target.value,
                      editedFields: markEdited('assumptions'),
                    })
                  }
                  placeholder="尚未验证的前提"
                />
              </label>

              {candidateFiles.length > 0 && (
                <div className="l0-mini-field">
                  <span>
                    共享文件路径（取消勾选将同时从引用文件与 Git 未提交清单排除）
                  </span>
                  <div className="file-toggle-grid">
                    {candidateFiles.map((file) => {
                      const norm = normalizeContextPath(file);
                      const on = selectedNormSet.has(norm);
                      const isDirty = dirtyNormSet.has(norm);
                      return (
                        <button
                          key={norm}
                          type="button"
                          className={`file-toggle${on ? ' selected' : ''}`}
                          onClick={() => handleToggleFile(file)}
                          title={isDirty ? `${file}（Git 未提交变更）` : file}
                        >
                          <FileCode2 size={10} />
                          <span>
                            {file}
                            {isDirty ? ' · Git' : ''}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {willSummarizeInBackground && (
                <label className="l0-auth-checkbox">
                  <input
                    type="checkbox"
                    checked={item.autoAddFiles}
                    onChange={(e) => onUpdate(item.key, { autoAddFiles: e.target.checked })}
                  />
                  <span>
                    允许后台总结添加新文件路径
                  </span>
                </label>
              )}
            </div>
          )}

          <div className="selected-card-footer">
            <span
              className={`workflow-pill ${willSummarizeInBackground ? 'blue' : badge.tone}`}
              title={
                willSummarizeInBackground
                  ? '点击邀请后立即以当前基础 L0 入群，并在后台只读总结原会话后自动更新'
                  : undefined
              }
            >
              {willSummarizeInBackground ? '入群后后台总结' : badge.label}
            </span>
            <div className="selected-card-footer-actions">
              {item.expanded && item.summarySource === 'rule_based' && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm selected-l0-toggle"
                  title="立即提前通过原会话只读分叉预览智能总结（可选）"
                  onClick={() => onExtract(item.key, item.session, 'agent_summary')}
                >
                  <Sparkles size={11} />
                  <span>提前总结</span>
                </button>
              )}
              {item.expanded && item.summarySource !== 'rule_based' && (
                <button
                  type="button"
                  className="icon-btn"
                  title="重新从原会话生成 L0 总结（跳过缓存）"
                  aria-label="重新总结"
                  onClick={() => onExtract(item.key, item.session, 'agent_summary', true)}
                >
                  <RefreshCw size={12} />
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm selected-l0-toggle"
                aria-expanded={item.expanded}
                onClick={() => onUpdate(item.key, { expanded: !item.expanded })}
              >
                <span>{item.expanded ? '收起详情' : '查看详情'}</span>
                <ChevronRight
                  size={12}
                  style={{
                    transform: item.expanded ? 'rotate(90deg)' : undefined,
                    transition: 'transform 150ms ease',
                  }}
                />
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
