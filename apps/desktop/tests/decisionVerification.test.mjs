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
