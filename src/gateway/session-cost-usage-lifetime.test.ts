import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { removeInternalSessionEffectsSession } from "../agents/internal-session-effects.js";
import { publishModelsJsonCostSource } from "../agents/models-config-state.js";
import { formatSessionUsageCostSummary } from "../auto-reply/reply/commands-session-cost.runtime.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { deleteSessionEntryLifecycle } from "../config/sessions/session-accessor.sqlite-lifecycle.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { replaceTranscriptSuffixEventsSync } from "../config/sessions/session-accessor.sqlite-transcript-suffix-write.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.transcript-turn.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-writable.js";
import { resolveSessionStorePathForScope } from "../config/sessions/session-store-path.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import * as aggregation from "../infra/session-cost-usage-aggregation.js";
import * as cacheRuntime from "../infra/session-cost-usage-cache-runtime.js";
import { sessionCostUsageNotifications } from "../infra/session-cost-usage-events.js";
import * as pricing from "../infra/session-cost-usage-pricing-context.js";
import { observeUsageWorkerReads } from "../infra/session-cost-usage-worker-io.test-support.js";
import { acquireSqliteDatabaseAdmissionTurn } from "../infra/sqlite-database-admission-turn.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../infra/sqlite-database-admission.js";
import * as modelPricing from "../model-catalog/pricing.js";
import { getActiveRemoteModelCatalog } from "../model-catalog/remote-overlay.js";
import { tryBeginGatewayRootWorkAdmission } from "../process/gateway-work-admission.js";
import { closeAgentWorkAdmissions } from "../sessions/session-controller.lifecycle.js";
import { sessionChanges, type SessionRowChange } from "../sessions/session-row-changes.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { readGlobalSingleton } from "../shared/global-singleton.js";
import type { SessionCostUsagePublication, SessionsUsageResult } from "../shared/usage-types.js";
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
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
} from "../state/openclaw-agent-db.js";
import { ensureSessionUsageTables } from "../state/openclaw-agent-session-usage-schema.js";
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
  invokeUsage,
  usageMessage,
  usageReply,
  writeUsage,
} from "./server-methods/usage.test-support.js";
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

async function readUsageReport(
  target: ReturnType<typeof seedUsage>,
  config: Parameters<typeof costWindow>[0],
  params: Record<string, unknown> = { projection: "overview" },
  targets: Array<ReturnType<typeof seedUsage> & { usageFamilySessionIds?: string[] }> = [target],
) {
  const [ok, payload, error] = usageReply(
    await invokeUsage("sessions.usage", { range: "7d", mode: "specific", ...params }, config, {
      rows: {
        store: Object.fromEntries(
          targets.map(({ sessionKey, sessionId, usageFamilySessionIds }) => [
            sessionKey,
            { sessionId, updatedAt: Date.now(), usageFamilySessionIds },
          ]),
        ),
        storePath: resolveOpenClawAgentSqlitePath(target),
      },
    }),
  );
  expect(ok, JSON.stringify(error)).toBe(true);
  return payload as SessionsUsageResult;
}

function statusUsage(
  target: ReturnType<typeof seedUsage>,
  config: Parameters<typeof costWindow>[0],
  at: number,
) {
  return cacheRuntime.loadSessionCostSummariesFromCache({
    config,
    agentId: target.agentId,
    sessions: [
      {
        sessionId: target.sessionId,
        sessionFile: formatSqliteSessionFileMarker({
          ...target,
          storePath: resolveOpenClawAgentSqlitePath(target),
        }),
      },
    ],
    startMs: new Date(at).setHours(0, 0, 0, 0),
    endMs: Date.now(),
    dayBucket: { mode: "utc-offset", utcOffsetMinutes: -new Date(at).getTimezoneOffset() },
    requestRefresh: false,
    maxPublicationWaitMs: 1000,
  });
}

function expectFreshRow(result: SessionsUsageResult, sessionId: string, totalTokens: number) {
  const row = result.sessions.find((item) => item.sessionId === sessionId);
  expect.soft(result.cacheStatus?.status).toBe("fresh");
  expect
    .soft(row?.usage)
    .toMatchObject({ totalTokens, totalCost: expect.closeTo(totalTokens / 100, 10) });
  expect.soft(row?.computing).not.toBe(true);
  expect.soft(row?.usage?.staleSince).toBeUndefined();
  expect.soft(row?.usage?.refreshing).not.toBe(true);
}

function publishPrice(agentDir: string, input: number) {
  publishModelsJsonCostSource(
    agentDir,
    JSON.stringify({
      providers: {
        fixture: {
          models: [{ id: "usage-model", cost: { input, output: 0, cacheRead: 0, cacheWrite: 0 } }],
        },
      },
    }),
  );
}

async function readStatusText(
  current: ReturnType<typeof seedUsage>,
  config: Parameters<typeof costWindow>[0],
  at: number,
) {
  const { buildStatusText } = await import("../status/status-text.js");
  return buildStatusText({
    cfg: config,
    sessionKey: current.sessionKey,
    sessionEntry: { sessionId: current.sessionId, updatedAt: at },
    statusChannel: "webchat",
    provider: "fixture",
    model: "usage-model",
    resolvedVerboseLevel: "off",
    resolvedReasoningLevel: "off",
    resolveDefaultThinkingLevel: async () => undefined,
    isGroup: false,
    defaultGroupActivation: () => "mention",
    modelAuthOverride: "api-key",
    activeModelAuthOverride: "api-key",
    pluginHealthLineOverride: "Plugins: test",
    includeTranscriptUsage: false,
  });
}

it("reprices local estimates in status and off-page usage without rereading idle appends", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const probe = await observeUsageWorkerReads(state.stateDir, []);
    await probe.run(async () => {
      const config = { ...mainConfig(), plugins: { enabled: false } };
      setRuntimeConfigSnapshot(config);
      const at = Date.now() - 1000;
      const current = seedUsage("local-price");
      const other = seedUsage("off-page-price");
      publishPrice(state.agentDir(), 10_000);
      await writeUsage(current, state.workspaceDir, 100, at, 0);
      await writeUsage(other, state.workspaceDir, 200, at, 0);
      const overview = () =>
        readUsageReport(current, config, { projection: "overview", sort: "tokens", offset: 1 });
      const ready = createDeferred();
      sessionCostUsageNotifications.onUpdated = () => ready.resolve();
      const refresh = vi.spyOn(aggregation, "refreshCostUsageCacheForAgent");
      const lifetime = startProjection(config);
      const appendAndIdle = async () => {
        vi.useFakeTimers();
        try {
          await persistSessionTranscriptTurn(current, {
            config,
            messages: [{ message: usageMessage(10, at + 1, 0.25) }],
            updateMode: "inline",
            touchSessionEntry: false,
          });
          await probe.clear();
          await vi.advanceTimersByTimeAsync(30_000);
          expect(
            (await probe.read()).filter((row) => row.kind === "transcript-stats"),
          ).toHaveLength(0);
        } finally {
          vi.useRealTimers();
        }
      };
      try {
        await withinTest(ready.promise, signal);
        await refresh.mock.results.at(-1)?.value;
        expect(await overview()).toMatchObject(fresh(300, 3));
        const revision = getActiveRemoteModelCatalog(config)?.revision;
        const before = await pricing.resolveUsageCostPricingFingerprint(config, state.agentDir());
        publishPrice(state.agentDir(), 20_000);
        expect(await pricing.resolveUsageCostPricingFingerprint(config, state.agentDir())).not.toBe(
          before,
        );
        expect(getActiveRemoteModelCatalog(config)?.revision).toBe(revision);
        await appendAndIdle();
        const status = await readStatusText(current, config, at);
        expect.soft(status.includes("$2.25 · 110 tok (today)")).toBe(true);
        const result = await overview();
        expect(result.sessions.map((row) => row.sessionId)).toEqual([current.sessionId]);
        expect.soft(result).toMatchObject(fresh(310, 6.25));
        refresh.mockClear();
        await appendAndIdle();
        expect(refresh).not.toHaveBeenCalled();
        expect(await overview()).toMatchObject(fresh(320, 6.5));
        expect(await overview()).toMatchObject(fresh(320, 6.5));
        publishPrice(state.agentDir(), 30_000);
        expect(getActiveRemoteModelCatalog(config)?.revision).toBe(revision);
        expect(await overview()).toMatchObject(fresh(320, 9.5));
      } finally {
        await lifetime.stop();
      }
    });
  });
});

it.each(["overview", "status"])("repairs a masked estimate for %s across days", async (reader) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = { ...mainConfig(), plugins: { enabled: false } };
    setRuntimeConfigSnapshot(config);
    const target = seedUsage("masked-estimate");
    const day = 86_400_000;
    const today = Date.now();
    const first = reader === "overview" ? timestamp : today - day;
    publishPrice(state.agentDir(), 10_000);
    await writeUsage(target, state.workspaceDir, 100, first, 0);
    if (reader === "overview") {
      await writeUsage(seedUsage("recorded"), state.workspaceDir, 40, first, 0.4);
    }
    await aggregation.refreshCostUsageCacheForAgent({ config, agentId: target.agentId });
    await writeUsage(
      target,
      state.workspaceDir,
      20,
      reader === "overview" ? first + day : first + 1,
      0,
    );
    publishPrice(state.agentDir(), 20_000);
    if (reader === "status") {
      await writeUsage(target, state.workspaceDir, 10, today, 0.25);
      expect(await readStatusText(target, config, today)).toContain("$0.25 · 10 tok (today)");
      return;
    }
    const result = await readUsageReport(target, config, {
      projection: "overview",
      startDate: "2026-09-18",
      endDate: "2026-09-18",
      sort: "tokens",
      offset: 1,
    });
    expect(result.sessions.map((row) => row.sessionId)).toEqual(["recorded"]);
    expect(result).toMatchObject(fresh(140, 2.4));
  });
});

it.each(["unreadable", "memory", "filtered", "detail", "filtered deadline"] as const)(
  "returns partial totals on price changes under %s holds",
  async (failure) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const config = { ...mainConfig(), plugins: { enabled: false } };
      setRuntimeConfigSnapshot(config);
      const held = seedUsage("held-price");
      const overview = (creatorsOnly = false) =>
        cacheRuntime.loadUsageOverviewSqlFromCache({
          config,
          agentId: held.agentId,
          startMs: timestamp,
          endMs: timestamp + 900_000 - 1,
          grouping: "instance",
          page: { size: 50, sort: "recent", ascending: false, selected: [], creatorsOnly },
        });
      publishPrice(state.agentDir(), 10_000);
      await writeUsage(held, state.workspaceDir, 100, timestamp, 0);
      const healthy = seedUsage("healthy-price");
      if (failure !== "memory") {
        await writeUsage(healthy, state.workspaceDir, 200, timestamp, 0);
      }
      const refreshAgent = aggregation.refreshCostUsageCacheForAgent;
      await refreshAgent({ config, agentId: held.agentId });
      if (failure === "filtered" || failure === "detail") {
        await writeUsage(held, state.workspaceDir, 40, timestamp + 1, 0.4);
        await writeUsage(held, state.workspaceDir, 20, timestamp + 2, 0);
      }
      const releaseHealthy = createDeferred();
      const refresh = vi
        .spyOn(aggregation, "refreshCostUsageCacheForAgent")
        .mockImplementationOnce(async (params) => {
          if (failure === "memory") {
            throw Object.assign(new Error("worker exhausted"), {
              code: "ERR_WORKER_OUT_OF_MEMORY",
            });
          }
          const files = params.sessionFiles ?? [];
          params.onUnreadableTranscripts?.(files.filter((file) => file.includes(":held-price:")));
          if (failure === "detail") {
            await releaseHealthy.promise;
          }
          return refreshAgent({
            ...params,
            sessionFiles: files.filter((file) => file.includes(":healthy-price:")),
          });
        });
      publishPrice(state.agentDir(), 20_000);
      if (failure === "filtered" || failure === "detail") {
        const read = () =>
          readUsageReport(
            held,
            config,
            {
              ...(failure === "filtered" ? { projection: "overview", query: "price" } : {}),
              startDate: "2026-09-18",
              endDate: "2026-09-18",
            },
            [held, healthy],
          );
        if (failure === "detail") {
          const work = new AsyncWorkScope();
          const active = await work.track(read).finally(() => releaseHealthy.resolve());
          await work.runWhenIdle(() => {});
          await work.drain();
          expect(active.cacheStatus?.status).toBe("refreshing");
          expect(
            active.sessions.find((row) => row.sessionId === healthy.sessionId)?.usage,
          ).toMatchObject({
            totalTokens: 200,
            totalCost: 2,
            refreshing: true,
          });
        }
        for (const result of [await read(), await read()]) {
          expect.soft(result.cacheStatus).toMatchObject({ status: "partial", pendingFiles: 0 });
          expect(
            result.sessions.find((row) => row.sessionId === healthy.sessionId)?.usage,
          ).toMatchObject({ totalCost: 4, totalTokens: 200 });
          expect
            .soft(result.sessions.find((row) => row.sessionId === held.sessionId)?.usage)
            .toMatchObject({ totalTokens: 160, totalCost: 1.4, missingCostEntries: 1 });
        }
        expect(refresh).toHaveBeenCalledTimes(1);
        return;
      }
      expect(await overview()).toMatchObject({
        report: { pricingFailed: true, tableTotals: { cost: failure === "memory" ? 1 : 5 } },
        queued: 0,
      });
      refresh.mockClear();
      if (failure === "memory") {
        await writeUsage(healthy, state.workspaceDir, 200, timestamp, 0);
      }
      const expectHeldRow = (result: SessionsUsageResult) => {
        const row = result.sessions.find((item) => item.sessionId === held.sessionId);
        expect.soft(row?.computing).not.toBe(true);
        expect.soft(row?.usage).toMatchObject({
          totalTokens: 100,
          totalCost: 1,
          staleSince: expect.any(Number),
          refreshing: false,
        });
      };
      publishPrice(state.agentDir(), 30_000);
      if (failure === "unreadable" || failure === "filtered deadline") {
        using deadline = vi
          .spyOn(cacheRuntime, "createUsageCostPublicationDeadline")
          .mockReturnValueOnce(0);
        const work = new AsyncWorkScope();
        const release = createDeferred();
        refresh.mockImplementationOnce(async (params) => {
          await release.promise;
          return refreshAgent(params);
        });
        const active = await work
          .track(() =>
            readUsageReport(
              held,
              config,
              {
                projection: "overview",
                ...(failure === "filtered deadline" ? { query: "price" } : {}),
                startDate: "2026-09-18",
                endDate: "2026-09-18",
              },
              [held, healthy],
            ),
          )
          .finally(() => release.resolve());
        await work.runWhenIdle(() => {});
        await work.drain();
        expect(deadline).toHaveBeenCalledOnce();
        expect.soft(active.cacheStatus).toMatchObject({ status: "refreshing", pendingFiles: 1 });
        expectHeldRow(active);
        expect
          .soft(active.sessions.find((row) => row.sessionId === healthy.sessionId)?.usage)
          .toMatchObject({
            totalTokens: 200,
            totalCost: 4,
            staleSince: expect.any(Number),
            refreshing: true,
          });
      }
      expect.soft(await overview()).toMatchObject({
        queued: 0,
        report: { pricingFiles: [], pricingFailed: true, tableTotals: { cost: 7 } },
      });
      const settled = await readUsageReport(held, config, {
        projection: "overview",
        startDate: "2026-09-18",
        endDate: "2026-09-18",
      });
      expect.soft(settled.cacheStatus).toMatchObject({ status: "partial", pendingFiles: 0 });
      expectHeldRow(settled);
      await appendUsage(held, timestamp + 1, 10, "assistant", "file-only");
      expect(await overview(true)).toMatchObject({
        queued: 0,
        report: { pricingFailed: true, pricingFiles: [], refresh: [held.sessionId] },
      });
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(refresh.mock.calls[0]?.[0].sessionFiles).toEqual([
        expect.stringContaining(":healthy-price:"),
      ]);
    });
  },
);

it("only reports admitted missing rows as computing in filtered and SQL Overview", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const held = seedUsage("repair-held");
    await appendUsage(held, Date.now() - 1_000, 10, "assistant", "file-only");
    const read = (...targets: Array<typeof held>) =>
      readUsageReport(held, config, { projection: "overview", query: "repair" }, targets);
    const refreshAgent = aggregation.refreshCostUsageCacheForAgent;
    const refresh = vi
      .spyOn(aggregation, "refreshCostUsageCacheForAgent")
      .mockImplementationOnce(async (params) => {
        params.onUnreadableTranscripts?.(params.sessionFiles ?? []);
        return "refreshed";
      });
    await read(held);
    const partial = await read(held);
    expect
      .soft(partial.cacheStatus)
      .toMatchObject({ status: "partial", pendingFiles: 0, staleFiles: 1 });
    expect.soft(partial.partial?.reason).not.toBe("summarizing");
    expect.soft(partial.sessions).toMatchObject([{ sessionId: held.sessionId, usage: null }]);
    expect.soft(partial.sessions[0]?.computing).not.toBe(true);
    const sqlOverview = (offset = 0) =>
      readUsageReport(held, config, { projection: "overview", offset });
    const heldOnly = await sqlOverview();
    expect
      .soft(heldOnly.cacheStatus)
      .toMatchObject({ status: "partial", pendingFiles: 0, cachedFiles: 0 });
    expect.soft(heldOnly.partial?.reason).not.toBe("summarizing");
    expect.soft(heldOnly.sessions).toMatchObject([{ sessionId: held.sessionId, usage: null }]);
    expect(refresh).toHaveBeenCalledOnce();

    const queued = seedUsage("repair-queued");
    publishPrice(state.agentDir(), 10_000);
    await writeUsage(queued, state.workspaceDir, 20, Date.now() - 1_000, 0);
    vi.spyOn(cacheRuntime, "createUsageCostPublicationDeadline").mockReturnValue(0);
    const readWhileQueued = async (load: () => Promise<SessionsUsageResult>) => {
      const work = new AsyncWorkScope();
      const release = createDeferred();
      refresh.mockImplementationOnce(async (params) => {
        await release.promise;
        return refreshAgent(params);
      });
      try {
        return await work.track(load);
      } finally {
        release.resolve();
        await work.runWhenIdle(() => {});
        await work.drain();
      }
    };
    const active = await readWhileQueued(async () => {
      const repairing = await sqlOverview(2);
      expect
        .soft(repairing.cacheStatus)
        .toMatchObject({ status: "refreshing", pendingFiles: 1, cachedFiles: 0 });
      expect.soft(repairing.partial?.message).toContain("1 of 2");
      return read(held, queued);
    });
    expect
      .soft(active.cacheStatus)
      .toMatchObject({ status: "refreshing", pendingFiles: 1, staleFiles: 2 });
    expect.soft(active.partial?.message).toContain("1 of 2");
    const unavailable = active.sessions.find((row) => row.sessionId === held.sessionId);
    expect.soft(unavailable?.usage).toBeNull();
    expect.soft(unavailable?.computing).not.toBe(true);
    expect(active.sessions.find((row) => row.sessionId === queued.sessionId)).toMatchObject({
      usage: null,
      computing: true,
    });
    expect(refresh.mock.lastCall?.[0].sessionFiles).toEqual([
      expect.stringContaining(":repair-queued:"),
    ]);

    publishPrice(state.agentDir(), 20_000);
    const family = await readWhileQueued(() =>
      readUsageReport(
        queued,
        config,
        { projection: "overview", groupBy: "family", key: queued.sessionKey },
        [{ ...queued, usageFamilySessionIds: [held.sessionId] }],
      ),
    );
    expect(family.cacheStatus).toMatchObject({
      status: "refreshing",
      pendingFiles: 1,
      staleFiles: 2,
    });
    expect(family.sessions[0]?.usage).toMatchObject({ totalTokens: 20, refreshing: true });
    expect(family.sessions[0]?.computing).not.toBe(true);
    expect(family.partial?.reason).not.toBe("summarizing");

    publishPrice(state.agentDir(), 30_000);
    const repricing = await readWhileQueued(sqlOverview);
    expect.soft(repricing.cacheStatus).toMatchObject({ pendingFiles: 1, cachedFiles: 1 });
    expect.soft(repricing.partial?.reason).not.toBe("summarizing");
  });
});

it("counts one SQL Overview repair per missing family, not per transcript", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const prior = seedUsage("prior", "main", "family");
    await appendUsage(prior, Date.now() - 2_000, 10, "assistant", "file-only");
    const current = { ...prior, sessionId: "current" };
    replaceSessionEntrySync(current, {
      sessionId: current.sessionId,
      updatedAt: Date.now(),
      usageFamilyKey: current.sessionKey,
      usageFamilySessionIds: [prior.sessionId, current.sessionId],
    });
    await appendUsage(current, Date.now() - 1_000, 20, "assistant", "file-only");
    const work = new AsyncWorkScope();
    const report = await work.track(() =>
      readUsageReport(current, config, { projection: "overview", groupBy: "family" }),
    );
    await work.runWhenIdle(() => {});
    await work.drain();
    expect(report.sessions).toHaveLength(1);
    expect(report.cacheStatus?.pendingFiles).toBe(2);
    expect(report.partial?.message).toContain("1 of 1");
  });
});

it("reports stale detail as refreshing only while whole-store repair is active", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = { ...mainConfig(), plugins: { enabled: false } };
    setRuntimeConfigSnapshot(config);
    const target = seedUsage("full-repair");
    const current = seedUsage("already-current");
    const read = () =>
      readUsageReport(target, config, { startDate: "2026-09-18", endDate: "2026-09-18" }, [
        target,
        current,
      ]);
    publishPrice(state.agentDir(), 5_000);
    await writeUsage(target, state.workspaceDir, 100, timestamp, 0);
    await writeUsage(current, state.workspaceDir, 20, timestamp, 0.2);
    const refresh = aggregation.refreshCostUsageCacheForAgent;
    await refresh({ config, agentId: target.agentId });
    publishPrice(state.agentDir(), 10_000);
    const started = createDeferred();
    const release = createDeferred();
    vi.spyOn(aggregation, "refreshCostUsageCacheForAgent").mockImplementationOnce(
      async (params) => {
        started.resolve();
        await release.promise;
        return refresh(params);
      },
    );
    const work = new AsyncWorkScope();
    work.run(() =>
      cacheRuntime.requestCostUsageCacheRefresh({
        config,
        agentId: target.agentId,
        storePath: resolveSessionStorePathForScope(target, config),
      }),
    );
    try {
      await withinTest(started.promise, signal);
      const active = await read();
      expect.soft(active.cacheStatus).toMatchObject({ status: "refreshing", pendingFiles: 1 });
      expect
        .soft(active.sessions.find((row) => row.sessionId === current.sessionId)?.usage?.refreshing)
        .not.toBe(true);
      expect
        .soft(active.sessions.find((row) => row.sessionId === target.sessionId)?.usage)
        .toMatchObject({
          totalTokens: 100,
          totalCost: 0.5,
          staleSince: expect.any(Number),
          refreshing: true,
        });
    } finally {
      release.resolve();
      await work.runWhenIdle(() => {});
      await work.drain();
    }
    expectFreshRow(await read(), target.sessionId, 100);
  });
});

it("splits a counted SQLite detail quarter at local midnight", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const target = seedUsage("split-quarter");
    await appendUsage(target, Date.parse("2026-09-18T18:20:00Z"), 10);
    await appendUsage(target, Date.parse("2026-09-18T18:25:00Z"), 20);
    await aggregation.refreshCostUsageCacheForAgent({ config, agentId: target.agentId });
    const result = await readUsageReport(target, config, { range: "all", utcOffset: "UTC+05:37" });
    expect(result.sessions[0]?.usage).toMatchObject({
      totalTokens: 30,
      dailyBreakdown: [
        { date: "2026-09-18", totalTokens: 10 },
        { date: "2026-09-19", totalTokens: 20 },
      ],
    });
  });
});

it("reads a newly applied SQLite detail without replay when the batch has no wait left", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const target = seedUsage("late-detail");
    ensureSessionUsageTables(openOpenClawAgentDatabase(target).db);
    await writeUsage(target, state.workspaceDir, 40, timestamp, 0.4);
    const refresh = vi.spyOn(aggregation, "refreshCostUsageCacheForAgent");
    const work = new AsyncWorkScope();
    const result = await work.track(() =>
      cacheRuntime.loadSessionCostSummariesFromCache({
        config,
        agentId: target.agentId,
        maxPublicationWaitMs: 0,
        sessions: [
          {
            sessionId: target.sessionId,
            sessionFile: formatSqliteSessionFileMarker({
              ...target,
              storePath: resolveOpenClawAgentSqlitePath(target),
            }),
          },
        ],
        startMs: timestamp,
        endMs: timestamp + 900_000 - 1,
      }),
    );
    await work.runWhenIdle(() => {});
    await work.drain();
    expect(result).toMatchObject({
      cacheStatus: { status: "fresh", pendingFiles: 0 },
      summaries: [{ totalCost: 0.4, totalTokens: 40 }],
    });
    expect(refresh).not.toHaveBeenCalled();
  });
});

it("keeps an empty usage window fresh after a local price change", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const probe = await observeUsageWorkerReads(state.stateDir, []);
    await probe.run(async () => {
      const config = { ...mainConfig(), plugins: { enabled: false } };
      setRuntimeConfigSnapshot(config);
      const target = seedUsage("empty-pricing-window");
      const now = Date.now();
      publishPrice(state.agentDir(), 10_000);
      await writeUsage(target, state.workspaceDir, 100, now - 2 * 86_400_000, 0);
      await aggregation.refreshCostUsageCacheForAgent({ config, agentId: target.agentId });
      expect(await readUsageReport(target, config)).toMatchObject(fresh(100, 1));
      publishPrice(state.agentDir(), 20_000);
      const refresh = vi.spyOn(aggregation, "refreshCostUsageCacheForAgent");
      await probe.clear();
      expect.soft(await statusUsage(target, config, now)).toMatchObject({
        cacheStatus: { status: "fresh" },
        summaries: [{ totalTokens: 0, totalCost: 0 }],
      });
      const date = new Date(now).toISOString().slice(0, 10);
      const report = await readUsageReport(target, config, {
        projection: "overview",
        startDate: date,
        endDate: date,
      });
      expect.soft(report).toMatchObject(fresh(0, 0));
      expect.soft(refresh).not.toHaveBeenCalled();
      expect((await probe.read()).filter((row) => row.kind === "transcript-stats")).toHaveLength(0);
    });
  });
});

it("keeps the recorded overview row fresh when only other days need pricing", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const target = seedUsage("pricing-window");
    ensureSessionUsageTables(openOpenClawAgentDatabase(target).db);
    const day = 86_400_000;
    await writeUsage(target, state.workspaceDir, 10, timestamp - day, 0);
    await writeUsage(target, state.workspaceDir, 40, timestamp, 0.4);
    await writeUsage(target, state.workspaceDir, 20, timestamp + day, 0);
    const refresh = vi.spyOn(aggregation, "refreshCostUsageCacheForAgent");
    const report = await readUsageReport(target, config, {
      projection: "overview",
      startDate: "2026-09-18",
      endDate: "2026-09-18",
    });
    expect(report.totals).toMatchObject({ totalTokens: 40, totalCost: 0.4, missingCostEntries: 0 });
    expectFreshRow(report, target.sessionId, 40);
    expect(refresh).not.toHaveBeenCalled();
  });
});

it("keeps new and existing SQLite page rows and status current after the quiet period", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const at = Date.now();
    const existing = seedUsage("existing-idle");
    await appendUsage(existing, at, 10);
    const started = createDeferred();
    sessionCostUsageNotifications.onUpdated = () => started.resolve();
    const lifetime = startProjection(config);
    try {
      await withinTest(started.promise, signal);
      const added = seedUsage("new-idle");
      const refresh = vi.spyOn(aggregation, "refreshCostUsageCacheForAgent");
      for (const [target, expected] of [
        [added, 20],
        [existing, 30],
      ] as const) {
        vi.useFakeTimers();
        await appendUsage(target, at, 20);
        await vi.advanceTimersByTimeAsync(30_000);
        vi.useRealTimers();
        if (target === existing) {
          const { db } = openOpenClawAgentDatabase(target);
          const changed = db
            .prepare(`UPDATE session_windows SET transcript_updated_at = (
            SELECT checkpoint_mtime_ms FROM session_usage_sources WHERE session_id = ?
          ) WHERE session_id = ?`)
            .run(target.sessionId, target.sessionId);
          expect(changed.changes).toBe(1);
        }
        expect.soft(await statusUsage(target, config, at)).toMatchObject(sessionFresh(expected));
        if (target === added) {
          for (const filter of [{ key: target.sessionKey }, { query: target.sessionId }]) {
            const report = await readUsageReport(target, config, {
              projection: "overview",
              ...filter,
            });
            expectFreshRow(report, target.sessionId, expected);
            expect.soft(refresh).not.toHaveBeenCalled();
          }
        }
        vi.useFakeTimers();
        await appendUsage(target, at, 10);
        await vi.advanceTimersByTimeAsync(30_000);
        vi.useRealTimers();
        expectFreshRow(await readUsageReport(target, config), target.sessionId, expected + 10);
        expect.soft(refresh.mock.calls.length).toBe(0);
      }
    } finally {
      await lifetime.stop();
    }
  });
});

it("publishes applied usage at the busy deadline without refreshing SQLite", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const target = seedUsage("busy-usage");
    await appendUsage(target, timestamp, 10);
    await aggregation.refreshCostUsageCacheForAgent({ config, agentId: target.agentId });
    const roster = await agentList.listGatewayAgentsBasic(config);
    vi.spyOn(agentList, "listGatewayAgentsBasic").mockResolvedValue({ ...roster, agents: [] });
    const refresh = vi.spyOn(aggregation, "refreshCostUsageCacheForAgent");
    const { lifetime, publications } = observeProjection(config);
    const claim = claimAgentRunContext(
      "busy-usage",
      { agentId: target.agentId },
      { trackOwner: true },
    );
    vi.useFakeTimers();
    try {
      await appendUsage(target, timestamp, 20);
      await vi.advanceTimersByTimeAsync(299_999);
      expect(publications).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(publications).toMatchObject([{ agentId: "main" }]);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      releaseAgentRunContext("busy-usage", claim);
      await lifetime.stop();
    }
  });
});

it.each(["postgres", "jsonl"])("preserves backend isolation for %s", async (backend) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = mainConfig();
    const target = seedUsage("backend-usage");
    const storePath = resolveSessionStorePathForScope(target, config);
    const sessionFile =
      backend === "jsonl" ? "other.jsonl" : formatSqliteSessionFileMarker({ ...target, storePath });
    const refresh = vi
      .spyOn(aggregation, "refreshCostUsageCacheForAgent")
      .mockResolvedValue("refreshed");
    const work = new AsyncWorkScope();
    vi.useFakeTimers();
    try {
      await withDatabaseEngineSelection(
        {
          effectiveEngines: {
            ...resolveDatabaseFamilyEngines({}),
            agent: backend === "postgres" ? "postgres" : "sqlite",
          },
          postgres: {
            connection: "postgresql://database.example.test/usage",
            schemaPrefix: "usage",
          },
        },
        async () => {
          work.run(() =>
            cacheRuntime.requestCostUsageCacheRefresh({
              agentId: target.agentId,
              storePath,
              sessionFiles: [sessionFile],
              coalesce: "applied",
            }),
          );
          await vi.advanceTimersByTimeAsync(30_000);
          await work.runWhenIdle(() => {});
        },
      );
      expect(refresh).toHaveBeenCalledWith(
        expect.objectContaining({ sessionFiles: [sessionFile] }),
      );
    } finally {
      await work.drain();
    }
  });
});

it("repairs file-only, rewritten and failed write-through histories before idle publication", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = mainConfig();
    setRuntimeConfigSnapshot(config);
    const target = seedUsage("repair-idle");
    const at = Date.now();
    await appendUsage(target, at, 10);
    const db = openOpenClawAgentDatabase(target).db;
    let published = createDeferred();
    sessionCostUsageNotifications.onUpdated = () => published.resolve();
    const refresh = vi.spyOn(aggregation, "refreshCostUsageCacheForAgent");
    const lifetime = startProjection(config);
    try {
      await withinTest(published.promise, signal);
      await refresh.mock.results.at(-1)?.value;
      const check = async (mutate: () => Promise<unknown>, expected: number) => {
        published = createDeferred();
        refresh.mockClear();
        vi.useFakeTimers();
        await mutate();
        await vi.advanceTimersByTimeAsync(30_000);
        await withinTest(published.promise, signal);
        await refresh.mock.results.at(-1)?.value;
        vi.useRealTimers();
        expect.soft(refresh.mock.calls.length).toBe(1);
        const result = await readUsageReport(target, config);
        expect.soft(result.totals.totalTokens).toBe(expected);
        expectFreshRow(result, target.sessionId, expected);
      };
      await check(() => appendUsage(target, at, 20, "assistant", "file-only"), 30);
      await check(async () => {
        const events = readTranscriptEventRows({ db }, target.sessionId).map(
          ({ eventJson }): unknown => JSON.parse(eventJson),
        );
        expect(
          replaceTranscriptSuffixEventsSync(
            { ...target, storePath: resolveOpenClawAgentSqlitePath(target) },
            events,
            events.slice(0, -1),
          ),
        ).toBe(true);
        emitSessionTranscriptUpdate({ target });
        await appendUsage(target, at, 40);
      }, 50);
      await check(async () => {
        db.exec(
          "CREATE TRIGGER fail_usage BEFORE INSERT ON session_usage_quarters BEGIN SELECT RAISE(ABORT, 'usage test failure'); END",
        );
        try {
          await appendUsage(target, at, 50);
        } finally {
          db.exec("DROP TRIGGER fail_usage");
        }
      }, 100);
    } finally {
      await lifetime.stop();
    }
  });
});

it("notifies idle SQLite appends without rereading transcripts until Usage opens", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const probe = await observeUsageWorkerReads(state.stateDir, []);
    await probe.run(async () => {
      const config = {
        ...mainConfig(),
        models: {
          providers: {
            fixture: {
              baseUrl: "https://pricing.example.test",
              models: [
                {
                  id: "usage-model",
                  name: "Usage",
                  cost: { input: 10000, output: 0, cacheRead: 0, cacheWrite: 0 },
                  reasoning: false,
                  input: ["text" as const],
                  maxTokens: 8192,
                },
              ],
            },
          },
        },
      };
      setRuntimeConfigSnapshot(config);
      const target = seedUsage("idle-usage");
      const at = Date.now() - 60_000;
      const entry = { sessionId: target.sessionId, updatedAt: at };
      const report = (params: Record<string, unknown>) => readUsageReport(target, config, params);
      await appendUsage(target, at, 10);
      let published = createDeferred();
      sessionCostUsageNotifications.onUpdated = () => published.resolve();
      const refresh = vi.spyOn(aggregation, "refreshCostUsageCacheForAgent");
      const lifetime = startProjection(config);
      const idleAppend = async (tokens: number, cost = tokens / 100) => {
        vi.useFakeTimers();
        published = createDeferred();
        await persistSessionTranscriptTurn(target, {
          config,
          messages: [{ message: usageMessage(tokens, at + tokens, cost) }],
          updateMode: "inline",
          touchSessionEntry: false,
        });
        await probe.clear();
        await vi.advanceTimersByTimeAsync(30_000);
        await withinTest(published.promise, signal);
        await refresh.mock.results.at(-1)?.value;
        vi.useRealTimers();
        return (await probe.read()).filter((row) => row.kind === "transcript-stats").length;
      };
      try {
        await withinTest(published.promise, signal);
        await refresh.mock.results.at(-1)?.value;
        refresh.mockClear();
        const reads = [];
        for (const tokens of [20, 30, 40]) {
          reads.push(await idleAppend(tokens));
        }
        expect.soft(reads).toEqual([0, 0, 0]);
        expect.soft(refresh).not.toHaveBeenCalled();
        const overview = await report({ projection: "overview" });
        expect.soft(overview).toMatchObject(fresh(100, 1));
        expectFreshRow(overview, target.sessionId, 100);
        await idleAppend(10);
        expect.soft(await report({}), "detail").toMatchObject(fresh(110, 1.1));
        expect.soft(refresh).not.toHaveBeenCalled();
        await idleAppend(50);
        expect
          .soft(await report({ projection: "overview", key: target.sessionKey }), "filtered")
          .toMatchObject(fresh(160, 1.6));
        await idleAppend(25);
        const cost = await formatSessionUsageCostSummary({
          cfg: config,
          sessionKey: target.sessionKey,
          sessionEntry: entry,
        });
        expect.soft(cost).toContain("Session $1.85 · 185 tokens");
        expect.soft(cost).toContain("Last 30d $1.85");
        expect(await idleAppend(100, 0)).toBe(0);
        expect.soft(await statusUsage(target, config, at)).toMatchObject({
          cacheStatus: { status: "fresh" },
          summaries: [
            { totalTokens: 285, totalCost: expect.closeTo(2.85, 10), missingCostEntries: 0 },
          ],
        });
        expect(await idleAppend(50, 0)).toBe(0);
        expect
          .soft(await report({ projection: "overview" }), "estimated")
          .toMatchObject(fresh(335, 3.35));
      } finally {
        vi.useRealTimers();
        await lifetime.stop();
      }
    });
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
    const lifetime = startSessionCostUsageProjectionLifetime({
      getConfig: () => config,
      warn: vi.fn(),
    });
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
