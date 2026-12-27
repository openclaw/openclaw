import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import {
  getActiveNativeAttempt,
  getEmbeddedRunAttachment,
  type ActiveEmbeddedRunAttachment,
} from "../agents/embedded-agent-runner/run-state.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { diagnosticLogger as diag } from "../logging/diagnostic.js";
import {
  getSessionControllerEntryForOperation,
  resolveReplyRunForCurrentSessionId,
} from "./session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "./session-controller.queries.js";
import {
  waitForReplyOperationOwnerSettlement,
  waitForReplyRunEndBySessionId,
} from "./session-controller.settlement.js";
import { getOperationBackendRunIds } from "./session-controller.state.js";

function sessionClaimedByOtherRun(sessionId: string, runId: string): boolean {
  const resolution = resolveReplyRunForCurrentSessionId(sessionId);
  if (resolution.kind !== "one" || getOperationBackendRunIds(resolution.operation)?.has(runId)) {
    return false;
  }
  const claim = getSessionControllerEntryForOperation(resolution.operation).mailbox?.claim;
  const runIds =
    claim?.operation === resolution.operation
      ? claim.inputs.flatMap((input) => (input.protocolRunId ? [input.protocolRunId] : []))
      : [];
  return runIds.length > 0 && !runIds.includes(runId);
}

export async function waitForCapturedSessionNativeAttemptEnd(
  sessionId: string,
  timeoutMs: number | null,
  registration: ActiveEmbeddedRunAttachment | undefined,
): Promise<boolean> {
  if (!registration) {
    return true;
  }
  const settled = Promise.all([
    registration.settlement.promise,
    registration.runCleanupSettlement,
  ]).then(() => true);
  if (timeoutMs === null) {
    return await settled;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      settled,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => {
            diag.warn(`wait timeout: sessionId=${sessionId} timeoutMs=${timeoutMs}`);
            resolve(false);
          },
          resolveTimerTimeoutMs(
            timeoutMs,
            resolveTimeoutMs("sessions.session-controller-native", 100),
            100,
          ),
        );
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function waitForSessionRunEnd(
  sessionId: string,
  timeoutMs: number | null = resolveTimeoutMs(
    "sessions.session-controller-native.session-run-end",
    15_000,
  ),
  runId?: string,
): Promise<boolean> {
  const ownOperation = runId ? findSessionControllerOperationByRunId(runId) : undefined;
  if (runId && !ownOperation && sessionClaimedByOtherRun(sessionId, runId)) {
    return true;
  }
  const handle = getActiveNativeAttempt(sessionId);
  const sessionAttachment = handle ? getEmbeddedRunAttachment(handle) : undefined;
  const attachment =
    ownOperation && sessionAttachment?.operation !== ownOperation ? undefined : sessionAttachment;
  const operation = ownOperation ?? attachment?.operation;
  const nativeSettlement = waitForCapturedSessionNativeAttemptEnd(sessionId, timeoutMs, attachment);
  const ownerSettlement = operation
    ? timeoutMs === null
      ? operation.ownerSettlement.then(() => true)
      : waitForReplyOperationOwnerSettlement(operation, timeoutMs)
    : handle
      ? Promise.resolve(true)
      : waitForReplyRunEndBySessionId(sessionId, timeoutMs);
  const [nativeSettled, ownerSettled] = await Promise.all([nativeSettlement, ownerSettlement]);
  return nativeSettled && ownerSettled;
}
