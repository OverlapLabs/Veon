import test from 'node:test';
import assert from 'node:assert/strict';
import { evidenceDetails } from '../src/utils/evidenceDetails.ts';

const id = 'afb42100-94c5-4c61-a120-b94e019ef512';
const people = [
  { kind: 'agent', owner_user_id: id, display_name: '接口讨论' },
  { kind: 'human', owner_user_id: id, display_name: '林夕' },
];
const manual = (reference, members = people) =>
  evidenceDetails({ kind: 'human_signoff', reference }, members);

test('manual reviews preserve the signed name and only resolve legacy references to people', () => {
  assert.deepEqual(manual(`林 (客户端) (${id})`), { label: '人工验收 · 林 (客户端)', reference: '' });
  assert.deepEqual(manual(`user:${id}`), { label: '人工验收 · 林夕', reference: '' });
  assert.deepEqual(manual(`user:${id}`, [{user_id: id, display_name:'林夕'}]), manual(`user:${id}`));
  assert.deepEqual(manual(`user:${id}`, []), { label: '人工验收', reference: '' });
  assert.deepEqual(manual('验收单 #280'), { label: '人工验收', reference:'验收单 #280' });
});

test('project receipts never expose private references, while commands and artifacts remain readable', () => {
  assert.deepEqual(evidenceDetails({id,kind:'验收记录',reference:`evidence:${id}`}, people),
    {label:'验收回执',reference:''});
  for (const [kind, reference] of [['test_pass','cargo test'],['artifact',`evidence:${id}`],['pr','PR #7']]) {
    assert.equal(evidenceDetails({id,kind,reference}, people).reference, reference);
  }
});
