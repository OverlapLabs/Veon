import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mergeRoomMessages,
  mergeSnapshotSeqBounds,
  snapshotLatestSeq,
} from '../src/utils/roomPagination.ts';

const msg = (seq, attachments = []) => ({
  id: `m-${seq}`,
  room_id: 'r1',
  seq,
  sender_participant_id: 'p1',
  kind: 'chat',
  content: `msg ${seq}`,
  attachments,
  referenced_files: [],
  mentions: [],
  turn_run_id: null,
  reply_to_seq: null,
  turn_input_seq: null,
  decision_id: null,
  is_interrupted: false,
  abort_reason: null,
  created_at: `2026-12-28T00:00:${String(seq).padStart(2, '0')}Z`,
});

test('mergeRoomMessages sorts ascending and preserves cached base64 when incoming omits attachment data', () => {
  const fullAtt = {
    file_name: 'a.png',
    mime_type: 'image/png',
    data_base64: 'AQIDBA==',
    size_bytes: 4,
    width: 10,
    height: 10,
  };
  const strippedAtt = { ...fullAtt, data_base64: '' };
  const merged = mergeRoomMessages([msg(3, [fullAtt]), msg(1)], [msg(2), msg(3, [strippedAtt])]);
  assert.deepEqual(
    merged.map((m) => m.seq),
    [1, 2, 3],
  );
  assert.equal(merged[2].attachments[0].data_base64, 'AQIDBA==');
});

test('mergeSnapshotSeqBounds derives has_more_messages accurately across metadata, tail, incremental, and oldest pages', () => {
  // Metadata-only subscribe for room with seq 1..100
  const meta = mergeSnapshotSeqBounds(
    undefined,
    { earliest_seq: 1, latest_seq: 100, has_more_messages: true },
    [],
  );
  assert.deepEqual(meta, { earliest_seq: 1, latest_seq: 100, has_more_messages: true });
  assert.equal(snapshotLatestSeq({ latest_seq: meta.latest_seq, messages: [] }), 100);

  // Initial tail page loads 51..100
  const tailMsgs = [msg(51), msg(100)];
  const tail = mergeSnapshotSeqBounds(
    meta,
    { earliest_seq: 1, latest_seq: 100, has_more_messages: true },
    tailMsgs,
  );
  assert.deepEqual(tail, { earliest_seq: 1, latest_seq: 100, has_more_messages: true });

  // Incremental catch-up adds 101 without losing has_more_messages
  const incMsgs = [...tailMsgs, msg(101)];
  const inc = mergeSnapshotSeqBounds(
    tail,
    { earliest_seq: 1, latest_seq: 101, has_more_messages: true },
    incMsgs,
  );
  assert.deepEqual(inc, { earliest_seq: 1, latest_seq: 101, has_more_messages: true });

  // Loading oldest page reaches earliest_seq = 1
  const fullMsgs = [msg(1), ...incMsgs];
  const full = mergeSnapshotSeqBounds(
    inc,
    { earliest_seq: 1, latest_seq: 101, has_more_messages: false },
    fullMsgs,
  );
  assert.deepEqual(full, { earliest_seq: 1, latest_seq: 101, has_more_messages: false });
});

test('a delayed open cannot lose a new agent or restore a detached context', async () => {
  const { mergeLiveMembers } = await import('../src/utils/roomPagination.ts');
  const old = { id:'old', status:'live' };
  const base = { participants:[old], contexts:[{participant_id:'old',version:1}] };
  const live = { participants:[{...old,status:'detached'},{id:'new',status:'live'}],
    contexts:[{participant_id:'new',version:1}] };
  assert.deepEqual(mergeLiveMembers(base,live,base),live);
  assert.deepEqual(mergeLiveMembers({participants:[],contexts:[]},live,live),{participants:[],contexts:[]});
});
