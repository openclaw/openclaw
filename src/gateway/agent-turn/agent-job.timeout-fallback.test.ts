import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_RUN_RESTART_ABORT_STOP_REASON } from "../../agents/run-termination.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { clearAndRestoreTimers } from "../../test-utils/mock-cleanup.js";
import { waitForAgentJob } from "./agent-job.js";

const HARD_TIMEOUT_PHASES = ["preflight", "provider", "post_turn"] as const;
const NON_HARD_TIMEOUTS = [
  {
    label: "soft queue timeout",
    data: { timeoutPhase: "queue" },
  },
] as const;

let runSequence = 0;

const restartCancellation = {
  aborted: true,
  stopReason: AGENT_RUN_RESTART_ABORT_STOP_REASON,
  error: "Restart interrupted the run",
};
const rpcCancellation = { aborted: true, stopReason: "rpc", error: "RPC cancelled the run" };
const providerTimeout = {
  aborted: true,
  stopReason: "timeout",
  timeoutPhase: "provider",
  providerStarted: true,
};
const providerFailure = { ...providerTimeout, error: "Provider timed out" };
const restartOutcome = {
  status: "error",
  stopReason: AGENT_RUN_RESTART_ABORT_STOP_REASON,
  error: "Restart interrupted the run",
};
const rpcOutcome = { status: "error", stopReason: "rpc", error: "RPC cancelled the run" };
const timeoutOutcome = { status: "timeout", stopReason: "timeout", timeoutPhase: "provider" };

function emitLifecycle(runId: string, data: Record<string, unknown>) {
  emitAgentEvent({ runId, stream: "lifecycle", data });
}

async function resolveOuterTimeoutRace(data: Readonly<Record<string, unknown>>) {
  const runId = `run-timeout-fallback-${runSequence++}`;
  const waitPromise = waitForAgentJob({
    runId,
    timeoutMs: 5_000,
  });

  emitLifecycle(runId, { phase: "start", startedAt: 1_000 });
  emitLifecycle(runId, {
    phase: "end",
    startedAt: 1_000,
    endedAt: 1_100,
    aborted: true,
    ...data,
  });

  await vi.advanceTimersByTimeAsync(6_000);
  return await waitPromise;
}

describe("waitForAgentJob timeout fallback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(clearAndRestoreTimers);

  it("releases a pending local follow-up poll when its scope drains", async () => {
    const scope = new AsyncWorkScope();
    const wait = scope.track(() =>
      waitForAgentJob({ runId: "local-follow-up-pending", source: "agent", timeoutMs: 600_000 }),
    );
    expect(scope.hasPendingWork).toBe(true);
    await scope.drain();
    await expect(wait).resolves.toBeNull();
    expect(scope.hasPendingWork).toBe(false);
  });

  it("includes a slow restored-completion read in the wait deadline", async () => {
    const seen = vi.fn();
    const wait = waitForAgentJob({
      runId: "slow-restored-completion",
      timeoutMs: 10,
      canRestoreCompletion: () => true,
      readRestoredCompletion: () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ status: "ok" }), 80);
        }),
    }).then(seen);
    await vi.advanceTimersByTimeAsync(10);
    expect(seen).toHaveBeenCalledWith(null);
    await vi.advanceTimersByTimeAsync(70);
    await wait;
    expect(seen).toHaveBeenCalledTimes(1);
  });

  for (const phase of HARD_TIMEOUT_PHASES) {
    it(`forwards a pending ${phase} hard timeout`, async () => {
      await expect(resolveOuterTimeoutRace({ timeoutPhase: phase })).resolves.toMatchObject({
        status: "timeout",
        timeoutPhase: phase,
        startedAt: 1_000,
        endedAt: 1_100,
      });
    });
  }

  for (const scenario of NON_HARD_TIMEOUTS) {
    it(`does not forward a ${scenario.label}`, async () => {
      await expect(resolveOuterTimeoutRace(scenario.data)).resolves.toBeNull();
    });
  }

  it("publishes exhausted fallback provider timeouts without waiting for retry grace", async () => {
    const runId = `run-timeout-fallback-exhausted-provider-${runSequence++}`;
    const waitPromise = waitForAgentJob({ runId, timeoutMs: 1_000 });

    emitLifecycle(runId, { phase: "start", startedAt: 1_000 });
    emitLifecycle(runId, {
      phase: "error",
      startedAt: 1_000,
      endedAt: 1_100,
      ...providerTimeout,
      error: "All model fallback candidates failed",
      fallbackExhaustedFailure: true,
    });

    const terminalTimeout = {
      status: "timeout",
      startedAt: 1_000,
      endedAt: 1_100,
      stopReason: "timeout",
      timeoutPhase: "provider",
      providerStarted: true,
      error: "All model fallback candidates failed",
    };
    await expect(waitForAgentJob({ runId, timeoutMs: 0 })).resolves.toMatchObject(terminalTimeout);
    await expect(waitPromise).resolves.toMatchObject(terminalTimeout);
  });

  it.each([undefined, "the agent made no progress, so OpenClaw stopped it"])(
    "reports a stopped run as aborted with reason %s",
    async (error) => {
      const runId = `run-stopped-${runSequence++}`;
      const waitPromise = waitForAgentJob({ runId, timeoutMs: 1_000 });
      emitLifecycle(runId, { phase: "start", startedAt: 1_000 });
      emitLifecycle(runId, {
        phase: "end",
        startedAt: 1_000,
        endedAt: 1_100,
        aborted: true,
        stopReason: "aborted",
        ...(error ? { error } : {}),
      });
      await expect(waitPromise).resolves.toMatchObject({
        status: "error",
        stopReason: "aborted",
        error: error ?? "agent run aborted",
      });
    },
  );

  it("keeps retryable lifecycle failures pending for the full retry grace", async () => {
    const runId = `run-timeout-fallback-retryable-${runSequence++}`;
    const waitPromise = waitForAgentJob({ runId, timeoutMs: 5_000 });

    emitLifecycle(runId, { phase: "start", startedAt: 1_000 });
    emitLifecycle(runId, {
      phase: "error",
      startedAt: 1_000,
      endedAt: 1_100,
      error: "Retryable provider failure",
    });

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(waitPromise).resolves.toMatchObject({
      status: "timeout",
      error: "Retryable provider failure",
      pendingError: true,
    });

    await vi.advanceTimersByTimeAsync(10_000);
    await expect(waitForAgentJob({ runId, timeoutMs: 0 })).resolves.toMatchObject({
      status: "error",
      endedAt: 1_100,
      error: "Retryable provider failure",
    });
  });

  it("publishes a later lifecycle failure after an aborted end at retry grace", async () => {
    const runId = `run-timeout-fallback-aborted-end-${runSequence++}`;
    let terminalOutcome: Awaited<ReturnType<typeof waitForAgentJob>> | undefined;
    const waitPromise = waitForAgentJob({ runId, timeoutMs: 20_000 }).then((outcome) => {
      terminalOutcome = outcome;
      return outcome;
    });

    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: 1_000 } });
    emitLifecycle(runId, { phase: "end", startedAt: 1_000, endedAt: 1_100, aborted: true });
    emitLifecycle(runId, {
      phase: "error",
      startedAt: 1_000,
      endedAt: 1_200,
      error: "final error",
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(terminalOutcome).toMatchObject({
      status: "error",
      endedAt: 1_200,
      error: "final error",
    });
    await expect(waitPromise).resolves.toMatchObject({ status: "error", endedAt: 1_200 });
  });

  it.each([2])(
    "keeps an active waiter open across %i expired retryable failure grace periods",
    async (failureCount) => {
      const runId = `run-timeout-fallback-late-recovery-${runSequence++}`;
      let settled = false;
      const waitPromise = waitForAgentJob({ runId, timeoutMs: 60_000 }).then((outcome) => {
        settled = true;
        return outcome;
      });

      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: 1_000 } });
      for (let attempt = 0; attempt < failureCount; attempt += 1) {
        emitLifecycle(runId, {
          phase: "error",
          startedAt: 1_000,
          endedAt: 1_100 + attempt,
          error: `Retryable provider failure ${attempt + 1}`,
        });
        await vi.advanceTimersByTimeAsync(15_000);
        expect(settled).toBe(false);
      }

      emitLifecycle(runId, { phase: "end", startedAt: 1_000, endedAt: 40_000 });

      await expect(waitPromise).resolves.toMatchObject({ status: "ok", endedAt: 40_000 });
      await expect(waitForAgentJob({ runId, timeoutMs: 0 })).resolves.toMatchObject({
        status: "ok",
        endedAt: 40_000,
      });
    },
  );

  it("returns an expired retryable failure only at the active waiter's own deadline", async () => {
    const runId = `run-timeout-fallback-expired-wait-${runSequence++}`;
    let settled = false;
    const waitPromise = waitForAgentJob({ runId, timeoutMs: 20_000 }).then((outcome) => {
      settled = true;
      return outcome;
    });

    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: 1_000 } });
    emitLifecycle(runId, { phase: "error", endedAt: 1_100, error: "Retryable provider failure" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(waitPromise).resolves.toMatchObject({
      status: "error",
      endedAt: 1_100,
      error: "Retryable provider failure",
    });
    await expect(waitForAgentJob({ runId, timeoutMs: 0 })).resolves.toMatchObject({
      status: "error",
      error: "Retryable provider failure",
    });
  });

  it("keeps a waiter admitted after retry grace open for the same authoritative outcome", async () => {
    const runId = `run-timeout-fallback-late-waiter-${runSequence++}`;
    const firstWait = waitForAgentJob({ runId, timeoutMs: 60_000 });
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: 1_000 } });
    emitLifecycle(runId, { phase: "error", endedAt: 1_100, error: "Retryable provider failure" });
    await vi.advanceTimersByTimeAsync(15_000);

    let laterWaitSettled = false;
    const laterWait = waitForAgentJob({ runId, timeoutMs: 30_000 }).then((outcome) => {
      laterWaitSettled = true;
      return outcome;
    });
    await Promise.resolve();
    expect(laterWaitSettled).toBe(false);

    emitLifecycle(runId, { phase: "end", startedAt: 1_000, endedAt: 20_000 });
    await expect(Promise.all([firstWait, laterWait])).resolves.toEqual([
      expect.objectContaining({ status: "ok" }),
      expect.objectContaining({ status: "ok" }),
    ]);
  });

  it("keeps a second waiter alive when the first expires after retry grace", async () => {
    const runId = `run-timeout-fallback-two-waiters-${runSequence++}`;
    const earlyWait = waitForAgentJob({ runId, timeoutMs: 20_000 });
    const lateWait = waitForAgentJob({ runId, timeoutMs: 60_000 });
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: 1_000 } });
    emitLifecycle(runId, { phase: "error", endedAt: 1_100, error: "Retryable provider failure" });

    await vi.advanceTimersByTimeAsync(20_000);
    await expect(earlyWait).resolves.toMatchObject({ status: "error" });
    emitLifecycle(runId, { phase: "end", startedAt: 1_000, endedAt: 25_000 });
    await expect(lateWait).resolves.toMatchObject({ status: "ok", endedAt: 25_000 });
  });

  it.each(["blocked"] as const)(
    "does not keep a %s lifecycle failure pending beyond the terminal grace",
    async (livenessState) => {
      const runId = `run-timeout-fallback-definitive-${livenessState}-${runSequence++}`;
      const waitPromise = waitForAgentJob({ runId, timeoutMs: 60_000 });

      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: 1_000 } });
      emitLifecycle(runId, { phase: "error", endedAt: 1_100, livenessState });

      await vi.advanceTimersByTimeAsync(15_000);
      await expect(waitPromise).resolves.toMatchObject({ status: "error", livenessState });
    },
  );

  it.each([
    {
      label: "restart cancellation before a provider timeout",
      initial: restartCancellation,
      final: providerTimeout,
      expected: restartOutcome,
    },
    {
      label: "restart cancellation before an exhausted failure",
      initial: restartCancellation,
      final: {},
      expected: restartOutcome,
    },
    {
      label: "provider timeout before an exhausted failure",
      initial: providerFailure,
      final: {},
      expected: {
        ...timeoutOutcome,
        providerStarted: true,
        error: "Provider timed out",
      },
    },
  ])("preserves pending error-phase $label", async ({ initial, final, expected }) => {
    const runId = `run-timeout-fallback-pending-error-${runSequence++}`;

    emitLifecycle(runId, { phase: "start", startedAt: 1_000 });
    emitLifecycle(runId, { phase: "error", startedAt: 1_000, endedAt: 1_100, ...initial });

    const waitPromise = waitForAgentJob({
      runId,
      timeoutMs: 1_000,
    });
    emitLifecycle(runId, {
      phase: "error",
      startedAt: 1_000,
      endedAt: 1_200,
      error: "All model fallback candidates failed",
      ...final,
      fallbackExhaustedFailure: true,
    });

    const terminalOutcome = { ...expected, startedAt: 1_000, endedAt: 1_100 };
    await expect(waitForAgentJob({ runId, timeoutMs: 0 })).resolves.toMatchObject(terminalOutcome);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(waitPromise).resolves.toMatchObject(terminalOutcome);
  });

  it.each([
    {
      label: "restart error before a later provider end",
      first: { phase: "error", endedAt: 1_100, ...restartCancellation },
      second: { phase: "end", endedAt: 1_200, ...providerTimeout },
      expected: { ...restartOutcome, endedAt: 1_100 },
    },
    {
      label: "RPC cancellation error before a later provider end",
      first: { phase: "error", endedAt: 1_100, ...rpcCancellation },
      second: { phase: "end", endedAt: 1_200, ...providerTimeout },
      expected: { ...rpcOutcome, endedAt: 1_100 },
    },
    {
      label: "provider timeout error before a later provider end",
      first: { phase: "error", endedAt: 1_100, ...providerFailure },
      second: { phase: "end", endedAt: 1_200, ...providerTimeout },
      expected: {
        ...timeoutOutcome,
        endedAt: 1_100,
        providerStarted: true,
        error: "Provider timed out",
      },
    },
    {
      label: "restart error after an earlier provider end",
      first: { phase: "error", endedAt: 1_200, ...restartCancellation },
      second: { phase: "end", endedAt: 1_100, ...providerTimeout },
      expected: { ...timeoutOutcome, endedAt: 1_100 },
    },
    {
      label: "provider end before a later restart error",
      first: { phase: "end", endedAt: 1_100, ...providerTimeout },
      second: { phase: "error", endedAt: 1_200, ...restartCancellation },
      expected: { ...timeoutOutcome, endedAt: 1_100 },
    },
    {
      label: "provider end after an earlier RPC cancellation error",
      first: { phase: "end", endedAt: 1_200, ...providerTimeout },
      second: { phase: "error", endedAt: 1_100, ...rpcCancellation },
      expected: { ...rpcOutcome, endedAt: 1_100 },
    },
  ])("preserves canonical terminal precedence for $label", async ({ first, second, expected }) => {
    const runId = `run-timeout-fallback-cross-phase-${runSequence++}`;
    const waitPromise = waitForAgentJob({ runId, timeoutMs: 5_000 });

    emitLifecycle(runId, { phase: "start", startedAt: 1_000 });
    emitLifecycle(runId, { startedAt: 1_000, ...first });
    const freshWaitPromise = waitForAgentJob({
      runId,
      timeoutMs: 5_000,
    });
    emitLifecycle(runId, { startedAt: 1_000, ...second });

    await vi.advanceTimersByTimeAsync(5_000);
    const terminalOutcome = { startedAt: 1_000, pendingError: undefined, ...expected };
    await expect(waitPromise).resolves.toMatchObject(terminalOutcome);
    await expect(freshWaitPromise).resolves.toMatchObject(terminalOutcome);
    await expect(waitForAgentJob({ runId, timeoutMs: 0 })).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(waitForAgentJob({ runId, timeoutMs: 0 })).resolves.toMatchObject(expected);
  });

  it("preserves earlier cancellation over an exhausted fallback provider timeout", async () => {
    const runId = `run-timeout-fallback-exhausted-cancelled-${runSequence++}`;

    emitLifecycle(runId, { phase: "start", startedAt: 1_000 });
    emitLifecycle(runId, {
      phase: "end",
      startedAt: 1_000,
      endedAt: 1_050,
      aborted: true,
      stopReason: "rpc",
    });
    emitLifecycle(runId, {
      phase: "error",
      startedAt: 1_000,
      endedAt: 1_100,
      ...providerTimeout,
      error: "All model fallback candidates failed",
      fallbackExhaustedFailure: true,
    });

    await expect(waitForAgentJob({ runId, timeoutMs: 0 })).resolves.toMatchObject({
      status: "error",
      endedAt: 1_050,
      stopReason: "rpc",
    });
  });
});
