import type {
  Project,
  ProjectSnapshot,
  RoomSnapshotPayload,
  RoomSummary,
} from '../types/protocol';
import { ROOM_MESSAGE_PAGE_SIZE } from './roomPagination.ts';

const DB_NAME = 'veon-workspace-cache';
const DB_VERSION = 1;
const STORE_NAME = 'workspaces';
export const MAX_CACHED_ROOMS = 20;
export const MAX_CACHED_PROJECTS = 20;

export interface CachedRoomEntry {
  snapshot: RoomSnapshotPayload;
  historyLoaded: boolean;
  cachedAt: number;
}

export interface CachedProjectEntry {
  snapshot: ProjectSnapshot;
  cachedAt: number;
}

export interface WorkspaceCacheRecord {
  version: 1;
  updatedAt: number;
  rooms: RoomSummary[];
  projects: Project[];
  roomSnapshots: Record<string, CachedRoomEntry>;
  projectSnapshots: Record<string, CachedProjectEntry>;
}

export function sanitizeRoomSnapshotForCache(
  snapshot: RoomSnapshotPayload,
  maxMessages = ROOM_MESSAGE_PAGE_SIZE,
): RoomSnapshotPayload {
  const truncated = snapshot.messages.length > maxMessages;
  const tail = truncated ? snapshot.messages.slice(-maxMessages) : snapshot.messages;
  const messages = tail.map((msg) =>
    msg.attachments.length > 0
      ? {
          ...msg,
          attachments: msg.attachments.map((att) =>
            att.data_base64 ? { ...att, data_base64: '' } : att,
          ),
        }
      : msg,
  );
  const earliest = snapshot.earliest_seq ?? snapshot.messages[0]?.seq ?? null;
  const latest = snapshot.latest_seq ?? snapshot.messages.at(-1)?.seq ?? null;
  const firstCachedSeq = messages[0]?.seq ?? null;
  const hasMore =
    earliest !== null
      ? firstCachedSeq === null
        ? true
        : firstCachedSeq > earliest
      : Boolean(snapshot.has_more_messages || truncated);

  return {
    ...snapshot,
    messages,
    has_more_messages: hasMore,
    earliest_seq: earliest,
    latest_seq: latest,
    // Never replay ephemeral streaming/queued states after a restart.
    active_turn: null,
    active_turns: [],
    queued_turns: [],
  };
}

function pruneMapByTimestamp<T extends { cachedAt: number }>(
  entries: Record<string, T>,
  maxEntries: number,
  allowedIds?: Set<string>,
): Record<string, T> {
  const filtered = Object.entries(entries).filter(([id]) => !allowedIds || allowedIds.has(id));
  if (filtered.length <= maxEntries) {
    return Object.fromEntries(filtered);
  }
  filtered.sort((a, b) => b[1].cachedAt - a[1].cachedAt);
  return Object.fromEntries(filtered.slice(0, maxEntries));
}

export function pruneWorkspaceCache(
  record: WorkspaceCacheRecord,
  maxRooms = MAX_CACHED_ROOMS,
  maxProjects = MAX_CACHED_PROJECTS,
): WorkspaceCacheRecord {
  const allowedRoomIds = record.rooms.length > 0 ? new Set(record.rooms.map((r) => r.id)) : undefined;
  const allowedProjectIds =
    record.projects.length > 0 ? new Set(record.projects.map((p) => p.id)) : undefined;
  return {
    ...record,
    roomSnapshots: pruneMapByTimestamp(record.roomSnapshots, maxRooms, allowedRoomIds),
    projectSnapshots: pruneMapByTimestamp(record.projectSnapshots, maxProjects, allowedProjectIds),
  };
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function loadWorkspaceCache(scope: string): Promise<WorkspaceCacheRecord | null> {
  if (!scope || scope === 'signed-out') return null;
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(scope);
      req.onsuccess = () => {
        const value = req.result as WorkspaceCacheRecord | undefined;
        if (value && value.version === 1 && Array.isArray(value.rooms) && Array.isArray(value.projects)) {
          resolve(value);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveWorkspaceCache(
  scope: string,
  record: WorkspaceCacheRecord,
): Promise<void> {
  if (!scope || scope === 'signed-out') return;
  const db = await openCacheDb();
  if (!db) return;
  const pruned = pruneWorkspaceCache(record);
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(pruned, scope);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
