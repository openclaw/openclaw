import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { publishSessionTranscriptUpdateByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryEmbeddingOperationError } from "./manager-embedding-errors.js";
import {
  SessionStartupCatchupHarness,
  cleanupSessionStartupCatchupFixtures,
} from "./manager-sync-ops.startup-catchup.test-support.js";

const { activity } = await vi.hoisted(() => import("./agent-activity.test-support.js"));

describe("session index scheduling", () => {
  let testState: OpenClawTestState;
  let harness: SessionStartupCatchupHarness;

  beforeEach(async () => {
    testState = await createOpenClawTestState({
      prefix: "openclaw-session-scheduling-",
      layout: "state-only",
    });
    await captureRuntimeConfigAsyncReader()();
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    harness = await SessionStartupCatchupHarness.create([]);
    harness.startTranscriptListener();
  });

  afterEach(async () => {
    harness.stopTranscriptListener();
    await cleanupSessionStartupCatchupFixtures(testState);
  });

  async function append(sessionId: string) {
    const target = { agentId: "main", sessionId, sessionKey: `agent:main:chat:${sessionId}` };
    await upsertSessionEntry({
      agentId: target.agentId,
      sessionKey: target.sessionKey,
      entry: { sessionId, updatedAt: Date.now() },
    });
    await publishSessionTranscriptUpdateByIdentity(target);
    return target;
  }

  async function advanceSessionTime(ms: number): Promise<void> {
    const deadline = performance.now() + ms;
    do {
      await vi.advanceTimersByTimeAsync(Math.min(30_000, deadline - performance.now()));
      await harness.waitForSessionSync();
    } while (performance.now() < deadline);
  }
  const delta = (...sessions: Array<Awaited<ReturnType<typeof append>> | undefined>) => ({
    reason: "session-delta",
    sessions,
    archiveFiles: [],
  });

  it.each([1, 14])(
    "coalesces %i activity intervals within quiet and maximum deadlines",
    async (updates) => {
      const first = await append("first");
      let second = first;
      for (let update = 0; update < updates; update++) {
        await vi.advanceTimersByTimeAsync(20_000);
        second = await append("second");
        await append("first");
      }
      vi.setSystemTime(Date.now() + (updates === 14 ? 120_000 : 0));
      await append("first");
      await vi.advanceTimersByTimeAsync(updates === 14 ? 19_999 : 29_999);
      expect(harness.syncCalls).toEqual([]);
      await advanceSessionTime(1);
      const firstPass = updates === 14 ? { reason: "reconcile" } : delta(first, second);
      expect(harness.syncCalls).toEqual([firstPass]);
      await advanceSessionTime(300_000);
      expect(harness.syncCalls).toEqual([firstPass, { reason: "reconcile" }]);
    },
  );

  it("starts recovery before a long running turn settles", async () => {
    activity.listener?.(true);
    await append("busy");
    await advanceSessionTime(360_000);
    expect(harness.syncCalls).toEqual([{ reason: "reconcile" }]);

    activity.listener?.(false);
    await advanceSessionTime(1);
    expect(harness.syncCalls).toEqual([{ reason: "reconcile" }]);
  });

  it("keeps the recovery deadline across back-to-back turns", async () => {
    for (let turn = 0; turn < 15; turn++) {
      activity.listener?.(true);
      await append("busy");
      await advanceSessionTime(20_000);
      activity.listener?.(false);
      await vi.advanceTimersByTimeAsync(1);
      if (turn < 14) {
        expect(harness.syncCalls).toEqual([]);
      }
    }
    await harness.waitForSessionSync();
    expect(harness.syncCalls).toEqual([{ reason: "reconcile" }]);
  });

  it("keeps pending work when a new turn starts during the quiet period", async () => {
    const first = await append("before-turn");
    await vi.advanceTimersByTimeAsync(29_000);
    activity.listener?.(true);
    const second = await append("during-turn");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.syncCalls).toEqual([]);

    activity.listener?.(false);
    await advanceSessionTime(30_000);
    expect(harness.syncCalls).toEqual([delta(first, second)]);
  });

  it("retries a failed pass with its original targets and updates queued during that pass", async () => {
    const first = await append("first");
    const second = await append("second");
    let third: Awaited<ReturnType<typeof append>> | undefined;
    const sync = vi.spyOn(
      harness as unknown as { sync: (params: { reason?: string }) => Promise<void> },
      "sync",
    );
    sync.mockImplementationOnce(async (params) => {
      harness.syncCalls.push(params);
      third = await append("third");
      await append("first");
      throw new Error("temporary index publication failure");
    });

    await advanceSessionTime(30_000);
    expect(harness.syncCalls).toEqual([delta(first, second)]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(harness.syncCalls).toHaveLength(1);

    await advanceSessionTime(1);
    expect(harness.syncCalls).toEqual([delta(first, second), delta(first, second, third)]);
    await advanceSessionTime(300_000);
    expect(harness.syncCalls).toEqual([
      delta(first, second),
      delta(first, second, third),
      { reason: "reconcile" },
    ]);
    sync.mockRestore();
  });

  it("keeps the final automatic retry until a long rebuild cooldown expires", async () => {
    const target = await append("cooldown");
    const index = vi.fn(async () => {});
    index.mockRejectedValueOnce(
      createMemoryEmbeddingOperationError({
        operation: "batch",
        cause: "embedding backend failed",
      }),
    );
    harness["syncArchiveFiles"] = index;
    harness["activateFallbackProvider"] = vi.fn(async () => true);
    for (let attempt = 0; attempt < 7; attempt++) {
      harness["recordFullReindexFailure"](false);
    }
    harness["sync"] = async (params) => {
      harness.syncCalls.push(params ?? {});
      if (params?.reason === "session-delta") {
        await harness["syncTargetedSessions"](new Set(["/tmp/cooldown.jsonl"]));
      } else {
        await harness.runSyncForTest(params);
      }
    };

    await advanceSessionTime(30_000);
    expect(index).toHaveBeenCalledTimes(1);
    await advanceSessionTime(60_000);
    await advanceSessionTime(300_000);
    expect(harness.syncCalls).toEqual([
      delta(target),
      { reason: "session-startup-catchup" },
      { reason: "session-startup-catchup" },
    ]);
    await advanceSessionTime(1_800_000 - 390_000 - 1);
    expect(index).toHaveBeenCalledTimes(1);
    expect(harness.syncCalls).toHaveLength(3);

    await advanceSessionTime(1);
    expect(index).toHaveBeenCalledTimes(2);
    expect(harness.syncCalls).toHaveLength(4);
  });

  it.each([
    { name: "keeps the failure delay", queued: true },
    { name: "keeps the recovery request", queued: false },
  ])("$name when a recovery timer fires early", async ({ queued }) => {
    if (queued) {
      await append("queued");
    }
    harness["sessionsDirty"] = true;
    const start = performance.now();
    harness["sessionRetryAt"] = queued ? start + 60_000 : 0;
    harness["fullReindexRetryBackoff"].retryAt = start + 30_000;
    harness["requestIndexRecovery"]();
    await vi.advanceTimersByTimeAsync(29_999);
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() - 0.5);
    await vi.advanceTimersByTimeAsync(1);
    clock.mockRestore();
    await harness.waitForSessionSync();
    expect(harness.syncCalls).toEqual([]);

    await advanceSessionTime(1);
    expect(harness.syncCalls).toHaveLength(1);
  });

  it("rebuilds an unchanged sessions-only index only after a search requests it", async () => {
    await append("unchanged");
    await advanceSessionTime(30_000);
    harness.syncCalls.length = 0;
    harness["sessionsDirty"] = false;
    harness["markSessionStartupCatchupDirtyFiles"] = async () => [];
    harness.formatUpgradePending = true;
    await advanceSessionTime(900_000);
    expect(harness.syncCalls).toEqual([]);

    harness["requestIndexRecovery"](true);
    await advanceSessionTime(1);
    expect(harness.syncCalls).toEqual([{ reason: "reconcile" }]);
    harness["sessionsDirty"] = false;
    await advanceSessionTime(300_000);
    expect(harness.syncCalls).toHaveLength(2);

    harness["sessionsDirty"] = false;
    harness.formatUpgradePending = false;
    await advanceSessionTime(300_000);
    harness.formatUpgradePending = true;
    await advanceSessionTime(900_000);
    expect(harness.syncCalls).toHaveLength(2);
  });

  it("reports a rebuild only while a full pass is due or running", async () => {
    const active = () => harness["isIndexRebuildActive"]();
    const passes: Array<{ reason?: string; active: boolean }> = [];
    const sync = vi.spyOn(
      harness as unknown as { sync: (params: { reason?: string }) => Promise<void> },
      "sync",
    );
    sync.mockImplementation(async ({ reason }) => {
      passes.push({ reason, active: active() });
    });
    await append("small");
    await advanceSessionTime(30_000);
    expect(passes).toEqual([{ reason: "session-delta", active: false }]);

    harness["fullReindexRetryBackoff"].retryAt = performance.now() + 30_000;
    harness["requestIndexRecovery"]();
    expect(active()).toBe(false);
    await advanceSessionTime(30_001);
    expect(passes.slice(1)).toEqual([{ reason: "reconcile", active: true }]);
    expect(active()).toBe(false);

    harness["fullReindexRetryBackoff"].retryAt = 0;
    harness["requestIndexRecovery"]();
    expect(active()).toBe(true);
    sync.mockRestore();
  });

  it.each(["recovery", "update"])(
    "rebuilds after a search lands during an unchanged %s pass",
    async (pass) => {
      harness["sessionsDirty"] = false;
      harness.formatUpgradePending = true;
      harness["markSessionStartupCatchupDirtyFiles"] = async () => [];
      const gate = Promise.withResolvers<void>();
      const entered = vi.fn(() => gate.promise);
      if (pass === "recovery") {
        harness["markSessionStartupCatchupDirtyFiles"] = async () => {
          await entered();
          return [];
        };
        await vi.advanceTimersByTimeAsync(300_000);
      } else {
        await append("small");
        vi.spyOn(
          harness as unknown as { syncBackground: () => Promise<void> },
          "syncBackground",
        ).mockImplementationOnce(async () => {
          await entered();
          harness["sessionsDirty"] = false;
        });
        await vi.advanceTimersByTimeAsync(30_000);
      }
      expect(entered).toHaveBeenCalledOnce();
      harness["requestIndexRecovery"](true);
      expect(harness["isIndexRebuildActive"]()).toBe(true);
      gate.resolve();
      await advanceSessionTime(1);
      expect(harness.syncCalls).toEqual([{ reason: "reconcile" }]);
      harness["sessionsDirty"] = false;
      harness.formatUpgradePending = false;
      await advanceSessionTime(900_000);
      expect(harness.syncCalls).toHaveLength(1);
    },
  );

  it("lets a search retry when the rebuild backoff ends", async () => {
    await append("delayed");
    const start = performance.now();
    harness["sessionRetryAt"] = start + 900_000;
    harness["fullReindexRetryBackoff"].retryAt = start + 120_000;
    harness["requestIndexRecovery"]();
    await advanceSessionTime(119_999);
    expect(harness.syncCalls).toEqual([]);
    await advanceSessionTime(2);
    expect(harness.syncCalls).toEqual([{ reason: "reconcile" }]);
  });

  it("starts a requested upgrade at the retry deadline during a turn", async () => {
    const sync = vi.spyOn(
      harness as unknown as { sync: (params: { reason?: string }) => Promise<void> },
      "sync",
    );
    sync.mockRejectedValueOnce(new Error("provider outage"));
    await append("failed");
    await advanceSessionTime(30_000);
    expect(sync).toHaveBeenCalledOnce();

    activity.listener?.(true);
    harness.formatUpgradePending = true;
    harness["requestIndexRecovery"](true);
    await advanceSessionTime(59_999);
    expect(harness.syncCalls).toEqual([]);
    await advanceSessionTime(1);
    expect(harness.syncCalls).toEqual([{ reason: "reconcile" }]);
    sync.mockRestore();
  });

  it("retries a requested upgrade on time when the running pass fails during a turn", async () => {
    const sync = vi.spyOn(
      harness as unknown as { sync: (params: { reason?: string }) => Promise<void> },
      "sync",
    );
    sync.mockImplementationOnce(async () => {
      activity.listener?.(true);
      harness["requestIndexRecovery"](true);
      throw new Error("provider outage");
    });
    harness.formatUpgradePending = true;
    harness["sessionFullSyncPending"] = true;
    await append("startup");
    await advanceSessionTime(30_000);
    expect(sync).toHaveBeenCalledOnce();

    await advanceSessionTime(59_999);
    expect(harness.syncCalls).toEqual([]);
    await advanceSessionTime(1);
    expect(harness.syncCalls).toEqual([{ reason: "reconcile" }]);
    sync.mockRestore();
  });

  it("waits for the next recovery pass when a requested upgrade fails without a retry time", async () => {
    harness["sources"].clear();
    harness["sources"].add("memory");
    harness.formatUpgradePending = true;
    const sync = vi.spyOn(
      harness as unknown as { sync: (params: { reason?: string }) => Promise<void> },
      "sync",
    );
    sync.mockRejectedValue(new Error("provider outage"));
    harness["requestIndexRecovery"](true);
    await advanceSessionTime(299_999);
    expect(sync).toHaveBeenCalledOnce();
    await advanceSessionTime(2);
    expect(sync).toHaveBeenCalledTimes(2);
    sync.mockRestore();
  });

  it("lets a search restart the rebuild after automatic retries stop", async () => {
    await append("stopped");
    harness["sessionRetryAt"] = Infinity;
    harness["requestIndexRecovery"]();
    await advanceSessionTime(1);
    expect(harness.syncCalls).toEqual([{ reason: "reconcile" }]);
  });

  it("backs off handled fallback failures, yields to turns, and stops retrying until new activity", async () => {
    const target = await append("fallback");
    const sessionFile = "/tmp/fallback.jsonl";
    const index = vi.fn(async () => {});
    const error = createMemoryEmbeddingOperationError({
      operation: "batch",
      cause: "embedding backend failed",
    });
    let lastAttemptAt = 0;
    index.mockImplementation(async () => {
      lastAttemptAt = Date.now();
      throw error;
    });
    harness["syncArchiveFiles"] = index;
    harness["activateFallbackProvider"] = vi.fn(async () => true);
    let deferForRebuildCooldown = false;
    harness["sync"] = async (params) => {
      harness.syncCalls.push(params ?? {});
      if (deferForRebuildCooldown) {
        deferForRebuildCooldown = false;
        await harness.runSyncForTest(params);
        return;
      }
      await harness["syncTargetedSessions"](new Set([sessionFile]));
    };

    await advanceSessionTime(30_000);
    expect(index).toHaveBeenCalledTimes(1);
    for (const [attempt, delay] of [60_000, 300_000, 900_000].entries()) {
      await advanceSessionTime(lastAttemptAt + delay - Date.now() - 1);
      expect(index).toHaveBeenCalledTimes(attempt + 1);
      if (attempt === 1) {
        activity.listener?.(true);
        await advanceSessionTime(60_000);
        expect(index).toHaveBeenCalledTimes(attempt + 1);
        activity.listener?.(false);
      }
      await advanceSessionTime(1);
      expect(index).toHaveBeenCalledTimes(attempt + 2);
    }
    await advanceSessionTime(3_600_000);
    expect(index).toHaveBeenCalledTimes(4);
    expect(harness.syncCalls).toEqual([
      delta(target),
      ...Array.from({ length: 3 }, () => ({ reason: "session-startup-catchup" })),
    ]);
    expect(harness["sessionsFullRetryDirty"]).toBe(true);

    index.mockResolvedValue(undefined);
    activity.listener?.(true);
    await advanceSessionTime(30_000);
    expect(index).toHaveBeenCalledTimes(4);
    harness["recordFullReindexFailure"](false);
    deferForRebuildCooldown = true;
    activity.listener?.(false);
    await vi.advanceTimersToNextTimerAsync();
    await harness.waitForSessionSync();
    expect(index).toHaveBeenCalledTimes(4);

    await advanceSessionTime(59_999);
    expect(index).toHaveBeenCalledTimes(4);
    await advanceSessionTime(1);
    expect(index).toHaveBeenCalledTimes(5);
    expect(harness.syncCalls.at(-1)).toEqual({ reason: "session-startup-catchup" });

    await advanceSessionTime(1);
    expect(index).toHaveBeenCalledTimes(6);
    expect(harness.syncCalls.at(-1)).toEqual(delta(target));
  });
});
