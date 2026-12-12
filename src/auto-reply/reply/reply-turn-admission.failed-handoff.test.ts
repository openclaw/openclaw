import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { resetDiagnosticRunActivityForTest } from "../../logging/diagnostic-run-activity.js";
import { resetCommandQueueStateForTest } from "../../process/command-queue.test-support.js";
import {
  isReplyRunSuccessorAdmissionBlocked,
  registerReplyOperationSuccessorBarrier,
} from "../../sessions/session-controller.barriers.js";
import { REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS } from "../../sessions/session-controller.js";
import { testing } from "../../sessions/session-controller.test-support.js";
import { createTestReplyOperation } from "./reply-run-registry.test-helpers.js";
import { admitReplyTurn } from "./reply-turn-admission.js";

type Admission = Awaited<ReturnType<typeof admitReplyTurn>>;

function fenceAfterClear(sessionKey: string, start: () => Promise<unknown>) {
  const operation = createTestReplyOperation({ sessionKey, sessionId: `${sessionKey}:old` });
  registerReplyOperationSuccessorBarrier({
    operation,
    sessionId: operation.sessionId,
    sessionKeys: [operation.key],
    start,
    deferUntilClear: true,
  });
  operation.complete();
  return operation;
}

function admitVisible(sessionKey: string) {
  let result: Admission | undefined;
  const admission = admitReplyTurn({
    sessionKey,
    sessionId: `${sessionKey}:next`,
    kind: "visible",
    resetTriggered: false,
  }).then((value) => {
    result = value;
    return value;
  });
  return { admission, current: () => result };
}

describe("visible turn behind a successor fence", () => {
  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    testing.resetSessionControllerForTest();
    resetCommandQueueStateForTest();
    resetDiagnosticRunActivityForTest();
    vi.restoreAllMocks();
  });

  it("ends with a visible skip when the owner handoff never settles", async () => {
    vi.useFakeTimers();
    const sessionKey = "agent:main:dashboard:hung-handoff";
    // A borrower release joins every request it accepted; one hung request keeps it pending.
    const hungRelease = createDeferred();
    fenceAfterClear(sessionKey, () => hungRelease.promise);
    expect(isReplyRunSuccessorAdmissionBlocked(sessionKey)).toBe(true);

    const next = admitVisible(sessionKey);
    await vi.advanceTimersByTimeAsync(REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS + 1_000);

    expect(next.current()).toEqual({ status: "skipped", reason: "active-run" });
    // The fence stays closed: no caller may observe a partial release.
    expect(isReplyRunSuccessorAdmissionBlocked(sessionKey)).toBe(true);
    hungRelease.resolve();
  });

  it("ends with a visible skip when the owner handoff rejects", async () => {
    vi.useFakeTimers();
    const sessionKey = "agent:main:dashboard:rejected-handoff";
    const failedRelease = createDeferred();
    fenceAfterClear(sessionKey, () => failedRelease.promise);
    failedRelease.reject(new Error("synthetic handoff failure"));
    await Promise.allSettled([failedRelease.promise]);

    const next = admitVisible(sessionKey);
    await vi.advanceTimersByTimeAsync(REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS + 1_000);

    expect(next.current()).toEqual({ status: "skipped", reason: "active-run" });
    expect(isReplyRunSuccessorAdmissionBlocked(sessionKey)).toBe(true);
  });

  it("still admits the visible turn when the handoff settles within the bound", async () => {
    vi.useFakeTimers();
    const sessionKey = "agent:main:dashboard:slow-handoff";
    const release = createDeferred();
    fenceAfterClear(sessionKey, () => release.promise);

    const next = admitVisible(sessionKey);
    await vi.advanceTimersByTimeAsync(REPLY_RUN_IDLE_SETTLE_TIMEOUT_MS - 5_000);
    expect(next.current()).toBeUndefined();
    release.resolve();
    await vi.advanceTimersByTimeAsync(10);

    const admitted = await next.admission;
    expect(admitted.status).toBe("owned");
    if (admitted.status === "owned") {
      admitted.operation.complete();
    }
  });
});
