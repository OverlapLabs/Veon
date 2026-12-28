import assert from 'node:assert/strict';
import test from 'node:test';
import { attachmentCacheKey, createAttachmentUrlCache } from '../src/utils/attachmentCache.ts';

const att = (data_base64 = '') => ({
  file_name: 'pic.png',
  mime_type: 'image/png',
  data_base64,
  size_bytes: 4,
  width: 10,
  height: 10,
});

test('inline base64 attachments return data URLs without invoking fetcher', async () => {
  let fetches = 0;
  const cache = createAttachmentUrlCache(4, () => 'blob:unused', () => {});
  const url = await cache.resolve('r', 'm', 0, att('AQIDBA=='), async () => {
    fetches += 1;
    return new Blob();
  });
  assert.equal(url, 'data:image/png;base64,AQIDBA==');
  assert.equal(fetches, 0);
});

test('cache deduplicates concurrent fetches, evicts LRU entries, and revokes object URLs on clear', async () => {
  let seq = 0;
  let fetches = 0;
  const revoked = [];
  const cache = createAttachmentUrlCache(
    2,
    () => `blob:test-${++seq}`,
    (u) => revoked.push(u),
  );
  const fetcher = async () => {
    fetches += 1;
    return new Blob(['abc'], { type: 'image/png' });
  };

  // Concurrent requests for the same attachment share one fetch.
  const [u1a, u1b] = await Promise.all([
    cache.resolve('r', 'm1', 0, att(), fetcher),
    cache.resolve('r', 'm1', 0, att(), fetcher),
  ]);
  assert.equal(u1a, 'blob:test-1');
  assert.equal(u1b, 'blob:test-1');
  assert.equal(fetches, 1);

  await cache.resolve('r', 'm2', 0, att(), fetcher);
  // Touch m1 so m2 becomes LRU.
  assert.equal(cache.peek(attachmentCacheKey('r', 'm1', 0)), 'blob:test-1');

  // Adding m3 evicts m2 and revokes its URL.
  await cache.resolve('r', 'm3', 0, att(), fetcher);
  assert.deepEqual(revoked, ['blob:test-2']);
  assert.equal(cache.size(), 2);

  cache.clear();
  assert.equal(cache.size(), 0);
  assert.deepEqual(revoked, ['blob:test-2', 'blob:test-1', 'blob:test-3']);
});
