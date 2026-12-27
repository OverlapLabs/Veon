export function uncertainWrite(err: unknown) {
  if (err instanceof Error && 'status' in err && typeof err.status === 'number') {
    return err.status === 408 || err.status >= 500;
  }
  const message = err instanceof Error ? err.message : String(err);
  return err instanceof SyntaxError ||
    /failed to fetch|networkerror|load failed|request failed:|timeout|timed out/i.test(message) ||
    /failed to (read|parse) server|HTTP (408|5\d\d)|internal server error|database error/i.test(message);
}

export function newCreationId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // A browser preview over plain HTTP may only expose getRandomValues.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (byte, i) =>
    ([4, 6, 8, 10].includes(i) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('');
}
