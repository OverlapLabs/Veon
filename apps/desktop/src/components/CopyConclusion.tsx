import { Copy, X } from 'lucide-react';
import { useState } from 'react';
import { veonClient } from '../api/veonClient';
import type { DecisionRecord } from '../types/protocol';
import { useEditorDialog } from './useEditorDialog';

interface Props {
  decision: DecisionRecord;
  onCopied: () => void;
}

// Only the visible title, version and body may be reused in a different conversation.
function quote(d: DecisionRecord) {
  return [`已确认结论「${d.title}」 · v${d.version}`, d.content]
    .join('\n').split(/\r\n?|\n/).map((line) => '> ' + line).join('\n');
}

export function CopyConclusion({ decision, onCopied }: Props) {
  const [preview, setPreview] = useState<DecisionRecord | null>(null);
  const [status, setStatus] = useState<'ready' | 'checking' | 'stale' | 'failed' | 'manual'>('ready');
  const dialog = useEditorDialog(!preview);
  const changed = status === 'stale' || (preview && quote(preview) !== quote(decision));

  async function copy() {
    const element = dialog.current;
    if (!preview || !element || changed || status === 'checking') return;
    setStatus('checking');
    let current;
    try {
      current = await veonClient.getRoomSnapshot(preview.room_id, {limit:0, omitAttachmentData:true});
    } catch {
      if (element.open) setStatus('failed');
      return;
    }
    if (!element.open) return;
    const valid = current.room.id === preview.room_id && current.decisions.some((d) =>
      d.room_id === preview.room_id && d.id === preview.id && d.status === 'confirmed' &&
      d.version === preview.version && d.title === preview.title && d.content === preview.content);
    if (!valid) {
      setStatus('stale');
      return;
    }
    try {
      await navigator.clipboard.writeText(quote(preview));
      if (element.open) {
        setPreview(null);
        onCopied();
      }
    } catch {
      if (element.open) setStatus('manual');
    }
  }

  return <>
    <button type="button" className="btn btn-secondary btn-sm"
      onClick={() => { setStatus('ready'); setPreview(decision); }}>
      <Copy size={13} />复制结论
    </button>
    {preview && <dialog ref={dialog} className="discussion-dialog" aria-label="复制结论"
      onCancel={(e) => { e.preventDefault(); setPreview(null); }}>
      <div className="modal-card">
        <header className="modal-head">
          <h3>复制结论</h3>
          <button type="button" className="icon-btn" aria-label="关闭" title="关闭 (Esc)"
            onClick={() => setPreview(null)}><X size={17} /></button>
        </header>
        <div className="modal-body">
          {changed ? <p role="alert">结论已变化，请返回查看最新版本。</p> : <>
            <p className="discussion-hint">只复制下方文字。粘贴到其他群前，请确认这些内容可以分享。</p>
            <textarea className="textarea" rows={6} readOnly value={quote(preview)} aria-label="结论引用原文"
              onFocus={(e) => e.target.select()} />
            {status === 'failed' && <p role="alert">暂时无法核对结论，请重试。</p>}
            {status === 'manual' && <p role="alert">剪贴板不可用，请手动复制上方文字。</p>}
          </>}
        </div>
        <footer className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={() => setPreview(null)}>
            {changed || status === 'manual' ? '关闭预览' : '取消'}
          </button>
          {!changed && status !== 'manual' && <button type="button" className="btn btn-primary"
            onClick={copy} disabled={status === 'checking'}>
            {status === 'checking' ? '核对中…' : status === 'failed' ? '重新核对' : '确认复制'}
          </button>}
        </footer>
      </div>
    </dialog>}
  </>;
}
