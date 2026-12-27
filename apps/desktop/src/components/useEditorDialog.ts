import { useLayoutEffect, useRef } from 'react';

/** The editor keeps its hook state while the native dialog is removed for login. */
export function useEditorDialog(suspended: boolean) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (suspended || !element) return;
    element.showModal();
    return () => element.close();
  }, [suspended]);
  return dialog;
}
