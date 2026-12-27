import assert from 'node:assert/strict';
import test from 'node:test';
import { localDay, projectAccess } from '../src/utils/projectAccess.ts';

test('project capabilities match role and lifecycle restrictions', () => {
  const project = { created_by: 'admin', status: 'active', members:
    ['reviewer', 'member', 'viewer'].map((role) => ({ user_id: role, role })) };
  const access = (id) => projectAccess(project, id);
  assert.ok(access('admin').manage);
  assert.ok(access('member').edit && !access('member').review);
  assert.ok(access('reviewer').review && !access('reviewer').edit);
  assert.ok(!access('viewer').evidence && !access('other').edit);
  for (const status of ['completed', 'archived']) {
    project.status = status;
    assert.ok(access('admin').owner && !access('admin').manage);
    assert.ok(!access('member').edit && !access('reviewer').evidence);
  }
  assert.equal(localDay(new Date(2026, 0, 3, 23)), '2026-01-03');
});
