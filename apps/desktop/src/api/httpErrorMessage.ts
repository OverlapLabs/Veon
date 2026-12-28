/** Show the same protocol message as the native client. A proxy may return text or HTML. */
export function httpErrorMessage(status: number, body: string): string {
  const text = body.trim();
  const fallback = `请求失败（HTTP ${status}）`;
  if (!text) return fallback;
  try {
    const parsed = JSON.parse(text);
    const message = typeof parsed === 'string' ? parsed : parsed?.message;
    return typeof message === 'string' && message.trim() ? message.trim() : fallback;
  } catch {
    if (/^[<{[]/.test(text) || text.length > 240) return fallback;
    return text;
  }
}
