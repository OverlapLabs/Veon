import test from 'node:test';
import assert from 'node:assert/strict';
import { decisionVerification } from '../src/utils/decisionVerification.ts';

const draft = { kind:'human_signoff', reference:'stale command', summary:'  未复现\n再次检查  ', passed:true, reviewedCount:0 };
const decision = { status:'confirmed', evidences:[] };
const review = (record = decision, changes = {}, archived = false) =>
  decisionVerification(record, archived, 'lin', { ...draft, ...changes });

test('first verification and rechecks bind to the reviewed evidence count', () => {
  assert.deepEqual(review().request, { expected_evidence_count:0, evidences:[
    {kind:'human_signoff',reference:'user:lin',summary:'未复现\n再次检查',verification_status:'verified'},
  ] });
  const next = { ...decision, evidences:[{id:'a'},{id:'b'}] };
  assert.equal(review(next).request, undefined);
  assert.deepEqual(review(next,{reviewedCount:1}).updates,[{id:'b'}]);
  const again = review(next,{reviewedCount:2, kind:'test', reference:' cargo test ', passed:false});
  assert.equal(again.request.expected_evidence_count,2);
  assert.equal(again.request.evidences[0].reference,'cargo test');
  assert.equal(again.request.evidences[0].verification_status,'failed');
  assert.equal(review({...next,evidences:[...next.evidences,{id:'c'}]}, {reviewedCount:2}).request, undefined);
});

test('stale, archived and incomplete reviews cannot silently submit', () => {
  for (const r of [
    review(decision,{},true), review({...decision,status:'superseded'}), review({...decision,status:'draft'}),
  ]) {
    assert.ok(r.readOnly);
    assert.equal(r.request,undefined);
  }
  assert.ok(review(decision,{reviewedCount:1}).incomplete);
  for (const changes of [{reviewedCount:1},{kind:'test',reference:' '},{summary:'\n'}]) {
    assert.equal(review(decision,changes).request,undefined);
  }
});

test('a scoped review can never approve a different task or the entire decision', () => {
  const scoped = { ...decision, agent_actions: [{id:'api'},{id:'web'}] };
  assert.equal(review(scoped).request, undefined);
  assert.equal(review(scoped, {assignmentId:'other'}).request, undefined);
  assert.equal(review(scoped, {assignmentId:'web'}).request.evidences[0].assignment_id, 'web');
});

test('a fresh result replaces only its own assessment, eligible reviews come first', async () => {
  const { reviewChoices, canReview } = await import('../src/utils/assignmentState.ts');
  const d = { id:'d', agent_actions:[{id:'api'},{id:'web'},{id:'design'}], evidences:[
    {assignment_id:'api',verification_status:'verified'}, {assignment_id:'web',verification_status:'failed'},
    {assignment_id:'web',verification_status:'pending'},
  ] };
  const pins = [{assignment:{decision_id:'d',assignment_id:'design'}}];
  assert.deepEqual(reviewChoices(d,pins).map((a) => a.label),['待验收','受阻','已验收']);
  const room = { created_by:'owner', governance_policy:{delegate_user_id:'delegate'} };
  assert.ok(canReview(room,d,'owner') && canReview(room,d,'delegate'));
  assert.ok(!canReview(room,d,'peer'));
});
