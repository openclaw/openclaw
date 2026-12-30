import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { WorkerTaskQueueAbortError } from "@openclaw/worker-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import * as sqliteRuntime from "../../infra/node-sqlite.js";
import { estimateRetainedDataSize } from "../../infra/retained-data-size.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import {
  readSqliteDatabaseScopedWriteTokenForPath,
  readSqliteDatabaseWriteTokenForPath,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import type { SqliteWorkerCommand } from "../../infra/sqlite-worker-contract.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as storeWriterQueue from "../../shared/store-writer-queue.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  isOpenClawAgentDatabaseOpen,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { openOpenClawAgentSqliteWorkerStoreV2 } from "../../state/openclaw-agent-worker-store.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  forkSessionAtMessage,
  listSessionBranches,
  loadSessionEntry,
  replaceSessionEntry,
  rewindSessionToMessage,
  switchSessionBranch,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import {
  branchMessage,
  branchSummary as summary,
  expectBranchList,
} from "./session-accessor.sqlite-branch-fixtures.test-support.js";
import {
  advanceSessionBranchScan,
  cacheSessionBranchSummaries,
  invalidateSessionBranchCache,
  readCachedSessionBranchSummaries,
  type SessionBranchSummaryReadRequest,
} from "./session-accessor.sqlite-branches.js";
import { readSessionBranchSummariesInWorker } from "./session-accessor.sqlite-branches.worker.js";
import {
  agentId,
  sessionKey,
  useSessionMessageCutFixtures,
} from "./session-accessor.sqlite-message-cut.test-support.js";
import { resolveSqliteTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { rewriteTranscriptEventRowsExact } from "./session-accessor.sqlite-transcript-write.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import * as coldStorage from "./session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  historicalId,
  maintenanceConfig,
} from "./session-cold-storage.test-support.js";
import type { SessionBranchSummarySnapshot } from "./session-history-read.types.js";
import * as transcriptIndex from "./session-transcript-index.js";
import type { TranscriptProjectionRebuildOperations } from "./session-transcript-projection-publication.worker.js";
import {
  appendPreparedSessionTranscriptProjectionChunkInTransaction,
  claimPreparedSessionTranscriptProjectionInTransaction,
  deletePreparedSessionTranscriptProjectionChunkInTransaction,
  finalizePreparedSessionTranscriptProjectionInTransaction,
  prepareSessionTranscriptProjection,
} from "./session-transcript-projection-rebuild.js";
import {
  waitForSessionTranscriptIndexReconcilesInStateDir,
  waitForSessionTranscriptProjection,
} from "./session-transcript-reconcile.js";
import { sessionStoreLane, rotateDatabaseWorkers } from "./session-transcript-worker-resources.js";
import * as transcriptWorker from "./session-transcript-worker-runtime.js";
import { messageEvent, timedMessageEvent } from "./transcript-message.test-support.js";

const { tempDirs, createSession, createSiblingSession } = useSessionMessageCutFixtures();
afterEach(() => vi.restoreAllMocks());

function expectActiveBranch(
  result: BranchResult,
  leafEntryId: string,
  headline: string,
  messageCount?: number,
) {
  expect(requireBranches(result).find((branch) => branch.active)).toMatchObject({
    leafEntryId,
    headline,
    ...(messageCount === undefined ? {} : { messageCount }),
  });
}

type BranchResult =
  | Awaited<ReturnType<typeof listSessionBranches>>
  | ReturnType<typeof readSessionBranchSummariesInWorker>;

function requireBranches(result: BranchResult) {
  assert(result.status === "ok", "expected branch list result");
  return result.branches;
}

async function seedWideBranchSession(
  scope: Parameters<typeof replaceTranscriptEvents>[0],
  idPadding = 0,
) {
  const suffix = "x".repeat(idPadding);
  await replaceTranscriptEvents(scope, [
    { type: "session", id: scope.sessionId, version: 3 },
    branchMessage("root", null, "root"),
    ...Array.from({ length: 4_800 }, (_, index) =>
      branchMessage(`leaf-${index}${suffix}`, "root", "🦞".repeat(130), {
        appendMode: "side",
        role: "assistant",
      }),
    ),
  ]);
}

describe("SQLite session branches", () => {
  it.each([false, true])(
    "keeps unrelated branches cached throughout projection rebuilds (worker=%s)",
    async (worker) => {
      const { env, scope } = await createSession();
      const sibling = await createSiblingSession({
        env,
        sessionId: "projection-sibling",
        sessionKey: "agent:main:projection-sibling",
        headline: "Sibling conversation",
      });
      await waitForSessionTranscriptIndexReconcilesInStateDir(env.OPENCLAW_STATE_DIR);
      const database = openOpenClawAgentDatabase({ agentId, env });
      const prepared = prepareSessionTranscriptProjection(database.db, sibling.sessionId);
      assert(prepared);
      const { activeRows: projectedRows, ftsRows, ...plan } = prepared;
      const searchRows = [...ftsRows];
      const publication = worker
        ? await openOpenClawAgentSqliteWorkerStoreV2<TranscriptProjectionRebuildOperations>(
            { agentId, env, path: database.path },
            { version: 2, assertCurrent() {} },
            {
              moduleUrl: resolveRuntimeWorkerUrl(
                runtimeProcessEntrypoints.sessionTranscriptProjectionPublication,
              ),
              input: undefined,
            },
          )
        : undefined;
      try {
        await publication?.prepare();
        const retained = await listSessionBranches(scope);
        const siblingBefore = await listSessionBranches(sibling);
        const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
        const token = (id: string) =>
          readSqliteDatabaseScopedWriteTokenForPath(database.path, [sqliteSessionIdWriteScope(id)]);
        const retainedToken = token(scope.sessionId);
        let siblingToken = token(sibling.sessionId);
        expect(retainedToken).toBeTypeOf("string");
        expect(siblingToken).toBeTypeOf("string");
        const claim = { sessionId: sibling.sessionId, claimId: -1 };
        const commands: SqliteWorkerCommand<TranscriptProjectionRebuildOperations>[] = [
          { type: "claim", input: { plan, claimId: claim.claimId } },
          { type: "deleteChunk", input: { ...claim, maxRowsPerTable: 512 } },
          { type: "appendChunk", input: { ...claim, activeRows: projectedRows } },
          { type: "appendChunk", input: { ...claim, ftsRows: searchRows } },
          { type: "finalize", input: { plan, claimId: claim.claimId } },
        ];
        for (const command of commands) {
          const result = publication
            ? await publication.execute(command, () => {})
            : runSqliteImmediateTransactionSync(database.db, () => {
                switch (command.type) {
                  case "claim":
                    return claimPreparedSessionTranscriptProjectionInTransaction(
                      database.db,
                      command.input.plan,
                      command.input.claimId,
                    );
                  case "deleteChunk":
                    return deletePreparedSessionTranscriptProjectionChunkInTransaction(
                      database.db,
                      command.input,
                    );
                  case "appendChunk":
                    return appendPreparedSessionTranscriptProjectionChunkInTransaction(
                      database.db,
                      command.input,
                    );
                  case "finalize":
                    return {
                      finalized: finalizePreparedSessionTranscriptProjectionInTransaction(
                        database.db,
                        command.input.plan,
                        command.input.claimId,
                      ),
                    };
                }
              });
          if (command.type === "claim") {
            expect(result).toBe(true);
          } else if (command.type === "deleteChunk") {
            expect(result).toEqual({ hasMore: false });
          } else if (command.type === "finalize") {
            expect(result).toMatchObject({ finalized: true });
          }
          expect(
            token(scope.sessionId),
            "Projection writes must preserve the unrelated session token",
          ).toBe(retainedToken);
          expect(token(sibling.sessionId)).not.toBe(siblingToken);
          siblingToken = token(sibling.sessionId);
          await expect(listSessionBranches(scope)).resolves.toEqual(retained);
          expect(reads).not.toHaveBeenCalled();
        }
        await expect(listSessionBranches(sibling)).resolves.toEqual(siblingBefore);
        expect(reads).toHaveBeenCalledTimes(1);
      } finally {
        await publication?.close();
      }
    },
  );

  it("bounds wide-session cache retention without promoting background rewrites", async () => {
    const { env, scope } = await createSession();
    const siblings = await Promise.all(
      ["second", "third"].map((id) =>
        createSiblingSession({
          env,
          sessionId: id,
          sessionKey: `agent:main:wide-${id}`,
          headline: id,
        }),
      ),
    );
    const [second, third] = siblings;
    assert(second && third);
    for (const target of [scope, second, third]) {
      await seedWideBranchSession(target);
    }
    await waitForSessionTranscriptIndexReconcilesInStateDir(env.OPENCLAW_STATE_DIR);
    const database = openOpenClawAgentDatabase({ agentId, env });
    const initial = requireBranches(await listSessionBranches(scope));
    const bytes = estimateRetainedDataSize([initial]);
    expect(bytes.truncated).toBe(false);
    expect(bytes.approximateBytes).toBeGreaterThan((8 * 1024 * 1024) / 3 + 8_192);
    expect(bytes.approximateBytes).toBeLessThan((8 * 1024 * 1024) / 2 - 8_192);
    await listSessionBranches(second);
    const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
    await listSessionBranches(third);
    expect(reads).toHaveBeenCalledTimes(1);
    await listSessionBranches(second);
    await listSessionBranches(third);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(requireBranches(await listSessionBranches(scope))).toEqual(initial);
    expect(reads).toHaveBeenCalledTimes(2);

    invalidateSessionBranchCache(database.path, [
      scope.sessionId,
      second.sessionId,
      third.sessionId,
    ]);
    await listSessionBranches(scope);
    await listSessionBranches(second);
    reads.mockClear();
    await listSessionBranches(scope);
    await listSessionBranches(third);
    await listSessionBranches(scope);
    expect(reads).toHaveBeenCalledTimes(1);
    await listSessionBranches(second);
    expect(reads).toHaveBeenCalledTimes(2);

    invalidateSessionBranchCache(database.path, [
      scope.sessionId,
      second.sessionId,
      third.sessionId,
    ]);
    await listSessionBranches(scope);
    const cached = readCachedSessionBranchSummaries(database.path, sessionKey)!;
    await listSessionBranches(second);
    const now = Date.parse("2026-07-18T01:01:00.000Z");
    const tail = timedMessageEvent("tail", "root", new Date(now).toISOString(), {
      role: "assistant",
      content: "draft",
    });
    await appendTranscriptMessage(scope, {
      eventId: tail.id,
      parentId: tail.parentId,
      message: tail.message,
      now,
    });
    const rewritten = await rewriteTranscriptEventRowsExact(scope, {
      expectedGeneration: cached.generation!,
      rows: [
        {
          seq: cached.maxSeq! + 1,
          expectedEventJson: JSON.stringify(tail),
          event: {
            ...tail,
            message: { role: "assistant", content: "published" },
          },
        },
      ],
    });
    expect(rewritten?.generation).toBeDefined();
    expect(rewritten?.generation).not.toBe(cached.generation);
    await waitForSessionTranscriptIndexReconcilesInStateDir(env.OPENCLAW_STATE_DIR);
    await listSessionBranches(third);
    expect(readCachedSessionBranchSummaries(database.path, sessionKey)).toBeUndefined();
    expect(readCachedSessionBranchSummaries(database.path, second.sessionKey)).toBeDefined();
    const updated = requireBranches(await listSessionBranches(scope));
    expect(updated.find((branch) => branch.active)?.headline).toBe("published");
    expect(updated).toHaveLength(initial.length);
  }, 30_000);

  it("returns an oversized branch graph completely without displacing another session", async () => {
    const { env, scope } = await createSession();
    const sentinel = await createSiblingSession({
      env,
      sessionId: "sentinel",
      sessionKey: "agent:main:sentinel",
      headline: "keep cached",
    });
    await seedWideBranchSession(scope, 1_024);
    await waitForSessionTranscriptIndexReconcilesInStateDir(env.OPENCLAW_STATE_DIR);
    const retained = await listSessionBranches(sentinel);
    const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
    const first = requireBranches(await listSessionBranches(scope));
    expect(first).toHaveLength(4_801);
    expect(estimateRetainedDataSize([first]).approximateBytes).toBeGreaterThan(8 * 1024 * 1024);
    await expect(listSessionBranches(sentinel)).resolves.toEqual(retained);
    expect(requireBranches(await listSessionBranches(scope))).toEqual(first);
    await expect(listSessionBranches(sentinel)).resolves.toEqual(retained);
    expect(reads).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("retains a cold branch reader across concurrent viewers and transcript writes", async () => {
    const { env, scope } = await createSession();
    const sibling = await createSiblingSession({
      env,
      sessionId: "branch-reader-sibling",
      sessionKey: "agent:main:branch-reader-sibling",
      headline: "Sibling conversation",
    });
    await rotateDatabaseWorkers(sessionStoreLane);
    const scopes = [scope, sibling];
    const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
    const before = await Promise.all(scopes.map(listSessionBranches));
    expect(before).toEqual([
      expect.objectContaining({ status: "ok" }),
      { status: "ok", branches: [expect.objectContaining({ headline: "Sibling conversation" })] },
    ]);

    await appendTranscriptMessage(sibling, {
      eventId: "branch-reader-answer",
      parentId: "branch-reader-sibling-user",
      message: { role: "assistant", content: "Updated sibling answer" },
    });
    reads.mockClear();
    const after = await Promise.all(scopes.map(listSessionBranches));
    expect(reads).toHaveBeenCalledTimes(1);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toEqual({
      status: "ok",
      branches: [
        expect.objectContaining({
          headline: "Updated sibling answer",
          leafEntryId: "branch-reader-answer",
          messageCount: 2,
        }),
      ],
    });
  });

  it("reuses only the unchanged branch prefix across committed rewrites", async () => {
    const { env, scope } = await createSession();
    const database = openOpenClawAgentDatabase({ agentId, env });
    expectActiveBranch(await listSessionBranches(scope), "assistant-2", "second answer", 4);
    const cached = readCachedSessionBranchSummaries(database.path, sessionKey);
    assert(cached?.appendSafe && cached.generation && cached.maxSeq !== null);
    const now = Date.parse("2026-07-18T01:01:00.000Z");
    const tail = timedMessageEvent("next", "assistant-2", new Date(now).toISOString(), {
      role: "user",
      content: "draft",
    });
    await appendTranscriptMessage(scope, {
      eventId: tail.id,
      parentId: tail.parentId,
      message: tail.message,
      now,
    });
    const seq = cached.maxSeq + 1;
    const rewrite = (generation: string, from: string, to: string) =>
      rewriteTranscriptEventRowsExact(scope, {
        expectedGeneration: generation,
        rows: [
          {
            seq,
            expectedEventJson: JSON.stringify({
              ...tail,
              message: { ...tail.message, content: from },
            }),
            event: { ...tail, message: { ...tail.message, content: to } },
          },
        ],
      });
    vi.spyOn(
      transcriptIndex,
      "shouldRebuildSessionTranscriptIndexSynchronously",
    ).mockReturnValueOnce(false);
    const first = await rewrite(cached.generation, "draft", "published");
    assert(first && first.generation !== cached.generation);
    const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
    expectActiveBranch(await listSessionBranches(scope), "next", "published", 5);
    expect(reads.mock.calls[0]?.[0].previous).toMatchObject({
      generation: first.generation,
      maxSeq: cached.maxSeq,
    });

    const second = await rewrite(first.generation, "published", "corrected");
    assert(second && second.generation !== first.generation);
    expectActiveBranch(await listSessionBranches(scope), "next", "corrected", 5);
  });

  it("returns detached summaries to concurrent viewers", async () => {
    const { scope } = await createSession();
    const results = await Promise.all(Array.from({ length: 3 }, () => listSessionBranches(scope)));
    expect(results).toEqual([results[0], results[0], results[0]]);
    const second = results[1];
    assert(second?.status === "ok" && second.branches[0], "expected shared branch summaries");
    second.branches[0].headline = "caller mutation";
    expect(results[2]).toEqual(results[0]);
    await expect(listSessionBranches(scope)).resolves.toEqual(results[0]);
  });

  it("carries summaries between read snapshots without sharing caller-owned results", async () => {
    const { env, scope } = await createSession();
    const database = openOpenClawAgentDatabase({ agentId, env });
    const request: SessionBranchSummaryReadRequest = {
      database: { agentId, path: database.path },
      sessionKey,
    };
    await closeOpenClawAgentDatabaseByPathAsync(database.path, agentId);
    const first = readSessionBranchSummariesInWorker(request);
    expectActiveBranch(first, "assistant-2", "second answer", 4);
    assert(first.status === "ok" && first.branches[0]);
    request.previous = structuredClone(first);
    invalidateSessionBranchCache(database.path, [scope.sessionId]);
    expect(readSessionBranchSummariesInWorker(request)).toEqual(first);
    const original = structuredClone(first);
    first.branches[0].headline = "caller mutation";
    expect(readSessionBranchSummariesInWorker(request)).toEqual(original);
    let parentId = "assistant-2";
    for (const type of ["custom", "custom_message", "compaction", "reset"]) {
      const id = `metadata-${type}`;
      await appendTranscriptEvent(scope, { type, id, parentId });
      parentId = id;
    }
    await appendTranscriptMessage(scope, {
      eventId: "assistant-3",
      parentId,
      message: { role: "assistant", content: "third answer" },
    });
    expectActiveBranch(
      readSessionBranchSummariesInWorker(request),
      "assistant-3",
      "third answer",
      5,
    );
  });

  it("cancels queued cold branch reads and reuses summaries after restoration", async ({
    signal,
  }) => {
    const storePath = path.join(tempDirs.make("openclaw-branch-cold-"), "agent.sqlite");
    const fixture = await createSessionColdStorageFixture(storePath);
    await replaceSessionEntry(fixture.scope, { sessionId: historicalId, updatedAt: 1 });
    const request = {
      database: { agentId, path: storePath },
      sessionKey: fixture.scope.sessionKey,
    };
    const first = readSessionBranchSummariesInWorker(request);
    const branches = [summary("history-assistant", "Preserved response", 2, true)];
    expect(first).toMatchObject({ status: "ok", branches });
    await expect(
      coldStorage.runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) }),
    ).resolves.toMatchObject({ archivedTranscripts: 1 });
    expect(() => readSessionBranchSummariesInWorker(request)).toThrow(
      expect.objectContaining({ code: "TRANSCRIPT_COLD" }),
    );
    const archive = readSessionColdTranscript(fixture.database(), historicalId);
    const source = { readIdentity: readDatabasePathIdentitySync(storePath) };
    const entered = createTestCheckpoint();
    const release = createDeferredCore<undefined>();
    const held = coldStorage.restoreSessionColdTranscript(fixture.scope, undefined, {
      target: { ...fixture.scope, path: storePath },
      readMetadata: async (phase) => {
        if (phase === "initial") {
          return { kind: "cold-metadata", archive, source };
        }
        entered.resolve();
        await release.promise;
        return { kind: "cold-metadata", archive: undefined };
      },
    });
    const controller = new AbortController();
    let canceled: ReturnType<typeof listSessionBranches> | undefined;
    try {
      await entered.waitBefore(held, "Restore did not enter its queue");
      const queued = createTestCheckpoint();
      const enqueue = storeWriterQueue.runQueuedStoreWrite;
      const spy = vi.spyOn(storeWriterQueue, "runQueuedStoreWrite").mockImplementation((input) => {
        const result = enqueue(input);
        if (input.label === "session.cold.restore") {
          queued.resolve();
        }
        return result;
      });
      canceled = listSessionBranches({ ...fixture.scope, signal: controller.signal });
      await queued.waitBefore(canceled, "Branch read did not queue restoration");
      controller.abort();
      await withinTest(expect(canceled).resolves.toEqual({ status: "failed" }), signal);
      spy.mockRestore();
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([held, canceled]);
    }
    const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
    await expect(listSessionBranches(fixture.scope)).resolves.toMatchObject({
      status: "ok",
      branches,
    });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(readSessionBranchSummariesInWorker(request)).toEqual(first);
  });

  it.each(["unchanged", "extended", "rewritten", "copied"] as const)(
    "finishes a long branch list from where a timed-out request stopped (chat %s)",
    async (chat) => {
      const { scope } = await createSession();
      const events = (text: string, forks: Record<number, number>) => [
        { type: "session", id: scope.sessionId, version: 3 },
        ...Array.from({ length: 11_000 }, (_, index) =>
          branchMessage(
            `event-${index}`,
            index === 0 ? null : `event-${forks[index] ?? index - 1}`,
            `${text} ${index}`,
          ),
        ),
      ];
      await replaceTranscriptEvents(scope, events("text", { 5_500: 4_000 }));
      const read = transcriptWorker.runSessionBranchSummaryWorkerRequest;
      const starts: Array<number | null | undefined> = [];
      const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
      reads.mockImplementation((request, requestSignal) => {
        starts.push(request.previous?.maxSeq);
        return read(request, requestSignal);
      });
      const controller = new AbortController();
      const { pool } = sessionStoreLane;
      const runDatabaseRead = pool.runDatabaseRead.bind(pool);
      const dispatches = vi.spyOn(pool, "runDatabaseRead");
      dispatches.mockImplementation((prepare, options) =>
        runDatabaseRead(() => {
          const input = prepare();
          if (input.kind === "branch-summaries") {
            setImmediate(() => controller.abort());
          }
          return input;
        }, options),
      );
      await expect(listSessionBranches({ ...scope, signal: controller.signal })).resolves.toEqual({
        status: "failed",
      });
      dispatches.mockRestore();
      const databasePath = openOpenClawAgentDatabase(scope).path;
      const stoppedAt = await vi.waitFor(() => {
        const scanned = readCachedSessionBranchSummaries(databasePath, scope.sessionKey)?.maxSeq;
        assert(scanned);
        return scanned;
      });
      expect(starts).toHaveLength(1);
      if (chat === "extended") {
        await appendTranscriptMessage(scope, {
          eventId: "event-new",
          parentId: "event-10999",
          message: { role: "user", content: "text new" },
        });
      } else if (chat === "rewritten") {
        await replaceTranscriptEvents(scope, events("other", { 100: 50, 5_500: 4_000 }));
      } else if (chat === "copied") {
        await closeOpenClawAgentDatabaseByPathAsync(databasePath, agentId);
        fs.copyFileSync(databasePath, `${databasePath}.copy`);
        fs.renameSync(`${databasePath}.copy`, databasePath);
      }
      starts.length = 0;
      const retry = new AbortController();
      const active = {
        unchanged: summary("event-10999", "text 10999", 9_501, true),
        copied: summary("event-10999", "text 10999", 9_501, true),
        extended: summary("event-new", "text new", 9_502, true),
        rewritten: summary("event-10999", "other 10999", 9_452, true),
      }[chat];
      const listed = requireBranches(await listSessionBranches({ ...scope, signal: retry.signal }));
      expect(listed).toMatchObject([
        { ...active },
        ...(chat === "rewritten"
          ? [summary("event-5499", "other 5499", 5_451), summary("event-99", "other 99", 100)]
          : [summary("event-5499", "text 5499", 5_500)]),
      ]);
      expect(starts[0]).toBe(stoppedAt);
      reads.mockRestore();
    },
  );

  it("finishes a wide branch list from where a request stopped in the last step", async () => {
    const { env, scope } = await createSession();
    const other = await createSiblingSession({
      env,
      sessionId: "other",
      sessionKey: "agent:main:other",
      headline: "short chat",
    });
    await seedWideBranchSession(scope, 1_024);
    const controller = new AbortController();
    const { pool } = sessionStoreLane;
    const runDatabaseRead = pool.runDatabaseRead.bind(pool);
    const dispatches = vi.spyOn(pool, "runDatabaseRead");
    dispatches.mockImplementation((prepare, options) =>
      runDatabaseRead(() => {
        setImmediate(() => controller.abort());
        return prepare();
      }, options),
    );
    await expect(listSessionBranches({ ...scope, signal: controller.signal })).resolves.toEqual({
      status: "failed",
    });
    dispatches.mockRestore();
    const { signal } = new AbortController();
    expect(requireBranches(await listSessionBranches({ ...other, signal }))).toHaveLength(1);
    const databasePath = openOpenClawAgentDatabase(scope).path;
    await vi.waitFor(() =>
      assert(readCachedSessionBranchSummaries(databasePath, scope.sessionKey)?.scan),
    );
    const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
    const listed = requireBranches(await listSessionBranches({ ...scope, signal }));
    expect(listed).toEqual(requireBranches(await listSessionBranches(scope)));
    expect(listed).toHaveLength(4_801);
    expect(listed.every(({ headline }) => headline)).toBe(true);
    expect(reads).toHaveBeenCalledTimes(6);
  }, 30_000);

  it("keeps a finished list that is too large for the cache when its request has ended", async () => {
    const { scope } = await createSession();
    await seedWideBranchSession(scope, 1_024);
    const controller = new AbortController();
    const { pool } = sessionStoreLane;
    const runDatabaseRead = pool.runDatabaseRead.bind(pool);
    const dispatches = vi.spyOn(pool, "runDatabaseRead");
    const read = transcriptWorker.runSessionBranchSummaryWorkerRequest;
    const starts: Array<number | null | undefined> = [];
    const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
    reads.mockImplementation((request, requestSignal) => {
      const { previous } = request;
      starts.push(previous?.maxSeq);
      if (previous?.scan && !previous.headlineRows?.length) {
        dispatches.mockImplementationOnce((prepare, options) =>
          runDatabaseRead(() => {
            setImmediate(() => controller.abort());
            return prepare();
          }, options),
        );
      }
      return read(request, requestSignal);
    });
    await expect(listSessionBranches({ ...scope, signal: controller.signal })).resolves.toEqual({
      status: "failed",
    });
    const lastSeq = 4_801;
    const databasePath = openOpenClawAgentDatabase(scope).path;
    await vi.waitFor(() =>
      expect(readCachedSessionBranchSummaries(databasePath, scope.sessionKey)?.maxSeq).toBe(
        lastSeq,
      ),
    );
    const list = async () =>
      requireBranches(await listSessionBranches({ ...scope, signal: AbortSignal.timeout(30_000) }));
    starts.length = 0;
    const listed = await list();
    expect(starts).toEqual([lastSeq]);
    expect(listed).toEqual(requireBranches(await listSessionBranches(scope)));

    await appendTranscriptMessage(scope, {
      eventId: "event-new",
      parentId: "root",
      message: { role: "user", content: "text new" },
    });
    starts.length = 0;
    expect(await list()).toEqual([
      expect.objectContaining(summary("event-new", "text new", 2, true)),
      ...listed.slice(1),
    ]);
    expect(starts).toEqual([lastSeq]);
    starts.length = 0;
    expect(await list()).toHaveLength(listed.length);
    expect(starts).toEqual([lastSeq + 1]);
  }, 30_000);

  it("drops a branch read whose request ends before the worker receives it", async () => {
    const { scope } = await createSession();
    const controller = new AbortController();
    const { pool } = sessionStoreLane;
    const runDatabaseRead = pool.runDatabaseRead.bind(pool);
    const dispatches = vi.spyOn(pool, "runDatabaseRead");
    dispatches.mockImplementation((prepare, options) =>
      runDatabaseRead(() => {
        const input = prepare();
        if (input.kind === "branch-summaries") {
          controller.abort();
        }
        return input;
      }, options),
    );
    await expect(listSessionBranches({ ...scope, signal: controller.signal })).resolves.toEqual({
      status: "failed",
    });
    await expect(dispatches.mock.results.at(-1)?.value).rejects.toBeInstanceOf(
      WorkerTaskQueueAbortError,
    );
  });

  it.each([
    ["scan", { scan: [new Uint8Array(1)] }],
    ["append", { scan: undefined }],
  ])("keeps newer %s progress when a complete list is older or too large", async (_, kept) => {
    const { scope } = await createSession();
    const databasePath = openOpenClawAgentDatabase(scope).path;
    const writeToken = readSqliteDatabaseWriteTokenForPath(databasePath);
    const chat = {
      generation: "generation",
      source: { sessionId: scope.sessionId, databaseIdentity: "database" },
      branches: [],
    };
    const progress = { ...chat, ...kept, maxSeq: 85_000 };
    advanceSessionBranchScan(databasePath, scope.sessionKey, undefined, progress);
    const cachedSeq = (maxSeq: number, headline = "") => {
      const branches = [{ ...summary("leaf", headline, 1), headline }];
      const list = { ...chat, branches, maxSeq };
      cacheSessionBranchSummaries(databasePath, scope.sessionKey, writeToken, list);
      return readCachedSessionBranchSummaries(databasePath, scope.sessionKey)?.maxSeq;
    };
    expect(cachedSeq(80_000)).toBe(85_000);
    cacheSessionBranchSummaries(databasePath, scope.sessionKey, writeToken, {
      ...chat,
      generation: "before-rewrite",
      maxSeq: 90_000,
    });
    expect(readCachedSessionBranchSummaries(databasePath, scope.sessionKey)).toMatchObject({
      generation: "generation",
      maxSeq: 85_000,
    });
    expect(cachedSeq(90_000, "x".repeat(9 * 1024 * 1024))).toBe(85_000);
    expect(cachedSeq(90_000)).toBe(90_000);
  });

  it.each([
    ["a complete list", undefined, "generation"],
    ["the scan of a rewritten chat", [new Uint8Array(1)], "old"],
  ])("goes on with a scan too large to keep after %s", async (_, keptScan, generation) => {
    const { scope } = await createSession();
    const databasePath = openOpenClawAgentDatabase(scope).path;
    const writeToken = readSqliteDatabaseWriteTokenForPath(databasePath);
    const chat = {
      generation: "generation",
      source: { sessionId: scope.sessionId, databaseIdentity: "database" },
      branches: [],
    };
    const listed = { ...chat, generation, scan: keptScan, maxSeq: 80_000 };
    if (keptScan) {
      advanceSessionBranchScan(databasePath, scope.sessionKey, undefined, listed);
    } else {
      cacheSessionBranchSummaries(databasePath, scope.sessionKey, writeToken, listed);
    }
    const scan = [new Uint8Array(9 * 1024 * 1024)];
    const advance = (previous: SessionBranchSummarySnapshot, maxSeq: number) =>
      advanceSessionBranchScan(databasePath, scope.sessionKey, previous, { ...chat, scan, maxSeq });
    const first = advance(listed, 4_999);
    expect(first).toMatchObject({ scan, maxSeq: 4_999 });
    expect(advance(first, 9_999)).toMatchObject({ scan, maxSeq: 9_999 });
  });

  it("refreshes a long listed chat in parts after a side branch was added", async () => {
    const { scope } = await createSession();
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      ...Array.from({ length: 11_000 }, (_, index) =>
        branchMessage(`event-${index}`, index === 0 ? null : `event-${index - 1}`, `text ${index}`),
      ),
    ]);
    const list = async () =>
      requireBranches(await listSessionBranches({ ...scope, signal: AbortSignal.timeout(30_000) }));
    expect(await list()).toMatchObject([summary("event-10999", "text 10999", 11_000, true)]);
    await appendTranscriptMessage(scope, {
      eventId: "event-side",
      parentId: "event-9",
      message: { role: "user", content: "side text" },
    });
    const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
    expect(await list()).toMatchObject([
      summary("event-side", "side text", 11, true),
      summary("event-10999", "text 10999", 11_000),
    ]);
    expect(reads).toHaveBeenCalledTimes(3);
  });

  it("reads many new messages of a listed chat in parts", async () => {
    const { scope } = await createSession();
    const messages = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, index) =>
        branchMessage(
          `event-${from + index}`,
          from + index === 0 ? null : `event-${from + index - 1}`,
          `text ${from + index}`,
        ),
      );
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      ...messages(0, 10),
    ]);
    const list = async () =>
      requireBranches(await listSessionBranches({ ...scope, signal: AbortSignal.timeout(30_000) }));
    expect(await list()).toMatchObject([summary("event-9", "text 9", 10, true)]);
    const append = (events: ReturnType<typeof messages>) => {
      const database = openOpenClawAgentDatabase(scope);
      runSqliteImmediateTransactionSync(database.db, () => {
        appendTranscriptEventsInTransaction(database, resolveSqliteTranscriptScope(scope), events);
      });
    };
    append(messages(10, 11_010));
    const reads = vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest");
    expect(await list()).toMatchObject([summary("event-11009", "text 11009", 11_010, true)]);
    expect(reads).toHaveBeenCalledTimes(3);

    append([...messages(11_010, 17_010), branchMessage("event-side", "event-9", "side text")]);
    reads.mockClear();
    expect(await list()).toMatchObject([
      summary("event-side", "side text", 11, true),
      summary("event-17009", "text 17009", 17_010),
    ]);
    expect(reads).toHaveBeenCalledTimes(5);
  });

  it("recomputes summaries after physical database replacement with identical watermarks", async () => {
    const { env } = await createSession();
    const database = openOpenClawAgentDatabase({ agentId, env });
    expect((await listSessionBranches({ agentId, env, sessionKey })).status).toBe("ok");

    await closeOpenClawAgentDatabaseByPathAsync(database.path, agentId);
    const replacement = `${database.path}.replacement`;
    fs.copyFileSync(database.path, replacement);
    {
      using peer = sqliteRuntime.openNodeSqliteDatabase(replacement);
      peer
        .prepare(`UPDATE transcript_events
        SET event_json = json_set(event_json, '$.message.content', 'replacement headline')
        WHERE session_id = ? AND seq = (
          SELECT seq FROM transcript_event_identities
          WHERE session_id = ? AND event_id = 'assistant-2'
        )`)
        .run("message-cut-source", "message-cut-source");
    }
    fs.renameSync(replacement, database.path);

    for (let read = 0; read < 2; read++) {
      expectActiveBranch(
        await listSessionBranches({ agentId, env, sessionKey }),
        "assistant-2",
        "replacement headline",
        4,
      );
    }
    expect(isOpenClawAgentDatabaseOpen(database.path)).toBe(false);
  });

  it("refreshes appended and replaced sessions when a write overtakes the branch reply", async () => {
    const { env, scope } = await createSession();
    const replacement = await createSiblingSession({
      env,
      sessionId: "replacement-source",
      sessionKey: "agent:main:replacement-source",
      headline: "replacement conversation",
    });
    await waitForSessionTranscriptIndexReconcilesInStateDir(env.OPENCLAW_STATE_DIR);

    const read = transcriptWorker.runSessionBranchSummaryWorkerRequest;
    vi.spyOn(transcriptWorker, "runSessionBranchSummaryWorkerRequest").mockImplementationOnce(
      async (request) => {
        const result = await read(request);
        await appendTranscriptMessage(scope, {
          eventId: "assistant-3",
          message: { role: "assistant", content: "third answer" },
          now: Date.parse("2026-07-18T00:00:07.000Z"),
          parentId: "assistant-2",
        });
        return result;
      },
    );
    const before = await listSessionBranches({ agentId, env, sessionKey });

    await waitForSessionTranscriptIndexReconcilesInStateDir(env.OPENCLAW_STATE_DIR);
    const after = await listSessionBranches({ agentId, env, sessionKey });
    expect(after).not.toEqual(before);
    expect(requireBranches(after).find((branch) => branch.active)).toMatchObject({
      leafEntryId: "assistant-3",
      headline: "third answer",
    });

    await replaceSessionEntry(scope, { sessionId: replacement.sessionId, updatedAt: 2 });
    await expect(listSessionBranches({ agentId, env, sessionKey })).resolves.toMatchObject({
      status: "ok",
      branches: [{ headline: "replacement conversation", leafEntryId: "replacement-source-user" }],
    });
  });

  it.each(["rewind", "switch", "fork"] as const)(
    "%s invalidates the source cache and lists the resulting branch",
    async (mode) => {
      const { env, scope } = await createSession();
      const aliasKey = `${sessionKey}:alias`;
      const targetKey = `${sessionKey}:fork`;
      const sourceEntry = loadSessionEntry(scope);
      assert(sourceEntry, "expected source session entry");
      await upsertSessionEntryCore({ agentId, env, sessionKey: aliasKey }, sourceEntry);
      await listSessionBranches({ agentId, env, sessionKey });

      const source = { agentId, env, sessionKey };
      const result =
        mode === "rewind"
          ? await rewindSessionToMessage({ ...source, entryId: "user-2" })
          : mode === "switch"
            ? await switchSessionBranch({ ...source, leafEntryId: "off-path-user" })
            : await forkSessionAtMessage({ ...source, entryId: "user-2", targetKey });
      expect(result.status).toBe("created");

      await expect(
        listSessionBranches({ agentId, env, sessionKey: aliasKey }),
      ).resolves.toMatchObject({ status: "ok" });

      const listed = await listSessionBranches({
        agentId,
        env,
        sessionKey: mode === "fork" ? targetKey : sessionKey,
      });
      expect(requireBranches(listed).find((branch) => branch.active)).toMatchObject({
        leafEntryId: mode === "switch" ? "off-path-user" : "assistant-1",
      });
    },
  );

  it("refreshes phased Unicode headlines across opaque payloads and rewrites", async () => {
    const { scope } = await createSession();
    const opaque = "x".repeat(256 * 1024);
    const finalText = "🦞".repeat(130);
    const events = [
      { type: "session", id: scope.sessionId, version: 3 },
      branchMessage("prompt", null, "prompt"),
      messageEvent("answer", "prompt", {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "commentary",
            textSignature: JSON.stringify({ v: 1, phase: "commentary" }),
          },
          { type: "text", text: "legacy text" },
          {
            type: "output_text",
            text: finalText,
            textSignature: JSON.stringify({ v: 1, phase: "final_answer" }),
          },
        ],
        providerReplay: { opaque },
      }),
      ...Array.from({ length: 8 }, (_, index) =>
        messageEvent(`tool-${index}`, index === 0 ? "answer" : `tool-${index - 1}`, {
          role: "toolResult",
          toolCallId: `call-${index}`,
          content: opaque,
          details: { opaque },
        }),
      ),
    ];
    await replaceTranscriptEvents(scope, events);
    await waitForSessionTranscriptProjection(scope);

    await expectBranchList(scope, [summary("tool-7", `${"🦞".repeat(119)}…`, 10, true)]);

    await replaceTranscriptEvents(
      scope,
      events.map((event) =>
        event.id === "answer"
          ? Object.assign({}, event, {
              message: { role: "assistant", content: "new final answer" },
            })
          : event,
      ),
    );
    await waitForSessionTranscriptProjection(scope);
    await expect(listSessionBranches(scope)).resolves.toMatchObject({
      status: "ok",
      branches: [{ active: true, headline: "new final answer", messageCount: 10 }],
    });
  });

  it("lists current memory branches after writes and leaves missing sessions absent", async () => {
    const env = { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-memory-branches-") };
    const scope = {
      agentId,
      env,
      sessionId: "memory-branch-source",
      sessionKey: "agent:main:dashboard:incognito-branches",
      storePath: resolveIncognitoOpenClawAgentSqlitePath({ agentId, env }),
    };
    const owner = memorySessionActorOwners.get({ agentId, path: scope.storePath });
    const actor = await owner.acquire(
      { database: owner.identity, sessionKey: scope.sessionKey },
      { assertCurrent() {}, assertReadable() {} },
    );
    try {
      expect(
        await actor.storage!.mutate(
          {
            type: "session.entry.create",
            input: {
              entry: { sessionId: scope.sessionId, updatedAt: 1, incognito: true },
              transcriptEvents: [
                branchMessage("user-2", null, "second prompt"),
                branchMessage("assistant-2", "user-2", "second answer", { role: "assistant" }),
              ],
            },
          },
          { assertCurrent() {}, authorize() {} },
        ),
      ).toMatchObject({ kind: "committed" });
    } finally {
      await actor.release();
    }
    const sqlite = vi.spyOn(sqliteRuntime, "requireNodeSqlite").mockImplementation(() => {
      throw new Error("Memory branch listing opened SQLite");
    });
    try {
      expectActiveBranch(await listSessionBranches(scope), "assistant-2", "second answer");
      await appendTranscriptMessage(scope, {
        eventId: "assistant-3",
        parentId: "assistant-2",
        now: Date.parse("2026-07-18T00:00:07.000Z"),
        message: { role: "assistant", content: "fresh memory answer" },
      });
      expectActiveBranch(await listSessionBranches(scope), "assistant-3", "fresh memory answer");
      await expect(
        listSessionBranches({
          ...scope,
          sessionKey: "agent:main:dashboard:incognito-missing",
        }),
      ).resolves.toEqual({ status: "missing-session" });
      memorySessionActorOwners.closeDatabase(owner);
      await expect(listSessionBranches(scope)).resolves.toEqual({ status: "missing-session" });
      expect(sqlite).not.toHaveBeenCalled();
    } finally {
      sqlite.mockRestore();
      memorySessionActorOwners.closeDatabase(owner);
    }
  });

  it("summarizes a large shared branch graph without repeated path walks", async () => {
    const stateDir = tempDirs.make("openclaw-large-branches-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const sessionId = "large-branches-source";
    const scope = { agentId, env, sessionId, sessionKey };
    await upsertSessionEntryCore(scope, { sessionId, updatedAt: Date.now() });
    openOpenClawAgentDatabase({ agentId, env });
    await expectBranchList(scope, []);
    const events: Parameters<typeof replaceTranscriptEvents>[1] = [
      {
        type: "session",
        id: sessionId,
        version: 3,
        timestamp: "2026-08-30T00:00:00.000Z",
      },
      branchMessage("orphan-user", "missing-ancestor", "orphan prompt", {
        timestamp: "2026-08-30T00:00:01.000Z",
      }),
      branchMessage("orphan-assistant", "orphan-user", "orphan answer", {
        role: "assistant",
        timestamp: "2026-08-30T00:00:02.000Z",
      }),
    ];
    for (let index = 1; index <= 12_554; index += 1) {
      events.push(
        timedMessageEvent(
          `main-${index}`,
          index === 1 ? null : `main-${index - 1}`,
          new Date(Date.UTC(2026, 7, 30, 0, 0, index)).toISOString(),
          { role: index % 2 === 0 ? "assistant" : "user", content: `main ${index}` },
        ),
      );
    }
    for (let index = 1; index <= 1_360; index += 1) {
      events.push({
        type: "message",
        id: `side-${index}`,
        parentId: "main-5376",
        appendMode: "side",
        timestamp: new Date(Date.UTC(2026, 7, 30, 1, 0, index)).toISOString(),
        message: { role: "assistant", content: `side ${index}` },
      });
    }
    events.push({
      type: "leaf",
      id: "active-leaf",
      parentId: "main-12554",
      targetId: "main-12554",
      timestamp: "2026-08-30T02:00:02.000Z",
    });
    await replaceTranscriptEvents(scope, events);

    const startedAt = performance.now();
    const result = await listSessionBranches({ agentId, env, sessionKey });
    const elapsedMs = performance.now() - startedAt;
    const listed = requireBranches(result);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(listed).toHaveLength(1_362);
    expect(listed.find((branch) => branch.leafEntryId === "orphan-assistant")).toEqual(
      summary("orphan-assistant", "orphan answer", 2, false, "2026-08-30T00:00:02.000Z"),
    );
  }, 15_000);
});
