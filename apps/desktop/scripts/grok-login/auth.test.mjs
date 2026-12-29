import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from './auth.mjs';

test('the SDK self-test stops inside the URL callback before browser or polling', async () => {
  for (const domain of ['cursor.com', 'grok.com']) {
    let settings;
    let continued = false;
    const result = await run(['--self-test'], {
      login(options) {
        settings = options;
        options.onLoginUrl('https://' + domain + '/login');
        continued = true;
      },
    }, true);
    assert.equal(result, 'ok');
    assert.equal(continued, false);
    assert.equal(settings.signal.aborted, true);
    assert.equal(settings.openBrowser, false);
    assert.equal(settings.store, null);
  }
});

test('self-test fails closed on an unexpected protocol, hostname or missing callback', async () => {
  for (const url of ['http://cursor.com', 'https://cursor.com.example.org', 'blob:https://grok.com/id', null]) {
    await assert.rejects(run(['--self-test'], {
      login(options) {
        if (url) options.onLoginUrl(url);
      },
    }), /self-test failed/);
  }
});

test('interactive mode uses the SDK in memory and returns only the two agreed fields', async () => {
  const response = { apiKey: 'mock-credential', apiKeyExpiresAtMs: Date.now() + 60000 };
  const auth = {
    login(options) {
      assert.equal(options.apiKeyName, 'Veon');
      assert.equal(options.openBrowser, true);
      assert.equal(options.store, null);
      options.onLoginUrl('https://cursor.com/login');
      return { ...response, email: 'unused@example.org' };
    },
  };
  assert.equal(await run(['--login'], auth, false), JSON.stringify(response));
});

test('bad arguments never invoke the SDK and malformed results are rejected', async () => {
  const never = { login: () => assert.fail('unexpected SDK call') };
  for (const args of [[], ['--other'], ['--login', '--self-test']]) {
    await assert.rejects(run(args, never, false), /Invalid arguments/);
  }
  await assert.rejects(run(['--login'], never, true), /Invalid arguments/);
  for (const result of [{}, { apiKey: 'x', apiKeyExpiresAtMs: 0 }, { apiKey: 'x\ny', apiKeyExpiresAtMs: Date.now() + 60000 }]) {
    await assert.rejects(run(['--login'], { login: () => result }, false), /Invalid login response/);
  }
});
