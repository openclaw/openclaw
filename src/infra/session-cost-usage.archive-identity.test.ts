import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveSessionArchiveReadPath } from "../../test/helpers/session-archive.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { createUsageFixture } from "../agents/test-helpers/usage-fixtures.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { encodeSessionArchiveContent } from "../config/sessions/archive-compression.js";
import {
  formatSqliteSessionFileMarker,
  parseSqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import {
  deleteSessionEntryLifecycle,
  loadSessionEntry,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { resolveSessionColdArchivePath } from "../config/sessions/session-cold-storage-codec.js";
import { readSessionColdTranscript as readCold } from "../config/sessions/session-cold-storage-state.js";
import { runSessionColdStorageMaintenance as maintainCold } from "../config/sessions/session-cold-storage.js";
import { costRefreshLane } from "../config/sessions/session-transcript-worker-resources.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { UNKNOWN_USAGE_CREATOR_KEY } from "../shared/usage-aggregates.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import {
  ensureSessionUsageTables,
  type UsageTablesDatabase,
} from "../state/openclaw-agent-session-usage-schema.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { withoutMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import {
  refreshCostUsageCacheForAgent,
  USAGE_COST_REFRESH_BATCH_SIZE,
} from "./session-cost-usage-aggregation.js";
import {
  createUsageCostPublicationDeadline,
  loadUsageOverviewSqlFromCache,
  requestCostUsageCacheRefresh,
} from "./session-cost-usage-cache-runtime.js";
import {
  acquireUsageLock,
  createUsageCacheWrite,
} from "./session-cost-usage-cache.fixtures.test-support.js";
import { writeSessionCostUsageRollupsInDatabase } from "./session-cost-usage-cache.kernel.js";
import { readSessionCostUsageRollupRows as readRollups } from "./session-cost-usage-cache.test-support.js";
import { createUsageArchiveIndex } from "./session-cost-usage-collection.js";
import {
  listUsageCountedTranscriptStats as listTranscripts,
  resolveUsageCostTranscriptFile as resolveTranscript,
} from "./session-cost-usage-collection.test-support.js";
import { createUsageRollupEntry } from "./session-cost-usage-fixtures.test-support.js";
import { readForkRecountCompleteInDatabase } from "./session-cost-usage-fork-recount.worker.js";
import { readUsageOverviewBatch } from "./session-cost-usage-overview-batch.js";
import { usageCostPartitionKey } from "./session-cost-usage-partitions.js";
import { readSessionUsageArchiveUpdatesInDatabase } from "./session-cost-usage-partitions.worker.js";
import { resolveUsageCostPricingFingerprint } from "./session-cost-usage-pricing-context.js";
import { QUARTER_MS } from "./session-cost-usage-quarters.js";
import {
  decodeUsageCostRollupFacts,
  encodeUsageCostRollup,
} from "./session-cost-usage-rollup-codec.js";
import {
  appendSessionUsageRollupContribution,
  createSessionUsageRollupData,
} from "./session-cost-usage-rollup.js";
import { observeUsageWorkerReads } from "./session-cost-usage-worker-io.test-support.js";
import {
  discoverAllSessions,
  loadCostUsageSummary,
  loadCostUsageSummaryFromCache,
  loadSessionCostSummariesFromCache as cachedSessions,
  loadSessionCostSummary as sessionSummary,
  loadSessionLogs,
  loadSessionUsageTimeSeries as timeSeries,
  resolveUsageSessionSource,
} from "./session-cost-usage.js";

const usageRange = (agentId: string, scopedConfig = config) => ({
  agentId,
  config: scopedConfig,
  startMs: 0,
  endMs: Date.now() + 86_400_000,
});
const expectTotal = async (agentId: string, tokens: number, scopedConfig = config) =>
  expect(await loadCostUsageSummary(usageRange(agentId, scopedConfig))).toMatchObject({
    totals: { totalTokens: tokens },
  });
const expectDiscovery = async (agentId: string, sessionId: string, sessionFile: string) =>
  expect(await discoverAllSessions({ agentId })).toEqual([
    expect.objectContaining({ sessionId, sessionFile }),
  ]);
const expectFreshTotal = async (summary: Promise<unknown>, totalTokens: number) =>
  expect(await summary).toMatchObject({
    totals: { totalTokens },
    cacheStatus: { status: "fresh" },
  });
async function withWork(run: (work: AsyncWorkScope) => Promise<void>) {
  const work = new AsyncWorkScope();
  try {
    await run(work);
  } finally {
    await work.drain();
  }
}

const archiveTime = Date.UTC(2026, 7, 26, 12);
const archiveStamp = "2026-08-26T12-00-00.000Z";
const generation = "0123456789abcdef0123456789abcdef";
const config = { plugins: { enabled: false } };

function assistant(tokens: number) {
  const usage = createUsageFixture(tokens - 1, 1, tokens);
  return makeAgentAssistantMessage({
    content: [{ type: "text", text: `answer with ${tokens} tokens` }],
    provider: "fixture",
    model: "usage-fixture",
    timestamp: archiveTime,
    usage: {
      ...usage,
      cost: {
        ...usage.cost,
        input: (tokens - 1) / 1000,
        output: 0.001,
        total: tokens / 1000,
      },
    },
  });
}

function transcript(tokens = 17): SessionManager {
  const manager = SessionManager.inMemory();
  manager.appendMessage({
    role: "user",
    content: "retained archive prompt",
    timestamp: archiveTime,
  });
  manager.appendMessage(assistant(tokens));
  return manager;
}

const serialize = (manager: SessionManager) =>
  [manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") +
  "\n";

describe("usage archive identity", () => {
  let state: OpenClawTestState;
  const main = { agentId: "main", config };

  async function writeArchive(
    manager: SessionManager,
    {
      reason = "reset",
      agentId,
      mtime = archiveTime,
      generated = false,
    }: {
      reason?: "reset" | "deleted";
      agentId?: string;
      mtime?: number;
      generated?: boolean;
    } = {},
  ) {
    const encoded = encodeSessionArchiveContent(serialize(manager));
    const directory = state.sessionsDir(agentId);
    await fs.mkdir(directory, { recursive: true });
    const suffix = `${reason}.${archiveStamp}${generated ? `.${generation}` : ""}${encoded.suffix}`;
    const filePath = path.join(directory, `${manager.getSessionId()}.jsonl.${suffix}`);
    await fs.writeFile(filePath, encoded.bytes);
    await fs.utimes(filePath, new Date(mtime), new Date(mtime));
    return filePath;
  }

  beforeEach(async () => {
    state = await createOpenClawTestState({ label: "usage-archive-identity" });
    await state.writeConfig(config);
    setRuntimeConfigSnapshot(config);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await state.cleanup();
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

  const scopeFor = (
    sessionId: string,
    storePath = path.join(state.sessionsDir(), "sessions.json"),
  ) => ({
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath,
  });
  const seed = async (
    scope: ReturnType<typeof scopeFor>,
    tokens: number,
    touchSessionEntry?: boolean,
    updatedAt = archiveTime,
  ) => {
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt });
    await persistSessionTranscriptTurn(scope, {
      messages: [{ message: assistant(tokens) }],
      touchSessionEntry,
    });
  };
  const coldStorageConfig = ({ agentId, storePath }: ReturnType<typeof scopeFor>) => ({
    ...config,
    agents: { entries: { [agentId]: {} } },
    session: {
      store: storePath,
      maintenance: { coldStorage: { enabled: true, afterDays: 30 } },
    },
  });
  const ageTranscript = async (target: ReturnType<typeof scopeFor>) => {
    await replaceSessionEntry(target, {
      ...expectDefined(loadSessionEntry(target), "usage fixture session"),
      updatedAt: 1,
      lastActivityAt: 1,
      lastInteractionAt: 1,
    });
    runOpenClawAgentWriteTransaction(
      ({ db }) => {
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<DB>(db)
            .updateTable("session_windows")
            .set({ updated_at: 1, transcript_updated_at: 1 })
            .where("session_id", "=", target.sessionId),
        );
      },
      { agentId: "main", env: state.env },
    );
  };
  const usageLookup = (sessionFile: string) => ({ ...main, sessionFile });
  const archiveFixture = async (options: Parameters<typeof writeArchive>[1] = {}) => {
    const manager = transcript();
    const sessionFile = await writeArchive(manager, options);
    return { manager, sessionFile, sessionId: manager.getSessionId() };
  };

  it("uses explicit usage artifacts and validates canonical targets in the worker", async () => {
    const root = state.statePath();
    const sessionsDir = state.sessionsDir();
    const sessionId = "session";
    const storePath = path.join(root, "sessions.json");
    const marker = `sqlite:main:${sessionId}:${storePath}`;
    const stale = `sqlite:main:stale:${storePath}`;
    const foreign = `sqlite:other:${sessionId}:${storePath}`;
    const artifact = path.join(root, `${sessionId}.jsonl`);
    const resolve = async (params: Partial<Parameters<typeof resolveUsageSessionSource>[0]>) =>
      (await resolveUsageSessionSource({ agentId: "main", sessionId, ...params }))?.sessionFile;
    await fs.writeFile(artifact, "explicit artifact");
    const historicalInput = {
      sessionEntry: { sessionFile: marker, sessionId, updatedAt: 1 },
      sessionFile: artifact,
    };
    {
      using observation = observeMainThreadFs();
      expect(await resolve(historicalInput)).toBe(artifact);
      const archived = `${artifact}.reset.2026-10-01T00-00-00.000Z`;
      await fs.rename(artifact, archived);
      expect(await resolve(historicalInput)).toBe(archived);
      expect(await loadSessionLogs({ agentId: "main", sessionId, sessionFile: artifact })).toEqual(
        [],
      );
      expect(observation.calls().existsSync ?? 0).toBe(0);
      expect(observation.calls().readdirSync ?? 0).toBe(0);
      await fs.rename(archived, artifact);
    }
    expect(await resolve({ ...historicalInput, sessionFile: foreign })).toBeUndefined();
    expect(await resolve({ sessionFile: stale })).toBeUndefined();
    expect(await resolve({ sessionFile: marker })).toBe(marker);
    const historicalPath = { sessionEntry: { sessionFile: artifact, sessionId, updatedAt: 1 } };
    expect(await resolve({ sessionId, ...historicalPath })).toBe(
      path.join(sessionsDir, `${sessionId}.jsonl`),
    );
    const sessionTarget = { agentId: "main", sessionId, sessionKey: "agent:main:cost", storePath };
    const mismatchedTarget = { ...sessionTarget, sessionKey: "agent:main:other-cost" };
    await upsertSessionEntryCore(mismatchedTarget, {
      sessionId: "other-session",
      updatedAt: 1,
      usageFamilyKey: mismatchedTarget.sessionKey,
      usageFamilySessionIds: ["previous-session", "other-session"],
    });
    await withoutMainThreadSql(async () => {
      for (const params of [
        { sessionTarget: { ...sessionTarget, sessionKey: "agent:other:cost" } },
        { sessionTarget: mismatchedTarget },
        { sessionId: "other-session", sessionTarget },
        { agentId: "other", sessionTarget },
        { sessionFile: marker, sessionTarget: { ...sessionTarget, sessionKey: " " } },
      ]) {
        expect(await resolve(params)).toBeUndefined();
      }
      expect(await resolve({ sessionId: "   ", sessionFile: artifact, sessionTarget })).toBe(
        `sqlite:main:${sessionId}:${fsSync.realpathSync(path.join(root, "openclaw-agent.sqlite"))}`,
      );
      expect(
        await resolveUsageSessionSource({
          agentId: "main",
          sessionId: "other-session",
          sessionTarget: { ...mismatchedTarget, sessionId: "other-session" },
        }),
      ).toMatchObject({
        entry: {
          usageFamilyKey: mismatchedTarget.sessionKey,
          usageFamilySessionIds: ["previous-session", "other-session"],
        },
      });
    });
    const unreadable = path.join(root, "unreadable.sqlite");
    await fs.writeFile(unreadable, "not a SQLite database");
    await expect(
      resolve({
        sessionFile: artifact,
        sessionTarget: { ...sessionTarget, storePath: unreadable },
      }),
    ).rejects.toThrow();
    expect(await fs.readFile(unreadable, "utf8")).toBe("not a SQLite database");
    const cancelled = new Error("usage request closed");
    await withWork(async (work) => {
      const resolving = work.track(() => resolve({ sessionTarget }));
      work.beginClose(cancelled);
      await expect(resolving).rejects.toBe(cancelled);
    });
  });

  it("keeps symlinked shared-store usage with its logical agent before and after archival", async () => {
    const storePath = state.statePath("custom", "shared-link.sqlite");
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    await fs.mkdir(path.dirname(storePath), { recursive: true });
    await fs.symlink(database.path, storePath);
    const scopedConfig = { ...config, session: { store: storePath } };
    await state.writeConfig(scopedConfig);
    setRuntimeConfigSnapshot(scopedConfig);
    const fixtures = [
      { agentId: "main", sessionId: "main-usage", tokens: 17 },
      { agentId: "ops", sessionId: `usage-${"x".repeat(300)}`, tokens: 29 },
    ].map(({ agentId, sessionId, tokens }) => ({
      agentId,
      sessionId,
      tokens,
      sessionKey: `agent:${agentId}:usage`,
      storePath,
    }));
    for (const fixture of fixtures) {
      await seed(fixture, fixture.tokens);
    }
    for (const archived of [false, true]) {
      if (archived) {
        for (const { agentId, sessionKey } of fixtures) {
          await deleteSessionEntryLifecycle({
            agentId,
            storePath,
            archiveTranscript: true,
            target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
          });
        }
      }
      for (const { agentId, sessionId, tokens } of fixtures) {
        const files = await listTranscripts(agentId);
        expect(files).toEqual([
          expect.objectContaining({ sessionId, kind: archived ? "jsonl" : "sqlite" }),
        ]);
        if (!archived) {
          expect(parseSqliteSessionFileMarker(files[0]?.filePath)).toMatchObject({ agentId });
        }
        await expectTotal(agentId, tokens, scopedConfig);
      }
    }
    const legacy = transcript(11);
    const legacyPath = path.join(
      path.dirname(storePath),
      `${legacy.getSessionId()}.jsonl.reset.${archiveStamp}`,
    );
    await fs.writeFile(legacyPath, serialize(legacy));
    for (const { agentId, sessionId, tokens } of fixtures) {
      const files = await listTranscripts(agentId);
      expect(files).toHaveLength(2);
      expect(new Set(files.map((file) => file.sessionId))).toEqual(
        new Set([sessionId, legacy.getSessionId()]),
      );
      await expectTotal(agentId, tokens + 11, scopedConfig);
    }
  });

  it("refreshes retained rollups in a request-configured store", async () => {
    const storePath = state.statePath("custom.sqlite");
    const scopedConfig = { ...config, session: { store: storePath } };
    const scope = scopeFor("refresh-usage", storePath);
    await seed(scope, 17);
    const params = { agentId: "main", config: scopedConfig, startMs: 0, endMs: Date.now() };
    await expectFreshTotal(loadCostUsageSummary(params), 17);
    await persistSessionTranscriptTurn(scope, { messages: [{ message: assistant(29) }] });
    await withWork(async (work) => {
      await work.track(() => loadCostUsageSummaryFromCache(params));
      await work.runWhenIdle(() => undefined);
      await expectFreshTotal(
        loadCostUsageSummaryFromCache({ ...params, requestRefresh: false }),
        46,
      );
      expect(readRollups("main")).toHaveLength(1);
    });
  });

  it("refreshes cold usage without restoring transcripts and reports a missing archive", async () => {
    const scope = scopeFor("cold-usage");
    const coldConfig = coldStorageConfig(scope);
    const archiveOne = async () =>
      expect(await maintainCold({ config: coldConfig })).toMatchObject({
        archivedTranscripts: 1,
        externalizedTranscripts: 0,
      });
    await seed(scope, 17, false);
    const hotScope = { ...scope, sessionId: "hot-usage", sessionKey: "agent:main:hot-usage" };
    await seed(hotScope, 19, undefined, Date.now());
    await replaceSessionEntry(scope, { sessionId: "current-usage", updatedAt: Date.now() });
    await ageTranscript(scope);
    await sessionSummary(usageLookup(formatSqliteSessionFileMarker(hotScope)));
    const inventoryFor = async (sessionId: string) =>
      (await listTranscripts("main")).find((file) => file.sessionId === sessionId);
    const before = (await inventoryFor(scope.sessionId))!;
    await archiveOne();
    expect(await inventoryFor(scope.sessionId)).toEqual(before);
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    expect(readCold(database.db, scope.sessionId)).toBeDefined();
    const sessions = [
      before.filePath,
      formatSqliteSessionFileMarker(hotScope),
      formatSqliteSessionFileMarker(hotScope),
      formatSqliteSessionFileMarker({ ...scope, sessionId: "absent" }),
    ].map((sessionFile) => ({ sessionFile }));
    expect(await cachedSessions({ ...main, sessions, requestRefresh: false })).toMatchObject({
      summaries: [null, { totalTokens: 19 }, { totalTokens: 19 }, null],
      cacheStatus: { cachedFiles: 2, pendingFiles: 2 },
    });
    expect(readCold(database.db, scope.sessionId)).toBeDefined();
    await expectTotal("main", 36);
    expect(readCold(database.db, scope.sessionId)).toBeDefined();
    const discovered = expectDefined(
      (await discoverAllSessions(main)).find((session) => session.sessionId === scope.sessionId),
      "cold usage discovery",
    );
    expect(
      await cachedSessions({ ...main, sessions: [discovered], requestRefresh: false }),
    ).toMatchObject({
      summaries: [{ totalTokens: 17, totalCost: 0.017 }],
      cacheStatus: { status: "fresh" },
    });
    expect(
      await cachedSessions({
        ...main,
        sessions: [{ sessionFile: before.filePath }],
        startMs: archiveTime - 1,
        endMs: archiveTime + 1,
        requestRefresh: false,
      }),
    ).toMatchObject({
      summaries: [{ totalTokens: 17, totalCost: 0.017 }],
      cacheStatus: { status: "fresh" },
    });
    const kysely = getNodeSqliteKysely<DB>(database.db);
    const header = executeSqliteQuerySync(
      database.db,
      kysely
        .selectFrom("transcript_events")
        .select("event_json")
        .where("session_id", "=", scope.sessionId)
        .where("seq", "=", 0),
    ).rows[0]?.event_json;
    expect(header).toEqual(expect.stringContaining('"type":"session"'));
    executeSqliteQuerySync(
      database.db,
      kysely
        .updateTable("transcript_events")
        .set({
          event_json: JSON.stringify({ ...JSON.parse(header!), inheritedThrough: ["parent-turn"] }),
        })
        .where("session_id", "=", scope.sessionId)
        .where("seq", "=", 0),
    );
    executeSqliteQuerySync(
      database.db,
      kysely.deleteFrom("cache_entries").where("scope", "=", "session-cost-usage-fork-recount"),
    );
    const rollups = readRollups("main");
    await refreshCostUsageCacheForAgent(main);
    expect(readRollups("main")).toEqual(rollups);
    expect(readForkRecountCompleteInDatabase(database.db)).toBe(true);
    expect(readCold(database.db, scope.sessionId)).toBeDefined();
    executeSqliteQuerySync(
      database.db,
      kysely.deleteFrom("cache_entries").where("scope", "=", "session-cost-usage-fork-recount"),
    );
    const coldArchive = resolveSessionColdArchivePath(
      database.path,
      expectDefined(readCold(database.db, scope.sessionId), "cold fork archive").archive_name,
    );
    await fs.rename(coldArchive, `${coldArchive}.away`);
    try {
      await refreshCostUsageCacheForAgent({
        ...main,
        sessionFiles: [before.filePath],
        forkRecount: [before.filePath],
        waitForRefresh: true,
      });
    } finally {
      await fs.rename(`${coldArchive}.away`, coldArchive);
    }
    expect(readRollups("main")).toEqual(rollups);
    expect(readForkRecountCompleteInDatabase(database.db)).toBe(true);
    const missingScope = scopeFor("missing-usage", scope.storePath);
    await seed(missingScope, 19, false);
    await ageTranscript(missingScope);
    const missingFile = expectDefined(
      await inventoryFor(missingScope.sessionId),
      "missing archive inventory",
    );
    await archiveOne();
    const archive = expectDefined(readCold(database.db, missingScope.sessionId), "cold archive");
    await fs.unlink(resolveSessionColdArchivePath(database.path, archive.archive_name));
    await expect(refreshCostUsageCacheForAgent(main)).rejects.toThrow(/missing|unreadable/);
    expect(readRollups("main")).toEqual(rollups);
    await expect(
      loadSessionLogs({ agentId: "main", sessionFile: missingFile.filePath }),
    ).rejects.toThrow(/missing|unreadable/);
    expect(readRollups("main")).toEqual(rollups);
    expect(readCold(database.db, missingScope.sessionId)).toBeDefined();
  });

  it("keeps refreshing healthy usage when a stripped transcript lost its cold archive", async () => {
    const strippedScope = scopeFor("stripped-usage");
    const coldConfig = coldStorageConfig(strippedScope);
    await seed(strippedScope, 17, false);
    await expect(refreshCostUsageCacheForAgent(main)).resolves.toBe("refreshed");
    await replaceSessionEntry(strippedScope, { sessionId: "current-usage", updatedAt: Date.now() });
    await ageTranscript(strippedScope);
    expect(await maintainCold({ config: coldConfig })).toMatchObject({ archivedTranscripts: 1 });
    const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const kysely = getNodeSqliteKysely<DB>(database.db);
    executeSqliteQuerySync(
      database.db,
      kysely
        .deleteFrom("session_transcript_cold_archives")
        .where("session_id", "=", strippedScope.sessionId),
    );
    expect(readCold(database.db, strippedScope.sessionId)).toBeUndefined();
    expect(
      executeSqliteQuerySync(
        database.db,
        kysely
          .selectFrom("transcript_events")
          .select("seq")
          .where("session_id", "=", strippedScope.sessionId)
          .where("event_json", "is", null)
          .where("event_zstd", "is", null),
      ).rows.length,
    ).toBeGreaterThan(0);
    const healthyScope = scopeFor("healthy-usage");
    await seed(healthyScope, 19, undefined, Date.now());
    await expect(refreshCostUsageCacheForAgent(main)).resolves.toBe("refreshed");
    const expectReport = async (
      report: Promise<{ totals: { totalTokens: number }; cacheStatus?: { status: string } }>,
      totalTokens: number,
      status: string,
    ) => {
      expect(await report).toMatchObject({ totals: { totalTokens }, cacheStatus: { status } });
      expect(await overview()).toMatchObject({ queued: 0 });
    };
    const split = { ...main, startMs: archiveTime - 1, endMs: archiveTime + 1 };

    await expectReport(
      loadCostUsageSummaryFromCache({
        ...split,
        requestRefresh: true,
        publicationDeadline: createUsageCostPublicationDeadline(),
      }),
      19,
      "partial",
    );
    await expectReport(
      loadCostUsageSummaryFromCache({ ...split, requestRefresh: true }),
      19,
      "partial",
    );
    await expectReport(
      loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: true }),
      36,
      "fresh",
    );
    await persistSessionTranscriptTurn(healthyScope, { messages: [{ message: assistant(23) }] });
    await expect(refreshCostUsageCacheForAgent(main)).resolves.toBe("refreshed");
    await expectReport(
      loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      59,
      "fresh",
    );
  });

  it("discovers and reads compressed deleted archives for a non-main agent", async ({ signal }) => {
    const agentId = "worker";
    const { sessionId, sessionFile } = await archiveFixture({
      reason: "deleted",
      agentId,
      generated: true,
    });
    const sourceStats = await fs.stat(sessionFile);
    const sessions = await discoverAllSessions({ agentId });
    expect(sessions).toEqual([{ sessionId, sessionFile, mtime: sourceStats.mtimeMs }]);

    const resolved = expectDefined(await resolveTranscript(sessionFile), "resolved archive");
    expect(resolved).toMatchObject({ size: sourceStats.size, mtimeMs: sourceStats.mtimeMs });
    expect(resolved.filePath).not.toBe(sessionFile);

    const cacheLookup = { agentId, config, sessions: [{ sessionId, sessionFile }] };
    expect(readRollups(agentId)).toEqual([]);
    await withWork(async (work) => {
      expect(
        await racePromiseWithAbortSignal(
          work.track(() => cachedSessions(cacheLookup)),
          signal,
        ),
      ).toMatchObject({
        summaries: [null],
        cacheStatus: { status: "refreshing", cachedFiles: 0, pendingFiles: 1 },
      });
      await racePromiseWithAbortSignal(
        work.runWhenIdle(() => undefined),
        signal,
      );
      expect(readRollups(agentId)).toHaveLength(1);
    });
    expect(await cachedSessions({ ...cacheLookup, requestRefresh: false })).toMatchObject({
      summaries: [{ sessionId, sessionFile, totalTokens: 17 }],
      cacheStatus: { status: "fresh", cachedFiles: 1, pendingFiles: 0 },
    });

    const lookup = { agentId, sessionId, config };
    expect(await sessionSummary(lookup)).toMatchObject({ sessionFile, totalTokens: 17 });
    expect(await loadSessionLogs(lookup)).toEqual([
      expect.objectContaining({ role: "user", content: "retained archive prompt" }),
      expect.objectContaining({ role: "assistant", tokens: 17 }),
    ]);
    expect(await timeSeries(lookup)).toMatchObject({
      sessionId,
      points: [expect.objectContaining({ totalTokens: 17, cumulativeTokens: 17 })],
    });
    expect(readRollups(agentId).map((row) => row.key)).toEqual([resolved.filePath]);
  });

  it("excludes a compressed archive copy of SQLite only in its owning agent", async () => {
    const manager = transcript(100);
    const sessionId = manager.getSessionId();
    await seed({ ...scopeFor(sessionId), sessionKey: "agent:main:main" }, 17, false);
    const mainArchive = await writeArchive(manager);
    const workerArchive = await writeArchive(manager, { agentId: "worker" });
    const readFile = vi.spyOn(fsSync, "readFileSync");
    await listTranscripts("main");
    expect(readFile.mock.calls.filter(([file]) => file === mainArchive)).toEqual([]);
    readFile.mockRestore();

    const sessions = await discoverAllSessions({ agentId: "main" });
    expect.soft(sessions).toEqual([
      expect.objectContaining({
        sessionId,
        sessionFile: expect.stringContaining(`sqlite:main:${sessionId}:`),
      }),
    ]);
    const lookup = usageLookup(expectDefined(sessions[0], "SQLite session").sessionFile);
    expect(await sessionSummary(lookup)).toMatchObject({ totalTokens: 17 });
    expect(await timeSeries(lookup)).toMatchObject({
      points: [{ input: 16, output: 1, totalTokens: 17 }],
    });
    expect(await loadSessionLogs(lookup)).toEqual([
      expect.objectContaining({ role: "assistant", tokens: 17, cost: 0.017 }),
    ]);
    await expectTotal("main", 17);
    await expectDiscovery("worker", sessionId, workerArchive);
    await expectTotal("worker", 100);

    const worker = await import("./session-cost-usage-worker-runtime.js");
    const run = worker.runUsageCostWorker;
    const recheck = vi
      .spyOn(worker, "runUsageCostWorker")
      .mockImplementationOnce((prepared, op, wait) => {
        if (op.kind !== "summary") {
          throw new Error("Expected an aggregate summary");
        }
        return run(prepared, { ...op, recheckArchives: [sessionId] }, wait);
      });
    await expectFreshTotal(
      loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      17,
    );
    expect(recheck).toHaveBeenCalledTimes(1);
  });

  it("keeps the first billing path order when timeline timestamps tie", async () => {
    const scope = scopeFor("rewound-usage");
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: archiveTime });
    const timestamp = new Date(archiveTime).toISOString();
    await replaceTranscriptEvents(scope, [
      { type: "message", id: "root", parentId: null, timestamp, message: assistant(1) },
      { type: "message", id: "old", parentId: "root", timestamp, message: assistant(2) },
      {
        type: "leaf",
        id: "rewind",
        parentId: "old",
        targetId: "root",
        timestamp,
        billsDisplaced: true,
      },
      { type: "message", id: "new", parentId: "root", timestamp, message: assistant(4) },
      { type: "message", id: "tip", parentId: "new", timestamp, message: assistant(3) },
    ]);

    expect(
      await timeSeries({
        ...usageLookup(formatSqliteSessionFileMarker(scope)),
        maxPoints: 2,
      }),
    ).toMatchObject({
      points: [
        { totalTokens: 5, cumulativeTokens: 5 },
        { totalTokens: 5, cumulativeTokens: 10 },
      ],
    });
  });

  it("keeps a normalized registered archive distinct from a primary with the same basename", async () => {
    const manager = transcript(29);
    const sessionId = manager.getSessionId();
    const scope = scopeFor("./" + sessionId);
    await seed(scope, 17);
    await deleteSessionEntryLifecycle({
      agentId: scope.agentId,
      storePath: scope.storePath,
      archiveTranscript: true,
      target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
    });
    const archive = expectDefined((await listTranscripts("main"))[0], "registered archive");
    expect(archive.sessionId).toBe(scope.sessionId);
    expect(path.basename(archive.sourcePath).startsWith(sessionId + ".jsonl.deleted.")).toBe(true);
    const primary = path.join(state.sessionsDir(), sessionId + ".jsonl");
    await fs.writeFile(primary, serialize(manager));
    await expectTotal("main", 46);
    const archived = { sessionFile: archive.sourcePath, sessionId: scope.sessionId };
    const live = { sessionFile: primary, sessionId };
    for (const target of [archived, live]) {
      await refreshCostUsageCacheForAgent({ ...main, sessionFiles: [target.sessionFile] });
      expect(
        await cachedSessions({ ...main, sessions: [archived, live], requestRefresh: false }),
      ).toMatchObject({
        summaries: [{ totalTokens: 17 }, { totalTokens: 29 }],
        cacheStatus: { status: "fresh", cachedFiles: 2, pendingFiles: 0 },
      });
      expect(
        readRollups("main")
          .map((row) => row.key)
          .toSorted(),
      ).toEqual([archive.sourcePath, primary].toSorted());
    }
  });

  it("counts a live transcript and its compressed replacements once across refreshes", async () => {
    const { manager, sessionFile, sessionId } = await archiveFixture();
    const primary = path.join(state.sessionsDir(), sessionId + ".jsonl");
    manager.appendMessage(assistant(29));
    await fs.writeFile(primary, serialize(manager));
    const keys = () => readRollups("main").map((row) => row.key);
    await expectTotal("main", 46);
    for (const sessionFiles of [[primary, sessionFile], [sessionFile, primary], [sessionFile]]) {
      await refreshCostUsageCacheForAgent({ ...main, sessionFiles });
      expect(
        await loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      ).toMatchObject({ totals: { totalTokens: 46 } });
    }
    expect(keys()).toEqual([primary]);
    await fs.unlink(primary);
    for (const [pass, total] of [17, 46, 46].entries()) {
      if (pass === 1) {
        await writeArchive(manager, { mtime: archiveTime + 2000 });
      }
      await refreshCostUsageCacheForAgent(main);
      await expectTotal("main", total);
      expect(keys()).toEqual([primary]);
      await expectDiscovery("main", sessionId, sessionFile);
    }
  });

  it("never accepts decoded cache files as targeted usage sources", async () => {
    const { manager, sessionFile } = await archiveFixture();
    for (const root of ["first", "second"]) {
      const cache = state.statePath(root, "session-archive-read-cache");
      await fs.mkdir(cache, { recursive: true });
      const file = resolveSessionArchiveReadPath(sessionFile, await fs.stat(sessionFile), cache);
      await fs.writeFile(file, serialize(manager));
      await refreshCostUsageCacheForAgent({ ...main, sessionFiles: [file] });
      expect(readRollups("main")).toEqual([]);
    }
  });

  it("keeps real transcripts in a configured store named like the archive cache", async () => {
    const directory = state.statePath("session-archive-read-cache");
    const storePath = path.join(directory, "sessions.json");
    const file = path.join(directory, "chat.jsonl");
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(file, serialize(transcript()));
    await fs.writeFile(
      resolveSessionArchiveReadPath(file + ".zst", { size: 12, mtimeMs: 34 }, directory),
      serialize(transcript(99)),
    );
    const scoped = { ...config, session: { store: storePath } };
    await expectTotal("main", 17, scoped);
    await refreshCostUsageCacheForAgent({ ...main, config: scoped, sessionFiles: [file] });
    expect(readRollups("main").map((row) => row.key)).toEqual([file]);
  });

  it("reads only the requested plain archive alias and preserves unrelated usage until full refresh", async () => {
    const probe = await observeUsageWorkerReads(state.stateDir, []);
    await probe.run(async () => {
      const manager = transcript();
      const primary = path.join(state.sessionsDir(), manager.getSessionId() + ".jsonl");
      const archive = primary + ".reset." + archiveStamp;
      await fs.mkdir(state.sessionsDir(), { recursive: true });
      await fs.writeFile(archive, serialize(manager));
      await fs.utimes(archive, new Date(archiveTime), new Date(archiveTime));
      const { db } = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      ensureSessionUsageTables(db);
      const unrelated = Array.from({ length: 20 }, (_, i) => state.statePath(`gone-${i}.jsonl`));
      const add = db.prepare(
        "INSERT INTO session_usage_sources (rollup_key, pricing_fingerprint, rollup_updated_at) VALUES (?, 'fixture', 1)",
      );
      for (const key of [archive, ...unrelated]) {
        add.run(key);
      }
      const keys = () =>
        db
          .prepare("SELECT rollup_key FROM session_usage_sources ORDER BY rollup_key")
          .all()
          .map((row) => row.rollup_key);
      const observed = async () =>
        (await probe.read()).flatMap((row) => (row.kind === "archive-row" ? [row.key] : []));
      expect(await refreshCostUsageCacheForAgent({ ...main, sessionFiles: [archive] })).toBe(
        "refreshed",
      );
      expect(await observed()).toEqual([archive]);
      expect(keys()).toEqual([primary, ...unrelated].toSorted());
      expect(
        await cachedSessions({
          ...main,
          sessions: [{ sessionId: manager.getSessionId(), sessionFile: archive }],
          requestRefresh: false,
        }),
      ).toMatchObject({ summaries: [{ totalTokens: 17, totalCost: 0.017 }] });
      await probe.clear();
      const result = await overview();
      if ("refusal" in result || !result.aggregate) {
        throw new Error("Expected the refreshed archive in the overview");
      }
      expect(result.staleSessionFiles).toEqual([]);
      expect(readUsageOverviewBatch(result.aggregate)).toMatchObject([{ totalTokens: 17 }]);
      const overviewReads = await probe.read();
      expect(overviewReads.some((row) => row.kind === "archive-query")).toBe(true);
      expect(overviewReads.filter((row) => row.kind === "archive-row")).toEqual([]);
      await probe.clear();
      expect(await refreshCostUsageCacheForAgent(main)).toBe("refreshed");
      expect(await observed()).toEqual([primary, ...unrelated].toSorted());
      expect(keys()).toEqual([primary]);
    });
  });

  it("keeps equal-time recovery candidates in SQLite key order for a multi-key lookup", () => {
    const primary = state.statePath("current.jsonl");
    const alias = (name: string) => state.statePath(name + ".jsonl.reset." + archiveStamp);
    const earlier = alias("\ue000");
    const later = alias("\u{10000}");
    const aliases = [
      later,
      ...Array.from({ length: 199 }, (_, n) => alias(String(n))),
      earlier,
      later,
    ];
    const index = expectDefined(
      createUsageArchiveIndex([[primary, { kind: "jsonl", sourcePath: primary, aliases }]]),
      "plain archive aliases",
    );
    const { db } = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    ensureSessionUsageTables(db);
    const add = db.prepare(
      "INSERT INTO session_usage_sources (rollup_key, pricing_fingerprint, rollup_updated_at) VALUES (?, 'fixture', 1)",
    );
    add.run(later);
    add.run(earlier);
    for (const [key, stamp] of readSessionUsageArchiveUpdatesInDatabase(db, index)) {
      index.remember(key, stamp);
    }
    expect(index.recoveryKeys(primary)).toEqual([primary, earlier, later]);
  });

  const legacyCachePath = async (file: string) =>
    resolveSessionArchiveReadPath(
      file,
      await fs.stat(file),
      state.statePath("old", "session-archive-read-cache"),
    );

  it.each(["legacy", "in-place", "renamed"])(
    "recovers the latest rollup across a cache move (%s)",
    async (replacement) => {
      const updated = replacement !== "legacy";
      const { manager, sessionFile, sessionId } = await archiveFixture();
      const key = await legacyCachePath(sessionFile);
      const { db } = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      ensureSessionUsageTables(db);
      const pricingFingerprint = await resolveUsageCostPricingFingerprint(config, state.agentDir());
      const rollup = createSessionUsageRollupData();
      appendSessionUsageRollupContribution(rollup, {
        timestamp: archiveTime,
        role: "assistant",
        provider: "test",
        model: "fixture",
        toolNames: [],
        toolResultCounts: { total: 0, errors: 0 },
        usageTotals: { ...rollup.untimestamped.totals, totalTokens: 17, totalCost: 0.017 },
      });
      const encoded = encodeUsageCostRollup(
        createUsageRollupEntry(rollup, { pricingFingerprint, scannedAt: archiveTime }),
      );
      writeSessionCostUsageRollupsInDatabase(db, [
        createUsageCacheWrite(key, encoded.valueJson, archiveTime, encoded.blob),
      ]);
      const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
      const keys = () =>
        executeSqliteQuerySync(db, kysely.selectFrom("session_usage_sources").select("rollup_key"))
          .rows;
      expect(keys()).toEqual([]);
      expect(readRollups("main").map((row) => row.key)).toEqual([key]);
      if (updated) {
        manager.appendMessage(assistant(29));
        expect(await writeArchive(manager, { mtime: archiveTime + 2000 })).toBe(sessionFile);
        await refreshCostUsageCacheForAgent({ ...main, sessionFiles: [sessionFile] });
        expect(
          await loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
        ).toMatchObject({ totals: { totalTokens: 46 } });
      }
      const damaged = replacement === "renamed" ? sessionFile + ".replacement" : sessionFile;
      await fs.writeFile(damaged, "not a zstd frame");
      if (damaged !== sessionFile) {
        await fs.rename(damaged, sessionFile);
      }
      await refreshCostUsageCacheForAgent({ ...main, sessionFiles: [sessionFile] });
      expect(keys()).toEqual([
        { rollup_key: path.join(state.sessionsDir(), sessionId + ".jsonl") },
      ]);
      const totalTokens = updated ? 46 : 17;
      expect(
        await loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      ).toMatchObject({ totals: { totalTokens, totalCost: totalTokens / 1000 } });
    },
  );

  it("refreshes in-range charges when a restored transcript predates the page", async () => {
    const { manager, sessionId } = await archiveFixture();
    await expectTotal("main", 17);
    manager.appendMessage(assistant(29));
    const primary = path.join(state.sessionsDir(), sessionId + ".jsonl");
    await fs.writeFile(primary, serialize(manager));
    const restored = new Date(archiveTime - QUARTER_MS);
    await fs.utimes(primary, restored, restored);
    const creators = [UNKNOWN_USAGE_CREATOR_KEY];
    expect(await overview(["unmatched"])).toMatchObject({ staleSessionFiles: [] });
    await withWork(async (work) => {
      expect(await work.track(() => overview(creators))).toMatchObject({
        staleSessionFiles: [primary],
      });
      await work.runWhenIdle(() => undefined);
    });
    for (const filter of [creators, undefined]) {
      const result = await overview(filter);
      if ("refusal" in result || !result.aggregate) {
        throw new Error("Expected in-range usage after refreshing the restored primary");
      }
      expect(result.staleSessionFiles).toEqual([]);
      expect(result.report.tableTotals.tokens).toBe(0);
      expect(readUsageOverviewBatch(result.aggregate)).toMatchObject([{ totalTokens: 46 }]);
    }
    expect(await overview(["unmatched"])).not.toHaveProperty("aggregate");
  });

  it.each([true, false])(
    "excludes charges after restoring an old empty primary (archive kept: %s)",
    async (keepArchive) => {
      const { manager, sessionId, sessionFile } = await archiveFixture();
      await expectTotal("main", 17);
      if (!keepArchive) {
        await fs.unlink(sessionFile);
      }
      const primary = path.join(state.sessionsDir(), sessionId + ".jsonl");
      await fs.writeFile(primary, JSON.stringify(manager.getHeader()) + "\n");
      const restored = new Date(archiveTime - QUARTER_MS);
      await fs.utimes(primary, restored, restored);
      await withWork(async (work) => {
        const result = await work.track(overview);
        expect(result).toMatchObject({
          staleSessionFiles: [primary],
          report: { tableTotals: { tokens: 0 } },
        });
        expect(result).not.toHaveProperty("aggregate");
        await work.runWhenIdle(() => undefined);
      });
      expect(
        await loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      ).toMatchObject({
        totals: { totalTokens: 0 },
      });
    },
  );

  it.each([
    "readable",
    "corrupt",
    "live",
    "targeted-corrupt",
    "targeted-live",
    "targeted-primary",
    "targeted-missing-primary",
    "overview",
    "overview-legacy",
    "overview-legacy-filtered",
    "overview-legacy-corrupt",
    "older-restored",
    "overview-sqlite",
  ])("migrates previous-root usage only after recovery (%s)", async (scenario) => {
    const damaged = scenario === "overview-legacy-corrupt";
    const { manager, sessionFile, sessionId } = await archiveFixture(
      damaged ? { mtime: archiveTime + 4000 } : {},
    );
    await expectTotal("main", 17);
    const original = expectDefined(readRollups("main")[0], "seed rollup").key;
    const legacy = await legacyCachePath(sessionFile);
    const primary = path.join(state.sessionsDir(), sessionId + ".jsonl");
    const { db } = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const sql = getNodeSqliteKysely<UsageTablesDatabase>(db);
    const sources = () =>
      executeSqliteQuerySync(db, sql.selectFrom("session_usage_sources").select("rollup_key")).rows;
    const moveSource = (originalKey: string, legacyKey: string) => {
      for (const [from, to] of [
        [originalKey, legacyKey],
        [
          usageCostPartitionKey(originalKey, "2026-08-01"),
          usageCostPartitionKey(legacyKey, "2026-08-01"),
        ],
      ] as const) {
        executeSqliteQuerySync(
          db,
          sql.updateTable("cache_entries").set({ key: to }).where("key", "=", from),
        );
      }
      executeSqliteQuerySync(
        db,
        sql
          .updateTable("session_usage_sources")
          .set({ rollup_key: legacyKey })
          .where("rollup_key", "=", originalKey),
      );
    };
    moveSource(original, legacy);
    expect(sources()).toEqual([{ rollup_key: legacy }]);
    if (scenario === "older-restored") {
      await fs.writeFile(primary, JSON.stringify(manager.getHeader()) + "\n");
      const restored = new Date(archiveTime - QUARTER_MS);
      await fs.utimes(primary, restored, restored);
      await withWork(async (work) => {
        const result = await work.track(overview);
        expect(result).toMatchObject({ staleSessionFiles: [primary] });
        expect(result).not.toHaveProperty("aggregate");
        await work.runWhenIdle(() => undefined);
      });
      expect(sources()).toEqual([{ rollup_key: primary }]);
      expect(
        await loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      ).toMatchObject({ totals: { totalTokens: 0 } });
      return;
    }
    if (scenario === "readable") {
      expect(
        await loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      ).toMatchObject({ totals: { totalTokens: 17, totalCost: 0.017 } });
      expect(sources()).toEqual([{ rollup_key: legacy }]);
    }
    const sqlite = scenario === "overview-sqlite";
    const olderKeys = scenario.startsWith("overview-legacy");
    const withLive =
      scenario === "live" ||
      scenario === "targeted-live" ||
      scenario === "targeted-primary" ||
      scenario === "targeted-missing-primary" ||
      scenario === "overview";
    let selected = primary;
    if (scenario === "corrupt" || scenario === "targeted-corrupt") {
      await fs.writeFile(sessionFile, "not a zstd frame");
    } else if (withLive || sqlite || olderKeys) {
      if (sqlite) {
        await seed(scopeFor(sessionId), 46);
        selected = expectDefined(
          (await discoverAllSessions({ agentId: "main" }))[0],
          "SQLite session",
        ).sessionFile;
        expect(selected).toContain(`sqlite:main:${sessionId}:`);
      } else {
        manager.appendMessage(assistant(29));
        if (olderKeys) {
          selected = await writeArchive(manager, { reason: "deleted", mtime: archiveTime + 2000 });
        } else {
          await fs.writeFile(primary, serialize(manager));
          await fs.utimes(primary, new Date(archiveTime), new Date(archiveTime));
        }
      }
      if (scenario !== "live") {
        // Seed a second checkpoint before exposing the older archive again.
        const hidden = sessionFile + ".hidden";
        await fs.rename(sessionFile, hidden);
        try {
          await refreshCostUsageCacheForAgent({ ...main, sessionFiles: [selected] });
        } finally {
          await fs.rename(hidden, sessionFile);
        }
        let secondKey = sqlite ? selected : primary;
        if (olderKeys) {
          secondKey = await legacyCachePath(selected);
          moveSource(primary, secondKey);
          if (damaged) {
            // The selected archive was cached first, then its older sibling was refreshed.
            await fs.writeFile(sessionFile, "not a zstd frame");
            selected = sessionFile;
          }
        }
        expect(
          sources()
            .map((row) => row.rollup_key)
            .toSorted(),
        ).toEqual([legacy, secondKey].toSorted());
      }
    }
    if (scenario.startsWith("overview")) {
      const expected = damaged ? 17 : 46;
      const creatorKeys =
        scenario === "overview-legacy-filtered" ? [UNKNOWN_USAGE_CREATOR_KEY] : undefined;
      const expectOverview = (result: Awaited<ReturnType<typeof overview>>, stale: string[]) => {
        if ("refusal" in result || !result.aggregate) {
          throw new Error("Expected a usage aggregate");
        }
        // Unowned file sessions count toward the aggregate but have no live table row.
        expect(result.report.tableTotals.tokens).toBe(sqlite ? expected : 0);
        expect(readUsageOverviewBatch(result.aggregate)).toMatchObject([{ totalTokens: expected }]);
        expect(result.staleSessionFiles).toEqual(stale);
      };
      await withWork(async (work) => {
        expectOverview(await work.track(() => overview(creatorKeys)), sqlite ? [] : [selected]);
        await work.runWhenIdle(() => undefined);
      });
      if (!sqlite) {
        expect(sources()).toEqual([{ rollup_key: primary }]);
      }
      expectOverview(await overview(creatorKeys), []);
      return;
    }
    const removedPrimary = scenario === "targeted-missing-primary";
    if (removedPrimary) {
      await fs.unlink(primary);
      expect(
        await loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      ).toMatchObject({ totals: { totalTokens: 17, totalCost: 0.017 } });
      expect(sources()).toHaveLength(2);
      await fs.writeFile(sessionFile, "not a zstd frame");
      await withWork(async (work) => {
        const initial = await work.track(overview);
        if ("refusal" in initial || !initial.aggregate) {
          throw new Error("Expected the selected archive's previous usage");
        }
        expect(readUsageOverviewBatch(initial.aggregate)).toMatchObject([{ totalTokens: 17 }]);
        expect(initial.staleSessionFiles).toEqual([sessionFile]);
        await work.runWhenIdle(() => undefined);
      });
    }
    const totalTokens = withLive && !removedPrimary ? 46 : 17;
    for (let pass = 0; pass < 2; pass++) {
      await refreshCostUsageCacheForAgent({
        ...main,
        ...(scenario.startsWith("targeted-")
          ? { sessionFiles: [scenario === "targeted-primary" ? primary : sessionFile] }
          : { startMs: Date.now() }),
      });
      expect(sources()).toEqual([{ rollup_key: primary }]);
      expect(readRollups("main").map((row) => row.key)).toEqual([primary]);
      expect(
        await loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      ).toMatchObject({ totals: { totalTokens, totalCost: totalTokens / 1000 } });
    }
  });

  const overview = (creatorKeys?: string[]) =>
    loadUsageOverviewSqlFromCache({
      ...main,
      ...(creatorKeys ? { creatorKeys } : {}),
      startMs: archiveTime,
      endMs: archiveTime + QUARTER_MS - 1,
      dayBucket: { mode: "utc-offset", utcOffsetMinutes: 0 },
      grouping: "instance",
      page: { size: 50, sort: "recent", ascending: false, selected: [] },
    });

  it("keeps newest-archive and primary precedence with compressed archives", async () => {
    const { manager, sessionId, sessionFile: olderArchive } = await archiveFixture();
    manager.appendMessage(assistant(29));
    const newestArchive = await writeArchive(manager, {
      reason: "deleted",
      mtime: archiveTime + 1000,
    });
    await expectDiscovery("main", sessionId, newestArchive);
    await expectTotal("main", 46);
    await refreshCostUsageCacheForAgent({ ...main, sessionFiles: [olderArchive] });
    expect(
      await loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
    ).toMatchObject({ totals: { totalTokens: 46, totalCost: 0.046 } });
    expect(
      await cachedSessions({
        ...main,
        sessions: [{ sessionId, sessionFile: olderArchive }],
        requestRefresh: false,
      }),
    ).toMatchObject({
      summaries: [{ totalTokens: 46, totalCost: 0.046 }],
      cacheStatus: { status: "fresh", cachedFiles: 1, pendingFiles: 0 },
    });
    const lookup = { ...usageLookup(olderArchive), sessionId };
    expect(await sessionSummary(lookup)).toMatchObject({ totalTokens: 46 });
    expect(await timeSeries(lookup)).toMatchObject({
      points: [
        expect.objectContaining({ totalTokens: 17 }),
        expect.objectContaining({ totalTokens: 29, cumulativeTokens: 46 }),
      ],
    });
    expect(await loadSessionLogs(lookup)).toHaveLength(3);
    const primary = path.join(state.sessionsDir(), `${sessionId}.jsonl`);
    await fs.writeFile(primary, serialize(manager));
    await fs.utimes(primary, new Date(archiveTime - 1000), new Date(archiveTime - 1000));
    await expectDiscovery("main", sessionId, primary);
    expect(await listTranscripts("main", { minMtimeMs: archiveTime })).toEqual([]);
    const alias = [state.sessionsDir(), ".", path.basename(primary)].join(path.sep);
    await refreshCostUsageCacheForAgent({ ...main, sessionFiles: [alias], waitForRefresh: true });
    expect(await sessionSummary(usageLookup(alias))).toMatchObject({
      sessionFile: alias,
      totalTokens: 46,
    });
    const restored = await overview();
    if ("refusal" in restored || !restored.aggregate) {
      throw new Error("Expected in-range usage from the restored primary");
    }
    expect(restored.staleSessionFiles).toEqual([]);
    expect(readUsageOverviewBatch(restored.aggregate)).toMatchObject([{ totalTokens: 46 }]);
    await refreshCostUsageCacheForAgent({
      ...main,
      sessionFiles: [newestArchive],
      waitForRefresh: true,
    });
    expect(await overview()).toMatchObject({ staleSessionFiles: [] });
  });
  it("replaces compressed read bytes without changing the durable session identity", async () => {
    const { manager, sessionId, sessionFile } = await archiveFixture();
    const lookup = { ...usageLookup(sessionFile), sessionId };
    expect(await sessionSummary(lookup)).toMatchObject({ totalTokens: 17 });
    expect(await overview()).toMatchObject({ staleSessionFiles: [] });
    const original = expectDefined(await resolveTranscript(sessionFile), "original archive");
    expect(readRollups("main").map((row) => row.key)).toEqual([original.filePath]);

    manager.appendMessage(assistant(29));
    expect(await writeArchive(manager, { mtime: archiveTime + 2000 })).toBe(sessionFile);
    const replacement = expectDefined(await resolveTranscript(sessionFile), "replacement archive");
    expect(replacement.filePath).toBe(original.filePath);
    expect(replacement.size).not.toBe(original.size);
    expect(replacement.mtimeMs).not.toBe(original.mtimeMs);
    expect(await discoverAllSessions({ agentId: "main" })).toEqual([
      expect.objectContaining({ sessionId, sessionFile, mtime: archiveTime + 2000 }),
    ]);
    await withWork(async (work) => {
      expect(await work.track(overview)).toMatchObject({ staleSessionFiles: [sessionFile] });
      await work.runWhenIdle(() => undefined);
    });
    expect(await overview()).toMatchObject({ staleSessionFiles: [] });
    expect(await refreshCostUsageCacheForAgent(main)).toBe("refreshed");
    expect(await overview()).toMatchObject({ staleSessionFiles: [] });
    expect(await sessionSummary(lookup)).toMatchObject({ sessionFile, totalTokens: 46 });
    await expectFreshTotal(
      loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      46,
    );
    const rows = readRollups("main");
    expect(rows.map((row) => row.key)).toEqual([replacement.filePath]);
    const fingerprint = await resolveUsageCostPricingFingerprint(config, state.agentDir());
    const rollup = expectDefined(rows[0], "replacement archive rollup");
    const { size } = await fs.stat(sessionFile);
    expect(
      decodeUsageCostRollupFacts(rollup.valueJson, rollup.updatedAt, fingerprint)?.checkpoint,
    ).toMatchObject({
      kind: "jsonl",
      parsedOffset: size,
      observedSize: size,
      observedMtimeMs: archiveTime + 2000,
    });
    expect(await timeSeries(lookup)).toMatchObject({
      points: [
        expect.objectContaining({ totalTokens: 17 }),
        expect.objectContaining({ totalTokens: 29, cumulativeTokens: 46 }),
      ],
    });
    expect(await loadSessionLogs(lookup)).toHaveLength(3);
    expect(await sessionSummary(lookup)).toMatchObject({ totalTokens: 46 });
    expect(readRollups("main")).toEqual(rows);
  });

  it.each(["full", "targeted"])(
    "preserves unreadable archive rollups in a %s refresh",
    async (kind) => {
      const { manager, sessionFile } = await archiveFixture();
      await sessionSummary(usageLookup(sessionFile));
      const rows = readRollups("main");
      expect(rows).toHaveLength(1);
      await fs.writeFile(sessionFile, "not a zstd frame");

      const damaged = expectDefined(await resolveTranscript(sessionFile), "damaged archive");
      expect(damaged.filePath).toBe(rows[0]!.key);
      expect(damaged.size).toBe(Buffer.byteLength("not a zstd frame"));
      expect(await discoverAllSessions({ agentId: "main" })).toMatchObject([
        { sessionId: manager.getSessionId(), sessionFile },
      ]);
      await expect(
        refreshCostUsageCacheForAgent(
          kind === "targeted" ? { ...main, sessionFiles: [sessionFile] } : main,
        ),
      ).resolves.toBe("refreshed");
      const carried = readRollups("main");
      expect(carried.map((row) => row.key)).toEqual([
        (await resolveTranscript(sessionFile))?.filePath,
      ]);
      expect(carried[0]!.updatedAt).toBe(rows[0]!.updatedAt);
    },
  );

  it.for([
    "cold",
    "queued",
    "restored",
    "before-reselect",
    "winner-only",
    "direct",
    "fallback",
    "exact",
    "equivalent",
    "lost-selector",
  ] as const)(
    "repairs a %s archive selector when retention removes its winner during refresh",
    async (mode) => {
      const { manager, sessionFile, sessionId } = await archiveFixture();
      const siblingArchive =
        mode === "lost-selector"
          ? await writeArchive(manager, {
              reason: "deleted",
              generated: true,
              mtime: archiveTime + 500,
            })
          : undefined;
      manager.appendMessage(assistant(29));
      const winner = await writeArchive(manager, { reason: "deleted", mtime: archiveTime + 1000 });
      const opened: string[] = [];
      const winnerOnly = mode === "winner-only";
      const early = winnerOnly || mode === "before-reselect" || mode === "direct";
      const losses: unknown[] = [];
      let dirty = "";
      const restore = async () => {
        expect(await writeArchive(manager, { reason: "deleted", mtime: archiveTime + 2000 })).toBe(
          winner,
        );
      };
      const run = costRefreshLane.pool.run;
      using _ = vi.spyOn(costRefreshLane.pool, "run").mockImplementation(async (input, options) => {
        const reply = await run(input, {
          ...options,
          onRequest: async (value, context) => {
            if (isRecord(value) && value.kind === "refresh-session" && isRecord(value.input)) {
              const source = value.input.sourcePath ?? value.input.sessionFile;
              if (early && source === dirty && opened.length === 1) {
                await restore();
              }
              if (source === winner || source === sessionFile) {
                opened.push(source);
                if (source === winner && opened.length === 1) {
                  await fs.unlink(winner);
                  if (winnerOnly) {
                    await fs.unlink(sessionFile);
                  }
                }
              }
            }
            return options.onRequest!(value, context);
          },
        });
        if (
          siblingArchive &&
          reply.ok &&
          reply.value.kind === "refresh" &&
          reply.value.disappearedDuringScan?.includes(winner)
        ) {
          await fs.unlink(siblingArchive);
        }
        if (
          (mode === "restored" || early) &&
          reply.ok &&
          reply.value.kind === "refresh" &&
          reply.value.disappearedDuringScan?.includes(winner)
        ) {
          losses.push({
            missingTranscripts: reply.value.missingTranscripts ?? [],
            remainingFiles: reply.value.remainingFiles,
          });
          if (!early) {
            await restore();
          }
        }
        return reply;
      });
      const restored = early || mode === "restored";
      const totalTokens = restored ? 46 : 17;
      const lookup = { ...usageLookup(sessionFile), sessionId };
      if (mode === "fallback" || mode === "exact" || mode === "equivalent" || siblingArchive) {
        const requested =
          siblingArchive ??
          (mode === "equivalent" ? `${path.dirname(winner)}/./${path.basename(winner)}` : winner);
        const refresh = refreshCostUsageCacheForAgent({
          ...main,
          sessionFiles: mode === "fallback" ? [sessionFile] : [sessionFile, requested],
        });
        if (mode !== "fallback") {
          await expect(refresh).rejects.toMatchObject({ sessionFiles: [siblingArchive ?? winner] });
        } else {
          await expect(refresh).resolves.toBe("refreshed");
        }
      } else if (mode === "cold") {
        await expect(sessionSummary(lookup)).resolves.toMatchObject({
          sessionFile,
          totalTokens: 17,
        });
      } else {
        const other = transcript(11);
        if (early) {
          dirty = path.join(
            state.sessionsDir(),
            `${other.getSessionId()}.jsonl.reset.${archiveStamp}`,
          );
          await fs.writeFile(dirty, serialize(other));
          expect((await fs.stat(dirty)).size).toBeGreaterThan((await fs.stat(winner)).size);
        } else {
          dirty = await writeArchive(other);
        }
        const target = { ...main, storePath: path.join(state.sessionsDir(), "sessions.json") };
        if (mode === "direct") {
          await expect(
            refreshCostUsageCacheForAgent({ ...target, sessionFiles: [sessionFile, dirty] }),
          ).resolves.toBe("refreshed");
        } else {
          await withWork(async (work) => {
            const [report, selected, exact, sibling] = await work.track(() => {
              requestCostUsageCacheRefresh({
                ...target,
                sessionFiles: [dirty, sessionFile, winner],
              });
              requestCostUsageCacheRefresh({ ...target, sessionFiles: [dirty], coalesce: true });
              const read = (file: string, id = sessionId) =>
                cachedSessions({
                  ...main,
                  sessions: [{ sessionId: id, sessionFile: file }],
                  requestRefresh: false,
                });
              return Promise.all([
                loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
                read(sessionFile),
                read(winner),
                early ? read(dirty, other.getSessionId()) : undefined,
              ]);
            });
            if (early) {
              expect(sibling?.summaries).toMatchObject([{ totalTokens: 11 }]);
            }
            expect(report.totals.totalTokens).toBe(11 + totalTokens);
            expect(report.cacheStatus?.status).not.toBe("partial");
            expect(selected.summaries).toMatchObject([winnerOnly ? null : { totalTokens }]);
            expect(selected.cacheStatus.status === "partial").toBe(winnerOnly);
            if (restored) {
              expect(exact).toMatchObject({
                summaries: [{ totalTokens }],
                cacheStatus: { status: "fresh" },
              });
            } else {
              expect(exact).toMatchObject({
                summaries: [null],
                cacheStatus: { status: "partial" },
              });
            }
          });
        }
      }
      if (restored) {
        expect(losses).toMatchObject([
          {
            missingTranscripts: [],
            remainingFiles: [{ sessionFile, ...(early ? { sourcePath: winner } : {}) }],
          },
        ]);
      }
      const remaining = winnerOnly ? winner : sessionFile;
      await expect(sessionSummary({ ...lookup, sessionFile: remaining })).resolves.toMatchObject({
        sessionFile: remaining,
        totalTokens,
      });
      expect(opened).toEqual([winner, restored ? winner : sessionFile]);
    },
  );

  function reportDeadline(calls: Parameters<typeof setTimeout>[], afterMs: number) {
    const [expire] = expectDefined(
      calls.find(([, ms]) => ms !== undefined && ms > afterMs && ms <= 10_000),
      "usage publication deadline",
    );
    if (typeof expire !== "function") {
      throw new Error("Expected a publication timer");
    }
    return () => expire();
  }

  it("continues an explicit archive retry after the last report times out", async () => {
    const { manager, sessionId, sessionFile } = await archiveFixture();
    manager.appendMessage(assistant(29));
    const newer = await writeArchive(manager, { reason: "deleted", mtime: archiveTime + 1000 });
    const selector = path.join(state.statePath(), path.basename(sessionFile));
    const winner = path.join(state.statePath(), path.basename(newer));
    await fs.rename(sessionFile, selector);
    await fs.rename(newer, winner);
    const opened: string[] = [];
    const refresh = costRefreshLane.pool.run;
    using _ = vi.spyOn(costRefreshLane.pool, "run").mockImplementation((input, options) =>
      refresh(input, {
        ...options,
        onRequest: async (value, context) => {
          if (isRecord(value) && value.kind === "refresh-session" && isRecord(value.input)) {
            const file = value.input.sourcePath ?? value.input.sessionFile;
            if (file === winner || file === selector) {
              opened.push(file);
              if (file === winner) {
                await fs.unlink(winner);
              }
            }
          }
          return options.onRequest!(value, context);
        },
      }),
    );
    const worker = await import("./session-cost-usage-worker-runtime.js");
    const run = worker.runUsageCostWorker;
    const batches: (string[] | undefined)[] = [];
    using timer = vi.spyOn(globalThis, "setTimeout");
    let report: ReturnType<typeof sessionSummary>;
    const replies: unknown[] = [];
    vi.spyOn(worker, "runUsageCostWorker").mockImplementation(async (...args) => {
      const [, operation] = args;
      const expire =
        operation.kind === "refresh" && batches.length === 0
          ? reportDeadline(timer.mock.calls, 0)
          : undefined;
      const result = await run(...args);
      if (operation.kind === "sessions") {
        timer.mockClear();
      }
      if (operation.kind === "refresh" && result.kind === "refresh") {
        batches.push(operation.sessionFiles);
        if (result.disappearedDuringScan?.includes(winner)) {
          expectDefined(expire, "first publication deadline")();
          replies.push([result.remainingFiles, await report]);
        }
      }
      return result;
    });
    await withWork(async (work) => {
      report = work.track(() => sessionSummary({ ...usageLookup(selector), sessionId }));
      await report;
      await work.runWhenIdle(() => undefined);
    });
    expect(replies).toMatchObject([[[{ sessionFile: selector, reselected: true }], null]]);
    expect(batches).toStrictEqual([[selector], [selector], undefined]);
    expect(opened).toEqual([winner, selector]);
  });

  it.for(["kept", "gone"] as const)(
    "checks the %s winner after a late reader loses the selector",
    async (retention) => {
      const { manager, sessionFile } = await archiveFixture();
      const other = new AsyncWorkScope();
      onTestFinished(() => other.drain());
      const target = { ...main, storePath: path.join(state.sessionsDir(), "sessions.json") };
      const worker = await import("./session-cost-usage-worker-runtime.js");
      const run = worker.runUsageCostWorker;
      let winner: string | undefined;
      let missed: string[] | undefined;
      vi.spyOn(worker, "runUsageCostWorker").mockImplementation(async (...args) => {
        if (args[1].kind === "summary" && winner) {
          await other.runWhenIdle(() => undefined);
        }
        const result = await run(...args);
        if (result.kind === "summary" && !winner) {
          expect(result.staleSessionFiles).toEqual([sessionFile]);
          manager.appendMessage(assistant(29));
          winner = await writeArchive(manager, { reason: "deleted", mtime: archiveTime + 1000 });
        } else if (result.kind === "refresh") {
          if (winner && result.archiveSources?.get(sessionFile) === winner) {
            await fs.unlink(sessionFile);
            if (retention === "gone") {
              await fs.unlink(winner);
            }
            other.run(() =>
              requestCostUsageCacheRefresh({ ...target, sessionFiles: [sessionFile] }),
            );
          } else if (result.missingTranscripts) {
            missed = result.missingTranscripts;
          }
        }
        return result;
      });
      await withWork(async (work) => {
        const report = await work.track(() => loadCostUsageSummaryFromCache(usageRange("main")));
        expect(missed).toEqual([sessionFile]);
        expect(report).toMatchObject({
          totals: { totalTokens: retention === "kept" ? 46 : 0 },
          cacheStatus: { status: retention === "kept" ? "fresh" : "partial" },
        });
      });
    },
  );

  it("bounds a selector retry when retention keeps changing the winner", async () => {
    const { sessionFile, manager } = await archiveFixture();
    const winner = await writeArchive(manager, { reason: "deleted", mtime: archiveTime + 1000 });
    const next = await writeArchive(manager, {
      reason: "deleted",
      generated: true,
      mtime: archiveTime + 2000,
    });
    const worker = await import("./session-cost-usage-worker-runtime.js");
    const lost = (previous: string, sourcePath: string) => ({
      kind: "refresh" as const,
      changed: false,
      disappearedDuringScan: [previous],
      archiveSources: new Map([[sessionFile, previous]]),
      remainingFiles: [{ sessionFile, sourcePath, rollupId: sessionFile, reselected: true }],
    });
    const run = vi
      .spyOn(worker, "runUsageCostWorker")
      .mockResolvedValueOnce(lost(winner, next))
      .mockResolvedValueOnce(lost(next, winner))
      .mockRejectedValue(new Error("unexpected third scan"));
    await expect(
      refreshCostUsageCacheForAgent({ ...main, sessionFiles: [sessionFile] }),
    ).rejects.toMatchObject({
      sessionFiles: expect.arrayContaining([sessionFile, winner, next]),
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[1]).toMatchObject({
      deferredArchives: new Map([[sessionFile, next]]),
    });
  });

  it("reports a damaged archive to the requested alias without extending backoff on reuse", async () => {
    const { manager, sessionFile: older } = await archiveFixture();
    const current = await writeArchive(manager, { reason: "deleted", mtime: archiveTime + 1000 });
    await sessionSummary(usageLookup(current));
    await fs.writeFile(current, "not a zstd frame");
    const onUnreadableTranscripts = vi.fn();
    const refresh = () =>
      refreshCostUsageCacheForAgent({ ...main, sessionFiles: [older], onUnreadableTranscripts });
    await expect(refresh()).resolves.toBe("refreshed");
    await expect(refresh()).resolves.toBe("refreshed");
    expect(onUnreadableTranscripts.mock.calls).toEqual([
      [[current], [older]],
      [[], [older]],
    ]);
  });

  async function archivePairs(count: number) {
    const pairs = new Map<string, { manager: SessionManager; sourcePath: string }>();
    for (let i = 0; i < count; i++) {
      const { manager, sessionFile } = await archiveFixture();
      manager.appendMessage(assistant(29));
      const sourcePath = await writeArchive(manager, {
        reason: "deleted",
        mtime: archiveTime + 1000,
      });
      pairs.set(sessionFile, { manager, sourcePath });
    }
    return pairs;
  }

  it("follows retention after a clean alias publication while a second archive refreshes", async () => {
    const pairs = await archivePairs(2);
    const worker = await import("./session-cost-usage-worker-runtime.js");
    const run = worker.runUsageCostWorker;
    let published = "";
    const spy = vi.spyOn(worker, "runUsageCostWorker");
    spy.mockImplementationOnce(async (prepared, operation, wait) => {
      if (operation.kind !== "refresh") {
        throw new Error("Expected targeted refresh");
      }
      const result = await run(prepared, { ...operation, maxFiles: 1 }, wait);
      if (result.kind !== "refresh" || result.remainingFiles?.length !== 1) {
        throw new Error("Expected a deferred archive");
      }
      published = expectDefined(
        [...pairs.keys()].find((file) => file !== result.remainingFiles?.[0]?.sessionFile),
        "published selector",
      );
      expect(result.archiveSources?.get(published)).toBe(pairs.get(published)?.sourcePath);
      return result;
    });
    spy.mockImplementationOnce(async (...args) => {
      expect(args[1].kind).toBe("refresh");
      await fs.rm(published);
      await fs.rm(expectDefined(pairs.get(published), "published archive").sourcePath);
      return run(...args);
    });
    await withWork(async (work) => {
      const report = await work.track(() => {
        requestCostUsageCacheRefresh({
          ...main,
          storePath: path.join(state.sessionsDir(), "sessions.json"),
          sessionFiles: [...pairs.keys()],
          coalesce: true,
        });
        return loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false });
      });
      expect(report).toMatchObject({
        totals: { totalTokens: 46 },
        cacheStatus: { status: "fresh" },
      });
    });
  });

  it.for(["expired", "disappeared", "superseded"] as const)(
    "reports archive coverage after two budget yields (%s)",
    async (loss) => {
      const pairs = await archivePairs(3);
      const worker = await import("./session-cost-usage-worker-runtime.js");
      const run = worker.runUsageCostWorker;
      const spy = vi.spyOn(worker, "runUsageCostWorker");
      let selector = "";
      let primary = "";
      const joined: ReturnType<typeof cachedSessions>[] = [];
      const single: ReturnType<typeof sessionSummary>[] = [];
      const lane = costRefreshLane.pool.run;
      using _ =
        loss === "disappeared"
          ? vi.spyOn(costRefreshLane.pool, "run").mockImplementation((input, options) =>
              lane(input, {
                ...options,
                onRequest: async (value, context) => {
                  if (
                    isRecord(value) &&
                    value.kind === "refresh-session" &&
                    isRecord(value.input) &&
                    (value.input.sourcePath ?? value.input.sessionFile) === selector
                  ) {
                    await fs.unlink(selector);
                  }
                  return options.onRequest!(value, context);
                },
              }),
            )
          : undefined;
      spy.mockImplementationOnce(async (prepared, operation, wait) => {
        if (operation.kind !== "refresh") {
          throw new Error("Expected targeted refresh");
        }
        const result = await run(prepared, { ...operation, maxFiles: 1 }, wait);
        if (result.kind !== "refresh" || result.remainingFiles?.length !== 2) {
          throw new Error("Expected two deferred archives");
        }
        selector = result.remainingFiles[0]!.sessionFile;
        const { manager, sourcePath } = expectDefined(pairs.get(selector), "deferred archive");
        expect(result.remainingFiles[0]).toMatchObject({ sourcePath });
        primary = path.join(state.sessionsDir(), manager.getSessionId() + ".jsonl");
        await fs.writeFile(primary, serialize(manager));
        if (loss === "disappeared") {
          await fs.unlink(selector);
        }
        return result;
      });
      spy.mockImplementationOnce(async (prepared, operation, wait) => {
        if (operation.kind !== "refresh") {
          throw new Error("Expected deferred refresh");
        }
        const { sourcePath, manager } = expectDefined(pairs.get(selector), "previous winner");
        if (loss === "superseded") {
          const captured = Promise.withResolvers<void>();
          const read = sessionSummary({
            ...main,
            sessionFile: sourcePath,
            onSourceCaptured: captured.resolve,
          });
          single.push(read);
          await Promise.race([captured.promise, read]);
          joined.push(
            cachedSessions({
              ...main,
              sessions: [{ sessionId: manager.getSessionId(), sessionFile: sourcePath }],
            }),
          );
        }
        const result = await run(prepared, { ...operation, maxFiles: 1 }, wait);
        if (loss === "superseded") {
          await fs.rm(sourcePath);
          return result;
        }
        await fs.rm(primary);
        await fs.rm(sourcePath);
        if (loss === "disappeared") {
          expect(await writeArchive(manager)).toBe(selector);
        } else {
          await fs.rm(selector);
        }
        return result;
      });
      await withWork(async (work) => {
        const report = await work.track(() => {
          requestCostUsageCacheRefresh({
            ...main,
            storePath: path.join(state.sessionsDir(), "sessions.json"),
            sessionFiles: [...pairs.keys()],
            coalesce: true,
          });
          return loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false });
        });
        expect(spy.mock.settledResults[1]).toMatchObject({
          type: "fulfilled",
          value: {
            remainingFiles: [{ sessionFile: selector, sourcePath: primary }],
            ...(loss === "disappeared"
              ? { missingArchivePaths: new Map([[selector, undefined]]) }
              : {}),
          },
        });
        if (loss === "superseded") {
          expect(await Promise.all(single)).toEqual([null]);
          expect(await Promise.all(joined)).toMatchObject([
            { summaries: [null], cacheStatus: { status: "partial" } },
          ]);
          expect(report.totals.totalTokens).toBe(138);
          expect(report.cacheStatus?.status).toBe("fresh");
          await work.runWhenIdle(() => undefined);
          expect(spy.mock.calls.filter(([, op]) => op.kind === "refresh")).toHaveLength(3);
          return;
        }
        expect(spy.mock.settledResults[2]).toMatchObject({
          type: "fulfilled",
          value:
            loss === "disappeared"
              ? {
                  disappearedDuringScan: [selector],
                  missingArchivePaths: new Map([[primary, undefined]]),
                }
              : {
                  missingTranscripts: [selector],
                  missingArchivePaths: new Map([
                    [selector, undefined],
                    [primary, undefined],
                  ]),
                },
        });
        expect(report.totals.totalTokens).toBe(92);
        expect(report.cacheStatus?.status).toBe("partial");
      });
    },
  );

  it.for(["kept", "removed"] as const)("rechecks a %s archive source", async (source) => {
    const lead = await archiveFixture();
    const retained = await archiveFixture();
    const dirty = await archiveFixture();
    retained.manager.appendMessage(assistant(29));
    const expired = await writeArchive(retained.manager, {
      reason: "deleted",
      mtime: archiveTime + 1000,
    });
    const target = { ...main, storePath: path.join(state.sessionsDir(), "sessions.json") };
    const requestDirty = () =>
      requestCostUsageCacheRefresh({
        ...target,
        sessionFiles: [dirty.sessionFile],
        coalesce: true,
      });
    const bounded = new AsyncWorkScope();
    onTestFinished(() => bounded.drain());
    let expire: (() => void) | undefined;
    const short: ReturnType<typeof loadCostUsageSummaryFromCache>[] = [];
    const reports: ReturnType<typeof loadCostUsageSummaryFromCache>[] = [];
    const exact: ReturnType<typeof cachedSessions>[] = [];
    const worker = await import("./session-cost-usage-worker-runtime.js");
    const run = worker.runUsageCostWorker;
    const spy = vi.spyOn(worker, "runUsageCostWorker");
    spy.mockImplementationOnce(async (prepared, operation, wait) => {
      if (operation.kind !== "refresh") {
        throw new Error("Expected a targeted refresh");
      }
      const pricing = await import("./session-cost-usage-pricing-context.js");
      using priced = vi.spyOn(pricing, "resolveUsageCostPricingFingerprint");
      requestDirty();
      reports.push(loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }));
      await expectDefined(priced.mock.results[0], "aggregate pricing").value;
      requestCostUsageCacheRefresh({
        ...target,
        sessionFiles: [retained.sessionFile],
        coalesce: true,
      });
      using timer = vi.spyOn(globalThis, "setTimeout");
      short.push(
        bounded.track(() =>
          loadCostUsageSummaryFromCache({
            ...usageRange("main"),
            publicationDeadline: createUsageCostPublicationDeadline(),
          }),
        ),
      );
      await expectDefined(priced.mock.results[1], "bounded pricing").value;
      expire = reportDeadline(timer.mock.calls, 5_000);
      const reply = await run(prepared, { ...operation, maxFiles: 1 }, wait);
      await fs.rm(expired);
      return reply;
    });
    spy.mockImplementationOnce(async (prepared, operation, wait) => {
      const reply = await run(prepared, operation, wait);
      if (source === "removed") {
        await fs.rm(retained.sessionFile);
      }
      requestDirty();
      requestCostUsageCacheRefresh({ ...target, sessionFiles: [expired] });
      exact.push(
        cachedSessions({
          ...main,
          sessions: [{ sessionId: retained.sessionId, sessionFile: expired }],
          requestRefresh: false,
        }),
      );
      return reply;
    });
    spy.mockImplementationOnce(async (prepared, operation, wait) => {
      if (operation.kind !== "refresh") {
        throw new Error("Expected a queued replacement");
      }
      expectDefined(expire, "bounded aggregate deadline")();
      await Promise.all(short);
      return run(prepared, operation, wait);
    });
    await withWork(async (work) => {
      const detail = await work.track(() => {
        requestCostUsageCacheRefresh(target);
        return cachedSessions({
          ...main,
          sessions: [lead, retained].map(({ sessionId, sessionFile }) => ({
            sessionId,
            sessionFile,
          })),
          requestRefresh: false,
        });
      });
      expect(detail.summaries).toMatchObject([
        { totalTokens: 17 },
        source === "removed" ? null : { totalTokens: 17 },
      ]);
      const aggregate = await Promise.all(reports);
      expect(await Promise.all(exact)).toMatchObject([
        { summaries: [null], cacheStatus: { status: "partial" } },
      ]);
      await work.runWhenIdle(() => undefined);
      const batches = spy.mock.calls.flatMap(([, op], index) =>
        op.kind === "refresh"
          ? [{ files: op.sessionFiles, result: spy.mock.settledResults[index] }]
          : [],
      );
      expect(batches[0]?.result).toMatchObject({
        type: "fulfilled",
        value: { remainingFiles: [{ sessionFile: retained.sessionFile, sourcePath: expired }] },
      });
      expect(batches[1]?.files).toEqual([retained.sessionFile, dirty.sessionFile]);
      expect(batches[2]).toMatchObject({
        files: [dirty.sessionFile, expired],
        result: { type: "fulfilled", value: { missingTranscripts: [expired] } },
      });
      if (source === "removed") {
        expect(aggregate).toMatchObject([
          { totals: { totalTokens: 34 }, cacheStatus: { status: "partial" } },
        ]);
      } else {
        expect(aggregate).toMatchObject([{ totals: { totalTokens: 51 } }]);
        expect(aggregate[0]?.cacheStatus?.status).not.toBe("partial");
      }
      expect(await Promise.all(short)).toMatchObject([
        {
          totals: { totalTokens: source === "removed" ? 34 : 51 },
          cacheStatus: { status: source === "removed" ? "partial" : "fresh" },
        },
      ]);
    });
  });

  const retentionChanges = [
    "selector",
    "winner",
    "primary",
    "both",
    "damaged",
    "queued selector",
    "queued both",
    "restored winner",
    "restored under primary",
    "requeued selector",
    "requeued winner",
    "queued winner",
    "discovered",
    "busy",
  ] as const;
  it.each(retentionChanges)(
    "resumes a deferred archive after retention changes (%s)",
    async (change) => {
      const bothExpired = change === "queued both";
      const underPrimary = change === "restored under primary";
      const restored = change === "restored winner" || underPrimary;
      const lostWinner =
        change === "winner" ||
        change === "queued winner" ||
        change === "requeued winner" ||
        restored;
      const requeue = change === "requeued selector" || change === "requeued winner" || restored;
      let removed = "";
      const fixtures = new Map<
        string,
        { sourcePath: string; rollupId: string; manager: SessionManager }
      >();
      for (let i = 0; i < 2; i++) {
        const { manager, sessionFile } = await archiveFixture();
        manager.appendMessage(assistant(29));
        const sourcePath = await writeArchive(manager, {
          reason: "deleted",
          mtime: archiveTime + 1000,
        });
        const rollupId = expectDefined(
          await resolveTranscript(sourcePath),
          "selected archive",
        ).filePath;
        fixtures.set(sessionFile, { sourcePath, rollupId, manager });
        if (change === "discovered") {
          await fs.rm(sourcePath);
        }
      }
      const sessionFiles = [...fixtures.keys()];
      const worker = await import("./session-cost-usage-worker-runtime.js");
      const run = worker.runUsageCostWorker;
      let selector = "";
      let firstBatch = sessionFiles;
      const spy = vi.spyOn(worker, "runUsageCostWorker");
      if (change === "discovered") {
        spy.mockImplementationOnce(async (...args) => {
          const summary = await run(...args);
          if (summary.kind !== "summary") {
            throw new Error("Expected archive discovery");
          }
          expect(summary.staleSessionFiles.toSorted()).toEqual(sessionFiles.toSorted());
          firstBatch = summary.staleSessionFiles.slice();
          for (const { manager, sourcePath } of fixtures.values()) {
            expect(
              await writeArchive(manager, { reason: "deleted", mtime: archiveTime + 1000 }),
            ).toBe(sourcePath);
          }
          return summary;
        });
      }
      spy.mockImplementationOnce(async (prepared, operation, wait) => {
        if (operation.kind !== "refresh") {
          throw new Error("Expected a targeted refresh");
        }
        const result = await run(prepared, { ...operation, maxFiles: 1 }, wait);
        if (result.kind !== "refresh" || result.remainingFiles?.length !== 1) {
          throw new Error("Expected one deferred archive");
        }
        const item = result.remainingFiles[0]!;
        selector = item.sessionFile;
        const { sourcePath, rollupId, manager } = expectDefined(
          fixtures.get(selector),
          "requested archive",
        );
        expect(item).toMatchObject({ rollupId, sourcePath });
        removed = lostWinner ? sourcePath : selector;
        await fs.rm(removed);
        if (change === "both" || bothExpired) {
          await fs.rm(sourcePath);
        } else if (change === "damaged") {
          await fs.writeFile(sourcePath, "not a zstd frame");
        } else if (change === "primary") {
          manager.appendMessage(assistant(13));
          await fs.writeFile(
            path.join(state.sessionsDir(), manager.getSessionId() + ".jsonl"),
            serialize(manager),
          );
        }
        return result;
      });
      const read = () =>
        loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false });
      if (change === "queued selector" || change === "queued winner" || bothExpired || requeue) {
        const reads: ReturnType<typeof cachedSessions>[] = [];
        const target = { ...main, storePath: path.join(state.sessionsDir(), "sessions.json") };
        spy.mockImplementationOnce(async (prepared, operation, wait) => {
          const { sourcePath, manager } = expectDefined(fixtures.get(selector), "deferred archive");
          expect(operation).toMatchObject({
            kind: "refresh",
            sessionFiles: [selector],
            deferredArchives: new Map([[selector, sourcePath]]),
          });
          for (const sessionFile of [selector, sourcePath]) {
            reads.push(
              cachedSessions({
                ...main,
                sessions: [{ sessionId: manager.getSessionId(), sessionFile }],
                requestRefresh: false,
              }),
            );
          }
          const reply = await run(prepared, operation, wait);
          if (!requeue) {
            const requested = bothExpired ? [selector, sourcePath] : [removed];
            await expect(
              cachedSessions({
                ...main,
                sessions: requested.map((sessionFile) => ({ sessionFile })),
                maxPublicationWaitMs: 0,
              }),
            ).resolves.toMatchObject({
              summaries: requested.map(() => null),
              cacheStatus: { status: "refreshing", staleFiles: requested.length },
            });
          }
          if (restored) {
            expect(
              await writeArchive(manager, { reason: "deleted", mtime: archiveTime + 2000 }),
            ).toBe(removed);
            if (underPrimary) {
              manager.appendMessage(assistant(13));
              await fs.writeFile(
                path.join(state.sessionsDir(), manager.getSessionId() + ".jsonl"),
                serialize(manager),
              );
            }
          }
          if (requeue) {
            requestCostUsageCacheRefresh({ ...target, sessionFiles: [removed] });
          }
          return reply;
        });
        await withWork(async (work) => {
          const report = await work.track(() => {
            requestCostUsageCacheRefresh({
              ...target,
              sessionFiles,
              coalesce: true,
            });
            return read();
          });
          const totalTokens = underPrimary ? 59 : lostWinner && !restored ? 17 : 46;
          const current = { summaries: [{ totalTokens }], cacheStatus: { status: "fresh" } };
          const missing = { summaries: [null], cacheStatus: { status: "partial" } };
          if (bothExpired) {
            expect(await Promise.all(reads)).toMatchObject([missing, missing]);
            expect(report.totals.totalTokens).toBe(46);
          } else {
            expect(await Promise.all(reads)).toMatchObject(
              restored ? [current, current] : lostWinner ? [current, missing] : [missing, current],
            );
            expect(report.totals.totalTokens).toBe(46 + totalTokens);
            expect(report.cacheStatus?.status).not.toBe("partial");
          }
          await work.runWhenIdle(() => undefined);
        });
        const batches = spy.mock.calls.flatMap(([, op], index) =>
          op.kind === "refresh" ? [spy.mock.settledResults[index]] : [],
        );
        const pair = expectDefined(fixtures.get(selector), "retried archive");
        if (bothExpired) {
          expect(batches[1]).toMatchObject({
            type: "fulfilled",
            value: {
              missingTranscripts: [selector],
              missingArchivePaths: new Map([
                [selector, undefined],
                [pair.sourcePath, undefined],
              ]),
            },
          });
        } else {
          expect(batches[1]).toMatchObject({
            type: "fulfilled",
            value: {
              kind: "refresh",
              missingArchivePaths: new Map([[removed, lostWinner ? selector : pair.sourcePath]]),
              archiveSources: lostWinner ? new Map() : new Map([[selector, pair.sourcePath]]),
            },
          });
          expect(batches[1]).not.toHaveProperty("value.missingTranscripts");
        }
        if (requeue && !restored) {
          expect(batches[2]).toMatchObject({
            type: "fulfilled",
            value: { kind: "refresh", missingTranscripts: [removed] },
          });
        }
      } else if (change === "discovered") {
        await withWork(async (work) => {
          const result = await work.track(() =>
            loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: true }),
          );
          expect(result.totals.totalTokens).toBe(92);
          expect(result.cacheStatus?.status).toBe("fresh");
        });
      } else if (change === "busy") {
        spy.mockImplementationOnce(async (...args) => {
          await using _lock = await acquireUsageLock("main");
          return await run(...args);
        });
        const onBusyContinuation = vi.fn();
        await expect(
          refreshCostUsageCacheForAgent({ ...main, sessionFiles, onBusyContinuation }),
        ).resolves.toBe("busy");
        expect(onBusyContinuation.mock.calls).toEqual([[undefined]]);
      } else {
        const onMissingTranscripts = vi.fn();
        const onUnreadableTranscripts = vi.fn();
        const sources = new Map<string, string>();
        await expect(
          refreshCostUsageCacheForAgent({
            ...main,
            sessionFiles,
            onMissingTranscripts,
            onUnreadableTranscripts,
            onArchiveSources: (archives) => {
              for (const [file, source] of archives) {
                sources.set(file, source);
              }
            },
          }),
        ).resolves.toBe("refreshed");
        expect(onMissingTranscripts.mock.calls).toEqual(change === "both" ? [[[selector]]] : []);
        const { manager, sourcePath } = expectDefined(fixtures.get(selector), "archive");
        expect(sources.get(selector)).toBe(
          change === "winner"
            ? undefined
            : change === "primary"
              ? path.join(state.sessionsDir(), manager.getSessionId() + ".jsonl")
              : sourcePath,
        );
        expect(onUnreadableTranscripts.mock.calls).toEqual(
          change === "damaged"
            ? [[[expectDefined(fixtures.get(selector), "winner").sourcePath], [selector]]]
            : [],
        );
      }
      expect(
        spy.mock.calls.flatMap(([, op]) => (op.kind === "refresh" ? [op.sessionFiles] : [])),
      ).toEqual(
        bothExpired
          ? [firstBatch, [selector], undefined]
          : restored
            ? [firstBatch, [selector], [removed]]
            : requeue
              ? [firstBatch, [selector], [removed], undefined]
              : [firstBatch, [selector]],
      );
      if (bothExpired) {
        expect(readRollups("main")).toHaveLength(1);
        await expectFreshTotal(read(), 46);
      } else if (change !== "both" && change !== "damaged" && change !== "busy") {
        expect(readRollups("main")).toHaveLength(2);
        const tokens =
          lostWinner && !restored ? 17 : change === "primary" || underPrimary ? 59 : 46;
        await expect(read()).resolves.toMatchObject({ totals: { totalTokens: 46 + tokens } });
      }
    },
  );

  const count = USAGE_COST_REFRESH_BATCH_SIZE + 12;
  const writeBatchArchive = (index: number) =>
    writeArchive(transcript(17), { mtime: archiveTime + index });
  async function fillBatch(start: number) {
    for (let index = start; index < count - 1; index++) {
      await writeBatchArchive(index);
    }
    return writeBatchArchive(count - 1);
  }

  it("skips unchanged compressed archives during full refresh without follow-up batches", async () => {
    const target = transcript(17);
    await writeArchive(target, { mtime: archiveTime });
    const second = await writeBatchArchive(1);
    await fillBatch(2);
    await expect(refreshCostUsageCacheForAgent(main)).resolves.toBe("refreshed");
    await expectTotal("main", count * 17);

    const workerRuntime = await import("./session-cost-usage-worker-runtime.js");
    const runSpy = vi.spyOn(workerRuntime, "runUsageCostWorker");

    await expect(refreshCostUsageCacheForAgent(main)).resolves.toBe("refreshed");
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(readRollups("main")).toHaveLength(count);
    await expectFreshTotal(
      loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      count * 17,
    );

    // Modifying one archive refreshes only that archive in a single worker pass.
    runSpy.mockClear();
    target.appendMessage(assistant(29));
    await writeArchive(target, { mtime: archiveTime + 10_000 });
    await expect(refreshCostUsageCacheForAgent(main)).resolves.toBe("refreshed");
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(readRollups("main")).toHaveLength(count);
    await expectFreshTotal(
      loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      count * 17 + 29,
    );

    // Deleting one archive prunes it in a single worker pass.
    runSpy.mockClear();
    await fs.rm(second);
    await expect(refreshCostUsageCacheForAgent(main)).resolves.toBe("refreshed");
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(readRollups("main")).toHaveLength(count - 1);
    await expectFreshTotal(
      loadCostUsageSummaryFromCache({ ...usageRange("main"), requestRefresh: false }),
      (count - 1) * 17 + 29,
    );
  });

  it("rebuilds an unchanged archive past the batch cap when includesTimedUsage is missing", async () => {
    const targetFile = await fillBatch(0);
    await expect(refreshCostUsageCacheForAgent(main)).resolves.toBe("refreshed");

    const targetKey = expectDefined(await resolveTranscript(targetFile), "target archive").filePath;
    const { db } = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
    const row = expectDefined(
      readRollups("main").find((entry) => entry.key === targetKey),
      "target rollup",
    );
    const untimedFacts = { ...JSON.parse(row.valueJson), includesTimedUsage: undefined };
    expect(
      db
        .prepare(
          "UPDATE session_usage_sources SET rollup_facts = ?, timed = 0 WHERE rollup_key = ?",
        )
        .run(JSON.stringify(untimedFacts), targetKey).changes,
    ).toBe(1);

    await expect(refreshCostUsageCacheForAgent(main)).resolves.toBe("refreshed");
    const rebuilt = expectDefined(
      readRollups("main").find((entry) => entry.key === targetKey),
      "rebuilt rollup",
    );
    expect(JSON.parse(rebuilt.valueJson)).toMatchObject({ includesTimedUsage: true });
    expect(
      db.prepare("SELECT timed FROM session_usage_sources WHERE rollup_key = ?").get(targetKey),
    ).toEqual({ timed: 1 });
  });
});
