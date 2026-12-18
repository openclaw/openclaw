import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { diagnosticLogger } from "../logging/diagnostic-runtime.js";
import { createReplyOperation } from "./session-controller.operation.js";
import { testing } from "./session-controller.test-support.js";
import { SESSION_WATCHDOG_CLEANUP_MS } from "./session-controller.watchdog-state.js";
import { markReplyRunStep } from "./session-controller.watchdog-step.js";

const key = "agent:main:watchdog-step";
const abortMs = 6 * 60_000;

beforeAll(async () => {
  await import("../agents/session-placement-admission.js");
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  testing.resetSessionControllerForTest();
  vi.useRealTimers();
});

it("names the after-answer step a stalled run is in at its stop and cleanup expiry", async () => {
  const operation = createReplyOperation({
    sessionKey: key,
    sessionId: "s",
    resetTriggered: false,
  });
  operation.setPhase("running");
  operation.attachBackend({ kind: "embedded", runId: "run", cancel: vi.fn() });
  const warn = vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
  try {
    vi.setSystemTime(60_000);
    markReplyRunStep(operation, "stream-settle");
    vi.setSystemTime(abortMs);
    await operation.watchdog.tick();
    expect(warn).toHaveBeenLastCalledWith(
      `reply watchdog: sessionKey=${key} action=stop reason=semantic_stall ` +
        `step=stream-settle stepMs=${abortMs - 60_000} ` +
        `lastProgress=reply_operation:queued sinceProgressMs=${abortMs}`,
    );
    const expiry = abortMs + SESSION_WATCHDOG_CLEANUP_MS;
    vi.setSystemTime(expiry);
    await operation.watchdog.tick();
    expect(warn).toHaveBeenLastCalledWith(
      `reply watchdog: sessionKey=${key} action=expire_cleanup reason=terminal_unreleased ` +
        `step=stream-settle stepMs=${expiry - 60_000} ` +
        `lastProgress=reply_operation:queued sinceProgressMs=${expiry}`,
    );
  } finally {
    warn.mockRestore();
    operation.complete();
  }
});

it("samples the pending terminal write stage when cleanup expires", async () => {
  const operation = createReplyOperation({
    sessionKey: key,
    sessionId: "s",
    resetTriggered: false,
  });
  operation.setPhase("running");
  operation.attachBackend({ kind: "embedded", runId: "run", cancel: vi.fn() });
  const warn = vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
  let pending: "lifecycle-fifo" | "lifecycle-write" = "lifecycle-fifo";
  try {
    markReplyRunStep(operation, "terminal-writes", () => [pending]);
    vi.setSystemTime(abortMs);
    await operation.watchdog.tick();
    expect(warn).toHaveBeenLastCalledWith(
      expect.stringContaining("terminalWriteWait=lifecycle-fifo"),
    );
    pending = "lifecycle-write";
    vi.setSystemTime(abortMs + SESSION_WATCHDOG_CLEANUP_MS);
    await operation.watchdog.tick();
    expect(warn).toHaveBeenLastCalledWith(
      expect.stringContaining("terminalWriteWait=lifecycle-write"),
    );
  } finally {
    warn.mockRestore();
    operation.complete();
  }
});

it.each([
  {
    name: "has no producer fence",
    fence: undefined,
    fields: "executionStarted=false producerFences=0 cleanup=returned cleanupFailures=0",
  },
  {
    name: "has a producer fence that throws",
    fence: async () => {
      throw new Error("revoke failed");
    },
    fields: "executionStarted=false producerFences=1 cleanup=threw cleanupFailures=1",
  },
])("names why cleanup stays blocked when a queued run $name", async ({ fence, fields }) => {
  const operation = createReplyOperation({
    sessionKey: key,
    sessionId: "s",
    resetTriggered: false,
  });
  if (fence) {
    operation.registerTerminalProducerFence(fence);
  }
  operation.attachBackend({ kind: "embedded", runId: "run", cancel: vi.fn() });
  const warn = vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
  try {
    const expiry = abortMs + SESSION_WATCHDOG_CLEANUP_MS;
    for (const at of [abortMs, expiry, expiry + 1_000]) {
      vi.setSystemTime(at);
      await operation.watchdog.tick();
    }
    expect(warn).toHaveBeenLastCalledWith(
      `reply watchdog: sessionKey=${key} action=blocked reason=cleanup_pending step=none ` +
        `lastProgress=reply_operation:queued sinceProgressMs=${expiry + 1_000} ` +
        `operationPhase=failed ${fields}`,
    );
  } finally {
    warn.mockRestore();
    operation.complete();
  }
});

it("writes no watchdog warning for an Incognito session", async () => {
  const operation = createReplyOperation({
    sessionKey: "agent:main:dashboard:incognito-step",
    sessionId: "private-step",
    resetTriggered: false,
  });
  operation.setPhase("running");
  operation.attachBackend({ kind: "embedded", runId: "run", cancel: vi.fn() });
  const warn = vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
  try {
    markReplyRunStep(operation, "stream-settle");
    vi.setSystemTime(abortMs);
    await operation.watchdog.tick();
    vi.setSystemTime(abortMs + SESSION_WATCHDOG_CLEANUP_MS);
    await operation.watchdog.tick();
    expect(operation.result).toMatchObject({ kind: "failed", code: "run_stalled" });
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    operation.complete();
  }
});
