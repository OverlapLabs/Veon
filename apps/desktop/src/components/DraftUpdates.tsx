import { useState } from 'react';
import type { RoomSnapshotPayload } from '../types/protocol';
import type { discussionUpdates } from '../utils/round';
import { AttachmentImage } from './AttachmentImage';
import { MarkdownMessage } from './MarkdownMessage';

interface DraftUpdatesProps {
  updates: ReturnType<typeof discussionUpdates>;
  snapshot: RoomSnapshotPayload;
  disabled: boolean;
  confirmLabel?: string;
  onReviewed: () => void;
}

export function DraftUpdates({ updates, snapshot, disabled, confirmLabel = '已核对，保留草案', onReviewed }: DraftUpdatesProps) {
  const [expanded, setExpanded] = useState(false);
  const { changed, messages, boundary } = updates;
  const names = snapshot.participants.map((p) => p.display_name);
  return (
    <details className="draft-updates" onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary>
        <span aria-live="polite">
          {changed && '讨论已换轮'}
          {changed && messages.length > 0 && ' · '}
          {messages.length > 0 && `新增 ${messages.length} 条消息`}
          {' · 请核对'}
        </span>
      </summary>
      {expanded && (
        <>
          <div className="draft-update-list" tabIndex={0} role="region" aria-label="待核对的讨论">
            {changed && boundary && (
              <article>
                <strong>{boundary.title}</strong>
                <MarkdownMessage text={boundary.summary} participantNames={names} />
              </article>
            )}
            {messages.map((m) => (
              <article key={m.id}>
                <strong>
                  {snapshot.participants.find((p) => p.id === m.sender_participant_id)?.display_name ?? '群成员'}
                  {' · #'}{m.seq}
                </strong>
                <MarkdownMessage text={m.content} participantNames={names} />
                {m.attachments.map((a, i) => (
                  <AttachmentImage
                    key={i}
                    roomId={snapshot.room.id}
                    messageId={m.id}
                    index={i}
                    attachment={a}
                    eager
                  />
                ))}
              </article>
            ))}
          </div>
          <button type="button" className="btn btn-secondary btn-sm" disabled={disabled} onClick={onReviewed}>
            {confirmLabel}
          </button>
        </>
      )}
    </details>
  );
}
