import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureLifetime } from "../../../test/helpers/fixture-lifetime.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { resolveCliDatabaseProcessRole } from "../../cli/database-process-role.js";
import * as processRole from "../../infra/database-engine/admission-scope.js";
import { initializeGatewayResourceProfile } from "../../infra/gateway-resource-profile.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import * as workerCpu from "../../infra/worker-cpu.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { retainCachedOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly-scope.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { captureSessionStoreReadCandidate } from "./session-store-read-candidates.js";
import { markSessionTranscriptIndexDirtyInTransaction } from "./session-transcript-index.js";
import { createSessionTranscriptHistoryPool } from "./session-transcript-read-pools.js";
import { seedScanBacklog } from "./session-transcript-reconcile.fixtures.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { searchSessionTranscripts } from "./session-transcript-search.js";
import type { SessionTranscriptSearchFilter } from "./session-transcript-search.types.js";
import {
  clearDatabaseWorkerIdleRetirement,
  historyLane,
  sessionStoreLane,
  registerSessionTranscriptReaderLane,
  withSessionHistoryWorkerReadCandidates,
} from "./session-transcript-worker-resources.js";
import { retainSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import {
  closeIdleHistoryDatabaseScopes,
  withHistoryDatabase,
} from "./session-transcript-worker-scopes.js";
import { timedMessageEvent } from "./transcript-message.test-support.js";

function transcriptMessage(id: string, content: string, timestamp = 1) {
  return timedMessageEvent(id, null, timestamp, { role: "assistant", content });
}

async function searchFixture(
  state: OpenClawTestState,
  name: string,
  messageId: string,
  content: string,
  storePath = state.statePath(`${name}.sqlite`),
) {
  const database = { agentId: "main", path: storePath, env: state.env };
  const scope = { agentId: "main", storePath, env: state.env };
  const sessionKey = `agent:main:${name}`;
  await replaceTranscriptEvents({ ...scope, sessionKey, sessionId: name }, [
    { type: "session", id: name, version: 3 },
    transcriptMessage(messageId, content),
  ]);
  await waitForSessionTranscriptIndexReconcile(database);
  return {
    database,
    scope,
    sessionKey,
    storePath,
    request: { ...scope, query: "needle", sessionKeys: [sessionKey] },
  };
}

it("keeps search independent of blocked foreground readers", async (context) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { storePath, database, request } = await searchFixture(
      state,
      "cold-search",
      "cold-needle",
      "Cold search needle",
    );
    await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
    const release = createDeferred();
    const readers = [historyLane, sessionStoreLane].map((lane) => {
      const reader = retainSessionHistoryWorkerDatabase(database, lane);
      const entered = createDeferred();
      const work = reader.owner.searchTranscripts(
        { ...request, filterCandidates: true },
        async (keys) => {
          entered.resolve();
          await release.promise;
          return keys.map(() => true);
        },
      );
      void work.catch(() => {});
      return { reader, entered: entered.promise, work };
    });
    let search: ReturnType<typeof searchSessionTranscripts> | undefined;
    try {
      await withinTest(Promise.all(readers.map(({ entered }) => entered)), context.signal);
      search = searchSessionTranscripts(request, database);
      const expected = { hits: [{ messageId: "cold-needle" }] };
      expect(await withinTest(search, context.signal)).toMatchObject({
        ...expected,
        indexing: false,
      });
      release.resolve();
      for (const { work } of readers) {
        expect(await withinTest(work, context.signal)).toMatchObject(expected);
      }
    } finally {
      release.resolve();
      await Promise.allSettled([...readers.map(({ work }) => work), ...(search ? [search] : [])]);
      readers.forEach(({ reader }) => reader.release());
      await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
    }
  });
});

it("keeps a warmed search reader through discovery and retires it through its captured alias", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const directory = fs.realpathSync(state.stateDir);
    const storePath = path.join(directory, "discovery.main.sqlite");
    const aliasDirectory = path.join(directory, "discovery-alias");
    fs.symlinkSync(directory, aliasDirectory, "junction");
    const aliasPath = path.join(aliasDirectory, path.basename(storePath));
    const { database, request } = await searchFixture(
      state,
      "discovery-custody",
      "selected-message",
      "Retained discovery needle",
      storePath,
    );
    const reader = retainSessionHistoryWorkerDatabase(database);
    const search = () =>
      reader.owner.searchTranscripts({ ...request, filterCandidates: true }, async (keys) =>
        keys.map(() => true),
      );
    try {
      const initial = await search();
      expect(initial.hits).toMatchObject([{ messageId: "selected-message" }]);
      const hostSql = observeHostDataSql();
      try {
        await withSessionHistoryWorkerReadCandidates(
          [
            captureSessionStoreReadCandidate(
              path.join(aliasDirectory, "discovery.sqlite"),
              "sibling-family",
            ),
          ],
          (owner) =>
            owner.readStoreTarget({
              agentId: "main",
              storePath: aliasPath,
              env: state.env,
              registeredDatabases: [],
            }),
        );
        expect(await search()).toEqual(initial);
        expect(hostSql.queries).toEqual([]);
      } finally {
        hostSql.restore();
      }
      await closeOpenClawAgentDatabaseByPathAsync(aliasPath, "main");
      await expect(search()).rejects.toThrow("revoked");
    } finally {
      reader.release();
    }
  });
});

it("keeps scoped search bytes while disk SQL executes outside the caller thread", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.stateDir, "search.sqlite");
    const scope = { agentId: "main", env: state.env, storePath };
    for (const sessionKey of ["agent:main:selected", "agent:main:excluded"]) {
      await replaceTranscriptEvents({ ...scope, sessionKey, sessionId: sessionKey }, [
        { type: "session", id: sessionKey, version: 3 },
        ...Array.from({ length: 2 }, (_, index) => ({
          type: "message" as const,
          id: `message-${index}`,
          parentId: index === 0 ? null : "message-0",
          timestamp: index + 1,
          message: { role: "assistant", content: `Needle visible text ${index}` },
        })),
      ]);
    }
    await waitForSessionTranscriptIndexReconcile({
      agentId: "main",
      env: state.env,
      path: storePath,
    });
    const request = { ...scope, query: "needle", sessionKeys: ["agent:main:selected"], limit: 1 };
    const database = { agentId: "main", path: storePath };
    const golden = {
      hits: [
        expect.objectContaining({
          sessionKey: "agent:main:selected",
          messageId: "message-1",
          snippet: "Needle visible text 1",
        }),
      ],
      truncated: true,
    };
    const hostSql = observeHostDataSql();
    try {
      expect(await searchSessionTranscripts(request, database)).toEqual({
        ...golden,
        indexing: false,
      });
      expect(hostSql.queries).toEqual([]);
    } finally {
      hostSql.restore();
    }
    const now = performance.now.bind(performance);
    let hostWait = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + hostWait);
    try {
      await expect(
        searchSessionTranscripts(request, database, async (keys) => {
          hostWait = 120_000;
          return keys.map(() => true);
        }),
      ).rejects.toMatchObject({
        code: "timeout",
        message: expect.stringMatching(/narrow the session selection/),
        cause: expect.objectContaining({ code: "timeout" }),
      });
    } finally {
      clock.mockRestore();
    }
  });
});

it("catches up the chats a search selects and reports only one it cannot rebuild", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = state.statePath("catch-up.sqlite");
    const readable = await searchFixture(state, "readable", "found", "First needle", storePath);
    const broken = await searchFixture(state, "broken", "lost", "Second needle", storePath);
    const { database } = readable;
    const markStale = (sessionId: string) =>
      runOpenClawAgentWriteTransaction(
        ({ db }) => markSessionTranscriptIndexDirtyInTransaction(db, sessionId),
        database,
      );
    const search = (sessionKeys: string[], filter?: SessionTranscriptSearchFilter) =>
      searchSessionTranscripts({ ...readable.request, sessionKeys }, database, filter);
    const both = [readable.sessionKey, broken.sessionKey];
    const onlyReadable: SessionTranscriptSearchFilter = async (keys) =>
      keys.map((key) => key === readable.sessionKey);

    markStale("readable");
    markStale("broken");
    const caughtUp = await search(both);
    expect(caughtUp.indexing).toBe(false);
    expect(caughtUp.hits.map((hit) => hit.messageId).toSorted()).toEqual(["found", "lost"]);

    runOpenClawAgentWriteTransaction(({ db }) => {
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<DB>(db)
          .updateTable("transcript_events")
          .set({ event_json: "{" })
          .where("session_id", "=", "broken")
          .where("seq", "=", 1),
      );
      markSessionTranscriptIndexDirtyInTransaction(db, "broken");
    }, database);
    const expected = { hits: [{ messageId: "found" }], truncated: false };
    expect(await search(both)).toMatchObject({ ...expected, indexing: true });
    expect(await search([readable.sessionKey])).toMatchObject({ ...expected, indexing: false });
    expect(await search(both, onlyReadable)).toMatchObject({ ...expected, indexing: false });
  });
});

it("answers through a held writer and marks only a stale chat incomplete", async (test) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { database, request, sessionKey, storePath } = await searchFixture(
      state,
      "steady",
      "needle",
      "Committed needle",
    );
    const stale = await searchFixture(state, "stale", "late", "Late needle", storePath);
    const committed = await searchSessionTranscripts(request, database);
    expect(committed).toMatchObject({ hits: [{ messageId: "needle" }], indexing: false });
    const written = await searchSessionTranscripts(request, database, async (keys) => {
      runOpenClawAgentWriteTransaction(({ db }) => seedScanBacklog(db, sessionKey), database);
      return keys.map(() => true);
    });
    expect(written).toEqual(committed);
    runOpenClawAgentWriteTransaction(
      ({ db }) => markSessionTranscriptIndexDirtyInTransaction(db, "stale"),
      database,
    );
    const both = { ...request, sessionKeys: [sessionKey, stale.sessionKey] };

    const releaseWriter = createDeferred();
    const writerEntered = createDeferred();
    const writer = runOpenClawAgentWorkerWrite(database, async () => {
      writerEntered.resolve();
      await releaseWriter.promise;
    });
    await withinTest(writerEntered.promise, test.signal);
    try {
      expect(await withinTest(searchSessionTranscripts(request, database), test.signal)).toEqual(
        committed,
      );
      for (const [key, recentWindow] of [
        ["session-search.index-catch-up", false],
        ["session-search.app-index-catch-up", true],
      ] as const) {
        vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ [key]: 50 }));
        const started = performance.now();
        expect(
          await withinTest(
            searchSessionTranscripts({ ...both, recentWindow }, database),
            test.signal,
          ),
        ).toMatchObject({ hits: committed.hits, indexing: true });
        expect(performance.now() - started).toBeLessThan(900);
      }
    } finally {
      vi.unstubAllEnvs();
      releaseWriter.resolve();
      await writer;
    }
    await waitForSessionTranscriptIndexReconcile(database);
    const recovered = await searchSessionTranscripts(both, database);
    expect(recovered.indexing).toBe(false);
    expect(recovered.hits.map((hit) => hit.messageId).toSorted()).toEqual(["late", "needle"]);
  });
});

describe("search reader concurrency", () => {
  const lifetime = createFixtureLifetime();
  afterEach(() => lifetime.cleanup());

  it.skipIf(historyLane.pool.getSnapshot().maxWorkers < 2)(
    "retires surplus workers without revoking retained readers or interrupting active reads",
    (context) =>
      lifetime.run(() =>
        withOpenClawTestState({ scenario: "minimal" }, async (state) => {
          const { storePath, database, request } = await searchFixture(
            state,
            "surplus-history",
            "retained-needle",
            "Retained reader needle",
          );
          const expected = { hits: [{ messageId: "retained-needle" }] };
          const entered = createDeferred();
          const release = createDeferred();
          const pending: Promise<unknown>[] = [];
          const readers: ReturnType<typeof retainSessionHistoryWorkerDatabase>[] = [];
          const workers: Worker[] = [];
          const workerUrl = resolveRuntimeProcessEntrypointUrl("sessionTranscript");
          const spawn = workerCpu.createCpuTrackedWorker;
          const creation = vi
            .spyOn(workerCpu, "createCpuTrackedWorker")
            .mockImplementation((filename, options) => {
              const worker = spawn(filename, options);
              if (String(filename) === workerUrl.href) {
                workers.push(worker);
              }
              return worker;
            });
          let ownedLane: typeof historyLane | undefined;
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          try {
            const lane = registerSessionTranscriptReaderLane("Surplus history fixture", (closed) =>
              createSessionTranscriptHistoryPool(historyLane.pool.getSnapshot().maxWorkers, closed),
            );
            ownedLane = lane;
            const primary = retainSessionHistoryWorkerDatabase(database, lane);
            readers.push(primary);
            const surplus = retainSessionHistoryWorkerDatabase(database, lane);
            readers.push(surplus);
            const active = primary.owner.searchTranscripts(
              { ...request, filterCandidates: true },
              async (keys) => {
                entered.resolve();
                await release.promise;
                return keys.map(() => true);
              },
            );
            pending.push(active);
            void active.catch(() => {});
            await withinTest(entered.promise, context.signal);
            const read = () => {
              const result = surplus.owner.searchTranscripts(request);
              pending.push(result);
              return withinTest(result, context.signal);
            };
            expect(await read()).toMatchObject(expected);
            expect(workers).toHaveLength(2);
            const worker = workers[1]!;
            const exited = once(worker, "exit");
            const terminate = vi.spyOn(worker, "terminate");
            try {
              await vi.advanceTimersByTimeAsync(30_000);
              expect(terminate).toHaveBeenCalledOnce();
              await withinTest(exited, context.signal);
              expect(lane.pool.getSnapshot()).toMatchObject({ workers: 1, activeTasks: 1 });
              expect(await read()).toMatchObject(expected);
              expect(lane.pool.getSnapshot()).toMatchObject({ workers: 2, workersCreated: 3 });
            } finally {
              terminate.mockRestore();
            }
            release.resolve();
            expect(await withinTest(active, context.signal)).toMatchObject(expected);
          } finally {
            release.resolve();
            try {
              const closed = await Promise.allSettled(ownedLane ? [ownedLane.pool.close()] : []);
              await Promise.allSettled(pending);
              for (const reader of readers) {
                reader.release();
              }
              if (ownedLane) {
                clearDatabaseWorkerIdleRetirement(ownedLane);
              }
              await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
              const failures = closed.flatMap((result) =>
                result.status === "rejected" ? [result.reason] : [],
              );
              expect(failures).toEqual([]);
            } finally {
              creation.mockRestore();
              vi.useRealTimers();
            }
          }
        }),
      ),
  );
});

it("keeps a one-shot CLI search open while its sibling endpoint retires", async ({ signal }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { database, request } = await searchFixture(state, "shared", "match", "Shared needle");
    await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
    using _ = vi
      .spyOn(processRole, "getDatabaseProcessRole")
      .mockReturnValue(resolveCliDatabaseProcessRole(["node", "openclaw", "agent", "--local"]));
    const reading = createSessionTranscriptHistoryPool(1);
    const sibling = createSessionTranscriptHistoryPool(1);
    const entered = createTestCheckpoint();
    const release = createDeferred();
    try {
      const warm = {
        kind: "projection-status" as const,
        database,
        env: state.env,
        sessionId: "shared",
      };
      await reading.run(warm, {});
      await sibling.run(warm, {});
      expect(workerCpu.getTrackedWorkerPoolSnapshot().workerCensus).toContainEqual(
        expect.objectContaining({
          kind: "shared-worker-host.worker.js",
          count: 1,
          hostedEndpoints: 2,
        }),
      );
      const search = reading.run(
        { kind: "transcript-search", database, params: { ...request, filterCandidates: true } },
        {
          onRequest: async (value: unknown) => {
            if (!Array.isArray(value)) {
              return { input: false, timeoutMs: 20_000 };
            }
            entered.resolve();
            await release.promise;
            return { input: value.map(() => true), timeoutMs: 20_000 };
          },
        },
      );
      await entered.waitBefore(search, "Search ended before its host exchange", signal);
      await sibling.rotate();
      release.resolve();
      expect(await withinTest(search, signal)).toMatchObject({
        ok: true,
        value: { result: { hits: [{ messageId: "match" }] } },
      });
    } finally {
      release.resolve();
      await Promise.all([reading.close(), sibling.close()]);
    }
  });
});

it.each(["cache pressure", "a sibling error"])(
  "retains a transcript claim through %s",
  async (cause) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { database } = await searchFixture(state, "oldest", "match", "Retained needle");
      await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
      const borrow = async (store = database) => {
        const result = await withHistoryDatabase(store, "borrow", () => {
          const opened = retainCachedOpenClawAgentDatabaseReadOnly(store);
          if (!opened.found) {
            throw new Error("Expected a readable transcript database");
          }
          return opened;
        });
        return result.value;
      };
      const held = await borrow();
      try {
        if (cause === "a sibling error") {
          await expect(
            withHistoryDatabase(database, "fail", () => {
              throw new Error("failed sibling");
            }),
          ).rejects.toThrow("failed sibling");
        } else {
          let oldestIdle: typeof held.database | undefined;
          for (let index = 0; index < 64; index++) {
            const peerPath = state.statePath(`reader-${index}.sqlite`);
            fs.copyFileSync(database.path, peerPath, fs.constants.COPYFILE_FICLONE);
            const next = await borrow({ ...database, path: peerPath });
            oldestIdle ??= next.database;
            next.claim.release();
          }
          expect(oldestIdle?.db.isOpen).toBe(false);
        }
        held.claim.assertCurrent();
      } finally {
        held.claim.release();
        closeIdleHistoryDatabaseScopes();
      }
      expect(held.database.db.isOpen).toBe(false);
    });
  },
);

it.for([false, true])(
  "keeps both cold operations in cache custody (delayed read: %s)",
  async (read, { signal }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { database } = await searchFixture(state, "overlap", "match", "Concurrent needle");
      await closeOpenClawAgentDatabaseByPathAsync(database.path, database.agentId);
      const borrow = () => {
        const opened = retainCachedOpenClawAgentDatabaseReadOnly(database);
        if (!opened.found) {
          throw new Error("Expected a readable transcript database");
        }
        return opened;
      };
      const entered = createTestCheckpoint();
      const release = createDeferred();
      const delayed = withHistoryDatabase(database, "delayed", async () => {
        entered.resolve();
        await release.promise;
        return read ? borrow() : undefined;
      });
      try {
        await entered.waitBefore(delayed, "First read ended early", signal);
        const { value: sibling } = await withHistoryDatabase(database, "sibling", borrow);
        release.resolve();
        const completed = await withinTest(delayed, signal);
        try {
          sibling.claim.assertCurrent();
          expect(completed).not.toHaveProperty("closedHistoryDatabase");
        } finally {
          sibling.claim.release();
          completed.value?.claim.release();
          closeIdleHistoryDatabaseScopes();
        }
        expect(sibling.database.db.isOpen).toBe(false);
        if (completed.value) {
          expect(completed.value.database.db.isOpen).toBe(false);
        }
      } finally {
        release.resolve();
        await delayed;
      }
    });
  },
);

it("keeps a lean lane's read open while an idle sibling lane of the shared host retires", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { database, request } = await searchFixture(
      state,
      "hosted-lanes",
      "hosted-needle",
      "Hosted lane needle",
    );
    await closeOpenClawAgentDatabaseByPathAsync(database.path, "main");
    initializeGatewayResourceProfile({ profile: "lean" });
    const reading = createSessionTranscriptHistoryPool(1);
    const sibling = createSessionTranscriptHistoryPool(1);
    const entered = createDeferred();
    const release = createDeferred();
    try {
      const warm = {
        kind: "projection-status" as const,
        database,
        env: state.env,
        sessionId: "hosted-lanes",
      };
      await reading.run(warm, {});
      await sibling.run(warm, {});
      expect(
        workerCpu
          .getTrackedWorkerPoolSnapshot()
          .workerCensus.find((row) => row.kind === "shared-worker-host.worker.js"),
      ).toMatchObject({ count: 1, hostedEndpoints: 2 });
      const search = reading.run(
        { kind: "transcript-search", database, params: { ...request, filterCandidates: true } },
        {
          timeoutMs: 20_000,
          onRequest: async (value: unknown) => {
            if (!Array.isArray(value)) {
              return { input: false, timeoutMs: 20_000 };
            }
            entered.resolve();
            await release.promise;
            return { input: value.map(() => true), timeoutMs: 20_000 };
          },
        },
      );
      search.catch(() => undefined);
      await withinTest(entered.promise, signal);
      await sibling.rotate();
      release.resolve();
      await expect(withinTest(search, signal)).resolves.toMatchObject({
        ok: true,
        value: { result: { hits: [{ messageId: "hosted-needle" }] } },
      });
    } finally {
      release.resolve();
      await Promise.allSettled([reading.close(), sibling.close()]);
      initializeGatewayResourceProfile({ profile: "standard" });
    }
  });
});

it("deduplicates and batches cold archive authorization checks across unique session keys", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = state.statePath("cold-batch.sqlite");
    const fixture = await searchFixture(
      state,
      "active-session",
      "active-message",
      "Cold batch needle",
      storePath,
    );
    const database = fixture.database;
    runOpenClawAgentWriteTransaction(({ db }) => {
      const insertNode = db.prepare(
        `INSERT INTO session_nodes (
          session_key, current_session_id, entry_json, updated_at
        ) VALUES (?, ?, ?, ?)`,
      );
      const insertWindow = db.prepare(
        `INSERT INTO session_windows (
          session_id, session_key, created_at, updated_at, transcript_updated_at
        ) VALUES (?, ?, ?, ?, ?)`,
      );
      const insertCold = db.prepare(
        `INSERT INTO session_transcript_cold_archives (
          session_id, generation, archive_name, archive_sha256, event_count,
          raw_bytes, archive_bytes, last_seq, archived_at, storage
        ) VALUES (?, 'gen-1', ?, ?, 1, 10, 10, 1, ?, 'file')`,
      );
      const digest = "0".repeat(64);
      for (let keyIndex = 0; keyIndex < 40; keyIndex++) {
        const sessionKey = `agent:main:cold-key-${keyIndex}`;
        const archivesForKey = keyIndex < 20 ? 2 : 1;
        const currentSessionId = `cold-${keyIndex}-0`;
        insertNode.run(
          sessionKey,
          currentSessionId,
          JSON.stringify({ sessionId: currentSessionId, updatedAt: 1 }),
          1,
        );
        for (let archiveIndex = 0; archiveIndex < archivesForKey; archiveIndex++) {
          const sessionId = `cold-${keyIndex}-${archiveIndex}`;
          insertWindow.run(sessionId, sessionKey, 1, 1, 1);
          insertCold.run(sessionId, `${sessionId}.zst`, digest, 1);
        }
      }
    }, database);
    const filterBatches: string[][] = [];
    const result = await searchSessionTranscripts(
      { ...fixture.request, sessionKeys: undefined, storePath: database.path },
      database,
      async (keys) => {
        filterBatches.push([...keys]);
        return keys.map((key) => {
          const match = /^agent:main:cold-key-(\d+)$/.exec(key);
          return match ? Number(match[1]) % 2 === 0 : true;
        });
      },
    );
    expect(result.hits).toMatchObject([{ messageId: "active-message" }]);
    // 10 even keys with 2 archives (20) + 10 even keys with 1 archive (10) = 30
    expect(result.archivedTranscriptsExcluded).toBe(30);
    // First batch is all 40 unique cold keys in a single IPC round-trip (not 3 batches of 25).
    expect(filterBatches[0]).toHaveLength(40);
    expect(new Set(filterBatches[0]).size).toBe(40);
  });
});
