import assert from 'node:assert/strict';
import test from 'node:test';
import { exactRecipient } from '../src/utils/callPeople.ts';

const people = [
  { user_id: 'z1', display_name: '周明', handle: 'Zhou-mobile' },
  { user_id: 'z2', display_name: '周明', handle: 'zhou-web' },
];

test('a substring, ambiguous name, mismatched hint or duplicate alias cannot preselect a recipient', () => {
  assert.equal(exactRecipient('周', people.slice(0, 1), {}), null);
  assert.equal(exactRecipient('周明', people, {}, 'z2'), null);
  assert.equal(exactRecipient('小周', people, { z1:['小周'], z2:['小周'] }), null);
  assert.equal(exactRecipient('@zhou-web', people, {}, 'z1'), null);
  assert.equal(exactRecipient('  @zhou-MOBILE  ', people, {}), people[0]);
  assert.equal(exactRecipient('小周', people, { z2:['小周'] }), people[1]);
});
