import { useLayoutEffect, useRef, useState, type FocusEvent, type RefObject } from 'react';
import { useDialogEscape } from './useDialogEscape';

export function useDiscardChanges(
  dialog: RefObject<HTMLDialogElement | null>, changed: boolean, busy: boolean,
  onClose: () => void, cancelReplace?: () => void,
) {
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  const confirming = !!discard;
  const field = useRef<HTMLElement | null>(null);
  const restore = useRef(false);

  const rememberField = ({ target }: FocusEvent) => {
    if (target instanceof HTMLElement && target.matches('input, textarea, select')) field.current = target;
  };
  useLayoutEffect(() => {
    if (confirming || !restore.current) return;
    restore.current = false;
    if (field.current?.isConnected) field.current.focus();
  }, [confirming]);

  function resume() {
    restore.current = true;
    setDiscard(null);
  }
  function requestAction(action: () => void) {
    if (busy || confirming) return;
    if (cancelReplace) cancelReplace();
    else if (changed) setDiscard(() => action);
    else action();
  }
  const requestClose = () => requestAction(onClose);
  const cancel = confirming ? resume : requestClose;
  useDialogEscape(dialog, cancel);
  return { confirming, rememberField, requestClose, requestAction, discard, cancel, resume };
}

export function DiscardChanges({ onResume, onDiscard, readOnly }: {
  onResume: () => void; onDiscard: () => void; readOnly?: boolean;
}) {
  return (
    <footer className="modal-footer draft-replace" role="group" aria-label="确认放弃修改">
      <span role="alert">关闭会丢失未保存的修改。</span>
      <button type="button" className="btn btn-secondary" autoFocus onClick={onResume}>{readOnly ? '返回查看' : '继续编辑'}</button>
      <button type="button" className="btn btn-danger" onClick={() => onDiscard()}>放弃修改</button>
    </footer>
  );
}
