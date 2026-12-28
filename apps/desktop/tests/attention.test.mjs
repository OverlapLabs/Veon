import assert from 'node:assert/strict';
import test from 'node:test';

import { computeRoomAttention } from '../src/utils/attention.ts';
import { latestInbox, requestsReply } from '../src/utils/replyInbox.ts';

test('a new round, a partial page or a delayed response cannot lose or revive questions', () => {
  const q = {room_id:'room-1', kind:'chat', sender_participant_id:'a1', mentions:['h1'], content:'请确认', seq:2, id:'q'};
  const view = {participant_id:'h1', through_seq:90, pending:[q]};
  const snap = baseSnapshot({reply_inbox:view, checkpoints:[{boundary_seq:85, kind:'round_boundary'}]});
  const items = (s) => computeRoomAttention(s,'u1').map(i=>i.message?.id);
  assert.deepEqual(items(snap), ['q']);
  assert.deepEqual(items({...snap, messages:[q]}), ['q']);
  assert.deepEqual(items({...snap, reply_inbox:undefined, messages:[q]}), ['q']);
  assert.deepEqual(items({...snap, messages:[{...q, seq:91, id:'n'}]}), ['n','q']);
  assert.deepEqual(items({...snap, messages:[{...q, sender_participant_id:'h1', seq:92, reply_to_seq:2}]}), []);
  const resolved = {...view, through_seq:92, pending:[]};
  assert.deepEqual(items({...snap, messages:[q], reply_inbox:latestInbox(resolved, view)}), []);
  assert.deepEqual(items({...snap, messages:[q], reply_inbox:latestInbox(view, resolved)}), []);
  assert.deepEqual(computeRoomAttention(snap,'u2'), []);
});

test('ordinary mentions, code and quotations stay out of the persistent inbox', () => {
  for (const text of ['@林夕 已收到。','@林夕 https://example.org/?q=42','@林夕 看 `x ? a : b`','> 请确认？\n@林夕 已解决']) {
    assert.equal(requestsReply(text), false);
  }
  for (const text of ['@林夕 请协助确认消息 #4 中的问题。','@林夕 可以吗','@Lin please confirm','@林夕 末页怎么判断？']) {
    assert.equal(requestsReply(text), true);
  }
});

function baseSnapshot(overrides = {}) {
  return {
    room: {
      id: 'room-1',
      title: 'Feed API',
      mode: 'standalone',
      state: 'awaiting_human',
      default_turn_limit: 2,
      created_by: 'u1',
      dri_user_id: 'u1',
      governance_policy: {
        required_reviewer_user_ids: [],
        decision_type_rules: [],
        codeowner_rules: [],
        emergency_override_user_ids: [],
      },
      created_at: '2026-12-28T01:00:00Z',
      updated_at: '2026-12-28T01:00:00Z',
    },
    participants: [
      { id: 'h1', room_id: 'room-1', kind: 'human', display_name: '林夕', owner_user_id: 'u1', status: 'live' },
      { id: 'h2', room_id: 'room-1', kind: 'human', display_name: '周明', owner_user_id: 'u2', status: 'live' },
      { id: 'a1', room_id: 'room-1', kind: 'agent', display_name: '前端 Agent', owner_user_id: 'u2', capability_mode: 'active', status: 'live' },
      { id: 'a2', room_id: 'room-1', kind: 'agent', display_name: 'Codex', owner_user_id: 'u1', capability_mode: 'active', status: 'live' },
    ],
    contexts: [],
    messages: [],
    active_turn: null,
    active_turns: [],
    queued_turns: [],
    decisions: [],
    checkpoints: [],
    inherited_decisions: [],
    upstream_evidences: [],
    ...overrides,
  };
}

test('awaiting_reply survives reading messages and clears only after replying or skipping', () => {
  const snap = baseSnapshot({
    messages: [
      {
        id: 'm1',
        room_id: 'room-1',
        seq: 1,
        sender_participant_id: 'a1',
        kind: 'chat',
        content: '@林夕 请确认末页 next_cursor 返回 null 还是空字符串？',
        mentions: ['h1'],
        is_interrupted: false,
        created_at: '2026-12-28T01:01:00Z',
      },
    ],
  });

  // Even without unread state, attention stays active.
  const active = computeRoomAttention(snap, 'u1');
  assert.equal(active.length, 1);
  assert.equal(active[0].kind, 'awaiting_reply');
  assert.equal(active[0].badge, '等你回答');

  // Skipping dismisses it.
  const skipped = computeRoomAttention(snap, 'u1', new Set([active[0].key]));
  assert.equal(skipped.length, 0);

  // Sending a reply clears it automatically.
  const afterReply = computeRoomAttention(
    baseSnapshot({
      messages: [
        ...snap.messages,
        {
          id: 'm2',
          room_id: 'room-1',
          seq: 2,
          reply_to_seq: 1,
          sender_participant_id: 'h1',
          kind: 'chat',
          content: '@前端 Agent 末页返回 null',
          mentions: ['a1'],
          is_interrupted: false,
          created_at: '2026-12-28T01:02:00Z',
        },
      ],
    }),
    'u1',
  );
  assert.equal(afterReply.length, 0);
});

test('surfaces awaiting_cosign, human-only assigned_task, and handoff_issue in priority order', () => {
  const snap = baseSnapshot({
    decisions: [
      {
        id: 'd-draft',
        room_id: 'room-1',
        author_user_id: 'u1',
        title: '分页约定',
        content: '采用游标分页',
        decision_kind: 'api_contract',
        version: 2,
        draft_revision: 1,
        status: 'draft',
        referenced_files: [],
        rejected_options: [],
        agent_actions: [],
        required_approver_user_ids: ['u2'],
        approved_by_user_ids: ['u1'],
        verification_status: 'unknown',
        created_at: '2026-12-28T01:00:00Z',
        acks: [],
      },
      {
        id: 'd-confirmed',
        room_id: 'room-1',
        author_user_id: 'u1',
        title: '接口兼容方案',
        content: '服务端返回 next_cursor',
        decision_kind: 'implementation',
        version: 1,
        draft_revision: 1,
        status: 'confirmed',
        referenced_files: [],
        rejected_options: [],
        agent_actions: [
          {
            id: 'asgn-human',
            participant_id: null,
            owner_user_id: 'u2',
            title: '核对客户端兼容性',
            target_modules: ['apps/desktop'],
            expected_output: '确认旧版本降级策略',
            boundary: null,
          },
          {
            id: 'asgn-agent',
            participant_id: 'a1',
            owner_user_id: 'u2',
            title: '改造分页 Hook',
            target_modules: ['web/useFeed.ts'],
            expected_output: '支持游标',
            boundary: null,
          },
        ],
        required_approver_user_ids: [],
        approved_by_user_ids: ['u1'],
        verification_status: 'unknown',
        created_at: '2026-12-28T01:05:00Z',
        acks: [
          {
            participant_id: 'a1',
            status: 'failed',
            detail: 'veon:busy',
            delivery: {
              status: 'failed',
              detail: 'veon:busy',
              updated_at: '2026-12-28T01:06:00Z',
            },
            updated_at: '2026-12-28T01:06:00Z',
          },
        ],
      },
    ],
  });

  const items = computeRoomAttention(snap, 'u2');
  assert.deepEqual(
    items.map((i) => i.kind),
    ['handoff_issue', 'awaiting_cosign', 'assigned_task'],
  );
  assert.equal(items[0].title, '原会话正忙，尚未送达');
  assert.equal(items[1].badge, '等你会签');
  assert.equal(items[2].title, '核对客户端兼容性');
  assert.equal(items[2].dismissible, true);
});

test('a reply or a skip affects only that message and that account', () => {
  const question = { kind:'chat', sender_participant_id:'a1', mentions:['h1','h2'], content:'请确认' };
  const answer = { kind:'chat', sender_participant_id:'h1', mentions:[], content:'已确认' };
  const messages = [{...question,id:'a',seq:1},{...question,id:'b',seq:2},{...answer,id:'c',seq:3}];
  const snap = baseSnapshot({messages});
  const items = computeRoomAttention(snap,'u1');
  assert.equal(items.length,2);
  assert.equal(computeRoomAttention(snap,'u2',new Set(items.map(i=>i.key))).length,2);
  messages.push({...answer,id:'d',seq:4,reply_to_seq:1});
  assert.deepEqual(computeRoomAttention(snap,'u1').map(i=>i.message.id),['b']);
  assert.deepEqual(computeRoomAttention({...snap,room:{...snap.room,state:'archived'}},'u1'),[]);
});

test('the last required signature returns the current draft only to eligible confirmers', () => {
  const draft = {id:'draft',room_id:'room-1',draft_revision:1,status:'draft',title:'分页',version:1,
    content:'末页 null',required_approver_user_ids:['u2'],approved_by_user_ids:['u1'],referenced_files:[]};
  const snap = baseSnapshot({decisions:[draft]});
  snap.participants.push({...snap.participants[0], id:'h3', owner_user_id:'u3'});
  const kinds = (user) => computeRoomAttention(snap,user).map((i) => i.kind);
  assert.deepEqual(kinds('u1'),[]);
  assert.deepEqual(kinds('u2'),['awaiting_cosign']);
  draft.approved_by_user_ids.push('u2');
  assert.deepEqual(kinds('u1'),['awaiting_confirmation']);
  assert.deepEqual(kinds('u2'),[]);
  assert.deepEqual(kinds('u3'),[]);
  snap.room.governance_policy.delegate_user_id = 'u3';
  assert.deepEqual(kinds('u3'),['awaiting_confirmation']);
  snap.room.governance_policy.required_reviewer_user_ids = ['u1'];
  assert.deepEqual(kinds('u1'),[]);
  snap.room.governance_policy.required_reviewer_user_ids = [];
  draft.draft_revision++;
  draft.approved_by_user_ids = ['u1'];
  assert.deepEqual(kinds('u1'),[]);
  draft.required_approver_user_ids = ['u1'];
  assert.deepEqual(kinds('u1'),[]);
  draft.required_approver_user_ids = [];
  assert.deepEqual(kinds('u1'),[]);
  assert.deepEqual(kinds('u3'),[]);
});

test('attention retains different task ids for a reviewer and the person continuing work', () => {
  const tasks = ['api','web','test'].map((id) => ({id,title:id,expected_output:'',target_modules:[],owner_user_id:'u2',participant_id:'a1'}));
  const d = {id:'d',room_id:'room-1',status:'confirmed',title:'分页',version:1,acks:[],agent_actions:tasks,
    evidences:[{assignment_id:'api',verification_status:'pending'}]};
  const snap = baseSnapshot({decisions:[d], checkpoints:[{assignment:{decision_id:'d',assignment_id:'web'}}]});
  const [mine] = computeRoomAttention(snap,'u2');
  assert.equal(mine.assignmentId,'test');
  assert.equal(mine.title,'test');
  const [review] = computeRoomAttention(snap,'u1');
  assert.equal(review.assignmentId,'api');
});

test('an uninvited assignment surfaces for its owner then moves to the reviewer', () => {
  const task = {id:'a',title:'接口',expected_output:'',target_modules:[],owner_user_id:'u2',participant_id:'a1'};
  const d = {id:'d',room_id:'room-1',status:'confirmed',title:'分页',version:1,acks:[],agent_actions:[task],evidences:[]};
  const snap = baseSnapshot({decisions:[d]});
  const kinds = user => computeRoomAttention(snap,user).map(i=>i.kind);
  assert.deepEqual(kinds('u2'),['assigned_task']);
  d.evidences.push({assignment_id:'a',verification_status:'pending'});
  assert.deepEqual(kinds('u2'),[]);
  assert.deepEqual(kinds('u1'),['awaiting_review']);
  d.evidences.push({assignment_id:'a',verification_status:'verified'});
  assert.deepEqual(kinds('u1'),[]);
  assert.deepEqual(kinds('u2'),[]);
});
