function officialPortal(raw) {
  const url = new URL(raw);
  return url.protocol === 'https:' && !url.username && !url.password &&
    (url.origin === 'https://cursor.com' || url.origin === 'https://grok.com');
}

// Exercise the packaged SDK's browser URL generator, then abort before it can poll.
// No browser, stored credentials or provider requests are needed for this check.
async function selfTest(auth) {
  const controller = new AbortController();
  let verified = false;
  try {
    await auth.login({
      apiKeyName: 'Veon', store: null, openBrowser: false, signal: controller.signal,
      onLoginUrl(url) {
        controller.abort();
        verified = officialPortal(url);
        throw new Error('Stop before authorization');
      },
    });
  } catch {
    if (verified && controller.signal.aborted) return 'ok';
  }
  throw new Error('Grok SDK self-test failed');
}

export async function run(args, auth, stdoutIsTTY) {
  if (args.length === 1 && args[0] === '--self-test') return selfTest(auth);
  if (stdoutIsTTY || args.length !== 1 || args[0] !== '--login') {
    throw new Error('Invalid arguments');
  }
  const { apiKey, apiKeyExpiresAtMs } = await auth.login({
    apiKeyName: 'Veon', store: null, openBrowser: true,
    // The SDK otherwise prints the URL on stderr when no browser can open.
    onLoginUrl(url) {
      if (!officialPortal(url)) throw new Error('Unexpected login portal');
    },
  });
  if (typeof apiKey !== 'string' || !/^[!-~]{1,4096}$/.test(apiKey) ||
      !Number.isSafeInteger(apiKeyExpiresAtMs) || apiKeyExpiresAtMs <= Date.now()) {
    throw new Error('Invalid login response');
  }
  return JSON.stringify({ apiKey, apiKeyExpiresAtMs });
}
