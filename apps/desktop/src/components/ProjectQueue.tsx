import { useState } from 'react';
import { ArrowRight, ChevronRight, Columns3, List } from 'lucide-react';
import { lanes, type QueueEntry } from '../utils/projectQueue';

const groups = Object.keys(lanes) as QueueEntry['lane'][];

interface QueueProps {
  entries: QueueEntry[];
  onOpen: (id: string) => void;
}

function TaskLine({ entry, onOpen }: { entry: QueueEntry; onOpen: QueueProps['onOpen'] }) {
  const { lane, item, reason } = entry;
  return (
    <button type="button" className={`task-line ${lane}`} onClick={() => onOpen(item.id)}>
      <i aria-hidden="true" />
      <strong>{item.title}</strong>
      <small>{entry.assignee}</small>
      <span title={reason || lanes[lane]}>{reason || lanes[lane]}</span>
      <ChevronRight size={14} />
    </button>
  );
}

export function NextActions({ entries, onOpen, onViewAll }: QueueProps & { onViewAll: () => void }) {
  const next = groups.filter((lane) => lane !== 'verified' && lane !== 'cancelled')
    .flatMap((lane) => entries.filter((e) => e.lane === lane));
  return (
    <section className="project-section">
      <div className="section-heading">
        <h2>待处理 <small>{next.length}</small></h2>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onViewAll}>
          全部工单 <ArrowRight size={14} />
        </button>
      </div>
      {next.length ? next.slice(0, 5).map((e) => <TaskLine key={e.item.id} entry={e} onOpen={onOpen} />)
        : <p className="muted">暂无待处理工单</p>}
    </section>
  );
}

export function WorkQueue({ entries, onOpen }: QueueProps) {
  const [board, setBoard] = useState(false);
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const visible = entries.filter(({ item, lane, assignee }) => (!filter || filter === lane)
    && [item.title, assignee].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const line = (e: QueueEntry) => <TaskLine key={e.item.id} entry={e} onOpen={onOpen} />;
  return (
    <>
      <div className="queue-toolbar">
        <input className="input" type="search" value={query} aria-label="搜索工单" placeholder="搜索工单或负责人"
          onChange={(event) => setQuery(event.target.value)} />
        <select className="select" aria-label="筛选工单" value={filter} onChange={(event) => setFilter(event.target.value)}>
          <option value="">全部状态</option>
          {groups.map((lane) => <option key={lane} value={lane}>{lanes[lane]}</option>)}
        </select>
        <button className="btn btn-ghost btn-sm" type="button" onClick={() => setBoard(!board)}>
          {board ? <><List size={14} />列表</> : <><Columns3 size={14} />看板</>}
        </button>
      </div>
      {!visible.length ? <p className="muted">没有匹配的工单</p> : !board ? visible.map(line) : (
        <div className="work-board">
          {groups.map((lane) => {
            const rows = visible.filter((e) => e.lane === lane);
            return rows.length ? (
              <section key={lane}>
                <h3>{lanes[lane]} · {rows.length}</h3>
                {rows.map(line)}
              </section>
            ) : null;
          })}
        </div>
      )}
    </>
  );
}
