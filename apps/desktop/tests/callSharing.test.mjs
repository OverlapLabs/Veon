import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedSummary } from '../src/utils/callSharing.ts';

test('call context is opt-in, restricted to visible text and uses the approved question as goal', () => {
  assert.equal(reviewedSummary(null,'q'), undefined);
  assert.equal(reviewedSummary('  ','q'), undefined);
  assert.deepEqual(reviewedSummary('  approved  ', 'q'), {
    participant_id:'00000000-0000-0000-0000-000000000000',
    summary:'approved', goal:'q', findings:[], contracts:[], rejected_options:[],
    open_questions:[], assumptions:[], files:[], dirty_files:[],
  });
});
