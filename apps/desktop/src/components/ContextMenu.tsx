import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import type { LucideIcon } from 'lucide-react';

export type MenuAction = {
  label: string;
  icon: LucideIcon;
  confirm?: string;
  hint?: string;
} & ({ run: () => void; copy?: never } | { copy: string; run?: never });

interface Anchor {
  id: string;
  x: number;
  y: number;
  trigger: HTMLElement;
}

function selectionOverlaps(selection: Selection | null, container: HTMLElement): boolean {
  return Boolean(selection && !selection.isCollapsed && selection.containsNode(container, true));
}

export function useContextTarget() {
  const [target, setTarget] = useState<Anchor | null>(null);
  const preContextRef = useRef<{ node: HTMLElement; hadSelection: boolean; at: number } | null>(null);
  const dismiss = useCallback(() => setTarget(null), []);

  function bind(id: string) {
    return {
      onMouseDown(event: MouseEvent<HTMLElement>) {
        if (event.button !== 2 && !(event.button === 0 && event.ctrlKey)) return;
        preContextRef.current = {
          node: event.currentTarget,
          hadSelection: selectionOverlaps(window.getSelection(), event.currentTarget),
          at: performance.now(),
        };
      },
      onContextMenu(event: MouseEvent<HTMLElement>) {
        const targetNode = event.target as Node | null;
        const element = targetNode instanceof Element ? targetNode : targetNode?.parentElement ?? null;
        if (event.defaultPrevented || !element || element.closest('a, input, textarea, [contenteditable="true"], img, video')) return;
        const pre = preContextRef.current;
        preContextRef.current = null;
        const selection = window.getSelection();
        const hasCurrentSelection = selectionOverlaps(selection, event.currentTarget);
        // macOS WKWebView auto-selects the word under the pointer between mousedown and contextmenu.
        // Only defer to the native menu when the user already had a selection before right-clicking.
        const hadUserSelection = pre && pre.node === event.currentTarget && performance.now() - pre.at < 1500
          ? pre.hadSelection
          : hasCurrentSelection;
        if (hadUserSelection) return;
        if (hasCurrentSelection) selection?.removeAllRanges();
        event.preventDefault();
        const trigger = event.currentTarget.querySelector<HTMLElement>('.message-more') ?? event.currentTarget;
        setTarget({ id, x: event.clientX, y: event.clientY, trigger });
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        event.preventDefault();
        const trigger = event.target as HTMLElement;
        const box = trigger.getBoundingClientRect();
        setTarget({ id, x: box.left + 12, y: box.bottom, trigger });
      },
    };
  }

  return { bind, dismiss, target };
}

export function MenuItems({ actions, close, context = false }: {
  actions: MenuAction[];
  close: () => void;
  context?: boolean;
}) {
  const [feedback, setFeedback] = useState<{ label: string; text: string }>();
  const [confirming, setConfirming] = useState<string>();
  async function choose(action: MenuAction) {
    if (action.confirm && confirming !== action.label) {
      setConfirming(action.label);
      return;
    }
    if (action.copy !== undefined) {
      try {
        await navigator.clipboard.writeText(action.copy);
        if (context) close();
        else setFeedback({ label: action.label, text: action.hint ?? '已复制' });
      } catch {
        setFeedback({ label: action.label, text: '复制失败，点击重试' });
      }
      return;
    }
    close();
    action.run();
  }
  return actions.map(action => (
    <button key={action.label} type="button" role={context ? 'menuitem' : undefined}
      className={`feishu-dropdown-item${action.confirm ? ' danger' : ''}`}
      onClick={() => void choose(action)} onBlur={() => setConfirming(undefined)}>
      <action.icon size={15} aria-hidden />
      <span aria-live="polite">{confirming === action.label ? action.confirm
        : feedback?.label === action.label ? feedback.text : action.label}</span>
    </button>
  ));
}

export function ContextMenu({ anchor, dismiss, actions, label }: {
  anchor: Anchor;
  dismiss: () => void;
  actions: MenuAction[];
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  function close() {
    dismiss();
    anchor.trigger.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const gap = 8;
    const left = Math.min(anchor.x, window.innerWidth - menu.offsetWidth - gap);
    const top = Math.min(anchor.y, window.innerHeight - menu.offsetHeight - gap);
    menu.style.left = Math.max(gap, left) + 'px';
    menu.style.top = Math.max(gap, top) + 'px';
    menu.querySelector('button')?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (!menu.contains(event.target as Node)) dismiss();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [anchor, dismiss]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      close();
      return;
    }
    const items = Array.from(event.currentTarget.querySelectorAll('button'));
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (index + 1) % items.length
      : event.key === 'ArrowUp' ? (index + items.length - 1) % items.length : null;
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  }
  return createPortal(
    <div ref={ref} className="feishu-dropdown context-menu" role="menu" aria-label={label}
      onKeyDown={navigate} onClick={event => event.stopPropagation()}
      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
      <MenuItems actions={actions} close={close} context />
    </div>, document.body,
  );
}
