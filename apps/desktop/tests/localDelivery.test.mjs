import test from 'node:test';
import assert from 'node:assert/strict';
import { activeDelivery, fromReceipt, nextAttempt, sendOnce } from '../src/utils/localDelivery.ts';

test('reopening the same preview observes the existing send, while other sessions can start', async () => {
  let finish;
  let calls = 0;
  const first = sendOnce('mine', () => {
    calls += 1;
    return new Promise((resolve) => { finish = resolve; });
  });
  const other = sendOnce('elsewhere', async () => ({ status: 'busy' }));
  assert.equal(activeDelivery('mine'), first);
  assert.equal(sendOnce('mine', () => { throw Error('duplicate'); }), first);
  assert.deepEqual(await other, { status: 'busy' });
  assert.equal(calls, 1);
  assert.equal(activeDelivery('elsewhere'), undefined);
  finish({ status: 'delivered' });
  assert.deepEqual(await first, { status: 'delivered' });
  assert.equal(activeDelivery('mine'), undefined);
  await assert.rejects(sendOnce('mine', () => { throw Error('interrupted'); }), /interrupted/);
  assert.equal(activeDelivery('mine'), undefined);
});

test('explicit repeat names the receipt the owner actually reviewed, even after a busy retry', () => {
  assert.equal(fromReceipt(null), null);
  const first = nextAttempt(null, false);
  assert.ok(first.requestId);
  assert.equal(first.replaces, undefined);
  for (const status of ['delivered', 'unconfirmed']) {
    const receipt = { request_id: first.requestId, status };
    const last = fromReceipt(receipt);
    assert.equal(nextAttempt(last, false), null);
    const repeat = nextAttempt(last, true);
    assert.notEqual(repeat.requestId, first.requestId);
    assert.deepEqual(repeat.replaces, receipt);
    assert.deepEqual(nextAttempt({ ...repeat, status: 'busy' }, false), repeat);
  }
});

test('unavailable, stale or manual previews cannot be sent even with a previous repeat choice', () => {
  for (const status of ['manual', 'unavailable', 'changed']) {
    for (const repeat of [true, false]) assert.equal(nextAttempt({ status, requestId: 'old' }, repeat), null);
  }
});
