import type { ErrorShape } from "../../packages/gateway-protocol/src/schema/frames.js";

export const PENDING_CHAT_SEND_DEDUPE_PREFIX = "pending-chat:";

export function pendingChatSendDedupeKey(runId: string): string {
  return `${PENDING_CHAT_SEND_DEDUPE_PREFIX}${runId}`;
}

// Dedupe entries cache recent request results so repeated gateway calls can
// replay the same success/error payload without re-running the method.
export type DedupeEntry = {
  ts: number;
  ok: boolean;
  /** Optional effectful-request fingerprint for methods with caller-supplied operation ids. */
  requestIdentity?: string;
  /** The request crossed its effect owner's acceptance boundary. */
  effectAccepted?: true;
  /** The live request will release this entry on exit; TTL starts at settlement. */
  retainUntilSettled?: true;
  /** Retain source privacy for diagnostic replay after the live session binding is gone. */
  incognito?: true;
  payload?: unknown;
  error?: ErrorShape;
};
