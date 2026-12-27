import { useState } from 'react';

interface Props {
  message: string;
  notes: string;
  hasRecord: boolean;
  onInspect: () => void;
}

export function DraftConflict({ message, notes, hasRecord, onInspect }: Props) {
  const [copy, setCopy] = useState<'idle' | 'copying' | 'done' | 'manual'>('idle');
  async function copyNotes() {
    setCopy('copying');
    try {
      await navigator.clipboard.writeText(notes);
      setCopy('done');
    } catch {
      setCopy('manual');
    }
  }

  return (
    <footer className="modal-footer draft-footer">
      {copy === 'manual' && (
        <textarea className="textarea" rows={3} readOnly autoFocus aria-label="草案摘录"
          onFocus={(event) => event.currentTarget.select()} value={notes} />
      )}
      <span role="alert">{message}{copy === 'manual' && '请手动复制摘录。'}</span>
      {notes && copy !== 'manual' && (
        <button type="button" className="btn btn-secondary" disabled={copy === 'copying'}
          title="仅复制草案正文、分工、否决项与文件路径" onClick={() => void copyNotes()}>
          {copy === 'done' ? '已复制草案' : '复制草案'}
        </button>
      )}
      <button type="button" className="btn btn-primary" onClick={onInspect}>
        {hasRecord ? '查看最新记录' : '查看决策列表'}
      </button>
    </footer>
  );
}
