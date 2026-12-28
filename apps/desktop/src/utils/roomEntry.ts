import { newCreationId, uncertainWrite } from './writeRecovery.ts';
import type { CreateRoomRequest, RoomCreationId, RoomSnapshotPayload } from '../types/protocol';

export type RoomOpenState = 'loading' | 'unavailable' | 'subscription_failed' | 'ready';

export type CreationRetry = { creationId: RoomCreationId; status: 'unknown' | 'missing' };
type Result = CreationRetry | { snapshot: RoomSnapshotPayload; status: 'created' | 'recovered' };

// An unknown result is read-only until the server confirms it has no record of the request.
export async function submitDiscussion(
  request: CreateRoomRequest,
  retry: CreationRetry | undefined,
  client: {
    createRoom: (request: CreateRoomRequest) => Promise<RoomSnapshotPayload>;
    getCreatedRoom: (id: RoomCreationId) => Promise<RoomSnapshotPayload | null>;
  },
): Promise<Result> {
  const creationId = retry?.creationId ?? newCreationId();
  if (retry?.status !== 'unknown') {
    try {
      const snapshot = await client.createRoom({ ...request, creation_id: creationId });
      return { status: 'created', snapshot };
    } catch (err) {
      if (!uncertainWrite(err)) throw err;
    }
  }
  try {
    const snapshot = await client.getCreatedRoom(creationId);
    return snapshot ? { status: 'recovered', snapshot } : { status: 'missing', creationId };
  } catch {
    return { status: 'unknown', creationId };
  }
}

export function roomEntryError(tab: 'create' | 'join', err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (tab === 'join') {
    if (/invite token has expired/i.test(message)) return '邀请码已过期，请队友重新邀请。';
    if (/invite token not found/i.test(message)) return '邀请码无效，请检查是否完整，或向队友索取最新邀请码。';
    if (/room (is )?archived/i.test(message)) return '群聊已归档，请联系群主恢复后再加入。';
  }
  if (uncertainWrite(err)) {
    return tab === 'create' ? '暂时无法确认创建结果，请检查连接和群聊列表，避免重复创建。'
      : '连接失败，请检查网络后重试。';
  }
  return message;
}
