import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { veonClient } from '../api/veonClient';
import type { DecisionRecord, RoomLinkReview } from '../types/protocol';
import { needsLinkReview, type RoomLinkPlan, sharedDecisions, roomLinkReview } from '../utils/roomLinkReview';

type Resolve = (review?: RoomLinkReview) => void;

// One review at a time, owned by the current room or project. Leaving cancels it.
export function useRoomLinkReview(scope: string | null, refresh: () => void) {
  const [plan, setPlan] = useState<RoomLinkPlan>();
  const resolve = useRef<Resolve | undefined>(undefined);
  function close(result?: RoomLinkReview) {
    resolve.current?.(result);
    resolve.current = undefined;
    setPlan(undefined);
  }
  useLayoutEffect(() => {
    setPlan(undefined);
    return () => { resolve.current?.(); resolve.current = undefined; };
  }, [scope]);
  function review(change: RoomLinkPlan) {
    if (!needsLinkReview(change)) return Promise.resolve(roomLinkReview(change));
    return new Promise<RoomLinkReview | undefined>((done) => {
      resolve.current?.();
      resolve.current = done;
      setPlan(change);
    });
  }
  const dialog = plan && <RoomLinkDialog plan={plan} close={close} refresh={refresh} />;
  return { review, dialog };
}

function RoomLinkDialog({ plan, close, refresh }: {
  plan: RoomLinkPlan;
  close: Resolve;
  refresh: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { room, fromProject, fromTask, toProject, toTask, replacedRoom } = plan;
  const [versions, setVersions] = useState<DecisionRecord[]>();
  const [error, setError] = useState<'changed' | 'offline'>();
  const [attempt, setAttempt] = useState(0);
  const publish = !!toProject && toProject.id !== room.project_id;
  const moving = publish && !!room.project_id;
  const unlinkTask = !!toProject && !publish && !toTask;
  const title = unlinkTask ? '解除任务群关联' : !toProject ? '取消项目关联'
    : moving ? '移动到其他项目' : toTask?.task_room_id ? '替换任务群' : toTask ? '关联任务群' : '关联项目';
  const ready = !publish || !!versions;

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (!publish) return;
    let active = true;
    void veonClient.getRoomSnapshot(room.id).then((snapshot) => {
      if (!active) return;
      const current = snapshot.room;
      if (current.id !== room.id || current.project_id !== room.project_id || current.work_item_id !== room.work_item_id) {
        setError('changed');
        return;
      }
      setVersions(sharedDecisions(room.id, snapshot.decisions));
    }).catch(() => { if (active) setError('offline'); });
    return () => { active = false; };
  }, [publish, room, attempt]);

  return (
    <dialog ref={ref} className="discussion-dialog room-link-dialog" aria-labelledby="review-room-link"
      onCancel={(event) => { event.preventDefault(); close(); }}>
      <div className="modal-card">
        <header className="modal-head">
          <h3 id="review-room-link">{title}</h3>
          <button type="button" className="icon-btn" onClick={() => close()} title="关闭 (Esc)" aria-label="关闭">
            <X size={17} />
          </button>
        </header>
        <div className="modal-body">
          <strong>{room.title}</strong>
          {(publish || !toProject) && <p>{fromProject || '独立群聊'} → {toProject?.name || '独立群聊'}</p>}
          {toTask && <p>将关联工单「{toTask.title}」。</p>}
          {room.work_item_id && room.work_item_id !== toTask?.id && (
            <p className="handoff-attention">将解除与{fromTask ? `工单「${fromTask}」` : '原工单'}的关联。</p>
          )}
          {toTask?.task_room_id && (
            <p className="handoff-attention">{replacedRoom ? `「${replacedRoom}」` : '原任务群'}会留在项目中，不再关联此工单。</p>
          )}
          {toTask && (!!toTask.depends_on_work_item_ids.length || !!toTask.linked_decision_ids.length) && (
            <p>此群会接收工单关联的生效决策和前置验收回执。</p>
          )}
          {publish ? (
            <>
              <p>项目成员可查看已有和今后确认的决策。相关下游群会同步生效结论、否决理由和验收状态。聊天、分工和证据原文仍留在群内。</p>
              {error ? (
                <p role="alert">{error === 'changed' ? '群聊关联已变化，请刷新后重新选择。' : '暂时无法核对共享内容。'}</p>
              ) : !versions ? <p role="status">正在核对共享内容…</p>
                : !versions.length ? <p>当前没有已确认的决策。</p> : (
                  <details className="decision-subblock">
                    <summary>查看将共享的决策版本 ({versions.length})</summary>
                    {[...versions].reverse().map((d) => (
                      <article key={d.id}>
                        <strong>{d.title || '团队决策'} · v{d.version}{d.status === 'superseded' && ' · 已替代'}</strong>
                        <p>{d.content}</p>
                        {d.rejected_options.map((o, i) => <p key={i}>已否决「{o.option}」 · {o.reason}</p>)}
                      </article>
                    ))}
                  </details>
                )}
            </>
          ) : unlinkTask ? <p>群聊仍在项目中，正式决策继续共享。工单和消息都会保留。</p>
            : !toProject && <p>群聊和消息会保留，项目不再从本群同步决策。已创建的工单和已带回的内容会保留。</p>}
        </div>
        <footer className="modal-footer">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => close()}>取消</button>
          {error ? (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
              if (error === 'changed') { close(); refresh(); }
              else { setError(undefined); setAttempt(attempt + 1); }
            }}>{error === 'changed' ? '返回并刷新' : '重新核对'}</button>
          ) : (
            <button type="button" className="btn btn-primary btn-sm" disabled={!ready}
              onClick={() => close(roomLinkReview(plan, versions))}>
              {unlinkTask ? '确认解除' : !toProject ? '确认取消关联' : moving ? '确认移动'
                : toTask?.task_room_id ? '确认替换' : '确认关联'}
            </button>
          )}
        </footer>
      </div>
    </dialog>
  );
}
