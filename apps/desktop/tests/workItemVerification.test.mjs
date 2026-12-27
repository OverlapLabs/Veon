import assert from 'node:assert/strict';
import test from 'node:test';
import {
  beginWorkEvidence, hasNewWorkEvidence, workEvidenceRequest,
} from '../src/utils/workItemVerification.ts';

const item = {
  id: 'work', title: 'Pagination', target_outcome: 'Cursor', status: 'in_review',
  acceptance_criteria: ['Fast', 'Complete'], uncertainty: 'medium',
  depends_on_work_item_ids: [], linked_decision_ids: [], verification_evidences: [],
};
const manual = { ...beginWorkEvidence(item, true), summary: '  Checked  ' };
const evidence = { ...beginWorkEvidence(item, false), reference: ' npm test ', summary: ' Passed ' };
const receipt = {
  id: 'append', kind: 'human_signoff', reference: 'Lin (lin)', summary: 'Checked', verification_status: 'verified',
};
const proof = { ...receipt, kind: 'test_pass', reference: 'npm test', summary: 'Passed' };
const accepted = { ...item, status: 'verified', verification_evidences: [receipt] };

test('reviewers sign the displayed scope and contributors can only submit referenced evidence', () => {
  assert.deepEqual(workEvidenceRequest(item, manual, true), { signoff: {
    status: 'verified', manual_signoff: 'Checked', expected_work_item: manual.base,
    acceptance_criteria: item.acceptance_criteria, target_outcome: item.target_outcome,
  } });
  assert.equal(workEvidenceRequest(item, manual, false), undefined);
  assert.equal(workEvidenceRequest(item, { ...evidence, reference: '  ' }, false), undefined);
  assert.deepEqual(workEvidenceRequest(item, evidence, false), { evidence: {
    kind: 'test_pass', reference: 'npm test', summary: 'Passed',
    verification_status: 'verified', expected_work_item: evidence.base,
  } });
  assert.equal(beginWorkEvidence(accepted, true).kind, 'test_pass');
});

test('neither action can silently adopt a different item, a new criterion, a cancellation or new evidence', () => {
  for (const draft of [manual, evidence]) {
    for (const changes of [
      { id: 'other' }, { status: 'cancelled' }, { acceptance_criteria: ['New'] },
      { target_outcome: 'Updated' }, { depends_on_work_item_ids: ['other'] }, { verification_evidences: [proof] },
    ]) {
      assert.equal(workEvidenceRequest({ ...item, ...changes }, draft, true), undefined);
    }
    for (const flags of [{ busy: 'saving' }, { busy: 'checking' }, { uncertain: true }, { summary: ' ' }]) {
      assert.equal(workEvidenceRequest(item, { ...draft, ...flags }, true), undefined);
    }
    const linked = { ...item, task_room_id: 'room', acceptance_criteria: ['Complete', 'Fast'] };
    assert.ok(workEvidenceRequest(linked, draft, true));
  }
});

test('lost sign-off responses require a new verified receipt from the current reviewer for this scope', () => {
  assert.equal(hasNewWorkEvidence(accepted, manual, 'lin'), true);
  assert.equal(hasNewWorkEvidence(accepted, manual, 'zhou'), false);
  assert.equal(hasNewWorkEvidence({ ...accepted, status: 'in_review' }, manual, 'lin'), false);
  assert.equal(hasNewWorkEvidence({ ...accepted, acceptance_criteria: ['New'] }, manual, 'lin'), false);
  assert.equal(hasNewWorkEvidence({ ...accepted, linked_decision_ids: ['new'] }, manual, 'lin'), false);
  const repeat = { ...manual, base: beginWorkEvidence(accepted, true).base };
  assert.equal(hasNewWorkEvidence(accepted, repeat, 'lin'), false);
  for (const change of [{ summary: 'Other' }, { verification_status: 'pending' }, { kind: 'artifact' }]) {
    const other = { ...accepted, verification_evidences: [{ ...receipt, ...change }] };
    assert.equal(hasNewWorkEvidence(other, manual, 'lin'), false);
  }
});

test('test results are matched by reference, kind and note without inferring authorship', () => {
  const latest = { ...item, verification_evidences: [proof] };
  assert.equal(hasNewWorkEvidence(latest, evidence, 'lin'), true);
  for (const change of [{ summary: 'Other' }, { reference: 'other command' }, { kind: 'build_pass' }]) {
    assert.equal(hasNewWorkEvidence(latest, { ...evidence, ...change }, 'lin'), false);
  }
});
