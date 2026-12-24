import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import { DEFAULT_WORKER_PENDING_TASKS } from "../infra/worker-task-capacity.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { SessionRowFactsPending, withReadySessionRows } from "./session-row-prepared-read.js";
import { writeRow } from "./session-row-projection-read-fixtures.test-support.js";
import {
  createTestProjection,
  holdForeground,
  watchRowFacts as observeRowFacts,
} from "./session-row-projection.read-fixture.test-support.js";
import { listProjectedSessions } from "./session-utils-list.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";

const fixtureLifetime = createFixtureLifetime();
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(async () => {
  try {
    await fixtureLifetime.cleanup();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

const cfg = { agents: { entries: { main: {} } } };

function withCategoryState(run: () => Promise<void>) {
  return fixtureLifetime.run(() => withOpenClawTestState({ scenario: "minimal" }, run));
}

function invalidateCategories(queries: readonly { key: string }[]) {
  sessionChanges.emitBatch(
    queries.map(({ key }) => ({ sessionKey: key, factsInvalidated: "category" as const })),
  );
}

it.for(["search", "full", "overflow", "metadata"] as const)(
  "prepares evicted session facts through %s reads",
  async (mode) => {
    await withCategoryState(async () => {
      const overflow = mode === "overflow";
      const count = overflow ? DEFAULT_WORKER_PENDING_TASKS * MAX_SESSION_ROW_FACTS_KEYS + 1 : 101;
      const queries = Array.from({ length: count }, (_, index) => ({
        agentId: "main",
        key: `agent:main:cold-category-${index}`,
      }));
      const oldest = queries[0]!;
      runOpenClawAgentWriteTransaction(
        (database) => {
          for (const query of queries) {
            writeSessionEntry(
              database,
              query.key,
              {
                sessionId: query.key,
                updatedAt: 1,
                archivedAt: 1,
                category: "Work",
                ...(!overflow && query === oldest ? { label: "Cold category target" } : {}),
              },
              { canonicalPreviousEntry: null, previousEntry: null },
            );
          }
        },
        { agentId: "main" },
      );
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      let sql: ReturnType<typeof observeHostDataSql> | undefined;
      try {
        await withReadySessionRows(
          projection,
          () => queries.slice(0, 101),
          (read) => {
            for (const query of queries.slice(0, 101)) {
              expect(read.describe(query)?.entry.category).toBe("Work");
            }
            if (mode === "metadata") {
              sessionChanges.emit({ sessionKey: oldest.key, factsInvalidated: true });
            } else {
              invalidateCategories(overflow ? queries : [oldest]);
            }
          },
        );
        const materialized = projection.materializedCount;
        expect(materialized).toBe(101);
        expect(projection.capture(oldest)?.materialized).toBeUndefined();
        const reads: string[][] = [];
        observeRowFacts((owner) => async (input) => {
          reads.push([...input.sessionKeys]);
          return owner.readRowFacts(input);
        });
        sql = observeHostDataSql();
        const prepare = async () => {
          if (mode === "metadata") {
            await projection.prepareSelection({ metadataOnly: true });
            expect(projection.sharingTargetState(oldest)).toMatchObject({ status: "ready" });
            return;
          }
          expect(projection.sharingTargetState(oldest)).toEqual({ status: "pending" });
          if (overflow) {
            for (const metadataPrepared of [false, true]) {
              expect(() => projection.selectEntries({ key: oldest.key }, metadataPrepared)).toThrow(
                SessionRowFactsPending,
              );
            }
            await projection.prepareMembership();
            expect(projection.needsMembershipPreparation()).toBe(false);
            expect(projection.selectEntries({ key: oldest.key }, true)).toHaveLength(1);
            expect([...new Set(reads.flat())].toSorted()).toEqual(
              queries.map(({ key }) => key).toSorted(),
            );
            for (const query of queries) {
              expect(projection.sharingTargetState(query)).toMatchObject({ status: "ready" });
              expect(projection.capture(query)?.sharingEntry?.category).toBe("Work");
            }
          } else {
            expect.soft(projection.needsSelectionPreparation()).toBe(true);
            if (mode === "search") {
              const result = await listProjectedSessions({
                projection,
                opts: { archived: "all", search: "Cold category target", limit: 1 },
              });
              expect(result.sessions.map(({ key }) => key)).toEqual([oldest.key]);
            } else {
              await projection.ensureMaterialized();
            }
            expect(projection.sharingTargetState(oldest)).toMatchObject({ status: "ready" });
            expect(projection.sharingTarget(oldest)?.entry.category).toBe("Work");
            expect(projection.materializedCount - materialized).toBe(mode === "search" ? 1 : 0);
          }
        };
        if (mode === "search" || mode === "metadata") {
          await projection.withSelectionPreparation(prepare);
        } else {
          await prepare();
        }
        expect(reads.flat()).toContain(oldest.key);
        expect(reads.every((keys) => keys.length <= MAX_SESSION_ROW_FACTS_KEYS)).toBe(true);
        expect(sql.queries).toEqual([]);
      } finally {
        await projection.ensureMaterialized().catch(() => undefined);
        sql?.restore();
      }
    });
  },
);

it("keeps failed category facts pending and reenters selection through exact preparation", async () => {
  await withCategoryState(async () => {
    const query = { agentId: "main", key: "agent:main:category-selection" };
    const sibling = { agentId: "main", key: "agent:main:category-selection-sibling" };
    for (const target of [query, sibling]) {
      writeRow(target.key, { category: "Work" });
    }
    const placements = createWorkerSessionPlacementStore();
    let publishCategory = false;
    let selectionStarted = false;
    let publishedAcrossAwait = false;
    using _ = holdForeground();
    using projection = await createTestProjection({
      cfg,
      modelCatalog: [],
      placementFactsReader: {
        async readProjection(ids) {
          const reply = await placements.readProjection(ids);
          if (publishCategory) {
            expect(selectionStarted).toBe(true);
            publishCategory = false;
            publishedAcrossAwait = true;
            invalidateCategories([query, sibling]);
          }
          return reply;
        },
      },
    });
    let sql: ReturnType<typeof observeHostDataSql> | undefined;
    try {
      await projection.ensureMaterialized();
      sql = observeHostDataSql();
      const failure = new Error("category row read failed");
      const reads: string[][] = [];
      observeRowFacts((owner) => async (input) => {
        const reply = await owner.readRowFacts(input);
        reads.push([...input.sessionKeys]);
        if (reads.length === 1) {
          throw failure;
        }
        return reply;
      });
      invalidateCategories([query]);
      await expect(projection.prepareMembership()).rejects.toBe(failure);
      expect(reads).toEqual([[query.key]]);
      expect(projection.sharingTargetState(query)).toEqual({ status: "pending" });
      expect(projection.needsMembershipPreparation()).toBe(true);
      await projection.prepareMembership();
      expect(reads).toHaveLength(2);
      publishCategory = true;
      sessionChanges.emit({ all: true, scope: "worker-placements" });
      const selected = await withReadySessionRows(
        projection,
        () => {
          selectionStarted = true;
          return projection.selectEntries({ agentId: "main" }).map((row) => ({
            agentId: row.agentId,
            key: row.key,
            storePath: row.storeTarget.storePath,
          }));
        },
        (read) => [query, sibling].map((target) => read.describe(target)?.entry),
      );
      expect(selected).toMatchObject(
        [query, sibling].map(({ key }) => ({ sessionId: key, category: "Work" })),
      );
      expect(publishedAcrossAwait).toBe(true);
      expect(reads).toHaveLength(3);
      expect(reads[2]?.toSorted()).toEqual([query.key, sibling.key].toSorted());
      expect(sql.queries).toEqual([]);
    } finally {
      await projection.ensureMaterialized().catch(() => undefined);
      sql?.restore();
    }
  });
});
