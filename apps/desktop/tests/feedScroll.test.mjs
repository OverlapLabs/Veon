import assert from 'node:assert/strict';
import test from 'node:test';
import { feedPosition, followBehavior } from '../src/utils/feedScroll.ts';

test('reading, nearby unread and distant scrollback have distinct button states', () => {
  assert.equal(feedPosition(-1), 'bottom');
  assert.equal(feedPosition(64), 'bottom');
  assert.equal(feedPosition(64.5), 'near');
  assert.equal(feedPosition(120), 'near');
  assert.equal(feedPosition(121), 'away');
});

test('bursts finish existing motion and reduced motion never starts a new animation', () => {
  assert.equal(followBehavior('smooth', false, false), 'smooth');
  assert.equal(followBehavior('smooth', true, false), 'auto');
  assert.equal(followBehavior('smooth', false, true), 'auto');
  assert.equal(followBehavior('auto', false, false), 'auto');
});
