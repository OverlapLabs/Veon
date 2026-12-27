import { useId, useRef, useState } from 'react';
import { ChevronDown, Pin } from 'lucide-react';
import type { Checkpoint } from '../types/protocol';

interface Props {
  pins: Checkpoint[];
  onResolve?: (id: string) => Promise<void>;
}

export function PinnedSignals({ pins, onResolve }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [resolving, setResolving] = useState('');
  const toggle = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const blockers = pins.filter((cp) => cp.kind === 'blocked');
  const artifacts = pins.filter((cp) => cp.kind === 'artifact');
  const ordered = [...blockers.reverse(), ...artifacts.reverse()];
  const count = [
    blockers.length && `${blockers.length} 项阻塞`,
    artifacts.length && `${artifacts.length} 项工件`,
  ].filter(Boolean).join(' · ');

  async function resolve(id: string) {
    if (!onResolve || resolving) return;
    setResolving(id);
    try {
      await onResolve(id);
    } finally {
      setResolving('');
      if (document.activeElement === document.body) toggle.current?.focus({ preventScroll: true });
    }
  }

  return (
    <section className="pinned-signals-strip" aria-label="置顶阻塞与关键工件"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !expanded) return;
        e.stopPropagation();
        setExpanded(false);
        toggle.current?.focus({ preventScroll: true });
      }}>
      <button type="button" className="pinned-signals-toggle" ref={toggle} aria-expanded={expanded}
        aria-controls={listId} onClick={() => setExpanded(!expanded)}>
        <Pin size={13} />
        <strong className={blockers.length ? 'has-blocker' : ''}>{count}</strong>
        <span>{ordered[0].title}</span>
        <ChevronDown size={14} />
      </button>
      <div id={listId} className="pinned-signals-list" hidden={!expanded}>
        {ordered.map((cp) => (
          <article key={cp.id}>
            <header>
              <small className={cp.kind === 'blocked' ? 'has-blocker' : ''}>
                {cp.kind === 'blocked' ? '阻塞' : '工件'} · R{cp.round_id}
              </small>
              <strong>{cp.title}</strong>
              {onResolve && (
                <button type="button" disabled={!!resolving} className="btn btn-ghost btn-sm"
                  onClick={() => void resolve(cp.id)}>
                  {resolving === cp.id ? '处理中…' : cp.kind === 'blocked' ? '标记已解除' : '取消置顶'}
                </button>
              )}
            </header>
            <p>{cp.summary}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
