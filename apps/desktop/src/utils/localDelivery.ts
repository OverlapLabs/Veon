import type { LocalDelivery, LocalReceipt } from './takeaway';

export type LastAttempt = {
  status: LocalDelivery | 'changed' | 'unavailable';
  requestId: string;
  replaces?: LocalReceipt;
};

const sending = new Map<string, Promise<LastAttempt>>();

export function activeDelivery(key: string) {
  return sending.get(key);
}

// Only the short-lived in-flight request is shared across dialogs. Durable state lives in Bridge.
export function sendOnce(key: string, dispatch: () => Promise<LastAttempt>) {
  const existing = sending.get(key);
  if (existing) return existing;
  const attempt = Promise.resolve().then(dispatch).finally(() => sending.delete(key));
  sending.set(key, attempt);
  return attempt;
}

export function fromReceipt(value: LocalReceipt | null): LastAttempt | null {
  return value && { status: value.status, requestId: value.request_id };
}

export function nextAttempt(last: LastAttempt | null, repeat: boolean): Omit<LastAttempt, 'status'> | null {
  if (last?.status === 'busy') return { requestId: last.requestId, replaces: last.replaces };
  if (!last) return { requestId: crypto.randomUUID(), replaces: undefined };
  if (!repeat || (last.status !== 'delivered' && last.status !== 'unconfirmed')) return null;
  return { requestId: crypto.randomUUID(), replaces: { request_id: last.requestId, status: last.status } };
}
