import assert from 'node:assert/strict';
import test from 'node:test';
import { isVerifiedEvidence, progressPercent, scopeChanged, workItemProgress } from '../src/utils/workItemProgress.ts';

let nextId = 0;
function item(status, milestoneId, ...evidenceStatuses) {
  return {
    id: String(++nextId), depends_on_work_item_ids: [], status,
    milestone_id: milestoneId,
    verification_evidences: evidenceStatuses.map((verification_status) => ({
      verification_status, kind: 'human_signoff', reference: 'Lin', summary: 'Reviewed',
    })),
  };
}

test('empty or fully cancelled scopes have no progress denominator', () => {
  const empty = { total: 0, cancelled: 0, executed: 0, verified: 0 };
  assert.deepEqual(workItemProgress([]).project, empty);
  const { project, milestones } = workItemProgress([item('cancelled', 'm1', 'verified')]);
  assert.deepEqual(project, { ...empty, cancelled: 1 });
  assert.deepEqual(milestones.get('m1'), project);
  assert.equal(progressPercent(project.verified, project.total), 0);
});

test('project and milestone verification require both completion and verified evidence', () => {
  const { project, milestones } = workItemProgress([
    item('verified', 'm1', 'failed', 'verified'),
    item('in_review', 'm1', 'verified'),
    item('cancelled', 'm1'),
    item('verified', 'm2', 'pending', 'failed'),
    item('verified', 'm2'),
    item('in_progress', null),
  ]);
  assert.deepEqual(project, { total: 5, cancelled: 1, executed: 4, verified: 1 });
  assert.deepEqual(milestones.get('m1'), { total: 2, cancelled: 1, executed: 2, verified: 1 });
  assert.deepEqual(milestones.get('m2'), { total: 2, cancelled: 0, executed: 2, verified: 0 });
  assert.equal(milestones.size, 2);
  assert.equal(progressPercent(project.verified, project.total), 20);
  assert.equal(progressPercent(199, 200), 99);
  assert.equal(progressPercent(200, 200), 100);
});

test('blank references do not count and only meaningful scope edits invalidate sign-off', () => {
  const signed = item('verified', 'm1', 'verified');
  assert.equal(isVerifiedEvidence({ ...signed.verification_evidences[0], reference: '  ' }), false);
  const scope = { target_outcome: 'Search', acceptance_criteria: ['Fast', 'Correct'] };
  assert.equal(scopeChanged(scope, ' Search ', [' Correct ', 'Fast', '', 'Fast']), false);
  assert.equal(scopeChanged(scope, 'Search', ['Fast']), true);
  assert.equal(scopeChanged(scope, 'Index', scope.acceptance_criteria), true);
});

test('legacy evidence cannot inflate a milestone behind a missing or cancelled prerequisite', () => {
  const api = item('verified', 'api', 'verified');
  const ui = item('verified', 'ui', 'verified');
  const preview = item('verified', 'release', 'verified');
  ui.depends_on_work_item_ids = [api.id];
  preview.depends_on_work_item_ids = [ui.id];
  const all = [preview, ui, api];
  assert.equal(workItemProgress(all).project.verified, 3);
  api.status = 'cancelled';
  assert.equal(workItemProgress(all).milestones.get('release').verified, 0);
  assert.equal(workItemProgress([preview, ui]).project.verified, 0);
  api.status = 'verified';
  api.depends_on_work_item_ids = [preview.id];
  assert.equal(workItemProgress(all).accepted.size, 0);
});
