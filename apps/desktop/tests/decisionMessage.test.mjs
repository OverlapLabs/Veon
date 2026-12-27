import assert from 'node:assert/strict';
import test from 'node:test';
import { findDecisionForMessage, latestRevision } from '../src/utils/decisionMessage.ts';

const old = { room_id: 'r', status: 'superseded', id: 'a', content: '同一结论', source_checkpoint_id: 'first' };
const second = { ...old, id: 'b', supersedes_decision_id: 'a', source_checkpoint_id: 'middle' };
const latest = { ...second, status: 'confirmed', id: 'c', supersedes_decision_id: 'b', source_checkpoint_id: 'last' };
const message = { kind: 'decision', room_id: 'r', content: old.content, seq: 8 };
const seal = { id: 'first', room_id: 'r', kind: 'decision', boundary_seq: 7 };

test('explicit message links take priority and never guess while the exact revision loads', () => {
  const linked = { ...message, decision_id: 'c' };
  assert.equal(findDecisionForMessage(linked, [old, latest], [seal]), latest);
  for (const other of [old, { ...latest, room_id: 'other' }, { ...latest, status: 'draft' }]) {
    assert.equal(findDecisionForMessage(linked, [other], [seal]), undefined);
  }
});

test('legacy messages resolve only unique same-room text or a matching seal', () => {
  assert.equal(findDecisionForMessage(message, [old, latest], [seal]), old);
  assert.equal(findDecisionForMessage(message, [old, latest], []), undefined);
  assert.equal(findDecisionForMessage(message, [old], []), old);
  assert.equal(findDecisionForMessage({ ...message, kind: 'chat' }, [old], []), undefined);
});

test('the latest link follows confirmed successors and stops at ambiguous or cyclic records', () => {
  assert.equal(latestRevision(old, [old, second, latest]), latest);
  assert.equal(latestRevision(old, [old, second, { ...latest, status: 'draft' }]), undefined);
  assert.equal(latestRevision(old, [old, second, { ...latest, room_id: 'another' }]), undefined);
  assert.equal(latestRevision(old, [old, second, latest, { ...latest, id: 'fork' }]), undefined);
  assert.equal(latestRevision(old, [{ ...old, supersedes_decision_id: 'b' }, second]), undefined);
});
