import type { DecisionRecord } from '../types/protocol';
import { fromReceipt, sendOnce, type LastAttempt } from '../utils/localDelivery';
import type { HandoffPreview } from '../utils/takeaway';
import { veonClient } from './veonClient';

// Signing and private previews share the same native receipt and in-flight request.
export function deliverHandoff(key: string, preview: HandoffPreview, request: Omit<LastAttempt, 'status'>,
  decision: DecisionRecord | undefined, assigned: boolean) {
  return sendOnce(key, async () => {
    const status = await veonClient.sendLocalHandoff(
      preview, request.requestId, request.replaces,
      decision && {
        id: decision.id, version: decision.version, status: decision.status,
        draft_revision: decision.draft_revision, assigned,
      },
    ).catch((error) => String(error) === 'veon:decision-changed' ? 'changed' as const : 'unconfirmed' as const);
    if (status === 'unconfirmed') {
      const current = await veonClient.localHandoffReceipt(preview).catch(() => null);
      if (current) return fromReceipt(current)!;
    }
    return { ...request, status };
  });
}
