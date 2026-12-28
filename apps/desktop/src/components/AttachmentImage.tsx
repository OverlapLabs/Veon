import { useEffect, useRef, useState, type CSSProperties, type MouseEventHandler } from 'react';
import { veonClient } from '../api/veonClient';
import type { MessageAttachment } from '../types/protocol';
import { attachmentCacheKey, sharedAttachmentCache } from '../utils/attachmentCache';
import { attachmentDataUrl } from '../utils/imageAttachment';

const fetchAttachmentBlob = (
  roomId: string,
  messageId: string,
  index: number,
  mimeType: string,
) => veonClient.getMessageAttachment(roomId, messageId, index, mimeType);

export function useAttachmentUrl(
  roomId: string | null,
  messageId: string | null,
  index: number,
  attachment: MessageAttachment | null,
  shouldLoad = true,
): { url: string; loading: boolean; failed: boolean } {
  const inline = attachment ? attachmentDataUrl(attachment) : '';
  const cacheKey = roomId && messageId ? attachmentCacheKey(roomId, messageId, index) : '';
  const initialCached = inline || (cacheKey ? sharedAttachmentCache.peek(cacheKey) ?? '' : '');

  const [url, setUrl] = useState(initialCached);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (inline) {
      setUrl(inline);
      return;
    }
    if (!roomId || !messageId || !attachment) {
      setUrl('');
      return;
    }
    const cached = sharedAttachmentCache.peek(attachmentCacheKey(roomId, messageId, index));
    if (cached) {
      setUrl(cached);
      return;
    }
    setUrl('');
    if (!shouldLoad) return;

    let cancelled = false;
    void sharedAttachmentCache
      .resolve(roomId, messageId, index, attachment, fetchAttachmentBlob)
      .then(
        (resolved) => {
          if (!cancelled) {
            if (resolved) setUrl(resolved);
            else setFailed(true);
          }
        },
        () => {
          if (!cancelled) setFailed(true);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [inline, roomId, messageId, index, attachment, shouldLoad]);

  const loading = Boolean(attachment && !url && !failed && shouldLoad);
  return { url, loading, failed };
}

interface AttachmentImageProps {
  roomId: string;
  messageId: string;
  index: number;
  attachment: MessageAttachment;
  eager?: boolean;
  className?: string;
  draggable?: boolean;
  style?: CSSProperties;
  onContextMenu?: MouseEventHandler<HTMLImageElement>;
}

export function AttachmentImage({
  roomId,
  messageId,
  index,
  attachment,
  eager = false,
  className,
  draggable,
  style,
  onContextMenu,
}: AttachmentImageProps) {
  const placeholderRef = useRef<HTMLSpanElement | null>(null);
  const [visible, setVisible] = useState(eager || Boolean(attachment.data_base64));

  useEffect(() => {
    if (eager || attachment.data_base64) {
      setVisible(true);
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const el = placeholderRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '240px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [eager, attachment.data_base64, roomId, messageId, index]);

  const { url, failed } = useAttachmentUrl(roomId, messageId, index, attachment, visible);

  if (url) {
    return (
      <img
        src={url}
        alt={attachment.file_name}
        loading={eager ? 'eager' : 'lazy'}
        className={className}
        draggable={draggable}
        style={style}
        onContextMenu={onContextMenu}
      />
    );
  }

  const aspectRatio =
    attachment.width && attachment.height ? `${attachment.width} / ${attachment.height}` : undefined;
  return (
    <span
      ref={placeholderRef}
      className="msg-attachment-fallback"
      style={aspectRatio ? { aspectRatio, minHeight: 80, width: '100%' } : undefined}
    >
      {failed ? attachment.file_name : '加载图片中...'}
    </span>
  );
}
