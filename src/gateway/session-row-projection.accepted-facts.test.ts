import { renameSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { StatementSync } from "node:sqlite";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { seedCanonicalAcpSessionMeta } from "../acp/runtime/session-meta-fixture.test-support.js";
import * as preparedCatalog from "../agents/prepared-model-catalog.js";
import {
  clearSubagentRunsReadCacheForTest,
  getSubagentSessionListReadSnapshotIdentity,
  prepareSubagentSessionListReadCache,
} from "../agents/subagents/registry/subagent-registry-state.js";
import { SqliteBoardStore } from "../boards/sqlite-board-store.js";
import { normalizePersistedSessionEntryShape } from "../commands/doctor/shared/session-entry-shape.js";
import { getRuntimeConfig } from "../config/config.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import {
  deleteSessionEntryLifecycle,
  persistSessionTranscriptTurn,
  readSessionTranscriptWatermark,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { applySessionEntryExactReplacements } from "../config/sessions/session-accessor.sqlite-replacement-projection.js";
import type { SessionRowDatabaseFacts } from "../config/sessions/session-row-facts.types.js";
import { removeSessionMember } from "../config/sessions/session-sharing-store.native.js";
import type { InternalSessionEntry, SessionAcpMeta } from "../config/sessions/types.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { registerOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";
import * as stateReads from "../state/openclaw-state-db-readonly.js";
import {
  emitSessionsChanged,
  flushPendingSessionsChangedEvents,
} from "./server-methods/session-change-event.js";
import {
  identifiedClient,
  listSessions,
  requestContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { listSessionFixture } from "./session-list.test-support.js";
import { defaultPersistDigest } from "./session-observer-model.js";
import { createHarness, event } from "./session-observer.test-utils.js";
import * as projectionWork from "./session-projection-work.js";
import * as databaseFactsRead from "./session-row-database-facts.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { isColdArchivedSessionRow } from "./session-row-projection-archive.js";
import { ready } from "./session-row-projection-record.js";
import { withAcceptedSuffix } from "./session-row-projection.accepted-facts.test-support.js";
import { watchRowFacts } from "./session-row-projection.read-fixture.test-support.js";
import {
  acpProjectionMeta,
  seedProjectionRow,
  withSessionRowProjectionState,
} from "./session-row-projection.test-support.js";
import { prepareSessionMutationFacts } from "./session-sharing-preparation.js";
import * as rowInputs from "./session-utils-row.js";

afterEach(() => vi.restoreAllMocks());

function activitySummary(
  sessionId: string,
  text: string,
  watermark: ReturnType<typeof readSessionTranscriptWatermark>,
  updatedAt: number,
  extra: Partial<NonNullable<InternalSessionEntry["activitySummary"]>> = {},
): NonNullable<InternalSessionEntry["activitySummary"]> {
  return {
    version: 1,
    formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
    text,
    updatedAt,
    sessionId,
    ...watermark,
    leafEntryId: null,
    coveredMessages: 1,
    totalMessages: 1,
    omittedContent: false,
    ...extra,
  };
}

function writeTranscript(
  scope: Parameters<typeof persistSessionTranscriptTurn>[0],
  role: "user" | "assistant",
  content: string,
  options: Omit<Parameters<typeof persistSessionTranscriptTurn>[1], "messages"> = {},
) {
  return persistSessionTranscriptTurn(scope, {
    messages: [{ message: { role, content } }],
    ...options,
  });
}

function putBoard(key: string, html: string) {
  const board = new SqliteBoardStore({
    resolveSession: ({ sessionKey }) => ({ agentId: "main", sessionKey }),
  });
  return board.putWidget({ sessionKey: key, name: "status", content: { kind: "html", html } });
}

function sharedFactReads(reads: {
  mock: { calls: Parameters<typeof stateReads.executeExistingOpenClawStateRead>[] };
}) {
  return reads.mock.calls.filter(([, command]) => command.type === "sessionRows.sharedFacts");
}

it("reuses accepted facts for runtime publications independently of queued materialization", async () => {
  await withAcceptedSuffix(async ({ projection, suffix, scope, query, reads, resume }) => {
    const revision = suffix.databaseFactsRevision;
    const sharedReads = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
    sessionChanges.emit({ ...scope, scope: "runtime", facts: { kind: "unchanged" } });
    await resume();
    const materializations = projection.materializedCount;
    const facts = projection.capture(query)?.facts;
    sessionChanges.emit({ ...scope, scope: "runtime", facts: { kind: "unchanged" } });
    await projection.ensureMaterialized();
    expect(projection.materializedCount).toBe(materializations);
    expect(projection.capture(query)?.facts).toBe(facts);
    sessionChanges.emit({ ...scope, scope: "automation", facts: { kind: "unchanged" } });
    await projection.ensureMaterialized();
    expect(projection.capture(query)?.facts).toBe(facts);
    expect(reads).toHaveLength(1);
    expect(sharedReads).not.toHaveBeenCalled();
    expect(projection.capture(query)?.databaseFactsRevision).toBe(revision);
    sessionChanges.emit({ sessionKey: query.key, factsInvalidated: "category" });
    expect(ready(projection.capture(query))).toBe(false);
    await projection.ensureMaterialized();
    expect(projection.capture(query)?.facts).toBe(facts);
    const readsBeforeInvalidation = reads.length;
    sessionChanges.emit({
      ...scope,
      storePath: suffix.storeTarget.storePath,
      scope: "runtime",
      factsInvalidated: true,
    });
    await projection.ensureMaterialized();
    expect(reads.length).toBeGreaterThan(readsBeforeInvalidation);
    expect(projection.snapshot(query).row?.label).toBe("accepted-1");
  });
});

it.each([
  "ACP publication",
  "lifecycle reset",
  "worker legacy reset",
  "lifecycle adapter",
  "observer adapter",
  "transcript publication",
] as const)("carries complete accepted ACP facts across a yield: %s", async (change) => {
  const initial = acpProjectionMeta("accepted-acp-backend", "accepted-1");
  await withAcceptedSuffix(
    async ({ projection, suffix, scope, query, entry, reads, resume }) => {
      const sharing =
        change === "lifecycle adapter" || change === "observer adapter"
          ? await prepareSessionMutationFacts({ cfg: getRuntimeConfig(), ...scope })
          : undefined;
      if (sharing) {
        onTestFinished(sharing.release);
      }
      const metadataReads = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
      let expected: SessionAcpMeta | null = initial;
      const workerReceipt =
        change === "worker legacy reset" ||
        change === "lifecycle adapter" ||
        change === "observer adapter";
      const retainsFacts = workerReceipt || change === "transcript publication";
      if (change === "ACP publication") {
        expected = { ...initial, backend: "current-acp-backend", lastActivityAt: 2 };
        // Only the shared ACP row changes; agent entry and lifecycle stay fixed.
        seedCanonicalAcpSessionMeta({
          sessionKey: query.key,
          lifecycleRevision: entry.lifecycleRevision,
          meta: expected,
        });
      } else if (change === "lifecycle reset") {
        replaceSessionEntrySync(scope, { ...entry, lifecycleRevision: "replacement" });
        expected = null;
      } else if (change === "transcript publication") {
        await writeTranscript(
          { ...scope, sessionId: entry.sessionId, storePath: suffix.storeTarget.storePath },
          "assistant",
          "New transcript content",
          { touchSessionEntry: false },
        );
      } else if (change === "lifecycle adapter") {
        await persistGatewaySessionLifecycleEvent({
          ...scope,
          event: {
            sessionId: entry.sessionId,
            runId: "receipt-run",
            ts: 3,
            data: { phase: "start" },
          },
        });
      } else if (change === "observer adapter") {
        expect(
          await defaultPersistDigest({
            ...scope,
            storePath: suffix.storeTarget.storePath,
            sessionId: entry.sessionId,
            digest: {
              sessionKey: scope.sessionKey,
              sessionId: entry.sessionId,
              lifecycleRevision: entry.lifecycleRevision,
              runId: "receipt-run",
              revision: 1,
              updatedAt: 3,
              headline: "Checking receipt",
              health: "on-track",
            },
          }),
        ).toBe(true);
      } else {
        await applySessionEntryExactReplacements({
          agentId: scope.agentId,
          storePath: suffix.storeTarget.storePath,
          sessionKeys: [scope.sessionKey],
          update: ([row]) => ({
            result: undefined,
            replacements: [
              {
                sessionKey: scope.sessionKey,
                entry: {
                  ...row!.entry,
                  label: "receipt",
                  sessionStartedAt: 2,
                },
              },
            ],
          }),
        });
        expected = null;
      }
      if (sharing) {
        expect(sharing.readCurrent(getRuntimeConfig()).target?.entry).toMatchObject({
          sessionId: entry.sessionId,
          lifecycleRevision: entry.lifecycleRevision,
        });
        sharing.release();
      }
      expect(suffix.pendingDatabaseFacts).toBeUndefined();
      const hostReads = observeSqliteReadSql(StatementSync.prototype);
      try {
        await resume();
        const row = projection.snapshot(query).row;
        expect(reads).toHaveLength(retainsFacts ? 1 : 2);
        expect(sharedFactReads(metadataReads)).toHaveLength(0);
        expect(row?.runtimeSelectionLocked).toBe(expected !== null);
        if (expected) {
          expect(row?.agentRuntime).toMatchObject({
            id: expected.backend,
            source: "session-key",
          });
        }
        expect(projection.describe(query)?.materialized.source.thinkingProjection.acpMeta).toEqual(
          expected ?? undefined,
        );
        expect(hostReads.queries.filter((sql) => sql.includes("acp_sessions"))).toEqual([]);
      } finally {
        hostReads.restore();
      }
    },
    {
      acpMeta: initial,
      ...(change === "worker legacy reset" ? { legacyAcp: true } : {}),
    },
  );
});

it.each(["projection retirement", "ACP read failure"] as const)(
  "does not accept facts after an awaited %s",
  async (change) => {
    await withSessionRowProjectionState(async (create) => {
      const scope = { agentId: "main", sessionKey: "agent:main:acp:late-facts" };
      const projection = await create({
        cfg: { agents: { entries: { main: {} } } },
        modelCatalog: [],
      });
      const captured = createDeferredCore();
      const release = createDeferredCore();
      let reading: Promise<void> | undefined;
      try {
        await projection.ensureMaterialized();
        const count = projection.materializedCount;
        const read = stateReads.executeExistingOpenClawStateRead;
        let held = false;
        vi.spyOn(stateReads, "executeExistingOpenClawStateRead").mockImplementation(
          async (...args) => {
            const reply = await read(...args);
            if (args[1].type !== "sessionRows.sharedFacts" || held) {
              return reply;
            }
            held = true;
            captured.resolve();
            await release.promise;
            if (change === "ACP read failure") {
              throw new Error("ACP metadata unavailable");
            }
            return reply;
          },
        );
        // A fresh identity has no warmed ACP receipt and must enter the held read.
        replaceSessionEntrySync(scope, { sessionId: "late-facts", updatedAt: 1 });
        sessionChanges.emit(scope);
        reading = projection.ensureMaterialized();
        await Promise.race([
          captured.promise,
          reading.then(() => {
            throw new Error("Drain bypassed the pending ACP read");
          }),
        ]);
        const row = projection.findBySessionId({ agentId: "main", sessionId: "late-facts" })[0]!;
        expect(row.pendingDatabaseFacts).toBeUndefined();
        if (change === "projection retirement") {
          projection.dispose();
        }
        release.resolve();
        if (change === "ACP read failure") {
          await expect(reading).rejects.toThrow("ACP metadata unavailable");
          expect(projection.dirtyRowCount).toBe(1);
        } else {
          await reading;
        }
        expect(row.pendingDatabaseFacts).toBeUndefined();
        expect(projection.materializedCount).toBe(count);
      } finally {
        release.resolve();
        await Promise.allSettled(reading ? [reading] : []);
      }
    }, true);
  },
);

it.each(["overlapping pinned pages", "transcript-only invalidation"] as const)(
  "handles an exact cold archive suffix during %s",
  async (mode) => {
    await withSessionRowProjectionState(
      async (create) => {
        const transcriptOnly = mode === "transcript-only invalidation";
        const cfg = {
          agents: {
            entries: { main: {}, ...(!transcriptOnly && { "zz-archive-pin": {} }) },
            defaults: { utilityModel: "unit-test/small" },
          },
        };
        setRuntimeConfigSnapshot(cfg);
        clearSubagentRunsReadCacheForTest();
        const queries = Array.from({ length: transcriptOnly ? 2 : 102 }, (_, index) => ({
          agentId: "main",
          key: `agent:main:accepted-archive-${index}`,
        }));
        const entries = queries.map<InternalSessionEntry>((_, index) => ({
          sessionId: `accepted-archive-${index}`,
          updatedAt: 1,
          archivedAt: 1,
        }));
        for (const [index, query] of queries.entries()) {
          replaceSessionEntrySync(
            { agentId: query.agentId, sessionKey: query.key },
            entries[index]!,
          );
        }
        // Keep the held store after main when the owner groups reads by store identity.
        const pinnedQuery = {
          agentId: "zz-archive-pin",
          key: "agent:zz-archive-pin:awaiting-page",
        };
        if (!transcriptOnly) {
          replaceSessionEntrySync(
            { agentId: pinnedQuery.agentId, sessionKey: pinnedQuery.key },
            { sessionId: "awaiting-archive-page", updatedAt: 1, archivedAt: 1 },
          );
        }
        const firstPageQueries = transcriptOnly
          ? queries.slice(0, 2)
          : [...queries.slice(0, 2), pinnedQuery];
        const suffixScope = {
          agentId: "main",
          sessionKey: queries[1]!.key,
          sessionId: entries[1]!.sessionId,
        };
        if (transcriptOnly) {
          await writeTranscript(suffixScope, "user", "Summarized transcript", {
            config: cfg,
            touchSessionEntry: false,
            updateMode: "none",
          });
          const watermark = readSessionTranscriptWatermark(suffixScope);
          entries[1] = {
            ...entries[1]!,
            activitySummary: activitySummary(
              suffixScope.sessionId,
              "Stored archive summary",
              watermark,
              1,
            ),
          };
          replaceSessionEntrySync(suffixScope, entries[1]);
        }
        const releaseBulk = createDeferredCore();
        const registryPending = createDeferredCore();
        const releaseRegistry = createDeferredCore();
        const accepted = createDeferredCore();
        const releaseExact = createDeferredCore();
        const pinnedReadEntered = createDeferredCore();
        const releasePinnedRead = createDeferredCore();
        const suffixReady = createDeferredCore();
        let holdBulk = false;
        const createDrain = projectionWork.createSessionProjectionDrain;
        vi.spyOn(projectionWork, "createSessionProjectionDrain").mockImplementationOnce((params) =>
          createDrain({
            ...params,
            async refresh() {
              if (holdBulk) {
                await releaseBulk.promise;
              }
              await params.refresh();
            },
          }),
        );
        const projection = await create({ cfg, modelCatalog: [] });
        let recovery: Promise<unknown> | undefined;
        let page: Promise<string[]> | undefined;
        let bulk: Promise<void> | undefined;
        try {
          await projection.ensureMaterialized();
          expect(projection.selectEntries().filter(ready)).toHaveLength(0);
          holdBulk = true;
          const executeRead = stateReads.executeExistingOpenClawStateRead;
          vi.spyOn(stateReads, "executeExistingOpenClawStateRead").mockImplementation(
            async (...args) => {
              const result = await executeRead(...args);
              if (args[1].type === "subagents.sessionList") {
                registryPending.resolve();
                await releaseRegistry.promise;
              }
              return result;
            },
          );
          clearSubagentRunsReadCacheForTest();
          recovery = prepareSubagentSessionListReadCache();
          await registryPending.promise;
          expect(getSubagentSessionListReadSnapshotIdentity()).toBeUndefined();
          // Cold preparation defers these archive publications into the ordinary dirty queue.
          for (const [index, query] of queries.slice(0, 2).entries()) {
            replaceSessionEntrySync(
              { agentId: query.agentId, sessionKey: query.key },
              { ...entries[index]!, updatedAt: 2 },
            );
          }
          releaseRegistry.resolve();
          await recovery;
          await projection.prepareSelection({ metadataOnly: true });
          expect(
            projection
              .selectEntries({}, true)
              .filter((row) => queries.slice(0, 2).some((query) => query.key === row.key))
              .map((row) => row.entry.updatedAt),
          ).toEqual([2, 2]);
          const reads: SessionRowDatabaseFacts[][] = [];
          watchRowFacts((owner) => async (input) => {
            const result = await owner.readRowFacts(input);
            if (input.sessionKeys.includes(pinnedQuery.key)) {
              pinnedReadEntered.resolve();
              await releasePinnedRead.promise;
            }
            reads.push(structuredClone(result.rows));
            return result;
          });
          let elapsed = 0;
          const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
          const readInputs = rowInputs.readSessionRowInputs;
          const inputs = vi
            .spyOn(rowInputs, "readSessionRowInputs")
            .mockImplementation((params) => {
              const result = readInputs(params);
              elapsed += 20;
              return result;
            });
          const readFacts = databaseFactsRead.withSessionRowDatabaseFacts;
          vi.spyOn(databaseFactsRead, "withSessionRowDatabaseFacts").mockImplementationOnce(
            async (...args) => {
              await readFacts(...args);
              accepted.resolve();
              await releaseExact.promise;
            },
          );
          page = withReadySessionRows(
            projection,
            () => firstPageQueries,
            (read) => firstPageQueries.map((query) => read.describe(query)!.key),
          );
          await Promise.race([
            accepted.promise,
            page.then(() => {
              throw new Error("Exact page bypassed the accepted suffix");
            }),
          ]);
          const suffix = projection.findBySessionId({
            agentId: "main",
            sessionId: "accepted-archive-1",
          })[0]!;
          expect(isColdArchivedSessionRow(suffix)).toBe(true);
          expect(suffix.pendingDatabaseFacts?.entry.updatedAt).toBe(2);
          if (transcriptOnly) {
            const previousWatermark = suffix.pendingDatabaseFacts!.activitySummaryWatermark;
            expect(previousWatermark).toMatchObject({
              generation: entries[1]!.activitySummary!.generation,
              maxSeq: entries[1]!.activitySummary!.maxSeq,
            });
            const publications: unknown[] = [];
            const unsubscribe = sessionChanges.subscribe((change) => publications.push(change));
            try {
              await writeTranscript(suffixScope, "user", "New archived transcript", {
                config: cfg,
                touchSessionEntry: false,
              });
            } finally {
              unsubscribe();
            }
            expect(publications).toEqual([]);
            const watermark = readSessionTranscriptWatermark(suffixScope);
            expect(watermark).not.toEqual(previousWatermark);
            expect(suffix.pendingDatabaseFacts).toBeUndefined();
            expect(isColdArchivedSessionRow(suffix)).toBe(true);
            expect(ready(suffix)).toBe(false);
            inputs.mockRestore();
            clock.mockRestore();
            releaseExact.resolve();
            expect(await page).toEqual(queries.map((query) => query.key));
            expect(reads).toHaveLength(1);
            expect(projection.describe(queries[1]!)?.retainedDatabaseFacts).toMatchObject({
              sessionKey: suffixScope.sessionKey,
              entry: {
                updatedAt: 2,
                activitySummary: entries[1]!.activitySummary,
              },
              activitySummaryWatermark: watermark,
            });
            expect(projection.snapshot(queries[1]!).row?.activitySummary).toMatchObject({
              text: "Stored archive summary",
              state: "stale",
            });
            return;
          }
          holdBulk = false;
          releaseBulk.resolve();
          bulk = projection.ensureMaterialized();
          projection.onFactsChange((change) => {
            if (change.kind === "row" && change.key === queries[1]!.key && ready(suffix)) {
              suffixReady.resolve();
            }
          });
          releaseExact.resolve();
          await Promise.all([suffixReady.promise, pinnedReadEntered.promise]);
          expect(reads.map((rows) => rows.map((row) => row.sessionKey))).toEqual([
            queries.slice(0, 2).map((query) => query.key),
          ]);
          expect(ready(suffix)).toBe(true);
          expect(suffix.pendingDatabaseFacts).toBeUndefined();
          expect(projection.materializedCount).toBe(2);
          inputs.mockRestore();
          clock.mockRestore();
          await withReadySessionRows(
            projection,
            () => queries.slice(2),
            () => {
              expect(projection.selectEntries().filter(ready)).toHaveLength(102);
            },
          );
          // The first page retains its ready rows while its other physical store is pending.
          // Releasing the other page trims through the real LRU without evicting those pins.
          expect(projection.selectEntries().filter(ready)).toHaveLength(100);
          const residentKeys = new Set(
            projection
              .selectEntries()
              .filter(ready)
              .map((row) => row.key),
          );
          expect(queries.slice(0, 2).every((query) => residentKeys.has(query.key))).toBe(true);
          releasePinnedRead.resolve();
          expect(await page).toEqual(firstPageQueries.map((query) => query.key));
          await bulk;
        } finally {
          holdBulk = false;
          releaseRegistry.resolve();
          releaseExact.resolve();
          releasePinnedRead.resolve();
          releaseBulk.resolve();
          await Promise.allSettled([recovery, page, bulk, projection.ensureMaterialized()]);
        }
      },
      true,
      { scenario: "minimal", env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
    );
  },
);

it("lets keyed reads supersede accepted archive facts after a same-generation publication", async () => {
  await withAcceptedSuffix(
    async ({ projection, suffix, scope, query, entry, resume }) => {
      const label = "current archive";
      expect(isColdArchivedSessionRow(suffix)).toBe(false);
      // Equal timestamps still require the keyed reader to consume the owner's newer publication.
      replaceSessionEntrySync(scope, { ...entry, label });
      const pending = withReadySessionRows(
        projection,
        () => [query],
        (read) => read.describe(query)!,
      );
      await resume();
      const current = await pending;
      expect(current.generation).toBe(suffix.generation);
      expect(current.entry).toMatchObject({ updatedAt: entry.updatedAt, label });
      expect(isColdArchivedSessionRow(current)).toBe(false);
      expect(current.materialized.row.label).toBe(label);
    },
    { archived: true },
  );
});

it("replaces accepted entry, board, and watermark facts through a worker receipt", async () => {
  const acp = acpProjectionMeta("receipt-backend", "receipt-session");
  await withAcceptedSuffix(
    async ({ projection, suffix, scope, query, entry, reads, resume }) => {
      const sharedReads = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
      expect(suffix.pendingDatabaseFacts?.hasBoard).toBe(false);
      await putBoard(query.key, "<p>current</p>");
      await writeTranscript(
        { ...scope, sessionId: entry.sessionId },
        "user",
        "Current transcript",
        {
          config: projection.state.cfg,
          touchSessionEntry: false,
          updateMode: "none",
        },
      );
      const watermark = readSessionTranscriptWatermark({ ...scope, sessionId: entry.sessionId });
      const committedEntry: InternalSessionEntry = {
        ...entry,
        label: "committed value",
        activitySummary: activitySummary(entry.sessionId, "Current summary", watermark, 3, {
          lifecycleRevision: entry.lifecycleRevision,
        }),
      };
      await applySessionEntryExactReplacements({
        agentId: scope.agentId,
        storePath: suffix.storeTarget.storePath,
        sessionKeys: [scope.sessionKey],
        update: () => ({
          result: undefined,
          replacements: [{ sessionKey: scope.sessionKey, entry: committedEntry }],
        }),
      });
      await resume();
      // The appended transcript leaves the receipt's preview owed; the row's exact read settles it.
      expect(reads.slice(1)).toEqual([
        [
          expect.objectContaining({
            sessionKey: query.key,
            transcriptPreview: "Current transcript",
          }),
        ],
      ]);
      expect(projection.describe(query)?.retainedDatabaseFacts).toMatchObject({
        sessionKey: query.key,
        entry: expect.objectContaining({ label: "committed value" }),
        hasBoard: true,
        activitySummaryWatermark: watermark,
      });
      expect(projection.describe(query)?.hasBoard).toBe(true);
      expect(projection.snapshot(query).row).toMatchObject({
        label: "committed value",
        activitySummary: { text: "Current summary", state: "current" },
      });
      const transcriptScope = { ...scope, sessionId: entry.sessionId };
      emitSessionTranscriptUpdate({ target: transcriptScope });
      await projection.ensureMaterialized();
      expect(projection.snapshot(query).row?.activitySummary?.state).toBe("current");
      expect(projection.describe(query)?.pendingDatabaseFacts).toBeUndefined();
      await writeTranscript(transcriptScope, "assistant", "Transcript-only update", {
        touchSessionEntry: false,
      });
      await projection.ensureMaterialized();
      expect(projection.snapshot(query).row?.activitySummary?.state).toBe("stale");
      expect(projection.describe(query)?.retainedDatabaseFacts).toMatchObject({
        hasBoard: true,
        acpMeta: acp,
        activitySummaryWatermark: readSessionTranscriptWatermark(transcriptScope),
      });
      expect(reads).toHaveLength(2);
      expect(sharedFactReads(sharedReads)).toEqual([]);
      await writeTranscript(transcriptScope, "assistant", "Combined entry and transcript");
      await projection.ensureMaterialized();
      expect(projection.snapshot(query).row?.activitySummary?.state).toBe("stale");
      expect(projection.describe(query)?.retainedDatabaseFacts).toMatchObject({
        hasBoard: true,
        activitySummaryWatermark: readSessionTranscriptWatermark(transcriptScope),
      });
      expect(reads).toHaveLength(2);
      expect(sharedFactReads(sharedReads)).toEqual([]);
    },
    { acpMeta: acp },
  );
});

it("discards invalidated presentation facts after custody release", async () => {
  await withAcceptedSuffix(async ({ projection, scope, query, entry, reads, resume }) => {
    const emit = sessionChanges.emit.bind(sessionChanges);
    vi.spyOn(sessionChanges, "emit").mockImplementation((publication, database) => {
      if ("sessionKey" in publication && publication.sessionKey === query.key) {
        emit({ all: true, scope: "profiles", factsInvalidated: true }, database);
        return;
      }
      emit(publication, database);
    });
    replaceSessionEntrySync(scope, { ...entry, label: "current value" });
    await resume();
    expect(reads.length).toBeGreaterThan(1);
    expect(projection.snapshot(query).row?.label).toBe("current value");
  });
});

it.each(["native reader retirement", "catalog publication", "presentation failure"] as const)(
  "retains accepted database facts through %s",
  async (change) => {
    await withAcceptedSuffix(
      async ({ projection, suffix, query, reads, resume, failNextRender }) => {
        if (change === "native reader retirement") {
          await closeOpenClawAgentDatabaseByPathAsync(suffix.storeTarget.storePath, "main");
        } else if (change === "catalog publication") {
          sessionChanges.emit({ all: true, scope: "catalog" });
        }
        if (change === "presentation failure") {
          failNextRender();
          await expect(resume()).rejects.toThrow("presentation unavailable");
          expect(ready(suffix)).toBe(false);
          await projection.ensureMaterialized();
        } else {
          await resume();
        }
        expect(reads).toHaveLength(1);
        expect(projection.snapshot(query).row?.label).toBe("accepted-1");
      },
    );
  },
);

it.each(["runtime activity", "membership revocation"] as const)(
  "presents current %s after accepting a shared suffix",
  async (change) => {
    await withAcceptedSuffix(
      async ({ projection, suffix, scope, query, entry, reads, viewerId, resume }) => {
        const runId = "accepted-suffix-current-run";
        const context = bindSessionRowProjection(
          requestContext(projection.state.cfg),
          () => projection,
        );
        const sharedReads = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
        const broadcast = vi.fn();
        const publishSettled = () =>
          emitSessionsChanged(
            context,
            { ...scope, reason: "agent.input.settled" },
            { accessChanged: false, rowScope: "runtime" },
          );
        if (change === "runtime activity") {
          context.getSessionEventSubscriberConnIds = () => new Set(["activity-reader"]);
          context.broadcastToConnIds = broadcast;
          registerAgentRunContext(runId, {
            agentId: query.agentId,
            sessionKey: query.key,
            sessionId: entry.sessionId,
            projectSessionActive: true,
          });
          publishSettled();
        }
        try {
          if (change === "membership revocation") {
            expect(viewerId).toBeDefined();
            expect(
              projection.hasMembership(suffix.storeTarget.storePath, query.key, viewerId!),
            ).toBe(true);
            expect(removeSessionMember(scope, viewerId!)).not.toBeNull();
            expect(
              projection.hasMembership(suffix.storeTarget.storePath, query.key, viewerId!),
            ).toBe(false);
          }
          await resume();
          await flushPendingSessionsChangedEvents(context);
          const result = await listSessions({
            client: identifiedClient(viewerId!),
            context,
            request: { agentId: "main", limit: 10 },
          });
          const row = result.sessions.find((candidate) => candidate.key === query.key);
          if (change === "runtime activity") {
            expect(reads).toHaveLength(1);
            expect(row).toMatchObject({
              label: "accepted-1",
              hasActiveRun: true,
              status: "running",
            });
            expect(broadcast.mock.lastCall?.[1]).toMatchObject({
              reason: "agent.input.settled",
              session: { label: "accepted-1" },
              hasActiveRun: true,
            });
            clearAgentRunContext(runId);
            publishSettled();
            await flushPendingSessionsChangedEvents(context);
            expect(broadcast.mock.lastCall?.[1]).toMatchObject({
              reason: "agent.input.settled",
              session: { label: "accepted-1" },
              hasActiveRun: false,
            });
            expect(reads).toHaveLength(1);
            expect(sharedFactReads(sharedReads)).toEqual([]);
          } else {
            expect(row?.sharingRole).toBe("viewer");
            expect(projection.describe(query)?.membership.has(viewerId!)).toBe(false);
          }
        } finally {
          if (change === "runtime activity") {
            clearAgentRunContext(runId);
            await resume();
            await flushPendingSessionsChangedEvents(context);
          }
        }
      },
      { membership: true },
    );
  },
);

it.each(["delete", "store replacement"] as const)(
  "does not render the accepted suffix after %s",
  async (change) => {
    await withAcceptedSuffix(
      async ({ projection, suffix, scope, query, replacementPath, resume }) => {
        if (change === "delete") {
          await deleteSessionEntryLifecycle({
            ...scope,
            storePath: suffix.storeTarget.storePath,
            archiveTranscript: false,
            target: { canonicalKey: query.key, storeKeys: [query.key] },
          });
        } else if (change === "store replacement") {
          const accepted = suffix.pendingDatabaseFacts;
          const storePath = suffix.storeTarget.storePath;
          await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
          expect(suffix.pendingDatabaseFacts).toBe(accepted);
          renameSync(replacementPath, storePath);
          registerOpenClawAgentDatabase({ agentId: "main", path: storePath });
        }
        await resume();
        expect(projection.isCurrent(suffix)).toBe(false);
        expect(projection.snapshot(query).row?.label ?? null).toBe(
          change === "store replacement" ? "replacement store" : null,
        );
      },
      { replacement: change === "store replacement" },
    );
  },
);

it("demotes an accepted suffix without rendering it during the bulk drain", async () => {
  await withAcceptedSuffix(async ({ projection, scope, query, entry, resume }) => {
    const count = projection.materializedCount;
    replaceSessionEntrySync(scope, { ...entry, archivedAt: 3, label: "archived suffix" });
    await resume();
    expect(projection.materializedCount).toBe(count);
    const cold = projection.findBySessionId({ agentId: "main", sessionId: entry.sessionId })[0]!;
    expect(isColdArchivedSessionRow(cold)).toBe(true);
    expect(cold.pendingDatabaseFacts).toBeUndefined();
    await withReadySessionRows(
      projection,
      () => [query],
      () => {
        expect(projection.snapshot(query).row?.label).toBe("archived suffix");
      },
    );
  });
});

it("shares published utility routes across observer events and resident rows", () =>
  withSessionRowProjectionState(async (create, _state, cleanup) => {
    const cfg = {
      agents: {
        defaults: { model: "fixture/chat", utilityModel: { fallbacks: ["fixture/small"] } },
        entries: { main: {}, other: {} },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const sessions = ["main", "other"].flatMap((agentId) =>
      Array.from({ length: 6 }, (_, index) =>
        seedProjectionRow(
          `route-${index}`,
          {
            providerOverride: "fixture",
            modelOverride: "chat",
            modelOverrideSource: "user",
            authProfileOverride: `fixture:account-${index % 3}`,
          },
          agentId,
        ),
      ),
    );
    const entries = new Map(sessions.map(({ query, entry }) => [query.key, entry]));
    const catalogReads = vi.spyOn(preparedCatalog, "getPublishedPreparedModelCatalogOwnerSnapshot");
    const { observer, subscribers } = createHarness({
      config: cfg,
      subscribe: false,
      readSession: vi.fn((key: string) => entries.get(key)),
    });
    cleanup.defer(() => observer.disposeAsync());
    observer.setConnectionVisibility("viewer", true);
    for (const { query } of sessions) {
      subscribers.subscribe("viewer", query.key)?.commit();
    }
    const emit = (stream: string, data: Record<string, unknown>) =>
      Promise.all(
        sessions.map(({ query }) =>
          observer.handleEventAsync(
            event({
              runId: query.key,
              sessionKey: query.key,
              agentId: query.agentId,
              stream,
              data,
            }),
          ),
        ),
      );
    await emit("lifecycle", { phase: "start" });
    const admit = catalogReads.mock.calls.length;
    for (let index = 0; index < 4; index++) {
      await emit("assistant", { delta: "working" });
    }
    const stream = catalogReads.mock.calls.length - admit;
    const projection = await create({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    expect(sessions.filter(({ query }) => projection.describe(query))).toHaveLength(
      sessions.length,
    );
    const rows = catalogReads.mock.calls.length - admit - stream;
    expect({ admit, stream, rows }).toEqual({ admit: 6, stream: 0, rows: 0 });
  }, true));

it("projects an identityless pending entry through the Activity list", () =>
  withSessionRowProjectionState(async () => {
    const key = "agent:main:pending";
    const entry = normalizePersistedSessionEntryShape(
      { sessionId: key, updatedAt: 1 },
      { sessionKey: key },
    );
    expect(entry).toMatchObject({ initializationPending: true });
    expect(entry).not.toHaveProperty("sessionId");
    const listed = await listSessionFixture({
      cfg: { agents: { entries: { main: {} } } },
      storePath: "",
      store: { [key]: entry! },
      opts: { includeActivitySummary: true },
    });
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]?.activitySummary).toEqual({ state: "unavailable" });
  }));
