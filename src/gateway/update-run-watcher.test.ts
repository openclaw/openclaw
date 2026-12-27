import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import * as resourceProfile from "../infra/gateway-resource-profile.js";
import * as hostMemory from "../infra/host-memory.js";
import type { RestartSentinelPayload } from "../infra/restart-sentinel.js";
import { UpdateCampaignController } from "../infra/update-campaign.js";
import {
  createGatewayUpdateLifecycle,
  type UpdateCheckLifecycle,
} from "../infra/update-check-lifecycle.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { createUpdateRunRecordFixture } from "../infra/update-run-record.test-support.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  withAgentDatabasePreparationContext,
  type AgentDatabasePreparation,
} from "../state/agent-database-preparation-context.js";
import type { StateSchemaPublicationBlocker } from "../state/openclaw-state-schema-publication.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { schedulePostReadyWorkRelease } from "./server-post-ready-release.js";
import { startUpdateRunWatcher, wakeUpdateRunWatcher } from "./update-run-watcher.js";

const ledger = vi.hoisted(() => ({
  run: undefined as UpdateRunRecord | undefined,
  reads: vi.fn<(kind: "run" | "status") => void>(),
  reconcile: vi.fn<(input: { signal?: AbortSignal }) => Promise<UpdateRunRecord[]>>(),
  notice: vi.fn(async (_run: UpdateRunRecord) => {}),
  sentinel: vi.fn<() => Promise<RestartSentinelPayload | null>>(),
  publication:
    vi.fn<
      (options: { signal?: AbortSignal }) => Promise<StateSchemaPublicationBlocker | undefined>
    >(),
}));
vi.mock("../state/openclaw-state-schema-publication.async.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-state-schema-publication.async.js")>()),
  reconcileOpenClawStateSchemaPublicationAsync: ledger.publication,
}));
vi.mock("../infra/update-run-interruption.js", () => ({
  reconcileInterruptedUpdateRuns: ledger.reconcile,
}));
vi.mock("./update-run-notice.runtime.js", () => ({ notifyUpdateRunPhase: ledger.notice }));
vi.mock("./server-update-sentinel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-update-sentinel.js")>()),
  refreshLatestUpdateRestartSentinel: ledger.sentinel,
  getLatestUpdateRestartSentinel: () => null,
}));
// mock-isolation: Keep ledger reads synthetic; interruption tests cover real state ownership.
vi.mock("../infra/update-run-ledger.js", () => ({
  reconcileAbandonedUpdateRunsAsync: async () => [],
  listUpdateRunsAsync: async () => {
    ledger.reads("status");
    return ledger.run?.status === "running" ? [ledger.run] : [];
  },
  getUpdateRunAsync: async () => {
    ledger.reads("run");
    return ledger.run;
  },
}));

let watcher: ReturnType<typeof startUpdateRunWatcher> | undefined;
let clock: ReturnType<typeof createGatewaySchedulerClock>;
let scheduler: ReturnType<typeof createTestGatewayScheduler>;
let lifecycle: UpdateCheckLifecycle;
beforeEach(() => {
  clock = createGatewaySchedulerClock();
  scheduler = createTestGatewayScheduler(clock.clock);
  lifecycle = createGatewayUpdateLifecycle(scheduler);
  ledger.run = undefined;
  ledger.reads.mockReset();
  ledger.reconcile.mockReset().mockResolvedValue([]);
  ledger.notice.mockReset().mockResolvedValue(undefined);
  ledger.sentinel.mockReset().mockResolvedValue(null);
  ledger.publication.mockReset().mockResolvedValue(undefined);
});
afterEach(async () => {
  await watcher?.stop();
  watcher = undefined;
  await lifecycle.stop();
  await scheduler.stop();
  vi.restoreAllMocks();
});

function beginRun(runId = "b7150827-8222-4c12-bd20-9bfd6ae8e852"): UpdateRunRecord {
  ledger.run = createUpdateRunRecordFixture(runId, {
    finishedAtMs: null,
    phase: "requested",
    status: "running",
    updatedAtMs: 1,
  });
  return ledger.run;
}

function currentRunEvent() {
  const { runId, phase, status, updatedAtMs } = ledger.run!;
  return { runId, phase, status, updatedAtMs };
}

function nextLedgerRead(kind: "run" | "status") {
  const entered = createDeferredCore();
  ledger.reads.mockImplementation((observed) => {
    if (observed === kind) {
      ledger.reads.mockImplementation(() => {});
      entered.resolve();
    }
  });
  return entered.promise;
}

function nextPollSchedule() {
  const scheduled = createDeferredCore();
  const arm = clock.clock.arm;
  const observer = vi.spyOn(clock.clock, "arm").mockImplementation((run, delayMs) => {
    const cancel = arm(run, delayMs);
    if (delayMs === 2_000) {
      observer.mockRestore();
      scheduled.resolve();
    }
    return cancel;
  });
  return scheduled.promise;
}

describe("Gateway update run watcher", () => {
  it("keeps the original lean maintenance deadline on repeated readiness", async () => {
    vi.spyOn(resourceProfile, "getResourceProfile").mockReturnValue("lean");
    vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(true);
    const maintenance = vi.fn(async () => {});
    const duplicate = vi.fn(async () => {});
    const startupRelease = vi.fn();
    watcher = startUpdateRunWatcher({ lifecycle, broadcast: vi.fn(), log: { warn: vi.fn() } });
    schedulePostReadyWorkRelease({
      scheduler,
      profile: "lean",
      isClosing: () => false,
      release: startupRelease,
    });
    wakeUpdateRunWatcher(undefined, maintenance);
    await clock.advanceBy(2_000);
    expect(startupRelease).toHaveBeenCalledOnce();
    expect(maintenance).not.toHaveBeenCalled();
    await clock.advanceTo(59_000);
    wakeUpdateRunWatcher(undefined, duplicate);
    await clock.advanceTo(60_000);
    expect(maintenance).toHaveBeenCalledOnce();
    await clock.advanceBy(60_000);
    expect(duplicate).not.toHaveBeenCalled();
  });

  it("drops pending lean maintenance when the Gateway closes", async () => {
    vi.spyOn(resourceProfile, "getResourceProfile").mockReturnValue("lean");
    const maintenance = vi.fn(async () => {});
    let closing = false;
    watcher = startUpdateRunWatcher({
      lifecycle,
      broadcast: vi.fn(),
      log: { warn: vi.fn() },
      isClosing: () => closing,
    });
    wakeUpdateRunWatcher(undefined, maintenance);
    closing = true;
    await clock.advanceBy(2_000);
    await watcher.stop();
    await clock.advanceBy(60_000);
    expect(maintenance).not.toHaveBeenCalled();
  });

  it("publishes late diagnostic writes after a succeeded run has retired", async () => {
    beginRun();
    const published = createDeferredCore();
    const broadcast = vi.fn(() => published.resolve());
    watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
    await published.promise;
    const retired = nextLedgerRead("status");
    ledger.run = { ...ledger.run!, status: "succeeded", phase: "finished", updatedAtMs: 2 };
    await clock.advanceBy(2_000);
    await retired;
    const late = createDeferredCore();
    broadcast.mockImplementation(() => late.resolve());
    ledger.run = {
      ...ledger.run,
      updatedAtMs: 3,
      steps: [
        {
          step: "warning:post-activation doctor inspections:0",
          status: "completed",
          detail: "Plaintext secret found.",
        },
      ],
    };
    wakeUpdateRunWatcher(ledger.run.runId);
    await late.promise;
    expect(broadcast).toHaveBeenLastCalledWith("update.run.changed", currentRunEvent());
    expect(ledger.run.status).toBe("succeeded");
  });

  it("joins in-flight schema publication on shutdown without arming its returned deadline", async () => {
    const publication = createDeferredCore<StateSchemaPublicationBlocker>();
    const entered = createDeferredCore();
    let publicationSignal: AbortSignal | undefined;
    const events: string[] = [];
    ledger.publication.mockImplementationOnce(async ({ signal }) => {
      publicationSignal = signal;
      entered.resolve();
      const blocker = await publication.promise;
      events.push("publication-settled");
      return blocker;
    });
    watcher = startUpdateRunWatcher({ lifecycle, broadcast: vi.fn(), log: { warn: vi.fn() } });
    await entered.promise;
    const stopping = watcher.stop().then(() => events.push("stopped"));
    try {
      expect(publicationSignal?.aborted).toBe(true);
      expect(events).toEqual([]);
    } finally {
      publication.resolve({ runId: "legacy-run", updaterVersion: "2026.9.2", publishAfterMs: 100 });
      await stopping;
    }
    expect(events).toEqual(["publication-settled", "stopped"]);
    expect(clock.armedAtMs).toBeNull();
    await clock.advanceBy(100);
    expect(ledger.publication).toHaveBeenCalledOnce();
  });

  it("clears a campaign created after watcher startup before publishing its terminal run", async () => {
    beginRun();
    const onChange = vi.fn();
    const campaign = new UpdateCampaignController(scheduler);
    const initial = createDeferredCore();
    const terminal = createDeferredCore();
    const broadcast = vi.fn(() => {
      if (ledger.run!.status === "failed") {
        terminal.resolve();
        expect(campaign.getState()).toBeUndefined();
      } else {
        initial.resolve();
      }
    });
    watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
    lifecycle.campaign = campaign;
    campaign.announce({
      target: { kind: "package", version: "2026.9.6" },
      apply: async () => "applied",
      onChange,
    });
    campaign.adopt();
    ledger.run!.origin = { campaignId: campaign.getState()!.id };
    await initial.promise;
    ledger.run = { ...ledger.run!, status: "failed", phase: "finished", updatedAtMs: 2 };
    await clock.advanceBy(2_000);
    await terminal.promise;
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    expect(broadcast).toHaveBeenLastCalledWith("update.run.changed", currentRunEvent());
    expect(ledger.notice).not.toHaveBeenCalled();
  });

  describe("finished notice for a chat whose agent database is still being prepared", () => {
    const finishedRun = (overrides: Partial<UpdateRunRecord> = {}) =>
      createUpdateRunRecordFixture("5f0ff7a5-4f5e-4a0e-8a3a-1a1f3a0b7c11", {
        trigger: "chat",
        status: "succeeded",
        origin: { sessionKey: "agent:alpha:main" },
        steps: [{ step: "notice:ack", status: "completed" }],
        ...overrides,
      });
    beforeEach(() => setRuntimeConfigSnapshot({ agents: { entries: { main: {}, alpha: {} } } }));
    afterEach(() => clearRuntimeConfigSnapshot());
    const startDuringStartup = (warn = vi.fn()) => {
      const broadcast = vi.fn();
      const prepared = createDeferredCore();
      const waiting = createDeferredCore();
      const wait = vi.fn<AgentDatabasePreparation["waitForAgentPreparation"]>(
        (_agentId, options) => {
          waiting.resolve();
          return racePromiseWithAbortSignal(prepared.promise, options!.signal!);
        },
      );
      const owner: AgentDatabasePreparation = {
        hasPendingAgents: true,
        registerInputRecovery: vi.fn(),
        isAgentInputRecoveryPending: () => false,
        waitForAgentPreparation: wait,
      };
      watcher = withAgentDatabasePreparationContext(
        () => owner,
        () => startUpdateRunWatcher({ lifecycle, broadcast, log: { warn } }),
      );
      return { prepared, waiting, wait, warn, broadcast };
    };

    it("waits when a readiness check outside the startup context wakes it", async () => {
      const { runId } = beginRun();
      const startupScanDone = nextPollSchedule();
      const { prepared, waiting, wait } = startDuringStartup();
      await startupScanDone;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      ledger.run = finishedRun({ runId });
      const sent = createDeferredCore();
      ledger.notice.mockImplementationOnce(async () => sent.resolve());
      wakeUpdateRunWatcher(ledger.run.runId);
      await Promise.race([waiting.promise, sent.promise]);
      expect(wait).toHaveBeenCalledExactlyOnceWith("alpha", { signal: expect.any(AbortSignal) });
      expect(ledger.notice).not.toHaveBeenCalled();
      prepared.resolve();
      await sent.promise;
      expect(ledger.notice).toHaveBeenCalledExactlyOnceWith(ledger.run);
    });

    it.each([
      { laterChat: "agent:alpha:main", sent: ["later:activating", "later:finished"] },
      {
        laterChat: "agent:main:main",
        sent: ["later:activating", "waiting:finished", "later:finished"],
      },
    ])(
      "lets a later update in $laterChat go first and sends $sent",
      async ({ laterChat, sent }) => {
        const { prepared, waiting } = startDuringStartup();
        const waitingRun = finishedRun();
        ledger.run = waitingRun;
        wakeUpdateRunWatcher(waitingRun.runId);
        await waiting.promise;
        const events: string[] = [];
        const activatingSent = createDeferredCore();
        const finishedSent = createDeferredCore();
        ledger.notice.mockImplementation(async (run) => {
          const later = run.runId !== waitingRun.runId;
          events.push(`${later ? "later" : "waiting"}:${run.phase}`);
          if (later) {
            (run.phase === "activating" ? activatingSent : finishedSent).resolve();
          }
        });
        const later = beginRun();
        later.phase = "activating";
        later.origin = { sessionKey: laterChat };
        wakeUpdateRunWatcher(later.runId);
        await activatingSent.promise;
        prepared.resolve();
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        ledger.run = finishedRun({
          runId: later.runId,
          origin: later.origin,
          updatedAtMs: later.updatedAtMs + 1,
        });
        wakeUpdateRunWatcher(later.runId);
        await finishedSent.promise;
        expect(events).toEqual(sent);
      },
    );

    it("keeps a finished notice that is already sending ahead of a later activating notice", async () => {
      const { prepared } = startDuringStartup();
      prepared.resolve();
      const started = createDeferredCore();
      const accepted = createDeferredCore();
      const events: string[] = [];
      ledger.notice.mockImplementationOnce(async () => {
        events.push("finished-started");
        started.resolve();
        await accepted.promise;
        events.push("finished-sent");
      });
      const activatingSent = createDeferredCore();
      ledger.notice.mockImplementationOnce(async () => {
        events.push("activating-sent");
        activatingSent.resolve();
      });
      ledger.run = finishedRun();
      wakeUpdateRunWatcher(ledger.run.runId);
      await started.promise;
      const later = beginRun();
      later.phase = "activating";
      later.origin = { sessionKey: "agent:alpha:main" };
      const laterScanDone = nextPollSchedule();
      wakeUpdateRunWatcher(later.runId);
      await laterScanDone;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(events).toEqual(["finished-started"]);
      accepted.resolve();
      await activatingSent.promise;
      expect(events).toEqual(["finished-started", "finished-sent", "activating-sent"]);
    });

    it("sends once when the same finished run is read again while waiting", async () => {
      const { prepared, waiting, wait } = startDuringStartup();
      const first = finishedRun();
      ledger.run = first;
      wakeUpdateRunWatcher(first.runId);
      await waiting.promise;
      const reread = { ...first };
      ledger.run = reread;
      wakeUpdateRunWatcher(first.runId);
      await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2));
      const laterSent = createDeferredCore();
      ledger.notice.mockImplementation(async (run) => {
        if (run.runId !== first.runId) {
          laterSent.resolve();
        }
      });
      prepared.resolve();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      const later = beginRun();
      later.phase = "activating";
      later.origin = { sessionKey: "agent:main:main" };
      wakeUpdateRunWatcher(later.runId);
      await laterSent.promise;
      const sent = ledger.notice.mock.calls.map(([run]) => run);
      expect(sent.map((run) => run.runId)).toEqual([first.runId, later.runId]);
      expect(sent[0]).toBe(reread);
    });

    it("stops waiting when the Gateway stops", async () => {
      const { waiting, warn } = startDuringStartup();
      ledger.run = finishedRun();
      wakeUpdateRunWatcher(ledger.run.runId);
      await waiting.promise;
      await watcher!.stop();
      expect(ledger.notice).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("joins an entered notice during shutdown and retires queued notices", async () => {
    beginRun();
    const notice = createDeferredCore();
    const noticeStarted = createDeferredCore();
    const events: string[] = [];
    ledger.notice.mockImplementationOnce(async () => {
      events.push("notice-started");
      noticeStarted.resolve();
      await notice.promise;
      events.push("notice-completed");
    });
    watcher = startUpdateRunWatcher({ lifecycle, broadcast: vi.fn(), log: { warn: vi.fn() } });
    ledger.run = { ...ledger.run!, phase: "activating", updatedAtMs: 2 };
    await clock.advanceBy(2_000);
    await noticeStarted.promise;
    ledger.run = {
      ...ledger.run!,
      phase: "finished",
      status: "succeeded",
      updatedAtMs: 3,
      steps: [{ step: "notice:ack", status: "completed" }],
    };
    await clock.advanceBy(2_000);
    const stopping = Promise.resolve(watcher.stop()).then(() => events.push("stopped"));
    try {
      await clock.advanceBy(0);
      expect(events).toEqual(["notice-started"]);
      notice.resolve();
      await stopping;
      expect(events).toEqual(["notice-started", "notice-completed", "stopped"]);
      expect(ledger.notice).toHaveBeenCalledOnce();
    } finally {
      notice.resolve();
      await stopping;
    }
  });

  it("keeps phase notices and terminal scans responsive while candidate verification is pending", async () => {
    beginRun();
    ledger.run!.steps = [{ step: "notice:ack", status: "completed" }];
    const verification = createDeferredCore<UpdateRunRecord[]>();
    const activatingNotice = createDeferredCore();
    const finishedNotice = createDeferredCore();
    ledger.reconcile.mockReturnValueOnce(verification.promise);
    ledger.notice
      .mockImplementationOnce(async () => {
        activatingNotice.resolve();
      })
      .mockImplementationOnce(async () => {
        finishedNotice.resolve();
      });
    const broadcast = vi.fn();
    watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
    try {
      ledger.run = { ...ledger.run!, phase: "activating", updatedAtMs: 2 };
      await clock.advanceBy(2_000);
      await activatingNotice.promise;
      ledger.run = { ...ledger.run!, updatedAtMs: 3 };
      const unchangedPhase = nextPollSchedule();
      await clock.advanceBy(4_000);
      await unchangedPhase;
      expect(ledger.notice).toHaveBeenCalledOnce();
      ledger.run = {
        ...ledger.run!,
        phase: "finished",
        status: "succeeded",
        updatedAtMs: 4,
      };
      await clock.advanceBy(2_000);
      await finishedNotice.promise;
      expect(ledger.notice.mock.calls.map(([run]) => run.phase)).toEqual([
        "activating",
        "finished",
      ]);
      expect(broadcast).toHaveBeenLastCalledWith("update.run.changed", currentRunEvent());
      expect(ledger.reconcile).toHaveBeenCalledOnce();
    } finally {
      verification.resolve([]);
    }
  });

  it("observes terminal completion after a transient ledger failure without another wake", async () => {
    beginRun();
    ledger.run!.steps = [{ step: "notice:ack", status: "completed" }];
    const verification = createDeferredCore<UpdateRunRecord[]>();
    ledger.reconcile.mockReturnValueOnce(verification.promise);
    const failure = createDeferredCore();
    const delivered = createDeferredCore();
    const warn = vi.fn(() => failure.resolve());
    const broadcast = vi.fn();
    ledger.notice.mockImplementationOnce(async () => delivered.resolve());
    const polling = nextPollSchedule();
    watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn } });
    try {
      await polling;
      ledger.reads.mockImplementation(() => {
        throw new Error("ledger temporarily unavailable");
      });
      await clock.advanceBy(2_000);
      await failure.promise;
      expect(warn).toHaveBeenCalledOnce();
      expect(scheduler.nextWakeAtMs).toBe(clock.clock.now() + 2_000);

      ledger.reads.mockImplementation(() => {});
      ledger.run = {
        ...ledger.run!,
        phase: "finished",
        status: "succeeded",
        updatedAtMs: 2,
      };
      const idle = nextLedgerRead("status");
      await clock.advanceBy(2_000);
      await delivered.promise;
      await idle;
      expect(broadcast).toHaveBeenLastCalledWith("update.run.changed", currentRunEvent());
      expect(ledger.notice).toHaveBeenCalledExactlyOnceWith(ledger.run);
      const reads = ledger.reads.mock.calls.length;
      await clock.advanceBy(60_000);
      expect(ledger.reads).toHaveBeenCalledTimes(reads);
      expect(scheduler.nextWakeAtMs).toBeNull();
    } finally {
      verification.resolve([]);
    }
  });

  it("publishes a newer correction returned by held verification", async () => {
    const first = beginRun();
    first.phase = "verifying";
    first.steps = [{ step: "notice:ack", status: "completed" }];
    const initialBroadcast = createDeferredCore();
    const verificationStarted = createDeferredCore();
    const verification = createDeferredCore<UpdateRunRecord[]>();
    const nextCycle = createDeferredCore();
    const firstNotice = createDeferredCore();
    const correctionNotice = createDeferredCore();
    ledger.reconcile
      .mockImplementationOnce(async () => {
        verificationStarted.resolve();
        return await verification.promise;
      })
      .mockImplementationOnce(async () => {
        nextCycle.resolve();
        return [];
      });
    ledger.notice.mockImplementation(async (run) => {
      if (run.runId !== first.runId) {
        return;
      }
      if (run.updatedAtMs === 2) {
        firstNotice.resolve();
      } else {
        correctionNotice.resolve();
      }
    });
    const broadcast = vi.fn().mockImplementationOnce(() => initialBroadcast.resolve());
    watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
    try {
      await initialBroadcast.promise;
      await verificationStarted.promise;
      const terminal: UpdateRunRecord = {
        ...first,
        phase: "finished",
        status: "failed",
        reason: "abandoned",
        updatedAtMs: 2,
        finishedAtMs: 2,
      };
      ledger.run = terminal;
      await clock.advanceBy(2_000);
      await firstNotice.promise;

      const settled: UpdateRunRecord = {
        ...terminal,
        status: "succeeded",
        reason: null,
        updatedAtMs: 3,
        finishedAtMs: 3,
      };
      ledger.run = settled;
      verification.resolve([settled]);
      await correctionNotice.promise;
      await nextCycle.promise;
      await watcher.stop();
      expect(
        broadcast.mock.calls
          .filter(([, run]) => run.runId === first.runId && run.status !== "running")
          .map(([, run]) => run.updatedAtMs),
      ).toEqual([2, 3]);
      expect(
        ledger.notice.mock.calls
          .filter(([run]) => run.runId === first.runId)
          .map(([run]) => run.updatedAtMs),
      ).toEqual([2, 3]);
    } finally {
      verification.resolve([]);
      await watcher.stop();
    }
  });

  it("wakes for admission, broadcasts changed rows, and stops polling after the terminal event", async () => {
    const initialRead = nextLedgerRead("status");
    const requested = createDeferredCore();
    const staging = createDeferredCore();
    const terminal = createDeferredCore();
    const broadcast = vi
      .fn()
      .mockImplementationOnce(() => requested.resolve())
      .mockImplementationOnce(() => staging.resolve())
      .mockImplementationOnce(() => terminal.resolve());
    watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
    await clock.advanceBy(10_000);
    await initialRead;
    expect(ledger.reads).toHaveBeenCalledOnce();
    expect(broadcast).not.toHaveBeenCalled();

    beginRun();
    wakeUpdateRunWatcher();
    await requested.promise;
    expect(broadcast).toHaveBeenLastCalledWith("update.run.changed", currentRunEvent());
    const unchanged = nextPollSchedule();
    await clock.advanceBy(2_000);
    await unchanged;
    expect(broadcast).toHaveBeenCalledOnce();
    ledger.run = { ...ledger.run!, phase: "staging", updatedAtMs: 2 };
    await clock.advanceBy(2_000);
    await staging.promise;
    expect(broadcast).toHaveBeenLastCalledWith("update.run.changed", currentRunEvent());
    const idle = nextLedgerRead("status");
    ledger.run = { ...ledger.run!, phase: "finished", status: "succeeded", updatedAtMs: 3 };
    await clock.advanceBy(2_000);
    await terminal.promise;
    await idle;
    expect(broadcast).toHaveBeenLastCalledWith("update.run.changed", currentRunEvent());
    const reads = ledger.reads.mock.calls.length;
    await clock.advanceBy(60_000);
    expect(ledger.reads).toHaveBeenCalledTimes(reads);
    expect(broadcast).toHaveBeenCalledTimes(3);
  });

  it.each(["unavailable", "timed-out", "superseded"] as const)(
    "owns late terminal sentinel observation until %s",
    async (outcome) => {
      const run = beginRun();
      const pending: RestartSentinelPayload = {
        kind: "update",
        status: "skipped",
        ts: 1,
        stats: { runId: run.runId, reason: "managed-service-handoff-started" },
      };
      ledger.sentinel.mockResolvedValue(pending);
      const initial = createDeferredCore();
      const terminal = createDeferredCore();
      const settled = createDeferredCore();
      const idle = createDeferredCore();
      const broadcast = vi
        .fn()
        .mockImplementationOnce(() => initial.resolve())
        .mockImplementationOnce(() => terminal.resolve())
        .mockImplementationOnce(() => {
          if (outcome !== "superseded") {
            void nextLedgerRead("status").then(() => idle.resolve());
          }
          settled.resolve();
        });
      const warn = vi.fn();
      watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn } });
      await initial.promise;
      ledger.run = { ...run, status: "failed", phase: "finished", updatedAtMs: 2 };
      if (outcome === "unavailable") {
        ledger.sentinel.mockRejectedValueOnce(new Error("state unavailable"));
      }
      await clock.advanceBy(2_000);
      await terminal.promise;
      expect(scheduler.nextWakeAtMs).not.toBeNull();
      if (outcome === "superseded") {
        beginRun("aa688074-cb7a-4fb8-ae6a-e099e37e1d20");
        ledger.sentinel.mockResolvedValue(null);
        await clock.advanceBy(2_000);
        await settled.promise;
        expect(broadcast).toHaveBeenLastCalledWith("update.run.changed", currentRunEvent());
        return;
      }
      if (outcome !== "timed-out") {
        ledger.sentinel.mockResolvedValue({
          ...pending,
          status: "error",
          stats: { runId: run.runId },
        });
      }
      await clock.advanceBy(outcome === "timed-out" ? 30 * 60_000 : 2_000);
      await settled.promise;
      await idle.promise;
      expect(ledger.sentinel).toHaveBeenCalled();
      expect(broadcast).toHaveBeenLastCalledWith("update.run.changed", currentRunEvent());
      const reads = ledger.reads.mock.calls.length;
      await clock.advanceBy(60_000);
      expect(ledger.reads).toHaveBeenCalledTimes(reads);
      if (outcome === "timed-out") {
        expect(warn).toHaveBeenCalledWith(
          `update run ${run.runId} terminal notification remained pending`,
        );
      }
    },
  );

  it("broadcasts a terminal repair after an update has remained running for over 45 minutes", async () => {
    beginRun();
    ledger.run!.steps = [{ step: "notice:ack", status: "completed" }];
    const initial = createDeferredCore();
    const broadcast = vi.fn().mockImplementationOnce(() => initial.resolve());
    const delivered = createDeferredCore();
    ledger.notice.mockImplementationOnce(async () => {
      delivered.resolve();
    });
    watcher = startUpdateRunWatcher({ lifecycle, broadcast, log: { warn: vi.fn() } });
    await initial.promise;
    await nextPollSchedule();
    const beforeSleep = ledger.reads.mock.calls.length;
    const entered = nextLedgerRead("run");
    const rearmed = nextPollSchedule();
    const catchUp = clock.advanceBy(46 * 60_000);
    await entered;
    expect(ledger.reads).toHaveBeenCalledTimes(beforeSleep + 1);
    await catchUp;
    await rearmed;
    const idle = nextLedgerRead("status");
    ledger.run = {
      ...ledger.run!,
      phase: "finished",
      status: "failed",
      updatedAtMs: 2,
    };
    await clock.advanceBy(2_000);
    await delivered.promise;
    await idle;
    expect(broadcast).toHaveBeenLastCalledWith("update.run.changed", currentRunEvent());
    expect(ledger.notice).toHaveBeenCalledExactlyOnceWith(ledger.run);
    const reads = ledger.reads.mock.calls.length;
    await clock.advanceBy(60_000);
    expect(ledger.reads).toHaveBeenCalledTimes(reads);
  });

  it("stops polling and cannot be woken after teardown while sibling jobs remain live", async () => {
    beginRun();
    const initial = createDeferredCore();
    const broadcast = vi.fn(() => initial.resolve());
    const failure = createDeferredCore();
    watcher = startUpdateRunWatcher({
      lifecycle,
      broadcast,
      log: { warn: () => failure.resolve() },
    });
    await initial.promise;
    ledger.reads.mockImplementation(() => {
      throw new Error("ledger temporarily unavailable");
    });
    await clock.advanceBy(2_000);
    await failure.promise;
    expect(scheduler.nextWakeAtMs).toBe(clock.clock.now() + 2_000);
    const sibling = vi.fn();
    scheduler.schedule({ id: "sibling", delayMs: 1_000, run: sibling });
    await watcher.stop();
    const reads = ledger.reads.mock.calls.length;
    await clock.advanceBy(60_000);
    expect(sibling).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledOnce();
    wakeUpdateRunWatcher();
    expect(ledger.reads).toHaveBeenCalledTimes(reads);
  });
});
