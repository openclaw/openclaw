import { WorkerTaskError } from "@openclaw/worker-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { getPreparedModelRuntimeHostThawEpoch } from "../agents/prepared-model-runtime.lifecycle.js";
import { WorktreeGcProgress } from "../agents/worktrees/gc-progress.js";
import { formatWorktreeGcResult } from "../agents/worktrees/gc-result.js";
import { WORKTREE_GC_INTERVAL_MS } from "../agents/worktrees/service.js";
import { SqliteSessionMutationConflictError } from "../config/sessions/session-mutation-conflict-error.js";
import * as subagentArchive from "../config/sessions/session-subagent-archive.js";
import * as sessionTargets from "../config/sessions/targets-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  isGatewayWorkAdmissionClosed,
  onGatewaySuspendAdmissionChange,
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../process/gateway-work-admission.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { trackSessionControllerSourceWork } from "../sessions/session-controller.mailbox.js";
import { rpcSourceTesting } from "../sessions/session-lifecycle-admission.test-support.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { registerChatAbortController } from "./chat-abort.js";
import type { HealthSummary } from "./health/types.js";
import { DEDUPE_MAX, DEDUPE_TTL_MS, TICK_INTERVAL_MS } from "./server-constants.js";
import { startGatewayMaintenanceTimers } from "./server-maintenance.js";
import { createChannelThawScenario } from "./server-maintenance.thaw.test-support.js";
import { pendingChatSendDedupeKey } from "./server-shared.js";
import { prepareGatewayWorktreeMaintenance } from "./server-worktree-maintenance.js";
import { createGatewayMaintenanceStateForTest } from "./test-helpers.maintenance-state.js";
import * as worktreeMaintenance from "./worktree-maintenance.js";

const {
  cleanOldMediaMock,
  pruneOutboundMediaMock,
  prunePlaybackTranscodeCacheMock,
  cleanupManagedOutgoingMediaRecordsMock,
  startDevicePairSetupMaintenanceMock,
  pruneToolUsageMock,
} = vi.hoisted(() => ({
  cleanOldMediaMock: vi.fn(async () => {}),
  pruneOutboundMediaMock: vi.fn(async () => {}),
  prunePlaybackTranscodeCacheMock: vi.fn(async () => {}),
  cleanupManagedOutgoingMediaRecordsMock: vi.fn(async () => {}),
  startDevicePairSetupMaintenanceMock: vi.fn(async () => 0),
  pruneToolUsageMock: vi.fn(async (_input: { now: number; assertCurrent: () => void }) => {}),
}));

// mock-isolation: In-memory maintenance timers must not start the device expiry worker.
vi.mock("../infra/device-bootstrap.js", () => ({
  startDevicePairSetupMaintenance: startDevicePairSetupMaintenanceMock,
}));

// mock-isolation: Fake timers cannot settle the file worker; saved output has its own maintenance test.
vi.mock("../infra/saved-output-cleanup.js", () => ({ cleanSavedOutput: async () => {} }));

vi.mock("../media/store.js", async () => {
  const actual = await vi.importActual<typeof import("../media/store.js")>("../media/store.js");
  return {
    ...actual,
    cleanOldMedia: cleanOldMediaMock,
    pruneOutboundMedia: pruneOutboundMediaMock,
    prunePlaybackTranscodeCache: prunePlaybackTranscodeCacheMock,
  };
});

// mock-isolation: Timer fixtures control managed cleanup while retaining the real lazy owner path.
vi.mock("./managed-image-attachments.js", () => ({
  cleanupManagedOutgoingMediaRecords: cleanupManagedOutgoingMediaRecordsMock,
}));

// mock-isolation: The scheduler owns cadence and cancellation; worker retention has its database-boundary proof.
vi.mock("../config/sessions/tool-usage.js", () => ({
  pruneRegisteredAgentToolUsage: pruneToolUsageMock,
}));

const MEDIA_CLEANUP_TTL_MS = 24 * 60 * 60_000;
function createMaintenanceTimerDeps(
  restartRunningChannels?: (shouldContinue: () => boolean) => Promise<boolean>,
) {
  return {
    ...createGatewayMaintenanceStateForTest({ restartRunningChannels }),
    logHealth: { info: vi.fn(), error: vi.fn() },
    runDeliveryQueueMediaGc: vi.fn(async () => undefined),
  };
}

type MaintenanceTimerDeps = ReturnType<typeof createMaintenanceTimerDeps>;

async function createThawScenario() {
  const clock = createGatewaySchedulerClock();
  let nowMs = 0;
  let cpuUsage = { user: 0, system: 0 };
  vi.spyOn(process, "cpuUsage").mockImplementation(() => cpuUsage);
  const state: { restartReason?: "active-work" | "channel-restart-incomplete" } = {};
  let suspension: ReturnType<typeof tryBeginGatewaySuspendAdmission>;
  const restartRunningChannels = vi.fn(
    async (_shouldContinue: () => boolean) => state.restartReason !== "channel-restart-incomplete",
  );
  const base = createMaintenanceTimerDeps(restartRunningChannels);
  const deps = {
    ...base,
    scheduler: createTestGatewayScheduler(clock.clock),
    isNixMode: true,
    activeWorkInspectors: {
      getChatRuns: vi.fn(() => (state.restartReason === "active-work" ? 1 : 0)),
    },
    restartRunningChannels,
    refreshGatewayHealthSnapshot: vi.fn<
      (opts?: { probe?: boolean; includeSensitive?: boolean }) => Promise<HealthSummary>
    >(base.refreshGatewayHealthSnapshot),
    refreshPresence: vi.fn(),
    resetEventLoopHealth: vi.fn(),
  };
  const timers = startGatewayMaintenanceTimers(deps);
  await clock.advanceBy(0);
  const elapse = (gapMs: number, cpuCoreRatio = 0) => {
    nowMs += gapMs;
    clock.setTime(nowMs);
    cpuUsage = {
      user: cpuUsage.user + gapMs * 1_000 * cpuCoreRatio * 0.6,
      system: cpuUsage.system + gapMs * 1_000 * cpuCoreRatio * 0.4,
    };
  };
  return {
    deps,
    state,
    elapse,
    setAdmissionClosed(closed: boolean) {
      if (closed) {
        suspension = tryBeginGatewaySuspendAdmission(() => {});
        expect(suspension?.commit()).toBe(true);
      } else {
        suspension?.release();
        suspension = null;
      }
    },
    advance: async (gapMs: number, cpuCoreRatio = 0) => {
      elapse(gapMs, cpuCoreRatio);
      await clock.wake();
    },
    stop: async () => {
      suspension?.release();
      await stopMaintenanceTimers(timers);
    },
    expectRecoveryCount(count: number, restarts = count, resets = count) {
      expect(deps.restartRunningChannels).toHaveBeenCalledTimes(restarts);
      expect(
        deps.refreshGatewayHealthSnapshot.mock.calls.filter(([opts]) => opts?.probe),
      ).toHaveLength(count);
      expect(deps.refreshPresence).toHaveBeenCalledTimes(count);
      expect(deps.resetEventLoopHealth).toHaveBeenCalledTimes(resets);
    },
    restartLogs: (kind: string) =>
      deps.logHealth.info.mock.calls.filter(([message]) => message.includes(`restart ${kind}`)),
  };
}

function seedStableDedupeEntries(deps: MaintenanceTimerDeps, now: number): void {
  for (let index = 0; index < DEDUPE_MAX; index += 1) {
    deps.dedupe.set(`stable-${index}`, { ts: now - 1_000 + index, ok: true });
  }
}

async function createTimedMaintenanceScenario() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
  const deps = createMaintenanceTimerDeps();
  return { deps, now: Date.now() };
}

function pendingDedupe(runId: string, now: number, expiresAtMs: number) {
  return {
    ts: now - DEDUPE_TTL_MS - 1,
    ok: true,
    payload: { runId, sessionKey: "agent:main:main", status: "accepted", expiresAtMs },
  };
}

async function stopMaintenanceTimers(
  timers: ReturnType<typeof import("./server-maintenance.js").startGatewayMaintenanceTimers>,
) {
  await timers.stopPeriodicTasks();
  await timers.skillUsageCleanup();
}

describe("startGatewayMaintenanceTimers", () => {
  afterEach(() => {
    resetGatewayWorkAdmission();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    cleanOldMediaMock.mockReset().mockResolvedValue(undefined);
    pruneOutboundMediaMock.mockReset().mockResolvedValue(undefined);
    prunePlaybackTranscodeCacheMock.mockReset().mockResolvedValue(undefined);
    startDevicePairSetupMaintenanceMock.mockReset().mockResolvedValue(0);
    cleanupManagedOutgoingMediaRecordsMock.mockReset().mockResolvedValue(undefined);
  });

  function startArchiveSweep() {
    const clock = createGatewaySchedulerClock();
    const stores = [
      { agentId: "first", storePath: "first.sqlite" },
      { agentId: "second", storePath: "second.sqlite" },
    ];
    vi.spyOn(sessionTargets, "resolveAllAgentSessionStoreTargetsAsync").mockResolvedValue(stores);
    const page = { archived: 0, unresolved: 0, samples: [] };
    const reconcile = vi
      .spyOn(subagentArchive, "reconcileSubagentArchivePage")
      .mockResolvedValue(page);
    const deps = createMaintenanceTimerDeps();
    const timers = startGatewayMaintenanceTimers({
      ...deps,
      isNixMode: true,
      scheduler: createTestGatewayScheduler(clock.clock),
    });
    return {
      page,
      reconcile,
      errors: deps.logHealth.error,
      tick: () => clock.advanceBy(1_000),
      visits: () =>
        reconcile.mock.calls.map(([{ store, afterSessionKey }]) => [
          store.agentId,
          afterSessionKey,
        ]),
      stop: () => stopMaintenanceTimers(timers),
    };
  }

  it("rechecks the same archive page on the next tick after a preservation change", async () => {
    const sweep = startArchiveSweep();
    try {
      sweep.reconcile
        .mockResolvedValueOnce({ ...sweep.page, nextSessionKey: "a" })
        .mockRejectedValueOnce(
          new SqliteSessionMutationConflictError("personal session pins changed"),
        )
        .mockResolvedValueOnce({ ...sweep.page, nextSessionKey: "b" })
        .mockRejectedValueOnce(
          new SqliteSessionMutationConflictError("unfinished GitHub publications changed"),
        );
      await sweep.tick();
      await sweep.tick();
      expect(sweep.visits()).toEqual([
        ["first", undefined],
        ["first", "a"],
      ]);
      for (let i = 0; i < 4; i++) {
        await sweep.tick();
      }
      expect(sweep.visits().slice(2)).toEqual([
        ["first", "a"],
        ["first", "b"],
        ["first", "b"],
        ["second", undefined],
      ]);
      expect(sweep.errors).not.toHaveBeenCalled();
    } finally {
      await sweep.stop();
    }
  });

  it.each([false, true])(
    "rechecks archive capacity before revisiting a refused page (still full: %s)",
    async (stillFull) => {
      const sweep = startArchiveSweep();
      const capacityAvailable = Promise.resolve();
      const recheckCapacity = vi.fn(() =>
        stillFull ? { message: "queue still full", capacityAvailable } : undefined,
      );
      try {
        sweep.reconcile
          .mockResolvedValueOnce({ ...sweep.page, nextSessionKey: "a" })
          .mockRejectedValueOnce(
            new WorkerTaskError("queue full", "overloaded", { capacityAvailable, recheckCapacity }),
          );
        await sweep.tick();
        await sweep.tick();
        expect(sweep.visits()).toEqual([
          ["first", undefined],
          ["first", "a"],
        ]);
        expect(sweep.errors).not.toHaveBeenCalled();
        expect(recheckCapacity).not.toHaveBeenCalled();

        await sweep.tick();
        expect(recheckCapacity).toHaveBeenCalledOnce();
        if (stillFull) {
          expect(sweep.visits()).toHaveLength(2);
          expect(sweep.errors).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining("queue still full"),
          );
        } else {
          expect(sweep.visits().slice(2)).toEqual([["first", "a"]]);
          expect(sweep.errors).not.toHaveBeenCalled();
        }
        await sweep.tick();
        expect(sweep.visits().at(-1)).toEqual(["second", undefined]);
      } finally {
        await sweep.stop();
      }
    },
  );

  it.each([
    {
      failure: "repeated worker refusal",
      error: new WorkerTaskError("queue full", "overloaded", {
        capacityAvailable: Promise.resolve(),
        recheckCapacity: () => undefined,
      }),
      attempts: 2,
    },
    {
      failure: "overload without a capacity signal",
      error: new WorkerTaskError("request too large", "overloaded"),
      attempts: 1,
    },
    {
      failure: "a preservation change after capacity recovers",
      error: new WorkerTaskError("queue full", "overloaded", {
        capacityAvailable: Promise.resolve(),
        recheckCapacity: () => undefined,
      }),
      retryError: new SqliteSessionMutationConflictError("personal session pins changed"),
      attempts: 2,
    },
    {
      failure: "worker timeout",
      error: new WorkerTaskError("deadline exceeded", "timeout"),
      attempts: 1,
    },
    {
      failure: "repeated conflict",
      error: new SqliteSessionMutationConflictError("personal session pins changed"),
      attempts: 2,
    },
    {
      failure: "unrelated conflict",
      error: new SqliteSessionMutationConflictError("session maintenance"),
      attempts: 1,
    },
    {
      failure: "matching message only",
      error: new Error("Session state changed while preparing personal session pins changed"),
      attempts: 1,
    },
  ])("defers the failing archive store on $failure", async ({ error, retryError, attempts }) => {
    const sweep = startArchiveSweep();
    try {
      for (let i = 0; i < attempts; i++) {
        sweep.reconcile.mockRejectedValueOnce(i === 0 ? error : (retryError ?? error));
      }
      for (let i = 0; i <= attempts; i++) {
        await sweep.tick();
      }
      expect(sweep.visits()).toEqual([
        ...Array.from({ length: attempts }, () => ["first", undefined]),
        ["second", undefined],
      ]);
      expect(sweep.errors).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("Subagent archive maintenance deferred a store"),
      );
    } finally {
      await sweep.stop();
    }
  });

  it.each(["deferred", "same-clock", "health-first"] as const)(
    "preserves another owner's replacement during %s thaw recovery",
    async (order) => {
      const harness = await createChannelThawScenario(
        createMaintenanceTimerDeps(),
        order === "health-first",
      );
      try {
        const original = harness.signals.get("first");
        const originalStart =
          harness.manager.getRuntimeSnapshot().channelAccounts.discord?.first?.lastStartAt;
        const recoveryOrder: string[] = [];
        if (order === "health-first") {
          const stop = harness.manager.stopChannel;
          vi.spyOn(harness.manager, "stopChannel").mockImplementation((...args) => {
            recoveryOrder.push(`stop:${args[1] ?? "all"}`);
            return stop(...args);
          });
          const capture = harness.manager.captureAccountRestart;
          vi.spyOn(harness.manager, "captureAccountRestart").mockImplementation((...args) => {
            recoveryOrder.push(`${args[2]}-capture:${args[1]}`);
            return capture(...args);
          });
        }
        await harness.advance(210_000);
        if (order === "health-first") {
          expect([...recoveryOrder]).toEqual([
            "health-monitor-capture:first",
            "stop:first",
            "host-thaw-capture:first",
            "host-thaw-capture:second",
          ]);
        } else {
          expect(harness.stops).toEqual([]);
          if (order === "same-clock") {
            harness.wallClock.mockReturnValue(originalStart!);
          }
          await harness.manager.stopChannel("discord", "first", { manual: false });
          await harness.manager.startChannel("discord", "first", { reason: "health-monitor" });
        }
        const replacement = harness.signals.get("first");
        expect(original?.aborted).toBe(true);
        expect(replacement).not.toBe(original);
        if (order === "same-clock") {
          expect(
            harness.manager.getRuntimeSnapshot().channelAccounts.discord?.first?.lastStartAt,
          ).toBe(originalStart);
        }
        expect(harness.stops).toEqual(["first"]);
        expect(harness.starts).toEqual(["first", "second", "first"]);
        await harness.advance(0);
        harness.state.busy = false;
        await harness.advance(TICK_INTERVAL_MS);
        expect(harness.stops).toEqual(["first", "second"]);
        expect(harness.starts).toEqual(["first", "second", "first", "second"]);
        expect(replacement?.aborted).toBe(false);
      } finally {
        await harness.stop();
      }
    },
  );

  it("retires a failed thaw target recovered elsewhere and captures current lifetimes on a new gap", async () => {
    const harness = await createChannelThawScenario(createMaintenanceTimerDeps());
    try {
      harness.state.busy = false;
      harness.failedStops.add("second");
      await harness.advance(75_000);
      expect(harness.starts).toEqual(["first", "second", "first"]);
      harness.failedStops.clear();
      await harness.manager.stopChannel("discord", "second", { manual: false });
      await harness.manager.startChannel("discord", "second", { reason: "health-monitor" });
      const replacement = harness.signals.get("second");
      harness.starts.length = 0;
      harness.stops.length = 0;
      await harness.advance(TICK_INTERVAL_MS);
      expect(harness.starts).toEqual([]);
      expect(harness.stops).toEqual([]);
      expect(replacement?.aborted).toBe(false);

      await harness.advance(75_000);
      expect(harness.starts).toEqual(["first", "second"]);
      expect(harness.stops).toEqual(["first", "second"]);
      expect(replacement?.aborted).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it("does not recover channels after a CPU-busy timing gap", async () => {
    const harness = await createThawScenario();
    try {
      await harness.advance(TICK_INTERVAL_MS);
      const gap = TICK_INTERVAL_MS + 45_000;
      await harness.advance(gap, 0.5);
      await harness.advance(TICK_INTERVAL_MS);
      harness.expectRecoveryCount(0);
      expect(harness.deps.logHealth.info).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(`gap ${gap}ms, CPU ratio 0.50`),
      );
      await harness.advance(gap);
      harness.expectRecoveryCount(1);
    } finally {
      await harness.stop();
    }
  });

  it("excludes slow thaw recovery work from later timing samples", async () => {
    const harness = await createThawScenario();
    const health = await harness.deps.refreshGatewayHealthSnapshot();
    harness.deps.refreshGatewayHealthSnapshot
      .mockImplementationOnce(async () => {
        harness.elapse(45_000);
        return health;
      })
      .mockImplementationOnce(async () => {
        harness.elapse(45_000, 1);
        return health;
      });
    try {
      for (const [gap, count] of [
        [TICK_INTERVAL_MS + 45_000, 1],
        [TICK_INTERVAL_MS, 1],
        [TICK_INTERVAL_MS + 45_000, 2],
        [TICK_INTERVAL_MS + 45_000, 3],
      ] as const) {
        await harness.advance(gap);
        harness.expectRecoveryCount(count);
      }
    } finally {
      await harness.stop();
    }
  });

  it.each(["active-work", "channel-restart-incomplete"] as const)(
    "retries thaw recovery deferred by %s",
    async (reason) => {
      const harness = await createThawScenario();
      harness.state.restartReason = reason;
      try {
        await harness.advance(TICK_INTERVAL_MS + 45_000);
        harness.expectRecoveryCount(1, reason === "active-work" ? 0 : 1);
        await harness.advance(TICK_INTERVAL_MS);
        harness.expectRecoveryCount(1, reason === "active-work" ? 0 : 2);
        harness.state.restartReason = undefined;
        await harness.advance(TICK_INTERVAL_MS);
        harness.expectRecoveryCount(1, reason === "active-work" ? 1 : 3);
        expect(harness.restartLogs("deferred")).toEqual([
          [
            reason === "active-work"
              ? "host thaw channel restart deferred: gateway still has active work"
              : "host thaw channel restart deferred: one or more channel accounts remain pending",
          ],
        ]);
      } finally {
        await harness.stop();
      }
    },
  );

  it.each([false, true])(
    "expires thaw restart recovery while admission is closed: %s",
    async (closed) => {
      const harness = await createThawScenario();
      harness.setAdmissionClosed(closed);
      harness.state.restartReason = closed ? undefined : "active-work";
      try {
        await harness.advance(TICK_INTERVAL_MS + 45_000);
        for (
          let elapsedMs = TICK_INTERVAL_MS;
          elapsedMs < 10 * 60_000;
          elapsedMs += TICK_INTERVAL_MS
        ) {
          await harness.advance(TICK_INTERVAL_MS);
        }
        if (!closed) {
          expect(harness.deps.activeWorkInspectors.getChatRuns).toHaveBeenCalledTimes(20);
        }
        await harness.advance(TICK_INTERVAL_MS);
        harness.setAdmissionClosed(false);
        harness.state.restartReason = undefined;
        await harness.advance(TICK_INTERVAL_MS);
        expect(harness.deps.restartRunningChannels).not.toHaveBeenCalled();
        expect(harness.restartLogs("abandoned")).toHaveLength(1);
        if (closed) {
          harness.expectRecoveryCount(1, 0);
        } else {
          expect(harness.restartLogs("deferred")).toEqual([
            ["host thaw channel restart deferred: gateway still has active work"],
          ]);
          expect(harness.restartLogs("abandoned")).toEqual([
            [expect.stringContaining("gateway stayed busy")],
          ]);
          await harness.advance(TICK_INTERVAL_MS + 45_000);
          expect(harness.deps.restartRunningChannels).toHaveBeenCalledOnce();
        }
      } finally {
        await harness.stop();
      }
    },
  );

  it.each(["before", "during"])(
    "resumes thaw recovery when admission closes %s recovery",
    async (when) => {
      const harness = await createThawScenario();
      const initialEpoch = getPreparedModelRuntimeHostThawEpoch();
      const midRecovery = when === "during";
      if (midRecovery) {
        harness.deps.resetEventLoopHealth.mockImplementationOnce(() =>
          harness.setAdmissionClosed(true),
        );
      } else {
        harness.setAdmissionClosed(true);
      }
      try {
        await harness.advance(TICK_INTERVAL_MS + 45_000);
        harness.expectRecoveryCount(0, 0, midRecovery ? 1 : 0);
        expect(getPreparedModelRuntimeHostThawEpoch()).toBe(
          midRecovery ? initialEpoch + 1 : initialEpoch,
        );
        harness.setAdmissionClosed(false);
        await harness.advance(TICK_INTERVAL_MS);
        if (midRecovery) {
          expect(harness.deps.logHealth.info).toHaveBeenCalledWith(
            "host thaw recovery deferred: gateway suspension began mid-recovery",
          );
        } else {
          await harness.advance(TICK_INTERVAL_MS);
        }
        harness.expectRecoveryCount(1, 1, midRecovery ? 2 : 1);
        expect(getPreparedModelRuntimeHostThawEpoch()).toBe(initialEpoch + 1);

        await harness.advance(TICK_INTERVAL_MS + 45_000);
        expect(getPreparedModelRuntimeHostThawEpoch()).toBe(initialEpoch + 2);
      } finally {
        await harness.stop();
      }
    },
  );

  it("notifies prepared model runtime before async thaw steps only on non-CPU-busy open-admission thaws", async () => {
    const harness = await createThawScenario();
    const initialEpoch = getPreparedModelRuntimeHostThawEpoch();
    let epochAtEventLoopReset: number | undefined;
    harness.deps.resetEventLoopHealth.mockImplementation(() => {
      epochAtEventLoopReset = getPreparedModelRuntimeHostThawEpoch();
    });
    try {
      await harness.advance(TICK_INTERVAL_MS + 45_000, 0.75);
      expect(getPreparedModelRuntimeHostThawEpoch()).toBe(initialEpoch);

      harness.setAdmissionClosed(true);
      await harness.advance(TICK_INTERVAL_MS + 45_000, 0);
      expect(getPreparedModelRuntimeHostThawEpoch()).toBe(initialEpoch);

      harness.setAdmissionClosed(false);
      await harness.advance(TICK_INTERVAL_MS, 0);
      expect(epochAtEventLoopReset).toBe(initialEpoch + 1);
      expect(getPreparedModelRuntimeHostThawEpoch()).toBe(initialEpoch + 1);
    } finally {
      await harness.stop();
    }
  });

  it("leaves admission untouched on busy thaw ticks and retries a failed idle pass", async () => {
    vi.useFakeTimers();
    vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 0, system: 0 });
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    resetGatewayWorkAdmission();
    let activeChatRuns = 1;
    let restartSucceeds = false;
    const restartRunningChannels = vi.fn(async (shouldContinue: () => boolean) => {
      expect(isGatewayWorkAdmissionClosed()).toBe(true);
      expect(shouldContinue?.()).toBe(true);
      expect(tryBeginGatewayRootWorkAdmission()).toBeNull();
      return restartSucceeds;
    });
    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(restartRunningChannels),
      activeWorkInspectors: {
        getChatRuns: () => activeChatRuns,
      },
    });

    const phases: string[] = [];
    const unsubscribe = onGatewaySuspendAdmissionChange((phase) => phases.push(phase));
    try {
      vi.setSystemTime(Date.now() + TICK_INTERVAL_MS + 45_000);
      await vi.advanceTimersByTimeAsync(TICK_INTERVAL_MS);
      expect(restartRunningChannels).not.toHaveBeenCalled();
      expect(isGatewayWorkAdmissionClosed()).toBe(false);
      await vi.advanceTimersByTimeAsync(TICK_INTERVAL_MS);
      expect(phases).toEqual([]);

      activeChatRuns = 0;
      await vi.advanceTimersByTimeAsync(TICK_INTERVAL_MS);
      expect(restartRunningChannels).toHaveBeenCalledOnce();
      expect(isGatewayWorkAdmissionClosed()).toBe(false);

      restartSucceeds = true;
      await vi.advanceTimersByTimeAsync(TICK_INTERVAL_MS);
      expect(restartRunningChannels).toHaveBeenCalledTimes(2);
      expect(isGatewayWorkAdmissionClosed()).toBe(false);

      expect(phases).toEqual([
        "preparing",
        "prepared",
        "accepting",
        "preparing",
        "prepared",
        "accepting",
      ]);
    } finally {
      unsubscribe();
      await stopMaintenanceTimers(timers);
      resetGatewayWorkAdmission();
    }
  });

  it("leaves admission open when thaw active-work inspection fails", async () => {
    vi.useFakeTimers();
    vi.spyOn(process, "cpuUsage").mockReturnValue({ user: 0, system: 0 });
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const restartRunningChannels = vi.fn(async () => true);
    const logHealth = { info: vi.fn(), error: vi.fn() };
    let inspectionFails = true;
    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(restartRunningChannels),
      logHealth,
      activeWorkInspectors: {
        getChatRuns: () => {
          if (inspectionFails) {
            throw new Error("inspection failed");
          }
          return 0;
        },
      },
    });

    vi.setSystemTime(Date.now() + TICK_INTERVAL_MS + 45_000);
    await vi.advanceTimersByTimeAsync(TICK_INTERVAL_MS);

    expect(restartRunningChannels).not.toHaveBeenCalled();
    expect(isGatewayWorkAdmissionClosed()).toBe(false);
    expect(logHealth.error).toHaveBeenCalledWith(
      "host thaw channel restart failed: Error: inspection failed",
    );

    inspectionFails = false;
    await vi.advanceTimersByTimeAsync(TICK_INTERVAL_MS);
    expect(restartRunningChannels).toHaveBeenCalledOnce();
    expect(isGatewayWorkAdmissionClosed()).toBe(false);

    await stopMaintenanceTimers(timers);
  });

  it("prunes tool usage while the lab and media cleanup are disabled, then revokes maintenance", async () => {
    const clock = createGatewaySchedulerClock();
    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      scheduler: createTestGatewayScheduler(clock.clock),
      getRuntimeConfig: () => ({}),
    });
    for (let tick = 0; tick < 4; tick++) {
      await clock.advanceBy(30_000);
    }
    await clock.advanceBy(10_000);
    expect(pruneToolUsageMock).toHaveBeenCalledTimes(1);
    const lifetime = pruneToolUsageMock.mock.calls[0]![0];
    expect(() => lifetime.assertCurrent()).not.toThrow();
    await timers.stopMediaCleanup();
    expect(() => lifetime.assertCurrent()).toThrow();
    await clock.advanceBy(60 * 60_000);
    expect(pruneToolUsageMock).toHaveBeenCalledTimes(1);
    await stopMaintenanceTimers(timers);
  });

  it("does not run media cleanup before the lifecycle owner activates it", async () => {
    vi.useFakeTimers();
    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      getRuntimeConfig: () => ({ attachments: { ttlHours: 24 } }),
    });

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(prunePlaybackTranscodeCacheMock).not.toHaveBeenCalled();
    expect(cleanupManagedOutgoingMediaRecordsMock).not.toHaveBeenCalled();
    expect(cleanOldMediaMock).not.toHaveBeenCalled();

    await timers.stopMediaCleanup();
    timers.startMediaCleanup();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(prunePlaybackTranscodeCacheMock).not.toHaveBeenCalled();
    expect(cleanupManagedOutgoingMediaRecordsMock).not.toHaveBeenCalled();
    expect(cleanOldMediaMock).not.toHaveBeenCalled();
    await stopMaintenanceTimers(timers);
  });

  it("cancels media cleanup while the startup grace is pending", async () => {
    vi.useFakeTimers();
    const deps = createMaintenanceTimerDeps();
    const timers = startGatewayMaintenanceTimers(deps);
    timers.startMediaCleanup();

    await vi.advanceTimersByTimeAsync(60_000);
    await expect(timers.stopMediaCleanup()).resolves.toBe("drained");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(deps.runDeliveryQueueMediaGc).not.toHaveBeenCalled();
    expect(prunePlaybackTranscodeCacheMock).not.toHaveBeenCalled();
    expect(cleanupManagedOutgoingMediaRecordsMock).not.toHaveBeenCalled();
    expect(pruneOutboundMediaMock).not.toHaveBeenCalled();
    await stopMaintenanceTimers(timers);
  });

  it("accepts one manual worktree job before background maintenance starts", async () => {
    vi.useFakeTimers();
    const deps = createMaintenanceTimerDeps();
    const maintenance = prepareGatewayWorktreeMaintenance(deps);
    const request = () =>
      worktreeMaintenance.requestGatewayWorktreeMaintenance(deps.getRuntimeConfig);
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(deps.worktreeGc).not.toHaveBeenCalled();

      const queued = request();
      expect(queued).toMatchObject({ jobId: expect.any(String), state: "queued" });
      expect(request()).toEqual(queued);
      await vi.advanceTimersByTimeAsync(1);
      expect(deps.worktreeGc).toHaveBeenCalledOnce();
      expect(
        worktreeMaintenance.requestGatewayWorktreeMaintenance(deps.getRuntimeConfig, {
          jobId: queued.jobId,
        }),
      ).toMatchObject({ jobId: queued.jobId, state: "completed" });

      maintenance.startBackground();
      maintenance.startBackground();
      await vi.advanceTimersByTimeAsync(1);
      expect(deps.worktreeGc).toHaveBeenCalledOnce();
      expect(
        worktreeMaintenance.requestGatewayWorktreeMaintenance(deps.getRuntimeConfig, {
          jobId: queued.jobId,
        }),
      ).toMatchObject({ jobId: queued.jobId, state: "completed" });
      await vi.advanceTimersByTimeAsync(WORKTREE_GC_INTERVAL_MS);
      expect(deps.worktreeGc).toHaveBeenCalledTimes(2);
    } finally {
      await maintenance.stop();
      await deps.scheduler.stop();
    }
    expect(request).toThrow(/not running/);
  });

  it("distinguishes active worktree pressure waits from failed cleanup", async () => {
    vi.useFakeTimers();
    const start = vi.spyOn(worktreeMaintenance, "startWorktreeMaintenance");
    const deps = createMaintenanceTimerDeps();
    const maintenance = prepareGatewayWorktreeMaintenance(deps);
    try {
      const { onPressureWait, onError } = start.mock.calls[0]![0];
      onPressureWait?.("still waiting for host IO");
      expect(deps.logHealth.error).toHaveBeenCalledWith("still waiting for host IO");
      onError("cleanup error");
      expect(deps.logHealth.error).toHaveBeenCalledWith(
        "managed worktree cleanup failed: cleanup error",
      );
    } finally {
      await maintenance.stop();
      await deps.scheduler.stop();
    }
  });

  it("samples interrupted creations in health logs and keeps the full receipt", async () => {
    vi.useFakeTimers();
    const start = vi.spyOn(worktreeMaintenance, "startWorktreeMaintenance");
    const deps = createMaintenanceTimerDeps();
    const maintenance = prepareGatewayWorktreeMaintenance(deps);
    try {
      const progress = new WorktreeGcProgress();
      for (let i = 0; i < 70; i++) {
        const path = `worktrees/task-${i}`;
        progress.result.retiredCheckoutPaths.push(path);
        progress.record(
          "orphans",
          "failed",
          `Interrupted creation at ${path}`,
          `task-${i}`,
          "retained-creation",
        );
      }
      for (let i = 0; i < 5; i++) {
        progress.record("orphans", "failed", "permission denied", `blocked-${i}`);
      }
      progress.record("snapshots", "failed", "snapshot unavailable", "latest");
      const { result } = progress;
      const original = structuredClone(result);
      start.mock.calls[0]![0].onComplete(result);
      const message = deps.logHealth.error.mock.calls[0]![0];
      expect(message).toContain("preserved 70 checkout paths, first: worktrees/task-0");
      expect(message).toContain("task-0: Interrupted creation");
      expect(message).not.toContain("worktrees/task-1");
      expect(message).toContain("latest: snapshot unavailable");
      expect(message).toContain("orphans (75 failed)");
      expect(message).toContain("interrupted creations awaiting manual recovery: 70");
      expect(message).toContain("blocked-4: permission denied");
      expect(message).toContain("plus 69 more");
      expect(result).toEqual(original);
      const full = formatWorktreeGcResult(result);
      expect(full).toContain("preserved checkout: worktrees/task-69");
      expect(full).toContain("task-1: Interrupted creation");
      expect(full).toContain("plus 12 more");
      expect(full).not.toContain("interrupted creations awaiting manual recovery");
    } finally {
      await maintenance.stop();
      await deps.scheduler.stop();
    }
  });

  it("reports partial cleanup, a stall and retired backlog growth separately", async () => {
    // Maintenance rounds recurring jobs to ten-second slots. Start on a slot for a full hour.
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    const deps = createMaintenanceTimerDeps();
    let directories = 0;
    deps.worktreeGc.mockImplementation(async () => ({
      ...deps.worktreeGcResult,
      outcome: "partial",
      retiredCheckoutBacklog: {
        directories: ++directories,
        directoriesComplete: true,
        bytes: 0,
        bytesComplete: true,
      },
      issues: [
        {
          id: "retained",
          stage: "idle",
          outcome: "failed",
          reason: "cleanup-failed: repository unavailable",
        },
      ],
      issueCount: 1,
      eligibleCount: 1,
      failedCount: 1,
      limitsSatisfied: false,
    }));
    const maintenance = prepareGatewayWorktreeMaintenance(deps);
    try {
      maintenance.startBackground();
      await vi.advanceTimersByTimeAsync(WORKTREE_GC_INTERVAL_MS + 1);
      expect(deps.logHealth.error).toHaveBeenCalledWith(
        expect.stringContaining("retained: cleanup-failed"),
      );
      expect(deps.logHealth.error).toHaveBeenCalledWith(
        expect.stringContaining("reclamation stalled for 2 passes"),
      );
      expect(deps.logHealth.error).toHaveBeenCalledWith(
        expect.stringMatching(/^Managed worktree retired backlog grew for 60 min to 2 directories/),
      );
    } finally {
      await maintenance.stop();
      await deps.scheduler.stop();
    }
  });

  it("updates attachment cleanup policy between sweeps without restarting maintenance", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:01.234Z"));
    let config: OpenClawConfig = { attachments: { ttlHours: 24 } };

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      getRuntimeConfig: () => config,
    });
    timers.startMediaCleanup();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(prunePlaybackTranscodeCacheMock).not.toHaveBeenCalled();
    expect(cleanupManagedOutgoingMediaRecordsMock).not.toHaveBeenCalled();
    expect(cleanOldMediaMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(prunePlaybackTranscodeCacheMock).toHaveBeenCalledTimes(1);
    expect(pruneOutboundMediaMock).not.toHaveBeenCalled();
    expect(cleanOldMediaMock).toHaveBeenCalledWith(MEDIA_CLEANUP_TTL_MS, {
      recursive: true,
      pruneEmptyDirs: true,
    });

    await vi.waitFor(() => {
      expect(cleanupManagedOutgoingMediaRecordsMock).toHaveBeenCalled();
    });
    config = { attachments: { ttlHours: 2 } };
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(prunePlaybackTranscodeCacheMock).toHaveBeenCalledTimes(2);
    expect(pruneOutboundMediaMock).not.toHaveBeenCalled();
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(2);
    expect(cleanOldMediaMock).toHaveBeenLastCalledWith(2 * 60 * 60_000, {
      recursive: true,
      pruneEmptyDirs: true,
    });

    config = {};
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(2);
    expect(pruneOutboundMediaMock).toHaveBeenCalledOnce();
    expect(prunePlaybackTranscodeCacheMock).toHaveBeenCalledTimes(3);

    await stopMaintenanceTimers(timers);
  });

  it("runs managed outgoing cleanup when the general media sweep fails", async () => {
    vi.useFakeTimers();
    cleanOldMediaMock.mockRejectedValueOnce(new Error("synthetic media sweep failure"));
    const deps = createMaintenanceTimerDeps();

    const timers = startGatewayMaintenanceTimers({
      ...deps,
      getRuntimeConfig: () => ({ attachments: { ttlHours: 24 } }),
    });
    timers.startMediaCleanup();

    await vi.advanceTimersByTimeAsync(130_000);
    await vi.waitFor(() => {
      expect(cleanupManagedOutgoingMediaRecordsMock).toHaveBeenCalledTimes(1);
      expect(prunePlaybackTranscodeCacheMock).toHaveBeenCalledTimes(1);
      expect(deps.logHealth.error).toHaveBeenCalledWith(
        expect.stringContaining("synthetic media sweep failure"),
      );
    });
    expect(cleanupManagedOutgoingMediaRecordsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduledSweep: { intervalMs: 60 * 60_000, signal: expect.any(AbortSignal) },
      }),
    );

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await vi.waitFor(() => {
      expect(cleanOldMediaMock).toHaveBeenCalledTimes(2);
      expect(cleanupManagedOutgoingMediaRecordsMock).toHaveBeenCalledTimes(2);
      expect(prunePlaybackTranscodeCacheMock).toHaveBeenCalledTimes(2);
    });

    await stopMaintenanceTimers(timers);
  });

  it("keeps managed outgoing cleanup independent of a hung general media sweep", async () => {
    vi.useFakeTimers();
    let resolveCleanup = () => {};
    cleanOldMediaMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCleanup = resolve;
        }),
    );

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      getRuntimeConfig: () => ({ attachments: { ttlHours: 24 } }),
    });
    timers.startMediaCleanup();

    await vi.advanceTimersByTimeAsync(130_000);
    await vi.waitFor(() => {
      expect(cleanupManagedOutgoingMediaRecordsMock).toHaveBeenCalledTimes(1);
    });
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(cleanupManagedOutgoingMediaRecordsMock).toHaveBeenCalledTimes(2);
    });

    resolveCleanup();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => {
      expect(cleanupManagedOutgoingMediaRecordsMock).toHaveBeenCalledTimes(3);
    });

    resolveCleanup();
    await vi.advanceTimersByTimeAsync(0);
    await stopMaintenanceTimers(timers);
  });

  it("does not overlap default outbound cleanup and drains it on shutdown", async () => {
    vi.useFakeTimers();
    const cleanup = createDeferred();
    pruneOutboundMediaMock.mockReturnValue(cleanup.promise);
    const timers = startGatewayMaintenanceTimers(createMaintenanceTimerDeps());
    timers.startMediaCleanup();

    await vi.advanceTimersByTimeAsync(130_000);
    expect(pruneOutboundMediaMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(pruneOutboundMediaMock).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = timers.stopMediaCleanup().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    cleanup.resolve();
    await stopping;
    expect(stopped).toBe(true);

    await stopMaintenanceTimers(timers);
  });

  it("waits for active media cleanup before stopping its lifecycle", async () => {
    vi.useFakeTimers();
    const playback = createDeferred();
    const managed = createDeferred();
    const general = createDeferred();
    prunePlaybackTranscodeCacheMock.mockReturnValue(playback.promise);
    cleanupManagedOutgoingMediaRecordsMock.mockReturnValue(managed.promise);
    cleanOldMediaMock.mockReturnValue(general.promise);
    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      getRuntimeConfig: () => ({ attachments: { ttlHours: 24 } }),
    });
    timers.startMediaCleanup();
    await vi.advanceTimersByTimeAsync(130_000);
    await vi.waitFor(() => {
      expect(prunePlaybackTranscodeCacheMock).toHaveBeenCalledTimes(1);
      expect(cleanupManagedOutgoingMediaRecordsMock).toHaveBeenCalledTimes(1);
      expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);
    });

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(prunePlaybackTranscodeCacheMock).toHaveBeenCalledTimes(1);
    expect(cleanupManagedOutgoingMediaRecordsMock).toHaveBeenCalledTimes(1);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);

    let stopped = false;
    let stopResult: "drained" | "timed-out" | undefined;
    const stopping = timers.stopMediaCleanup().then((result) => {
      stopResult = result;
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    playback.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    managed.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    general.resolve();
    await stopping;
    expect(stopResult).toBe("drained");

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(prunePlaybackTranscodeCacheMock).toHaveBeenCalledTimes(1);
    expect(cleanupManagedOutgoingMediaRecordsMock).toHaveBeenCalledTimes(1);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);
    await stopMaintenanceTimers(timers);
  });

  it.each(["managed", "queue"] as const)(
    "retains the %s timeout fence across gateway generations",
    async (kind) => {
      vi.useFakeTimers();
      const cleanup =
        kind === "queue" ? vi.fn(async () => {}) : cleanupManagedOutgoingMediaRecordsMock;
      const createDeps = () => ({
        ...createMaintenanceTimerDeps(),
        ...(kind === "queue" ? { runDeliveryQueueMediaGc: cleanup } : {}),
      });
      const oldCleanup = createDeferred();
      cleanup.mockReturnValueOnce(oldCleanup.promise);
      const oldTimers = startGatewayMaintenanceTimers(createDeps());
      oldTimers.startMediaCleanup();
      await vi.advanceTimersByTimeAsync(130_000);
      await vi.waitFor(() => {
        expect(cleanup).toHaveBeenCalledTimes(1);
      });
      const oldStopping = oldTimers.stopMediaCleanup();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(oldStopping).resolves.toBe("timed-out");

      const restartedTimers = startGatewayMaintenanceTimers(createDeps());
      restartedTimers.startMediaCleanup();
      await vi.advanceTimersByTimeAsync(0);
      expect(cleanup).toHaveBeenCalledTimes(1);

      oldCleanup.resolve();
      await vi.advanceTimersByTimeAsync(130_000);
      await vi.waitFor(() => {
        expect(cleanup).toHaveBeenCalledTimes(2);
      });
      await expect(restartedTimers.stopMediaCleanup()).resolves.toBe("drained");
      const settledTimers = startGatewayMaintenanceTimers(createDeps());
      await expect(settledTimers.stopMediaCleanup()).resolves.toBe("drained");
      await stopMaintenanceTimers(oldTimers);
      await stopMaintenanceTimers(restartedTimers);
      await stopMaintenanceTimers(settledTimers);
    },
  );

  it("keeps pending accepted agent dedupe entries until their run expiry", async () => {
    const { deps, now } = await createTimedMaintenanceScenario();
    deps.dedupe.set("agent:pending-agent", pendingDedupe("pending-agent", now, now + 120_000));
    deps.dedupe.set(
      "agent:expired-pending-agent",
      pendingDedupe("expired-pending-agent", now, now - 1),
    );

    const timers = startGatewayMaintenanceTimers(deps);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(deps.dedupe.has("agent:pending-agent")).toBe(true);
    expect(deps.dedupe.has("agent:expired-pending-agent")).toBe(false);

    await stopMaintenanceTimers(timers);
  });

  it("keeps pending chat sends through ttl and overflow until their run expiry", async () => {
    const { deps, now } = await createTimedMaintenanceScenario();
    seedStableDedupeEntries(deps, now);
    deps.dedupe.set(
      pendingChatSendDedupeKey("pending-chat"),
      pendingDedupe("pending-chat", now, now + 120_000),
    );
    deps.dedupe.set(
      pendingChatSendDedupeKey("expired-chat"),
      pendingDedupe("expired-chat", now, now - 1),
    );
    const timers = startGatewayMaintenanceTimers(deps);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(deps.dedupe.has(pendingChatSendDedupeKey("pending-chat"))).toBe(true);
    expect(deps.dedupe.has(pendingChatSendDedupeKey("expired-chat"))).toBe(false);
    expect(deps.dedupe.size).toBe(DEDUPE_MAX);

    await stopMaintenanceTimers(timers);
  });

  it("retains an expired terminal projection until raw source publication finishes", async () => {
    const { deps } = await createTimedMaintenanceScenario();
    const registration = registerChatAbortController({
      runId: "private-timeout",
      sessionId: "sess-1",
      sessionKey: "main",
      target: captureSessionTarget({
        storeScope: "/synthetic/maintenance-source",
        sessionKey: "main",
        incarnation: "sess-1",
      }),
      timeoutMs: 60_000,
    });
    const source = registration.entry;
    if (!source) {
      throw new Error("Expected registered maintenance source");
    }
    const publication = createDeferred();
    trackSessionControllerSourceWork(source.input, publication.promise);
    source.adapter.projectSessionTerminalObservedAt = Date.now() - 120_000;
    const timers = startGatewayMaintenanceTimers(deps);
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(rpcSourceTesting.get("private-timeout")).toBe(source);
      expect(source.input.abortSignal.aborted).toBe(false);
      publication.resolve();
      registration.cleanup();
      await source.input.settlement.promise;
      expect(rpcSourceTesting.has("private-timeout")).toBe(false);
    } finally {
      publication.resolve();
      await stopMaintenanceTimers(timers);
    }
  });
});
