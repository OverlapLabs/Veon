import test from 'node:test';
import assert from 'node:assert/strict';
import { roomEntryError } from '../src/utils/roomEntry.ts';

test('room entry distinguishes invalid invites, archived groups, and uncertain writes', () => {
  assert.match(roomEntryError('join',new Error('not found: invite token not found')), /邀请码无效/);
  assert.match(roomEntryError('join','forbidden: invite token has expired'), /已过期/);
  assert.match(roomEntryError('join','orchestrator error: room is archived'), /已归档/);
  assert.match(roomEntryError('create',new TypeError('Failed to fetch')), /避免重复创建/);
  assert.match(roomEntryError('join','request failed: network'), /连接失败/);
  assert.equal(roomEntryError('create','项目已归档'), '项目已归档');
});
