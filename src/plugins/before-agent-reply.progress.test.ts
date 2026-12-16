import { afterEach, describe, expect, it, vi } from "vitest";
import { withReleasableExecutionCapacity } from "../agents/embedded-agent-runner/run/execution-capacity.js";
import {
  closeDiagnosticEmbeddedRunOwner,
  createDiagnosticEmbeddedRunOwner,
} from "../logging/diagnostic-run-activity.js";
import { enqueueCommandInLane, getCommandLaneSnapshot } from "../process/command-queue.js";
import { createSessionControllerWatchdog } from "../sessions/session-controller.watchdog.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runBeforeAgentReplyForTurn } from "./before-agent-reply.js";
import { initializeGlobalHookRunner, resetGlobalHookRunner } from "./hook-runner-global.js";
import type { PluginHookAgentContext } from "./hook-types.js";
import { createMockPluginRegistry } from "./hooks.test-fixtures.js";

describe("runBeforeAgentReplyForTurn semantic progress", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetGlobalHookRunner();
  });

  function installHook(
    handler: (
      event: { cleanedBody: string },
      ctx: PluginHookAgentContext,
    ) => Promise<{ handled: true; reason: string } | undefined>,
  ) {
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_agent_reply",
          handler: (event: unknown, ctx: unknown) =>
            handler(event as { cleanedBody: string }, ctx as PluginHookAgentContext),
          eligibleTriggers: ["cron", "heartbeat"],
        },
      ]),
    );
  }

  it("keeps a long-running hook alive past 360s via watchdog binding and rejects post-settlement renewals", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    let stoppedReason: string | undefined;
    const watchdog = createSessionControllerWatchdog({
      startedAtMs: 0,
      isCurrent: () => stoppedReason === undefined,
      readPhase: () => (stoppedReason === undefined ? "active" : "terminal"),
      requestStop: (effect) => {
        stoppedReason = effect.reason;
        return "settled";
      },
      expireCleanup: () => "settled",
    });

    const assertCurrent = () => {
      if (stoppedReason !== undefined) {
        throw new Error(`stopped:${stoppedReason}`);
      }
    };
    const onProgress = vi.fn();

    let retainedReportProgress: ((detail?: string) => void) | undefined;
    installHook(async (_event, ctx) => {
      retainedReportProgress = ctx.reportProgress;
      // Simulate an 18-workspace fleet sweep (~396s total, 22s per workspace)
      for (let i = 0; i < 18; i++) {
        await vi.advanceTimersByTimeAsync(22_000);
        const decision = watchdog.decide(Date.now());
        if (decision.action === "stop") {
          stoppedReason = decision.reason;
          return undefined;
        }
        ctx.reportProgress?.("dreaming:workspace_done");
      }
      return { handled: true, reason: "memory-core: short-term dreaming processed" };
    });

    try {
      const result = await runBeforeAgentReplyForTurn({
        runId: "run-dreaming-fleet",
        trigger: "cron",
        assertCurrent,
        onProgress,
        watchdog,
        event: { cleanedBody: "__openclaw_memory_core_short_term_promotion_dream__" },
        context: {
          runId: "run-dreaming-fleet",
          sessionId: "sess-1",
          sessionKey: "agent:main:cron:dreaming",
          trigger: "cron",
        },
      });

      expect(stoppedReason).toBeUndefined();
      expect(result).toEqual({
        handled: true,
        reason: "memory-core: short-term dreaming processed",
      });
      expect(onProgress).toHaveBeenCalledTimes(18);
      expect(typeof retainedReportProgress).toBe("function");

      // Boundary: retained callback after hook settlement must be a strict no-op
      const settledAt = Date.now();
      await vi.advanceTimersByTimeAsync(350_000);
      retainedReportProgress?.("late:after-settle");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(Date.now() - settledAt).toBe(370_000);
      expect(onProgress).toHaveBeenCalledTimes(18);
      expect(watchdog.decide(Date.now())).toMatchObject({
        action: "stop",
        reason: "semantic_stall",
      });
    } finally {
      watchdog.close();
    }
  });

  it("reacquires capacity after timeout and rejects late progress while the sibling stalls", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const firstGate = createDeferredCore();
    const secondGate = createDeferredCore();
    const onProgress = vi.fn();
    let firstContext: PluginHookAgentContext | undefined;
    let firstReportProgress: PluginHookAgentContext["reportProgress"];
    let secondEntered = false;
    let stoppedReason: string | undefined;
    const firstWork = firstGate.promise.then(() => {
      firstReportProgress?.("late:captured");
      firstContext?.reportProgress?.("late:context");
    });
    const watchdog = createSessionControllerWatchdog({
      startedAtMs: 0,
      isCurrent: () => stoppedReason === undefined,
      readPhase: () => (stoppedReason === undefined ? "active" : "terminal"),
      requestStop: (effect) => {
        stoppedReason = effect.reason;
        return "settled";
      },
      expireCleanup: () => "settled",
    });
    watchdog.start();
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_agent_reply",
          pluginId: "timed-out-handler",
          priority: 10,
          timeoutMs: 5,
          handler: (_event, ctx) => {
            firstContext = ctx as PluginHookAgentContext;
            firstReportProgress = firstContext.reportProgress;
            return firstContext.hookInvocation?.waitFor?.(() => firstWork) ?? firstWork;
          },
        },
        {
          hookName: "before_agent_reply",
          pluginId: "live-sibling",
          handler: (_event, ctx) => {
            secondEntered = true;
            (ctx as PluginHookAgentContext).reportProgress?.("active:sibling");
            return secondGate.promise.then(() => ({ handled: true }));
          },
        },
      ]),
    );
    const params = {
      runId: "run-handler-timeout",
      trigger: "cron",
      watchdog,
      onProgress,
      assertCurrent: () => {
        if (stoppedReason) {
          throw new Error(`stopped:${stoppedReason}`);
        }
      },
      event: { cleanedBody: "run the scheduled sweep" },
      context: { runId: "run-handler-timeout", sessionId: "session-handler-timeout" },
    };
    const lane = "reply-hook-timeout";
    const releaseLane = createDeferredCore();
    const dispatch = withReleasableExecutionCapacity(
      (ticket) => enqueueCommandInLane(lane, ticket),
      () => runBeforeAgentReplyForTurn(params),
    );
    const otherRun = enqueueCommandInLane(lane, () => releaseLane.promise);
    const settled = Promise.allSettled([dispatch, firstWork, otherRun]);
    try {
      await vi.advanceTimersByTimeAsync(5);
      expect(getCommandLaneSnapshot(lane)).toMatchObject({ activeCount: 1, queuedCount: 1 });
      expect(secondEntered).toBe(false);
      releaseLane.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(secondEntered).toBe(true);
      expect(onProgress).toHaveBeenCalledExactlyOnceWith("active:sibling");
      await vi.advanceTimersByTimeAsync(350_000 - 5);
      firstReportProgress?.("late:captured");
      firstContext?.reportProgress?.("late:context");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(stoppedReason).toBe("semantic_stall");
      expect(onProgress).toHaveBeenCalledExactlyOnceWith("active:sibling");
    } finally {
      releaseLane.resolve();
      firstGate.resolve();
      secondGate.resolve();
      await settled;
      watchdog.close();
    }
  });

  it("still stops a genuinely stalled hook with semantic_stall after 360s via diagnosticOwner", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    let stoppedReason: string | undefined;
    const watchdog = createSessionControllerWatchdog({
      startedAtMs: 0,
      isCurrent: () => stoppedReason === undefined,
      readPhase: () => (stoppedReason === undefined ? "active" : "terminal"),
      requestStop: (effect) => {
        stoppedReason = effect.reason;
        return "settled";
      },
      expireCleanup: () => "settled",
    });
    const assertCurrent = () => {
      if (stoppedReason !== undefined) {
        throw new Error(`stopped:${stoppedReason}`);
      }
    };
    const owner = createDiagnosticEmbeddedRunOwner({
      runId: "run-dreaming-stall",
      sessionId: "sess-2",
      sessionKey: "agent:main:cron:dreaming-stall",
      watchdogAttempt: watchdog.attachAttempt({ assertCurrent }),
    });

    installHook(async (_event, ctx) => {
      await vi.advanceTimersByTimeAsync(22_000);
      ctx.reportProgress?.("dreaming:workspace_done");
      await vi.advanceTimersByTimeAsync(370_000);
      const decision = watchdog.decide(Date.now());
      if (decision.action === "stop") {
        stoppedReason = decision.reason;
      }
      ctx.reportProgress?.("dreaming:after_stop");
      return { handled: true, reason: "late" };
    });

    try {
      await expect(
        runBeforeAgentReplyForTurn({
          runId: "run-dreaming-stall",
          trigger: "cron",
          assertCurrent,
          diagnosticOwner: owner,
          event: { cleanedBody: "__openclaw_memory_core_short_term_promotion_dream__" },
          context: {
            runId: "run-dreaming-stall",
            sessionId: "sess-2",
            sessionKey: "agent:main:cron:dreaming-stall",
            trigger: "cron",
          },
        }),
      ).rejects.toThrow("stopped:semantic_stall");
      expect(stoppedReason).toBe("semantic_stall");
    } finally {
      closeDiagnosticEmbeddedRunOwner(owner);
      watchdog.close();
    }
  });
});
