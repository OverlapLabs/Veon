import assert from 'node:assert/strict';
import test from 'node:test';
import { signedOut, workspaceIdentity, workspaceStatus } from '../src/utils/workspaceIdentity.ts';

function connected(user = 'lin', server_url = 'https://team.local', device_id = 'computer') {
  return {
    connected: true, server_url, device_id,
    status: { state: 'connected', ack: { user_id: user, display_name: '同名' } },
  };
}

test('reconnecting the same Bridge keeps one workspace and its subscriptions', () => {
  const session = workspaceIdentity(signedOut, connected(), true);
  const disconnected = workspaceStatus(session, { state: 'disconnected' }, true);
  const waiting = workspaceStatus(disconnected, { state: 'reconnecting', error: 'offline' });
  assert.equal(waiting.connection.connected, false);
  assert.equal(waiting.scope, session.scope);
  assert.equal(waiting.subscriber, 'lin');
  assert.equal(workspaceStatus(waiting, { state: 'connecting' }).subscriber, 'lin');
  assert.equal(workspaceIdentity(session, waiting.connection, true).subscriber, undefined);
  const back = workspaceStatus(waiting, connected().status);
  assert.deepEqual(back, session);
});

test('an explicit reconnect to the same account renews subscriptions but keeps drafts', () => {
  const session = workspaceIdentity(signedOut, connected(), true);
  const offline = workspaceStatus(session, { state: 'disconnected' });
  assert.equal(offline.subscriber, undefined);
  const back = workspaceIdentity(offline, connected('lin', 'https://team.local/'), true);
  assert.equal(back.scope, session.scope);
  assert.equal(back.activation, session.activation + 1);
});

test('switching identity clears the old workspace before new room data arrives', () => {
  const session = workspaceIdentity(signedOut, connected(), true);
  const offline = workspaceStatus(session, { state: 'disconnected' });
  for (const next of [connected('zhou'), connected('lin', 'https://other.local'), connected('lin', undefined, 'other')]) {
    const login = workspaceIdentity(offline, next, true);
    assert.notEqual(login.scope, session.scope);
    assert.equal(login.connection, next);
  }
  assert.notEqual(workspaceStatus(offline, connected('zhou').status).scope, session.scope);
  assert.equal(workspaceStatus(signedOut, connected().status), signedOut);
});
