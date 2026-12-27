import { useEffect, type RefObject } from 'react';

// Repeated Escape can produce a non-cancelable native dialog cancel event.
// Intercept the key before the browser dismisses an in-flight edit.
export function useDialogEscape(dialog: RefObject<HTMLDialogElement | null>, onEscape: () => void) {
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || !dialog.current?.open) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) onEscape();
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  });
}
