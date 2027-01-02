import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { removeInternalSessionEffectsSession } from "../agents/internal-session-effects.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { deleteSessionEntryLifecycle } from "../config/sessions/session-accessor.sqlite-lifecycle.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.transcript-turn.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-writable.js";
import { resolveSessionStorePathForScope } from "../config/sessions/session-store-path.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import * as aggregation from "../infra/session-cost-usage-aggregation.js";
import * as cacheRuntime from "../infra/session-cost-usage-cache-runtime.js";
import { sessionCostUsageNotifications } from "../infra/session-cost-usage-events.js";
import * as pricing from "../infra/session-cost-usage-pricing-context.js";
import { acquireSqliteDatabaseAdmissionTurn } from "../infra/sqlite-database-admission-turn.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../infra/sqlite-database-admission.js";
import * as modelPricing from "../model-catalog/pricing.js";
import { tryBeginGatewayRootWorkAdmission } from "../process/gateway-work-admission.js";
import { closeAgentWorkAdmissions } from "../sessions/session-controller.lifecycle.js";
import { sessionChanges, type SessionRowChange } from "../sessions/session-row-changes.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { readGlobalSingleton } from "../shared/global-singleton.js";
import type { SessionCostUsagePublication } from "../shared/usage-types.js";
import {
  createAgentDatabaseInspectionRefusal,
  preparePendingAgentDatabase,
  readAgentDatabaseAdmissionRefusal,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { withLiveStateReads } from "../state/artifact-preserving-state-reads.js";
import {
  closeOpenClawAgentDatabasesAsync,
  resolveOpenClawAgentSqlitePath,
} from "../state/openclaw-agent-db.js";
import { assertOpenClawDatabasesReady } from "../state/openclaw-database-preflight.js";
import * as stateReads from "../state/openclaw-state-db-readonly.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { beginAgentDeletionJournal } from "../test-utils/agent-deletion-journal.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as agentList from "./agent-list.js";
import { loadCostUsageSummaryCached } from "./server-methods/usage-result-cache.js";
import {
  LEAN_POST_READY_FIRST_CHECK_MS,
  LEAN_POST_READY_RETRY_MS,
  schedulePostReadyWorkRelease,
} from "./server-post-ready-release.js";
import { startSessionCostUsageProjectionLifetime } from "./session-cost-usage-lifetime.js";

afterEach(() => {
  sessionCostUsageNotifications.onUpdated = () => {};
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function appendUsage(
  target: Parameters<typeof persistSessionTranscriptTurn>[0],
  timestamp: number,
  tokens?: number,
  role = "assistant",
  updateMode: "inline" | "file-only" = "inline",
  config?: Parameters<typeof persistSessionTranscriptTurn>[1]["config"],
) {
  const usage =
    tokens === undefined
      ? undefined
      : { input: tokens, output: 0, totalTokens: tokens, cost: { total: tokens / 100 } };
  return persistSessionTranscriptTurn(target, {
    config,
    messages: [
      { message: { role, content: "Synthetic usage", timestamp, ...(usage ? { usage } : {}) } },
    ],
    updateMode,
    touchSessionEntry: false,
  });
}

const fresh = (totalTokens: number, totalCost?: number) => ({
  totals: { totalTokens, ...(totalCost === undefined ? {} : { totalCost }) },
  cacheStatus: { status: "fresh" },
});
const sessionFresh = (totalTokens: number) => ({
  summaries: [{ totalTokens }],
  cacheStatus: { status: "fresh" },
});
const timestamp = Date.parse("2026-09-18T12:00:00Z");
const mainConfig = () => ({ agents: { entries: { main: {} } } });

function refuseStartup(agentId: string) {
  const refusal = createAgentDatabaseInspectionRefusal({
    agentId,
    paths: [resolveOpenClawAgentSqlitePath({ agentId })],
    pending: true,
    reason: "Startup preparation is pending",
  });
  recordAgentDatabaseAdmissions([refusal], { source: "startup" });
  return refusal;
}

function observeProjection(config: Parameters<typeof costWindow>[0]) {
  const publications: SessionCostUsagePublication[] = [];
  sessionCostUsageNotifications.onUpdated = (event) => publications.push(event);
  const warn = vi.fn();
  return { publications, warn, lifetime: startProjection(config, warn) };
}
const startProjection = (config: Parameters<typeof costWindow>[0], warn = vi.fn()) =>
  startSessionCostUsageProjectionLifetime({ getConfig: () => config, warn });

function seedUsage(name: string, agentId = "main", key = name) {
  const target = { agentId, sessionKey: `agent:${agentId}:${key}`, sessionId: name };
  replaceSessionEntrySync(target, { sessionId: name, updatedAt: timestamp });
  return target;
}

function removeUsage(
  target: Parameters<typeof readSessionEntryInWorker>[0],
  config: Parameters<typeof costWindow>[0],
  expectedEntry: Awaited<ReturnType<typeof readSessionEntryInWorker>>,
  deleteTranscriptWithoutArchive = false,
) {
  return expect(
    deleteSessionEntryLifecycle({
      ...target,
      storePath: resolveSessionStorePathForScope(target, config),
      target: { canonicalKey: target.sessionKey, storeKeys: [target.sessionKey] },
      expectedEntry,
      archiveTranscript: false,
      deleteTranscriptWithoutArchive,
    }),
  ).resolves.toMatchObject({ deleted: true });
}

function costWindow(config: Parameters<typeof loadCostUsageSummaryCached>[0]["config"]) {
  return { config, startMs: timestamp - 1, endMs: timestamp + 1 };
}

it("holds background usage scans during lean startup while foreground reports can refresh", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const target = seedUsage("lean-startup");
    await appendUsage(target, timestamp, 10, "assistant", "inline", config);
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    await withAgentDatabaseStartupAdmission(() =>
      withLiveStateReads(async () => {
        await assertOpenClawDatabasesReady({
          operation: "gateway-startup",
          env: process.env,
          config,
        });
        expect(readAgentDatabaseAdmissionRefusal(target.agentId)).toBeUndefined();
        const clock = createGatewaySchedulerClock();
        const scheduler = createTestGatewayScheduler(clock.clock);
        const gate = createDeferred();
        const turn = tryBeginGatewayRootWorkAdmission("test:first-turn");
        expect(turn).not.toBeNull();
        const options = {
          getConfig: () => config,
          warn: vi.fn(),
          canStartBackfill: gate.promise.then(() => true),
        };
        const roster = vi.spyOn(agentList, "listGatewayAgentsBasic");
        const requested = vi.spyOn(cacheRuntime, "requestCostUsageCacheRefresh");
        const fullScans = () => requested.mock.calls.filter(([request]) => !request.sessionFiles);
        const lifetime = startSessionCostUsageProjectionLifetime(options);
        try {
          schedulePostReadyWorkRelease({
            scheduler,
            profile: "lean",
            release: gate.resolve,
            isClosing: () => false,
          });
          sessionChanges.emit({ all: true, scope: { agentId: target.agentId, topology: true } });
          await clock.advanceBy(LEAN_POST_READY_FIRST_CHECK_MS);
          await Promise.all(roster.mock.results.map(({ value }) => value));
          expect(fullScans()).toHaveLength(0);
          expect(
            await loadCostUsageSummaryCached({ ...costWindow(config), agentId: target.agentId }),
          ).toMatchObject(fresh(10));
          turn?.release();
          await clock.advanceBy(LEAN_POST_READY_RETRY_MS);
          await withinTest(gate.promise, signal);
          await Promise.all(roster.mock.results.map(({ value }) => value));
          expect(fullScans()).toHaveLength(1);
          expect(options.warn).not.toHaveBeenCalled();
        } finally {
          turn?.release();
          gate.resolve();
          await lifetime.stop();
          await scheduler.stop();
        }
      }),
    );
  });
});

it("leaves held usage backfill stopped when Gateway close releases the barrier", async () => {
  const gate = createDeferred<boolean>();
  const roster = vi.spyOn(agentList, "listGatewayAgentsBasic");
  const lifetime = startSessionCostUsageProjectionLifetime({
    getConfig: mainConfig,
    warn: vi.fn(),
    canStartBackfill: gate.promise,
  });
  try {
    gate.resolve(false);
    await gate.promise;
    sessionChanges.emit({ all: true, scope: "stores" });
    expect(roster).not.toHaveBeenCalled();
  } finally {
    await lifetime.stop();
  }
});

it.for(["discovery", "pricing", "scan admission"])(
  "aborts in-flight %s before joining the usage sidecar",
  async (phase, { signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const listeners = readGlobalSingleton(
        Symbol.for("openclaw.internalSessionTranscriptListeners"),
      );
      if (!(listeners instanceof Set)) {
        throw new Error("Transcript listener registry is unavailable");
      }
      const listenersBefore = listeners.size;
      const entered = createDeferred();
      const release = createDeferred();
      let releaseAdmission: (() => void) | undefined;
      if (phase === "discovery") {
        const read = stateReads.executeExistingOpenClawStateRead;
        vi.spyOn(stateReads, "executeExistingOpenClawStateRead").mockImplementation(
          async (...args) => {
            if (args[1].type === "agentDatabaseDeletion.snapshot") {
              entered.resolve();
              await racePromiseWithAbortSignal(release.promise, args[2]?.signal);
            }
            return read(...args);
          },
        );
      } else if (phase === "pricing") {
        seedUsage("stop-during-pricing");
        const prepare = modelPricing.prepareModelPricingContext;
        vi.spyOn(modelPricing, "prepareModelPricingContext").mockImplementationOnce(
          async (...args) => {
            const result = await prepare(...args);
            entered.resolve();
            await release.promise;
            return result;
          },
        );
      } else {
        seedUsage("stop-during-scan");
        const prepare = pricing.prepareUsageCostPricing;
        vi.spyOn(pricing, "prepareUsageCostPricing").mockImplementation(async (...args) => {
          const result = await prepare(...args);
          const path = resolveOpenClawAgentSqlitePath({ agentId: "main" });
          revokeSqliteDatabaseAdmissionsForPath(path);
          releaseAdmission = await acquireSqliteDatabaseAdmissionTurn(path);
          entered.resolve();
          return result;
        });
      }
      const lifetime = startProjection(mainConfig());
      try {
        await withinTest(entered.promise, signal);
        vi.useFakeTimers();
        const stopped = vi.fn();
        void lifetime.stop().then(stopped);
        expect(listeners.size).toBe(listenersBefore);
        await vi.advanceTimersByTimeAsync(100);
        expect(stopped).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        releaseAdmission?.();
        await lifetime.stop();
      }
    }),
);

it("keeps usage backfill and all-agent totals available while another agent's deletion drains", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const wait = <T>(work: PromiseLike<T>) => withinTest(work, signal);
    const config = { agents: { entries: { main: {}, retiring: {} } } };
    setRuntimeConfigSnapshot(config);
    for (const [agentId, tokens] of [
      ["main", 10],
      ["retiring", 900],
    ] as const) {
      const target = seedUsage(`${agentId}-usage`, agentId, "usage");
      await appendUsage(target, timestamp, tokens);
      await aggregation.refreshCostUsageCacheForAgent({ config, agentId });
    }
    const cost = () => loadCostUsageSummaryCached({ ...costWindow(config), agentScope: "all" });
    expect((await cost()).totals.totalTokens).toBe(910);
    const capturedRoster = createDeferred();
    const releaseRoster = createDeferred();
    const readRoster = agentList.listGatewayAgentsBasic;
    const roster = vi
      .spyOn(agentList, "listGatewayAgentsBasic")
      .mockImplementationOnce(async (cfg) => {
        const result = await readRoster(cfg);
        capturedRoster.resolve();
        await releaseRoster.promise;
        return result;
      });
    const reading = loadCostUsageSummaryCached({
      config,
      agentScope: "all",
      startMs: timestamp - 1,
      endMs: timestamp + 2,
    });
    const readSettled = Promise.allSettled([reading]);
    await wait(capturedRoster.promise);
    vi.useFakeTimers();
    const queued = new AsyncWorkScope();
    queued.run(() =>
      cacheRuntime.requestCostUsageCacheRefresh({
        config,
        agentId: "retiring",
        storePath: resolveSessionStorePathForScope({ agentId: "retiring" }, config),
      }),
    );
    const reopen = closeAgentWorkAdmissions({
      agentId: "retiring",
      reason: new Error("Agent retiring deletion is draining active work."),
    });
    beginAgentDeletionJournal({
      agentId: "retiring",
      operationId: "usage-retiring",
      agentDir: state.agentDir("retiring"),
      workspaceDir: state.path("retiring-workspace"),
      sessionsDir: state.sessionsDir("retiring"),
      deleteFiles: false,
      phase: "draining",
    });
    const mainRefreshStarted = createDeferred();
    const refreshUsage = aggregation.refreshCostUsageCacheForAgent;
    const refresh = vi
      .spyOn(aggregation, "refreshCostUsageCacheForAgent")
      .mockImplementation((params) => {
        if (params.agentId === "main") {
          mainRefreshStarted.resolve();
        }
        return refreshUsage(params);
      });
    const releaseBackfill = createDeferred();
    roster.mockImplementationOnce(async (cfg) => {
      await releaseBackfill.promise;
      return readRoster(cfg);
    });
    const { publications, warn, lifetime } = observeProjection(config);
    const startupRoster = roster.mock.results.at(-1)!.value;
    try {
      releaseRoster.resolve();
      expect.soft(await cost()).toMatchObject(fresh(10, 0.1));
      releaseBackfill.resolve();
      await wait(startupRoster);
      await vi.advanceTimersByTimeAsync(0);
      await wait(mainRefreshStarted.promise);
      const refreshed = await wait(
        Promise.allSettled(refresh.mock.results.map(({ value }) => value)),
      );
      await wait(queued.runWhenIdle(() => {}));
      await lifetime.stop();
      await queued.drain();
      expect(refreshed).toContainEqual({ status: "fulfilled", value: "refreshed" });
      expect.soft(refreshed.filter((result) => result.status === "rejected")).toEqual([]);
      expect.soft(publications.filter((event) => event.usageRefreshFailed)).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
      expect(await cost()).toMatchObject(fresh(10, 0.1));
      expect(await wait(reading)).toMatchObject({ totals: { totalTokens: 10 } });
    } finally {
      releaseRoster.resolve();
      releaseBackfill.resolve();
      await lifetime.stop();
      queued.beginClose();
      await queued.drain();
      await readSettled;
      reopen();
      vi.useRealTimers();
    }
  });
});

it.for(["turn", "handoff"])("reprices a queued %s after roster exit", async (via, { signal }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const priced = (input: number): NonNullable<Parameters<typeof costWindow>[0]> => ({
      agents: {
        ownership: "explicit",
        entries: { main: {}, ...(input === 1 ? { alpha: {} } : {}) },
      },
      models: {
        providers: {
          fixture: {
            baseUrl: "https://pricing.invalid",
            models: [
              {
                id: "estimate",
                name: "estimate",
                reasoning: false,
                input: ["text"],
                maxTokens: 8192,
                cost: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      },
    });
    let config = priced(1);
    setRuntimeConfigSnapshot(config);
    const target = seedUsage("reload-pricing", "alpha");
    const storePath = resolveSessionStorePathForScope(target, config);
    const sessionFile = formatSqliteSessionFileMarker({ ...target, storePath });
    const read = (requestRefresh: boolean) =>
      cacheRuntime.loadSessionCostSummariesFromCache({
        config,
        agentId: target.agentId,
        sessions: [{ sessionId: target.sessionId, sessionFile }],
        maxPublicationWaitMs: 0,
        requestRefresh,
      });
    const roster = await agentList.listGatewayAgentsBasic(config);
    expect(roster.agents.map((agent) => agent.id)).toContain(target.agentId);
    vi.spyOn(agentList, "listGatewayAgentsBasic").mockResolvedValueOnce({ ...roster, agents: [] });
    const lifetime = startSessionCostUsageProjectionLifetime({
      getConfig: () => config,
      warn: vi.fn(),
    });
    const started = createDeferred();
    const actual = aggregation.refreshCostUsageCacheForAgent;
    const refresh = vi
      .spyOn(aggregation, "refreshCostUsageCacheForAgent")
      .mockImplementation((params) => {
        if (params.agentId === target.agentId) {
          started.resolve();
        }
        return actual(params);
      });
    const alphaCalls = () =>
      refresh.mock.calls.filter(([params]) => params.agentId === target.agentId);
    vi.useFakeTimers();
    try {
      await persistSessionTranscriptTurn(target, {
        config,
        messages: [
          {
            message: {
              role: "assistant",
              content: "Synthetic usage",
              timestamp,
              provider: "fixture",
              model: "estimate",
              usage: { input: 1_000_000, output: 0, totalTokens: 1_000_000 },
            },
          },
        ],
        updateMode: via === "turn" ? "inline" : "none",
        touchSessionEntry: false,
      });
      if (via === "handoff") {
        lifetime.requestBackfill({
          agentId: target.agentId,
          config,
          storePath,
          sessionFiles: [sessionFile],
        });
      }
      config = priced(2);
      setRuntimeConfigSnapshot(config);
      expect(
        (await agentList.listGatewayAgentsBasic(config)).agents.map((agent) => agent.id),
      ).not.toContain(target.agentId);
      if (via === "turn") {
        expect(await read(true)).toMatchObject({
          cacheStatus: { status: "refreshing", staleFiles: 1 },
        });
        await vi.advanceTimersByTimeAsync(29_999);
      }
      expect(alphaCalls()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(via === "turn" ? 1 : 0);
      await withinTest(started.promise, signal);
      const index = refresh.mock.calls.findIndex(([params]) => params.agentId === target.agentId);
      await withinTest(refresh.mock.results[index]!.value, signal);
      expect(await read(false)).toMatchObject({
        cacheStatus: { status: "fresh" },
        summaries: [{ totalTokens: 1_000_000, totalCost: 2 }],
      });
      expect(alphaCalls()).toHaveLength(1);
    } finally {
      await lifetime.stop();
      vi.useRealTimers();
    }
  });
});

it("coalesces usage through alias cleanup, flushes exact reads, and recovers deferred appends after restart", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const target = seedUsage("usage-coalescing");
    const append = (role: string, tokens?: number, mode: "inline" | "file-only" = "inline") =>
      appendUsage(target, timestamp, tokens, role, mode);
    await append("assistant", 10);
    const alias = { ...target, sessionKey: "agent:main:cron:usage:run:completed" };
    replaceSessionEntrySync(alias, { sessionId: target.sessionId, updatedAt: timestamp });
    const expectedAlias = await readSessionEntryInWorker(alias);
    await aggregation.refreshCostUsageCacheForAgent({ config, agentId: target.agentId });
    const roster = await agentList.listGatewayAgentsBasic(config);
    const listAgents = vi
      .spyOn(agentList, "listGatewayAgentsBasic")
      .mockResolvedValue({ ...roster, agents: [] });
    const refresh = vi.spyOn(aggregation, "refreshCostUsageCacheForAgent");
    const lifetime = startProjection(config);
    const sessions = [
      {
        sessionId: target.sessionId,
        sessionFile: formatSqliteSessionFileMarker({
          ...target,
          storePath: resolveSessionStorePathForScope(target, config),
        }),
      },
    ];
    const summaries = () =>
      cacheRuntime.loadSessionCostSummariesFromCache({
        config,
        agentId: target.agentId,
        sessions,
        requestRefresh: false,
      });
    vi.useFakeTimers();
    try {
      const cost = () =>
        loadCostUsageSummaryCached({ ...costWindow(config), agentId: target.agentId });
      expect((await cost()).totals.totalTokens).toBe(10);
      await append("user");
      await append("system");
      await vi.advanceTimersByTimeAsync(1000);
      expect(refresh).not.toHaveBeenCalled();

      await append("assistant", 20);
      await removeUsage(alias, config, expectedAlias);
      await vi.advanceTimersByTimeAsync(50);
      await append("assistant", 30);
      expect(refresh).not.toHaveBeenCalled();
      expect((await cost()).totals.totalTokens).toBe(60);
      expect(await summaries()).toMatchObject({
        ...sessionFresh(60),
        summaries: [{ totalTokens: 60, messageCounts: { user: 1, assistant: 3 } }],
      });
      expect(refresh).toHaveBeenCalledTimes(1);

      await append("assistant", 40, "file-only");
      expect(await summaries()).toMatchObject(sessionFresh(100));
      expect(refresh).toHaveBeenCalledTimes(2);

      await append("assistant", 50);
      await lifetime.stop();
      expect(refresh).toHaveBeenCalledTimes(2);
      vi.useRealTimers();
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
      listAgents.mockRestore();
      const recovered = createDeferred();
      sessionCostUsageNotifications.onUpdated = () => recovered.resolve();
      const restarted = startProjection(config);
      try {
        await withinTest(recovered.promise, signal);
        await refresh.mock.results.at(-1)?.value;
        expect(await summaries()).toMatchObject(sessionFresh(150));
        await removeUsage(target, config, await readSessionEntryInWorker(target), true);
        expect((await cost()).totals.totalTokens).toBe(0);
      } finally {
        sessionCostUsageNotifications.onUpdated = () => {};
        await restarted.stop();
      }
    } finally {
      await lifetime.stop();
      vi.useRealTimers();
    }
  });
});

it("projects committed usage after startup preparation without borrowing its expired context", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const wait = <T>(work: PromiseLike<T>) => withinTest(work, signal);
    const config = mainConfig();
    const target = seedUsage("usage-admission");
    const append = (tokens: number) =>
      appendUsage(target, timestamp, tokens, "assistant", "inline", config);
    await append(10);
    const publisher = new AsyncLocalStorage<"owner" | "preparation">();
    const firstStarted = createDeferred();
    const nextStarted = createDeferred();
    const releaseRefresh = createDeferred();
    let holdRefresh = false;
    const outcomes: Promise<unknown>[] = [];
    const contexts: Array<string | undefined> = [];
    const actualRefresh = aggregation.refreshCostUsageCacheForAgent;
    vi.spyOn(aggregation, "refreshCostUsageCacheForAgent").mockImplementation((params) => {
      contexts.push(publisher.getStore());
      const operation = (async () => {
        if (holdRefresh) {
          await releaseRefresh.promise;
        }
        return actualRefresh(params);
      })();
      outcomes.push(operation);
      firstStarted.resolve();
      if (outcomes.length > 1) {
        nextStarted.resolve();
      }
      return operation;
    });
    const requested = vi.spyOn(cacheRuntime, "requestCostUsageCacheRefresh");
    const roster = vi.spyOn(agentList, "listGatewayAgentsBasic");
    const { publications, warn, lifetime } = publisher.run("owner", () =>
      observeProjection(config),
    );
    let pendingRefreshes = -1;
    try {
      await wait(firstStarted.promise);
      await wait(outcomes[0]!);
      const initialRequests = requested.mock.calls.length;
      const refusal = refuseStartup(target.agentId);
      holdRefresh = true;
      await preparePendingAgentDatabase(refusal, { assertCurrent() {} }, () =>
        publisher.run("preparation", async () => {
          await append(20);
          sessionChanges.emit({ all: true, scope: { agentId: target.agentId, topology: true } });
          await roster.mock.results.at(-1)?.value;
          if (requested.mock.calls.length > initialRequests) {
            await wait(nextStarted.promise);
          }
          pendingRefreshes = outcomes.length - 1;
        }),
      );
      await roster.mock.results.at(-1)?.value;
      await wait(nextStarted.promise);
      releaseRefresh.resolve();
      const settled = await wait(Promise.allSettled(outcomes));
      await lifetime.stop();
      const summary = await cacheRuntime.loadCostUsageSummaryFromCache({
        ...costWindow(config),
        agentId: target.agentId,
        requestRefresh: false,
      });
      expect.soft(summary).toMatchObject(fresh(30));
      expect.soft(pendingRefreshes).toBe(0);
      expect(contexts).toEqual(["owner", "owner"]);
      expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
      expect(publications.filter((event) => event.usageRefreshFailed)).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      releaseRefresh.resolve();
      await Promise.allSettled(outcomes);
      await lifetime.stop();
    }
  });
});

it("skips a full usage scan for internal cleanup unless a visible chat inherits history", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const storePath = resolveSessionStorePathForScope({ agentId: "main" }, config);
    const hidden = seedUsage("temporary", "main", "internal-session-effects:temporary");
    const retained = seedUsage("retained", "main", "internal-session-effects:retained");
    const visible = seedUsage("visible");
    await appendUsage(hidden, timestamp, 100);
    await appendUsage(retained, timestamp, 20);
    await appendUsage(visible, timestamp, 10);
    replaceSessionEntrySync(visible, {
      sessionId: visible.sessionId,
      previousSessionId: retained.sessionId,
      updatedAt: timestamp,
    });
    const requested = vi.spyOn(cacheRuntime, "requestCostUsageCacheRefresh");
    let updated = createDeferred();
    sessionCostUsageNotifications.onUpdated = () => updated.resolve();
    const publishedTokens = async () => {
      await withinTest(updated.promise, signal);
      updated = createDeferred();
      const summary = await cacheRuntime.loadCostUsageSummaryFromCache({
        ...costWindow(config),
        agentId: "main",
        requestRefresh: false,
      });
      return summary.totals.totalTokens;
    };
    const lifetime = startProjection(config);
    try {
      expect(await publishedTokens()).toBe(10);
      requested.mockClear();
      await removeInternalSessionEffectsSession({ ...hidden, storePath });
      expect(await readSessionEntryInWorker(hidden)).toBeUndefined();
      expect.soft(requested).not.toHaveBeenCalled();
      await removeInternalSessionEffectsSession({ ...retained, storePath });
      expect(await publishedTokens()).toBe(30);
      await removeUsage(visible, config, await readSessionEntryInWorker(visible), true);
      expect(await publishedTokens()).toBe(0);
      let published = false;
      sessionCostUsageNotifications.onUpdated = () => {
        published = true;
      };
      await aggregation.refreshCostUsageCacheForAgent({ config, agentId: "main" });
      expect(published).toBe(false);
    } finally {
      await lifetime.stop();
    }
  });
});

it("publishes a removal held by lean startup only for the removed chat's agent", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = { agents: { ownership: "explicit" as const, entries: { main: {}, alpha: {} } } };
    setRuntimeConfigSnapshot(config);
    const requested = vi
      .spyOn(cacheRuntime, "requestCostUsageCacheRefresh")
      .mockImplementation(() => {});
    const gate = createDeferred<boolean>();
    const lifetime = startSessionCostUsageProjectionLifetime({
      getConfig: () => config,
      warn: vi.fn(),
      canStartBackfill: gate.promise,
    });
    try {
      sessionChanges.emit({
        sessionKey: "agent:main:purged",
        agentId: "main",
        facts: { kind: "removed" },
      });
      expect(requested).not.toHaveBeenCalled();
      gate.resolve(true);
      await vi.waitFor(() => expect(requested).toHaveBeenCalledTimes(2));
      expect(
        Object.fromEntries(
          requested.mock.calls.map(([request]) => [request.agentId, request.publish === true]),
        ),
      ).toEqual({ main: true, alpha: false });
    } finally {
      await lifetime.stop();
    }
  });
});

it("queues usage for visible transcript updates only", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = mainConfig();
    const visible = seedUsage("visible-usage");
    const internal = seedUsage("hidden-usage", "main", "internal-session-effects:run");
    const requested = vi
      .spyOn(cacheRuntime, "requestCostUsageCacheRefresh")
      .mockImplementation(() => {});
    const lifetime = startProjection(config);
    try {
      await appendUsage(visible, timestamp, 10);
      await appendUsage(internal, timestamp, 100);
      expect(requested.mock.calls.flatMap(([request]) => request.sessionFiles ?? [])).toEqual([
        formatSqliteSessionFileMarker({
          ...visible,
          storePath: resolveSessionStorePathForScope(visible, config),
        }),
      ]);
    } finally {
      await lifetime.stop();
    }
  });
});

it("routes startup, shared selectors, invalidations, and admitted topology owners", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agents = { ownership: "explicit" as const, entries: { main: {}, alpha: {}, beta: {} } };
    let config: Parameters<typeof costWindow>[0] = { agents };
    setRuntimeConfigSnapshot(config);
    await state.writeText("agents/unowned/marker", "Synthetic unowned agent");
    const requested = vi
      .spyOn(cacheRuntime, "requestCostUsageCacheRefresh")
      .mockImplementation(() => {});
    const roster = vi.spyOn(agentList, "listGatewayAgentsBasic");
    const waitForRoster = () => withinTest(roster.mock.results.at(-1)!.value, signal);
    const requestedAgents = () => requested.mock.calls.map(([request]) => request.agentId);
    const getConfig = () => config;
    const lifetime = startSessionCostUsageProjectionLifetime({ getConfig, warn: vi.fn() });
    const topology = { agentId: "alpha", topology: true } as const;
    type Scope = Extract<SessionRowChange, { all: true }>["scope"];
    const cases: [name: string, scope: Scope, store?: string, factsInvalidated?: true][] = [
      ["unqualified agent", { agentId: "alpha" }],
      ["unknown object scope", {}],
      ["topology without an owner", { topology: true }],
      ["explicit store path", { ...topology, storePath: state.path("shared.sqlite") }],
      ["config", "config"],
      ["stores", "stores"],
      ["forced topology invalidation", topology, undefined, true],
      ["shared store selector", topology, state.path("shared.sqlite")],
      ["custom store template", topology, state.path("{agentId}", "sessions.json")],
      ["whitespace store selector", topology, " "],
    ];
    try {
      await waitForRoster();
      expect(requestedAgents()).toEqual(["main", "alpha", "beta"]);
      requested.mockClear();
      const scans = roster.mock.calls.length;
      const target = {
        agentId: "alpha",
        config: { agents },
        storePath: resolveSessionStorePathForScope({ agentId: "alpha" }, config),
        sessionFiles: ["pending.jsonl"],
        rebuildRows: [],
      };
      lifetime.requestBackfill(target);
      expect(roster).toHaveBeenCalledTimes(scans);
      expect(requested).toHaveBeenCalledExactlyOnceWith({ ...target, config: getConfig });
      config = { agents, session: { store: state.path("moved.sqlite") } };
      lifetime.requestBackfill(target);
      expect(requested).toHaveBeenCalledTimes(1);
      for (const [name, scope, store, factsInvalidated] of cases) {
        config = { agents, ...(store === undefined ? {} : { session: { store } }) };
        requested.mockClear();
        sessionChanges.emit({ all: true, scope, factsInvalidated });
        await waitForRoster();
        expect(requestedAgents(), name).toEqual(["main", "alpha", "beta"]);
      }
      config = { agents };
      requested.mockClear();
      for (const agentId of ["alpha", "beta", "alpha"]) {
        sessionChanges.emit({ all: true, scope: { agentId, topology: true } });
        await waitForRoster();
      }
      expect(requestedAgents()).toEqual(["alpha", "beta", "alpha"]);
      requested.mockClear();
      refuseStartup("alpha");
      for (const agentId of ["unowned", "alpha"]) {
        sessionChanges.emit({ all: true, scope: { agentId, topology: true } });
        await waitForRoster();
      }
      expect(requested).not.toHaveBeenCalled();
    } finally {
      await lifetime.stop();
    }
  });
});
