export type RoomOpenState = 'loading' | 'unavailable' | 'subscription_failed' | 'ready';

export function roomEntryError(tab: 'create' | 'join', err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (tab === 'join') {
    if (/invite token has expired/i.test(message)) return '邀请码已过期，请队友重新邀请。';
    if (/invite token not found/i.test(message)) return '邀请码无效，请检查是否完整，或向队友索取最新邀请码。';
    if (/room (is )?archived/i.test(message)) return '群聊已归档，请联系群主恢复后再加入。';
  }
  if (/failed to fetch|networkerror|load failed|request failed:/i.test(message)) {
    return tab === 'create' ? '暂时无法确认创建结果，请检查连接和群聊列表，避免重复创建。'
      : '连接失败，请检查网络后重试。';
  }
  return message;
}
