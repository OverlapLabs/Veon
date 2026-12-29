import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pruneWorkspaceCache,
  sanitizeRoomSnapshotForCache,
} from '../src/utils/workspaceCache.ts';

function makeMessage(seq, withImage = false) {
  return {
    id: `m-${seq}`,
    room_id: 'r1',
    seq,
    sender_participant_id: 'p1',
    kind: 'chat',
    content: `msg-${seq}`,
    attachments: withImage
      ? [
          {
            file_name: 'img.png',
            mime_type: 'image/png',
            data_base64: 'AQIDBA==',
            size_bytes: 4,
            width: 10,
            height: 10,
          },
        ]
      : [],
    referenced_files: [],
    mentions: [],
    turn_run_id: null,
    reply_to_seq: null,
    turn_input_seq: null,
    decision_id: null,
    is_interrupted: false,
    abort_reason: null,
    created_at: `2026-12-28T00:00:${String(seq).padStart(2, '0')}Z`,
  };
}

function makeRoomSnapshot(seqs, roomId = 'r1') {
  return {
    room: {
      id: roomId,
      title: 'Room 1',
      mode: 'standalone',
      state: 'idle',
      default_turn_limit: 2,
      created_by: 'u1',
      dri_user_id: 'u1',
      governance_policy: {},
      created_at: '2026-12-28T00:00:00Z',
      updated_at: '2026-12-28T00:00:00Z',
    },
    participants: [],
    contexts: [],
    messages: seqs.map((s) => makeMessage(s, s === seqs[seqs.length - 1])),
    has_more_messages: false,
    earliest_seq: seqs[0] ?? null,
    latest_seq: seqs[seqs.length - 1] ?? null,
    active_turn: { id: 't1' },
    active_turns: [{ turn: { id: 't1' } }],
    queued_turns: [{ participant_id: 'a1' }],
    decisions: [],
    checkpoints: [],
  };
}

test('sanitizeRoomSnapshotForCache strips base64, caps tail messages, updates has_more_messages, and clears active turns', () => {
  const snap = makeRoomSnapshot([1, 2, 3, 4, 5]);
  const sanitized = sanitizeRoomSnapshotForCache(snap, 2);
  assert.deepEqual(
    sanitized.messages.map((m) => m.seq),
    [4, 5],
  );
  assert.equal(sanitized.messages[1].attachments[0].data_base64, '');
  assert.equal(sanitized.messages[1].attachments[0].file_name, 'img.png');
  assert.equal(sanitized.has_more_messages, true);
  assert.equal(sanitized.earliest_seq, 1);
  assert.equal(sanitized.latest_seq, 5);
  assert.equal(sanitized.active_turn, null);
  assert.deepEqual(sanitized.active_turns, []);
  assert.deepEqual(sanitized.queued_turns, []);
});

test('pruneWorkspaceCache discards old project data and keeps the newest listed rooms', () => {
  const record = {
    version: 1,
    updatedAt: 500,
    rooms: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }],
    projects: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
    roomSnapshots: {
      r1: { snapshot: makeRoomSnapshot([1]), historyLoaded: true, cachedAt: 10 },
      r2: { snapshot: makeRoomSnapshot([1], 'r2'), historyLoaded: true, cachedAt: 30 },
      r3: { snapshot: makeRoomSnapshot([1], 'r3'), historyLoaded: true, cachedAt: 20 },
      revoked: { snapshot: makeRoomSnapshot([1], 'revoked'), historyLoaded: true, cachedAt: 999 },
    },
    projectSnapshots: {
      p1: { snapshot: { project: { id: 'p1' } }, cachedAt: 5 },
      p2: { snapshot: { project: { id: 'p2' } }, cachedAt: 25 },
      p3: { snapshot: { project: { id: 'p3' } }, cachedAt: 15 },
      gone: { snapshot: { project: { id: 'gone' } }, cachedAt: 999 },
    },
  };

  const pruned = pruneWorkspaceCache(record, 2);
  assert.deepEqual(Object.keys(pruned.roomSnapshots).sort(), ['r2', 'r3']);
  assert.equal('projects' in pruned, false);
  assert.equal('projectSnapshots' in pruned, false);
});

test('legacy room caches restore the original title and messages without imported decisions or reviews', () => {
  const snapshot = makeRoomSnapshot([1]);
  Object.assign(snapshot.room, { mode: 'work_item', project_id: 'old', work_item_id: 'task' });
  snapshot.inherited_decisions = [{ id: 'external' }];
  snapshot.upstream_evidences = [{ id: 'receipt' }];
  snapshot.decisions = [{ id: 'd', room_id: 'r1' }, { id: 'other', room_id: 'r2' }];
  snapshot.checkpoints = [{ id: 'pin', room_id: 'r1' }, { room_id: 'r1', upstream_review_for: 'external' }];
  const record = pruneWorkspaceCache({
    version: 1, updatedAt: 5, rooms: [snapshot.room],
    roomSnapshots: { r1: { snapshot, historyLoaded: true, cachedAt: 5 } },
  });
  const restored = record.roomSnapshots.r1.snapshot;
  assert.deepEqual(record.rooms, [makeRoomSnapshot([]).room]);
  assert.deepEqual(restored.room, record.rooms[0]);
  assert.equal(restored.messages[0].content, 'msg-1');
  assert.deepEqual(restored.checkpoints, [{ id: 'pin', room_id: 'r1' }]);
  assert.deepEqual(restored.decisions, [{ id: 'd', room_id: 'r1' }]);
  assert.equal('inherited_decisions' in restored, false);
  assert.equal('upstream_evidences' in restored, false);
});
