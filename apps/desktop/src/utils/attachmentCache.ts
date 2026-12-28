import type { MessageAttachment } from '../types/protocol';
import { attachmentDataUrl } from './imageAttachment.ts';

export type AttachmentFetcher = (
  roomId: string,
  messageId: string,
  index: number,
  mimeType: string,
) => Promise<Blob>;

export interface AttachmentUrlCache {
  peek(key: string): string | null;
  resolve(
    roomId: string,
    messageId: string,
    index: number,
    attachment: MessageAttachment,
    fetcher: AttachmentFetcher,
  ): Promise<string>;
  clear(): void;
  size(): number;
}

export function attachmentCacheKey(roomId: string, messageId: string, index: number): string {
  return `${roomId}:${messageId}:${index}`;
}

export function createAttachmentUrlCache(
  maxEntries = 120,
  createObjectUrl: (blob: Blob) => string = (blob) => URL.createObjectURL(blob),
  revokeObjectUrl: (url: string) => void = (url) => URL.revokeObjectURL(url),
): AttachmentUrlCache {
  const urls = new Map<string, string>();
  const inflight = new Map<string, Promise<string>>();
  let generation = 0;

  function touch(key: string, url: string) {
    urls.delete(key);
    urls.set(key, url);
    while (urls.size > maxEntries) {
      const oldest = urls.keys().next();
      if (oldest.done) break;
      const oldUrl = urls.get(oldest.value);
      urls.delete(oldest.value);
      if (oldUrl) revokeObjectUrl(oldUrl);
    }
  }

  return {
    peek(key: string): string | null {
      const found = urls.get(key);
      if (!found) return null;
      urls.delete(key);
      urls.set(key, found);
      return found;
    },

    async resolve(
      roomId: string,
      messageId: string,
      index: number,
      attachment: MessageAttachment,
      fetcher: AttachmentFetcher,
    ): Promise<string> {
      const inline = attachmentDataUrl(attachment);
      if (inline) return inline;

      const key = attachmentCacheKey(roomId, messageId, index);
      const cached = this.peek(key);
      if (cached) return cached;

      const existing = inflight.get(key);
      if (existing) return existing;

      const epoch = generation;
      const task = fetcher(roomId, messageId, index, attachment.mime_type)
        .then((blob) => {
          const objectUrl = createObjectUrl(blob);
          if (epoch !== generation) {
            revokeObjectUrl(objectUrl);
            return '';
          }
          touch(key, objectUrl);
          return objectUrl;
        })
        .finally(() => {
          if (inflight.get(key) === task) inflight.delete(key);
        });

      inflight.set(key, task);
      return task;
    },

    clear() {
      generation += 1;
      for (const url of urls.values()) {
        revokeObjectUrl(url);
      }
      urls.clear();
      inflight.clear();
    },

    size() {
      return urls.size;
    },
  };
}

export const sharedAttachmentCache = createAttachmentUrlCache(120);
