import type { ErrorShape } from "../../packages/gateway-protocol/src/schema/frames.js";

export const PENDING_CHAT_SEND_DEDUPE_PREFIX = "pending-chat:";

export function pendingChatSendDedupeKey(runId: string): string {
  return `${PENDING_CHAT_SEND_DEDUPE_PREFIX}${runId}`;
}

export type DedupeEntry = {
  ts: number;
  ok: boolean;
  requestIdentity?: string;
  effectAccepted?: true;
  workerResult?: import("./session-send-delivery.js").WorkerAssignment;
  retainUntilSettled?: true;
  incognito?: true;
  payload?: unknown;
  error?: ErrorShape;
};
