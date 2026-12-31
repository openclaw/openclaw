import {
  getActiveNativeAttempt,
  getEmbeddedRunAttachment,
} from "../agents/embedded-agent-runner/run-state.js";
import type { ReplyOperation } from "./session-controller.contracts.js";
import { resolveReplyRunForCurrentSessionId } from "./session-controller.identity.js";
import { waitForCapturedSessionNativeAttemptEnd } from "./session-controller.native-runtime.js";
import { waitForReplyOperationOwnerSettlement } from "./session-controller.settlement.js";

const waitForOperationEnd = (operation: ReplyOperation, timeoutMs: number | null) =>
  timeoutMs === null
    ? operation.ownerSettlement.then(() => true)
    : waitForReplyOperationOwnerSettlement(operation, timeoutMs);

export async function waitForReplyRunEndBySessionId(
  sessionId: string,
  timeoutMs: number | null,
): Promise<boolean> {
  const resolution = resolveReplyRunForCurrentSessionId(sessionId);
  if (resolution.kind === "none") {
    return true;
  }
  const operations = resolution.kind === "one" ? [resolution.operation] : resolution.operations;
  const outcomes = await Promise.all(
    operations.map((operation) => waitForOperationEnd(operation, timeoutMs)),
  );
  return outcomes.every(Boolean);
}

export async function waitForSessionRunEnd(
  sessionId: string,
  timeoutMs: number | null = 15_000,
): Promise<boolean> {
  const handle = getActiveNativeAttempt(sessionId);
  const attachment = handle ? getEmbeddedRunAttachment(handle) : undefined;
  const nativeSettlement = waitForCapturedSessionNativeAttemptEnd(sessionId, timeoutMs, attachment);
  const ownerSettlement = attachment?.operation
    ? waitForOperationEnd(attachment.operation, timeoutMs)
    : handle
      ? Promise.resolve(true)
      : waitForReplyRunEndBySessionId(sessionId, timeoutMs);
  const [nativeSettled, ownerSettled] = await Promise.all([nativeSettlement, ownerSettlement]);
  return nativeSettled && ownerSettled;
}
