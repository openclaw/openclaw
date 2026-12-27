import { performance } from "node:perf_hooks";
import { StatementSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  observeHostDataSql,
  observeSqliteReadSql,
} from "../../test/helpers/sqlite-statement-execution-counter.js";
import { notifyPreparedModelRuntimePublication } from "../agents/prepared-model-runtime.publication-events.js";
import { publishSubagentRunChanges } from "../agents/subagents/registry/subagent-registry-publication.js";
import { SqliteBoardStore } from "../boards/sqlite-board-store.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import * as sessions from "../config/sessions/session-accessor.js";
import { recordSessionParticipant } from "../config/sessions/session-accessor.sqlite-participants.native.js";
import { updateSessionGroupCategoriesInWorker } from "../config/sessions/session-group-categories.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../config/sessions/session-sharing-store.native.js";
import * as history from "../config/sessions/session-transcript-worker-runtime.js";
import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as agentDb from "../state/openclaw-agent-db.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  requestContext,
  sessionReadHandlers,
} from "./server-methods/sessions-read-cache.test-support.js";
import { gatewayConnect, gatewayProfile } from "./server/client-fixtures.test-support.js";
import { readSessionGroupMembership } from "./session-group-membership.read.js";
import { putSessionGroups } from "./session-groups.js";
import {
  retainSessionListForegroundWork,
  yieldSessionListBackgroundWork,
} from "./session-projection-work.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import * as rowLookup from "./session-row-projection-materialize.js";
import { listRows, writeRow } from "./session-row-projection-read-fixtures.test-support.js";
import { ready } from "./session-row-projection-record.js";
import * as rowRefresh from "./session-row-projection-refresh.js";
import { createSessionRowProjection, type SessionRowProjection } from "./session-row-projection.js";
import {
  createTestProjection,
  holdForeground,
  waitForRead,
} from "./session-row-projection.read-fixture.test-support.js";
import {
  requestSessionRow,
  withSessionRowProjectionState,
} from "./session-row-projection.test-support.js";
import * as storeKeys from "./session-store-key.js";
import type { listProjectedSessions } from "./session-utils-list.js";
import * as rowInputs from "./session-utils-row.js";
import type { SessionsListResult } from "./session-utils.types.js";

const cfg = { agents: { entries: { main: {} } } };
function withListState(run: () => Promise<void>, config: OpenClawConfig = cfg) {
  return withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(config);
    await run();
  });
}
const keysOf = (result: SessionsListResult) => result.sessions.map(({ key }) => key);

const waitForPage = (
  page: ReturnType<typeof listProjectedSessions>,
  prepared: { promise: Promise<void> },
  signal: AbortSignal,
) =>
  waitForRead(
    prepared.promise,
    page,
    signal,
    "Archive page settled before its preparation barrier",
  );

describe("list preparation", () => {
  afterEach(() => vi.restoreAllMocks());

  it("retries failed catalog renewal without blocking lists on its replacement", async () => {
    await withListState(async () => {
      const key = "agent:main:dashboard:catalog-retry";
      const catalog = [
        {
          id: "fixture",
          name: "Fixture",
          provider: "unit-test",
          contextWindow: 8192,
          contextTokens: 8192,
        },
      ];
      writeRow(key, {
        sessionId: "catalog-retry",
        providerOverride: "unit-test",
        modelOverride: "fixture",
      });
      const readCatalog = vi.fn(async () => catalog);
      using _ = holdForeground();
      using projection = await createTestProjection({
        cfg,
        modelCatalog: catalog,
        getModelCatalog: readCatalog,
      });
      const failure = createDeferredCore<typeof catalog>();
      const replacement = createDeferredCore<typeof catalog>();
      try {
        await projection.ensureMaterialized();
        readCatalog.mockClear();
        readCatalog.mockReturnValueOnce(failure.promise).mockReturnValueOnce(replacement.promise);
        notifyPreparedModelRuntimePublication({ phase: "catalog-published" });
        expect(readCatalog).toHaveBeenCalledOnce();
        failure.reject(new Error("Synthetic catalog renewal failure"));
        await failure.promise.catch(() => {});
        const previous = await listRows(projection, { limit: 1 });
        expect(previous.sessions).toMatchObject([{ key, contextTokens: 8192 }]);
        expect(readCatalog).toHaveBeenCalledTimes(2);
        replacement.resolve([{ ...catalog[0]!, contextWindow: 16384, contextTokens: 16384 }]);
        await replacement.promise;
        const current = await listRows(projection, { limit: 1 });
        expect(current.sessions).toMatchObject([{ key, contextTokens: 16384 }]);
      } finally {
        failure.resolve(catalog);
        replacement.resolve(catalog);
      }
    });
  });

  it("identifies grouped children outside the selected agent's sidebar page", async () => {
    const config = { agents: { entries: { main: {}, other: {} } } };
    await withListState(async () => {
      const parent = "agent:main:parent";
      const child = "agent:other:dashboard:child";
      writeRow(parent);
      writeRow(child, { parentSessionKey: parent, category: "Research" }, "other");
      using projection = await createTestProjection({ cfg: config, modelCatalog: [] });
      await projection.ensureMaterialized();
      const list = () =>
        listRows(projection, { agentId: "main", rowMode: "sidebar", source: "sidebar" });
      expect((await list()).sessions).toMatchObject([
        { key: parent, childSessions: [child], categorizedChildSessions: [child] },
      ]);
      writeRow(child, { parentSessionKey: parent }, "other");
      const [updated] = (await list()).sessions;
      expect(updated?.childSessions).toEqual([child]);
      expect(updated?.categorizedChildSessions).toBeUndefined();
    }, config);
  });

  it("retains prepared child metadata across publication and cached archive views", async () => {
    await withListState(async () => {
      const parent = "agent:main:dashboard:archive-parent";
      const children = [1, 2].map((id) => `${parent}-child-${id}`);
      writeRow(parent, { sessionId: "archive-parent", updatedAt: 3 });
      const writeChild = (index: number, archivedAt?: number) =>
        writeRow(children[index]!, {
          sessionId: `archive-child-${index}`,
          parentSessionKey: parent,
          archivedAt,
        });
      writeChild(0);
      writeChild(1, 1);
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      const listParent = async () => {
        const result = await listRows(projection, { limit: 1 }, { acceptsSerializedJson: true });
        expect(result.sessions[0]?.key).toBe(parent);
        return result.sessions[0]?.childSessions ?? [];
      };

      await projection.ensureMaterialized();
      sessionChanges.emit({ all: true, scope: "catalog" });
      expect(await listParent()).toEqual([children[0]]);
      const reads = vi.spyOn(history, "withSessionHistoryWorkerDatabases");
      const sql = observeSqliteReadSql(StatementSync.prototype);
      try {
        publishSubagentRunChanges();
        expect(await listParent()).toEqual([children[0]]);
        expect(keysOf(await listRows(projection, { limit: 1, offset: 1 }))).toEqual([children[0]]);
        expect(reads).not.toHaveBeenCalled();
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
      }
      const archived = await listRows(
        projection,
        { archived: true },
        { acceptsSerializedJson: true },
      );
      expect(keysOf(archived)).toEqual([children[1]]);
      const all = await listRows(
        projection,
        { archived: "all", limit: 1 },
        { acceptsSerializedJson: true },
      );
      expect(all.sessions[0]?.childSessions).toEqual(children);
      const visible = await listParent();
      expect(visible).toEqual([children[0]]);
      expect(await listParent()).toBe(visible);
      writeChild(0, 2);
      expect(await listParent()).toEqual([]);
      writeChild(0);
      writeChild(1);
      expect(await listParent()).toEqual(children);
    });
  });

  it("returns a complete compact archive page larger than the exact-read queue", async () => {
    await withListState(async () => {
      const sessionKeys = Array.from(
        { length: 8_193 },
        (_, index) => `agent:main:archive-${index}`,
      );
      await sessions.applySessionEntryLifecycleMutation({
        agentId: "main",
        storePath: agentDb.openOpenClawAgentDatabase({ agentId: "main" }).path,
        upserts: sessionKeys.map((sessionKey, index) => ({
          sessionKey,
          entry: { sessionId: `archive-${index}`, updatedAt: index + 1, archivedAt: 1 },
        })),
        skipMaintenance: true,
      });
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      const context = bindSessionRowProjection(requestContext(cfg), () => projection);
      const respond = vi.fn();
      await requestSessionRow(
        sessionReadHandlers["sessions.list"]!,
        context,
        "sessions.list",
        { limit: 10_000, offset: 0, archived: true, rowMode: "compact" },
        respond,
      );

      expect(respond).toHaveBeenCalledOnce();
      const [ok, result, error] = respond.mock.calls[0]!;
      expect(error).toBeUndefined();
      expect(ok).toBe(true);
      expect(result).toMatchObject({
        count: sessionKeys.length,
        nextOffset: null,
        sessions: sessionKeys.toReversed().map((key) => ({ key })),
      });
    });
  });

  it("releases scrolled live rows and reuses the current sidebar page", async () => {
    await withListState(async () => {
      const pageSize = 256;
      const count = MAX_SESSION_ROW_FACTS_KEYS + pageSize;
      const keys = Array.from(
        { length: count },
        (_, index) => `agent:main:dashboard:live-${index}`,
      );
      await sessions.applySessionEntryLifecycleMutation({
        agentId: "main",
        storePath: agentDb.openOpenClawAgentDatabase({ agentId: "main" }).path,
        upserts: keys.map((sessionKey, index) => ({
          sessionKey,
          entry: { sessionId: `live-${index}`, updatedAt: count - index },
        })),
        skipMaintenance: true,
      });
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      await projection.ensureMaterialized();
      const page = (offset: number) =>
        listRows(projection, { limit: pageSize, offset, rowMode: "sidebar" });
      const scrolled = { agentId: "main", key: keys[0]! };
      const first = await page(0);
      expect(keysOf(first)).toEqual(keys.slice(0, pageSize));
      const returned = await withReadySessionRows(
        projection,
        () => [scrolled],
        (read) => read.describe(scrolled),
      );
      for (let offset = pageSize; offset < count; offset += pageSize) {
        expect(keysOf(await page(offset))).toEqual(keys.slice(offset, offset + pageSize));
      }
      const captured = projection.capture(scrolled);
      expect(captured?.entry?.sessionId).toBe("live-0");
      expect(captured?.materialized).toBeUndefined();
      expect(returned?.materialized?.row.sessionId).toBe("live-0");
      const work = projection.materializedCount;
      expect(keysOf(await page(pageSize))).toEqual(keys.slice(pageSize, -pageSize));
      expect(keysOf(await page(count - pageSize))).toEqual(keys.slice(-pageSize));
      expect(projection.materializedCount).toBe(work);
      expect(
        await withReadySessionRows(
          projection,
          () => [scrolled],
          (read) => read.describe(scrolled)?.materialized.row.sessionId,
        ),
      ).toBe("live-0");
      const [earlier, later] = await Promise.all([
        listRows(projection, { limit: MAX_SESSION_ROW_FACTS_KEYS, rowMode: "sidebar" }),
        page(count - pageSize),
      ]);
      expect(keysOf(earlier)).toEqual(keys.slice(0, MAX_SESSION_ROW_FACTS_KEYS));
      expect(keysOf(later)).toEqual(keys.slice(-pageSize));
    });
  });

  it("bounds archived residency across pages and evicts the least recently read rows", ({
    signal,
    onTestFinished,
  }) => {
    const run = withSessionRowProjectionState(async (create, _, cleanup) => {
      for (let index = 0; index < 128; index++) {
        writeRow(`agent:main:archive-${index}`, {
          sessionId: `archive-${index}`,
          updatedAt: index + 1,
          archivedAt: 1,
        });
      }
      cleanup.defer(yieldSessionListBackgroundWork);
      cleanup.defer(retainSessionListForegroundWork());
      let afterExactPreparation: (() => Promise<void> | undefined) | undefined;
      const createRefresh = rowRefresh.createSessionRowRefresh;
      vi.spyOn(rowRefresh, "createSessionRowRefresh").mockImplementation((owner) => {
        const refresh = createRefresh(owner);
        return {
          ...refresh,
          prepareExactRows(...args) {
            const pending = refresh.prepareExactRows(...args);
            return pending
              ? pending.then(() => afterExactPreparation?.())
              : afterExactPreparation?.();
          },
        };
      });
      const projection = await create({ cfg, modelCatalog: [] });
      const first = await listRows(projection, { archived: true, limit: 80 });
      expect(first).toMatchObject({ count: 80, totalCount: 128, nextOffset: 80 });
      const second = await listRows(projection, { archived: true, limit: 80, offset: 80 });
      expect(second).toMatchObject({ count: 48, totalCount: 128, nextOffset: null });
      expect(new Set([...first.sessions, ...second.sessions].map((row) => row.key)).size).toBe(128);
      const query = { agentId: "main", key: "agent:main:archive-127" };
      expect(projection.capture(query)?.materialized).toBeUndefined();
      const snapshot = await withReadySessionRows(
        projection,
        () => [query],
        () => projection.snapshot(query),
      );
      expect(snapshot.row?.sessionId).toBe("archive-127");
      const pagePrepared = createDeferredCore();
      const releasePage = createDeferredCore();
      let wholePagePaused = false;
      afterExactPreparation = () => {
        if (!wholePagePaused && projection.selectEntries().filter(ready).length === 128) {
          wholePagePaused = true;
          pagePrepared.resolve();
          return releasePage.promise;
        }
        return undefined;
      };
      const pendingPage = listRows(projection, {
        archived: true,
        limit: 128,
        includeLastMessage: true,
      });
      let overlappingPage: ReturnType<typeof listProjectedSessions> | undefined;
      const secondPrepared = createDeferredCore();
      const releaseSecond = createDeferredCore();
      try {
        await waitForPage(pendingPage, pagePrepared, signal);
        const setHas = vi.spyOn(Set.prototype, "has");
        const mapHas = vi.spyOn(Map.prototype, "has");
        let membershipChecks: number;
        try {
          projection.setArchivePageSize(100);
          membershipChecks = setHas.mock.calls.length + mapHas.mock.calls.length;
        } finally {
          setHas.mockRestore();
          mapHas.mockRestore();
        }
        expect(membershipChecks).toBeLessThanOrEqual(2);
        await listRows(projection, { archived: true, limit: 1 });
        expect(projection.selectEntries().filter(ready)).toHaveLength(128);
        let secondPaused = false;
        afterExactPreparation = () => {
          if (!secondPaused) {
            secondPaused = true;
            secondPrepared.resolve();
            return releaseSecond.promise;
          }
          return undefined;
        };
        overlappingPage = listRows(projection, { archived: true, limit: 110, offset: 18 });
        await waitForPage(overlappingPage, secondPrepared, signal);
        writeRow(query.key, { sessionId: "replacement", updatedAt: 128, archivedAt: 1 });
        releasePage.resolve();
        const { sessions: completedPage } = await pendingPage;
        expect([completedPage.length, completedPage[0]?.sessionId]).toEqual([128, "replacement"]);
        expect(projection.selectEntries().filter(ready)).toHaveLength(110);
      } finally {
        releasePage.resolve();
        releaseSecond.resolve();
        await Promise.allSettled([pendingPage, overlappingPage]);
        afterExactPreparation = undefined;
      }
      expect((await overlappingPage)?.sessions).toHaveLength(110);
      expect(projection.selectEntries().filter(ready)).toHaveLength(100);
      const wholePage = await pendingPage;

      sessionChanges.emit({ all: true, scope: "catalog" });
      await projection.ensureMaterialized();
      const barriers = [0, 1].map((index) => ({
        keys: wholePage.sessions.slice(index * 64, (index + 1) * 64).map((row) => row.key),
        paused: false,
        prepared: createDeferredCore(),
        resume: createDeferredCore(),
      }));
      afterExactPreparation = () => {
        const readyKeys = new Set(
          projection
            .selectEntries()
            .filter(ready)
            .map((row) => row.key),
        );
        for (const barrier of barriers) {
          if (!barrier.paused && barrier.keys.every((key) => readyKeys.has(key))) {
            barrier.paused = true;
            barrier.prepared.resolve();
            return barrier.resume.promise;
          }
        }
        return undefined;
      };
      const pages: Array<ReturnType<typeof listProjectedSessions>> = [];
      const cancelledRead = new AsyncWorkScope();
      try {
        for (const [index, barrier] of barriers.entries()) {
          const read = () =>
            listRows(projection, { archived: true, limit: 64, offset: index * 64 });
          const page = index === 0 ? cancelledRead.track(read) : read();
          pages.push(page);
          await waitForPage(page, barrier.prepared, signal);
        }
        for (const key of barriers[0]!.keys.toReversed()) {
          projection.describe({ agentId: "main", key });
        }
        const aborted = expect(pages[0]).rejects.toMatchObject({ name: "AbortError" });
        cancelledRead.beginClose();
        barriers[0]!.resume.resolve();
        await aborted;
        const remainingKeys = new Set(
          projection
            .selectEntries()
            .filter(ready)
            .map((row) => row.key),
        );
        expect(remainingKeys).toEqual(
          new Set([...barriers[0]!.keys.slice(0, 36), ...barriers[1]!.keys]),
        );
      } catch (error) {
        projection.dispose();
        throw error;
      } finally {
        for (const barrier of barriers) {
          barrier.resume.resolve();
        }
        await Promise.allSettled(pages);
        afterExactPreparation = undefined;
      }
      expect((await pages[1])?.sessions.map((row) => row.key)).toEqual(barriers[1]!.keys);
      expect(projection.selectEntries().filter(ready)).toHaveLength(100);
    });
    onTestFinished(() => run);
    return run;
  });

  it("prepares the roster once and yields while enriching only overlapping selected pages", async () => {
    await withListState(async () => {
      const keys = Array.from({ length: 80 }, (_, index) => `agent:main:dashboard:page-${index}`);
      for (const [index, key] of keys.entries()) {
        writeRow(key, { sessionId: `page-${index}`, updatedAt: index + 1 });
      }
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });

      await projection.ensureMaterialized();
      expect(projection.materializedCount).toBe(0);
      const context = bindSessionRowProjection(requestContext(cfg), () => projection);
      const reads = vi.spyOn(history, "withSessionHistoryWorkerDatabases");
      const sql = observeSqliteReadSql(StatementSync.prototype);
      const rendered: string[] = [];
      const materialized: number[] = [];
      let elapsed = 0;
      let checkpoint: Promise<number> | undefined;
      vi.spyOn(performance, "now").mockImplementation(() => elapsed);
      const readInputs = rowInputs.readSessionRowInputs;
      vi.spyOn(rowInputs, "readSessionRowInputs").mockImplementation((params) => {
        const result = readInputs(params);
        rendered.push(params.key);
        elapsed += 20;
        checkpoint ??= nextTurn().then(() => rendered.length);
        return result;
      });
      const listPage = async (offset: number, index: number) => {
        let result: SessionsListResult | undefined;
        await requestSessionRow(
          sessionReadHandlers["sessions.list"]!,
          context,
          "sessions.list",
          { limit: 5, offset },
          (ok, value) => {
            expect(ok).toBe(true);
            materialized.push(projection.materializedCount);
            result = value as SessionsListResult;
          },
          null,
          `page-${index}`,
        );
        return result!;
      };
      try {
        sessionChanges.emit({ all: true, scope: "catalog" });
        const pages = await Promise.all([0, 5, 0, 5].map(listPage));
        const expectedPages = [0, 5, 0, 5].map((offset) =>
          Array.from({ length: 5 }, (_entry, index) => `page-${79 - offset - index}`),
        );
        expect(pages.map((page) => page.sessions)).toMatchObject(
          expectedPages.map((page) =>
            page.map((sessionId) => ({ sessionId, key: `agent:main:dashboard:${sessionId}` })),
          ),
        );
        expect(await checkpoint).toBeLessThan(5);
        expect(rendered.toSorted()).toEqual(keys.slice(-10).toSorted());
        expect([Math.max(...materialized), reads.mock.calls, sql.queries]).toEqual([10, [], []]);
        await projection.ensureMaterialized();
        expect(projection.materializedCount).toBe(10);

        rendered.length = 0;
        publishSubagentRunChanges();
        const canonicalize = vi.spyOn(storeKeys, "resolveStoredSessionKeyForAgentStore");
        const lookups = vi.spyOn(rowLookup, "lookupSessionRow");
        for (const [index, offset] of [0, 5, 0, 5].entries()) {
          expect((await listPage(offset, index)).sessions).toEqual(pages[index]!.sessions);
        }
        expect(lookups.mock.calls.length).toBeLessThanOrEqual(4 * 5 * 2);
        expect([rendered, projection.materializedCount, sql.queries]).toEqual([[], 10, []]);
        expect([reads.mock.calls, canonicalize.mock.calls]).toEqual([[], []]);
      } finally {
        sql.restore();
      }
    });
  });

  it("excludes a matching row that becomes private during page preparation", async () => {
    await withListState(async () => {
      const key = "agent:main:dashboard:retired-result";
      const replacement = "agent:main:dashboard:visible-result";
      const entry = {
        sessionId: "retired-result",
        label: "Search fixture",
        updatedAt: 2,
        visibility: "shared" as const,
      };
      writeRow(key, entry);
      writeRow(replacement, { ...entry, sessionId: "visible-result", updatedAt: 1 });
      let revoke = false;
      const createRefresh = rowRefresh.createSessionRowRefresh;
      using refreshOwner = vi.spyOn(rowRefresh, "createSessionRowRefresh");
      refreshOwner.mockImplementation((owner) => {
        const refresh = createRefresh(owner);
        return {
          ...refresh,
          prepareExactRows(...args) {
            const pending = refresh.prepareExactRows(...args);
            if (!revoke || !args[0].some((query) => query.key === key)) {
              return pending;
            }
            revoke = false;
            return Promise.resolve(pending).then(async () => {
              await nextTurn();
              writeRow(key, { ...entry, visibility: "draft" });
            });
          },
        };
      });
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      const client = {
        connect: gatewayConnect(["operator.read"]),
        authenticatedUserProfile: gatewayProfile("search-viewer"),
      };
      const read = () => listRows(projection, { search: "search fixture", limit: 1 }, { client });
      expect(await read()).toMatchObject({ totalCount: 2, sessions: [{ key }] });
      revoke = true;
      expect(await read()).toMatchObject({
        totalCount: 1,
        sessions: [{ key: replacement }],
      });
    });
  });

  it("selects fresh metadata and board facts without materializing the unselected roster", async () => {
    await withListState(async () => {
      const writeSelection = (published: boolean) => {
        for (let index = 0; index < 70; index++) {
          writeRow(`agent:main:dashboard:selection-${index}`, {
            sessionId: `selection-${index}`,
            updatedAt: published ? 100 - index : index + 1,
            label: published ? "After publication" : "Before publication",
            providerOverride: "unit-test",
            modelOverride: published ? "current-model" : "old-model",
            modelOverrideSource: "user",
          });
        }
      };
      writeSelection(false);
      const key = "agent:main:dashboard:selection-0";
      const board = new SqliteBoardStore({
        resolveSession: ({ sessionKey }) => ({ agentId: "main", sessionKey }),
      });
      await board.putWidget({
        sessionKey: key,
        name: "status",
        content: { kind: "html", html: "<p>Ready</p>" },
      });
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });

      await projection.ensureMaterialized();
      const before = projection.materializedCount;
      writeSelection(true);
      let count = 0;
      const selected = await listRows(
        projection,
        { limit: 1, search: "current-model", hasBoard: true },
        {
          onResult: () => (count = projection.materializedCount - before),
        },
      );
      expect(selected.sessions).toMatchObject([
        { key, sessionId: "selection-0", label: "After publication" },
      ]);
      expect(count).toBe(1);
      expect(selected.totalCount).toBe(1);
      const old = await listRows(projection, { limit: 1, search: "old-model" });
      expect(old).toMatchObject({ totalCount: 0, sessions: [] });
      const withoutBoard = await listRows(projection, { limit: 1, hasBoard: false });
      expect(withoutBoard.sessions.map((row) => row.sessionId)).toEqual(["selection-1"]);
    });
  });
});

function observeQueries(prototype: StatementSync) {
  const { queries, restore } = observeSqliteReadSql(prototype);
  return {
    expectNoMembershipSql: () =>
      expect(queries.filter((sql) => /\bsession_(members|participants)\b/i.test(sql))).toEqual([]),
    [Symbol.dispose]: restore,
  };
}

const participant = (id: string) => ({ identity: { type: "agent" as const, id } });
it("publishes group and participant facts without host membership SQL during cold admission, row refresh or 50 viewer reads", async () => {
  await withListState(async () => {
    const scope = { agentId: "main", sessionKey: "agent:main:projected-members" };
    await sessions.upsertSessionEntryCore(scope, {
      sessionId: "projected-members",
      updatedAt: Date.now(),
      category: " Work ",
    });
    addSessionMember(scope, { identityId: "viewer", addedBy: "owner", addedAt: 1 });
    recordSessionParticipant(scope, { identity: { type: "agent", id: "research" }, promptedAt: 2 });
    recordSessionParticipant(scope, { identity: { type: "agent", id: "main" }, promptedAt: 1 });
    const database = agentDb.openOpenClawAgentDatabase(scope);
    const prototype: StatementSync = Object.getPrototypeOf(database.db.prepare("SELECT 1"));
    const profiles = await prepareUserProfileCatalog();
    const admissionReads = observeHostDataSql();
    let projection: SessionRowProjection | undefined;
    const query = { agentId: scope.agentId, key: scope.sessionKey };
    try {
      projection = await createSessionRowProjection({ cfg: {}, modelCatalog: [] });
      await projection.ensureMaterialized();
      admissionReads.restore();
      expect(admissionReads.queries).toEqual([]);
      const described = projection.describe(query);
      expect(described?.entry).toMatchObject({
        participants: [participant("main"), participant("research")],
        participantCount: 2,
      });
      const goldenGroups = JSON.stringify([...readSessionGroupMembership({}, process.env).groups]);
      const participantsJson = () => JSON.stringify(projection!.snapshot(query).row?.participants);
      const goldenParticipants = participantsJson();
      expect(described?.membership.has("viewer")).toBe(true);
      {
        using reads = observeQueries(prototype);
        for (let viewer = 0; viewer < 50; viewer++) {
          expect(JSON.stringify([...projection.sessionGroupTargets()])).toBe(goldenGroups);
          expect(participantsJson()).toBe(goldenParticipants);
          expect(projection.hasMembership(database.path, scope.sessionKey, "viewer")).toBe(true);
        }
        reads.expectNoMembershipSql();
      }
      removeSessionMember(scope, "viewer");
      expect(projection.hasMembership(database.path, scope.sessionKey, "viewer")).toBe(false);
      {
        using refreshReads = observeQueries(prototype);
        await projection.ensureMaterialized();
        await projection.prepareMembership();
        expect(projection.describe(query)?.membership.has("viewer")).toBe(false);
        expect(participantsJson()).toBe(goldenParticipants);
        refreshReads.expectNoMembershipSql();
      }
    } finally {
      admissionReads.restore();
      projection?.dispose();
      profiles.release();
    }
  }, {});
});

it.each(["transaction", "worker"] as const)(
  "installs complete %s facts before pre-registered observers",
  async (mode) => {
    await withListState(async () => {
      const membershipConfig = {};
      const transaction = mode === "transaction";
      const keys = transaction
        ? ["agent:main:transaction-members"]
        : ["agent:main:category-a", "agent:main:category-b"];
      const scope = { agentId: "main", sessionKey: keys[0]! };
      if (!transaction) {
        await putSessionGroups({ cfg: membershipConfig, names: ["work", "done"] });
      }
      for (const sessionKey of keys) {
        await sessions.upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId: transaction ? "old" : sessionKey,
            updatedAt: 1,
            category: transaction ? "old" : "work",
          },
        );
      }
      if (transaction) {
        addSessionMember(scope, { identityId: "old-viewer", addedBy: "owner" });
        recordSessionParticipant(scope, { ...participant("research"), promptedAt: 1 });
      }
      const { path } = agentDb.openOpenClawAgentDatabase(scope);
      const replace = (sessionId: string, updatedAt: number) =>
        sessions.replaceSessionEntrySync(scope, { sessionId, updatedAt, category: sessionId });
      let projection: SessionRowProjection | undefined;
      let observing = false;
      const observed: unknown[] = [];
      const stop = sessionChanges.subscribe(() => {
        if (observing && projection) {
          observed.push(
            transaction
              ? {
                  old: projection.hasMembership(path, scope.sessionKey, "old-viewer"),
                  current: projection.hasMembership(path, scope.sessionKey, "current-viewer"),
                  transient: projection.hasMembership(path, scope.sessionKey, "transient"),
                  groups: [...projection.sessionGroupTargets().keys()],
                }
              : [...projection.sessionGroupTargets()],
          );
        }
      });
      try {
        projection = await createSessionRowProjection({ cfg: membershipConfig, modelCatalog: [] });
        await projection.ensureMaterialized();
        observing = true;
        if (transaction) {
          agentDb.runOpenClawAgentWriteTransaction(() => {
            replace("intermediate", 2);
            replace("current", 3);
            addSessionMember(scope, { identityId: "transient", addedBy: "owner" });
            removeSessionMember(scope, "transient");
            addSessionMember(scope, { identityId: "current-viewer", addedBy: "owner" });
            recordSessionParticipant(scope, { ...participant("reviewer"), promptedAt: 2 });
            expect(() =>
              agentDb.runOpenClawAgentWriteTransaction(() => {
                replace("rolled-back", 4);
                addSessionMember(scope, { identityId: "rolled-back", addedBy: "owner" });
                throw new Error("rollback savepoint");
              }, scope),
            ).toThrow("rollback savepoint");
            expect(observed).toEqual([]);
          }, scope);
          expect(observed.length).toBeGreaterThan(0);
        } else {
          expect(
            await updateSessionGroupCategoriesInWorker({
              scope: { agentId: "main", sessionKey: "", storePath: path },
              from: "work",
              to: "done",
            }),
          ).toBe(2);
          expect(observed).toHaveLength(2);
        }
        const expected = transaction
          ? { old: false, current: true, transient: false, groups: ["current"] }
          : [["done", keys.map((sessionKey) => ({ agentId: "main", sessionKey }))]];
        for (const value of observed) {
          expect(value).toEqual(expected);
        }
        expect(projection.needsMembershipPreparation()).toBe(false);
        if (transaction) {
          const query = { agentId: scope.agentId, key: scope.sessionKey };
          const entry = await withReadySessionRows(
            projection,
            () => [query],
            (read) => read.describe(query)?.entry,
          );
          expect(entry).toMatchObject({
            sessionId: "current",
            category: "current",
            participants: [participant("research"), participant("reviewer")],
            participantCount: 2,
          });
        }
      } finally {
        stop();
        projection?.dispose();
      }
    }, {});
  },
);
