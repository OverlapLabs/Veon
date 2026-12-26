import { useEffect, useState, type FormEvent } from 'react';
import { FileCode2, X } from 'lucide-react';
import type { ContextPacket, ParticipantSummary } from '../types/protocol';

interface EditContextModalProps {
  agent: ParticipantSummary;
  existingContext?: ContextPacket;
  onSave: (payload: {
    summary: string;
    goal: string;
    findings: string[];
    files: string[];
    branch_name: string | null;
  }) => Promise<void>;
  onClose: () => void;
}

export function EditContextModal({
  agent,
  existingContext,
  onSave,
  onClose,
}: EditContextModalProps) {
  const [goal, setGoal] = useState(existingContext?.goal ?? '');
  const [summary, setSummary] = useState(existingContext?.summary ?? '');
  const [findingsText, setFindingsText] = useState(existingContext?.findings.join('\n') ?? '');
  const [branchName, setBranchName] = useState(existingContext?.branch_name ?? '');
  const [allFiles, setAllFiles] = useState<string[]>(existingContext?.files ?? []);
  const [selectedFiles, setSelectedFiles] = useState<string[]>(existingContext?.files ?? []);
  const [customFile, setCustomFile] = useState('');
  const [submitting, setSubmitting] = useState(false);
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
        findings: findingsText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
        files: selectedFiles,
        branch_name: branchName.trim() || null,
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
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={`更新 ${agent.display_name} 的共享摘要`}
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-head">
          <h3>更新 {agent.display_name} 的共享摘要（L0）</h3>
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

        <div className="modal-body">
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
                style={{ minHeight: 66 }}
                value={findingsText}
                onChange={(e) => setFindingsText(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="editBranch">Git 分支</label>
              <input
                id="editBranch"
                className="input"
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder="main"
              />
              <label htmlFor="editCustomFile" style={{ marginTop: 8 }}>
                补充引用文件
              </label>
              <div style={{ display: 'flex', gap: 8 }}>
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
            </div>
          </div>

          {allFiles.length > 0 && (
            <div className="field">
              <label>已选引用文件</label>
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
