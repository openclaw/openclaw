import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import * as memoryFoundation from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import * as memorySessions from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import {
  captureRuntimeConfigAsyncReader,
  clearRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { deleteSessionEntry, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  publishSessionTranscriptUpdateByIdentity,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { openOpenClawAgentDatabase } from "openclaw/plugin-sdk/sqlite-runtime";
import {
  requireNativeSqliteDatabase,
  observeHostDataSql,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureMemorySessionTombstones,
  recordMemorySessionTombstonesInDatabase,
} from "../memory-session-tombstones.js";
import * as cpuRuntime from "./manager-cpu-worker-runtime.js";
import {
  SessionStartupCatchupHarness as Harness,
  cleanupSessionStartupCatchupFixtures,
} from "./manager-sync-ops.startup-catchup.test-support.js";

describe("session startup catch-up", () => {
  let stateDir = "";
  let testState: OpenClawTestState;

  beforeEach(async () => {
    testState = await createOpenClawTestState({
      prefix: "openclaw-session-startup-",
      layout: "state-only",
    });
    await captureRuntimeConfigAsyncReader()();
    stateDir = testState.stateDir;
  });

  afterEach(() => cleanupSessionStartupCatchupFixtures(testState));

  async function writeSessionFile(
    name: string,
    content = "startup catchup",
    timestamp?: string,
  ): Promise<{ filePath: string; size: number; mtimeMs: number }> {
    const sessionsDir = memoryFoundation.resolveSessionTranscriptsDirForAgent("main");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, name);
    await fs.writeFile(
      filePath,
      JSON.stringify({
        type: "message",
        ...(timestamp ? { timestamp } : {}),
        message: { role: "user", content },
      }) + "\n",
      "utf-8",
    );
    const stat = await fs.stat(filePath);
    return { filePath, size: stat.size, mtimeMs: stat.mtimeMs };
  }

  async function configureTestSessionStore(storePath: string): Promise<void> {
    await fs.mkdir(path.dirname(storePath), { recursive: true });
    await testState.writeConfig({ session: { store: storePath } });
    clearRuntimeConfigSnapshot();
    await captureRuntimeConfigAsyncReader()();
  }

  type TranscriptMessage = {
    role: "user" | "assistant";
    content: string;
    provenance?: { kind: "internal_system"; sourceTool: string };
  };

  async function writeSqliteSession(
    params: {
      storePath?: string;
      sessionId?: string;
      sessionKey?: string;
      content?: string;
      message?: TranscriptMessage;
      updatedAt?: number;
    } = {},
  ) {
    const storePath =
      params.storePath ?? path.join(stateDir, "agents", "main", "sessions", "sessions.json");
    const sessionId = params.sessionId ?? "thread";
    const sessionKey = params.sessionKey ?? `agent:main:chat:${sessionId}`;
    const identity = { agentId: "main", sessionId, sessionKey, storePath };
    await configureTestSessionStore(storePath);
    await upsertSessionEntry({
      agentId: "main",
      sessionKey,
      storePath,
      entry: { sessionId, updatedAt: params.updatedAt ?? 10 },
    });
    await append(identity, params.message ?? params.content ?? "startup catchup");
    return { storePath, sessionId, sessionKey, corpusPath: `sessions/main/${sessionId}.jsonl` };
  }

  const append = (
    session: { sessionId: string; sessionKey: string; storePath: string },
    content: string | TranscriptMessage,
    role: "user" | "assistant" = "user",
  ) =>
    appendSessionTranscriptMessageByIdentity({
      agentId: "main",
      sessionId: session.sessionId,
      sessionKey: session.sessionKey,
      storePath: session.storePath,
      cwd: stateDir,
      message: typeof content === "string" ? { role, content } : content,
    });

  async function readEntry(...args: Parameters<typeof memorySessions.buildSessionEntry>) {
    const entry = await memorySessions.buildSessionEntry(...args);
    assert.isNotNull(entry, "Expected a transcript entry");
    return entry;
  }

  const sourceRow = (entry: memorySessions.SessionFileEntry, mtime = entry.mtimeMs) => ({
    path: entry.path,
    hash: entry.hash,
    mtime,
    size: entry.size,
  });
  async function flushSessionSync(harness: Harness, ms = 30_000) {
    await vi.advanceTimersByTimeAsync(ms);
    await harness.waitForSessionSync();
  }

  it("defers startup parsing while excluding system-only sessions and catching later user content", async () => {
    const session = await writeSqliteSession({
      sessionId: "cron-base",
      sessionKey: "agent:main:cron:synthetic-job",
      updatedAt: Date.now(),
      message: {
        role: "user",
        content: "Scheduled internal maintenance reminder.",
        provenance: { kind: "internal_system", sourceTool: "cron" },
      },
    });
    const harness = await Harness.create([], true);
    const parse = vi.spyOn(memorySessions, "streamSessionEntries");
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      await expect(harness.markStartupDirtyFiles(true)).resolves.toEqual([]);
      expect(harness.isSessionsDirty()).toBe(false);
      expect(parse).toHaveBeenCalledOnce();
      parse.mockClear();
      await harness.catchUp();
      expect(parse).not.toHaveBeenCalled();
      expect(harness.indexedPaths).toEqual([]);
      await flushSessionSync(harness);
      expect(harness.indexedPaths).toEqual([]);

      await append(session, "Remember my favorite fruit is mango.");
      await expect(harness.markStartupDirtyFiles(true)).resolves.toEqual([session.sessionKey]);
      parse.mockClear();
      await harness.catchUp();
      expect(parse).not.toHaveBeenCalled();
      await flushSessionSync(harness);
      expect(harness.indexedPaths).toEqual([session.corpusPath]);
      expect(harness.indexedContents[0]).toContain("Remember my favorite fruit is mango.");
    } finally {
      parse.mockRestore();
    }
  });

  it("indexes a chat received while older chats are waiting for catch-up", async () => {
    const earlier = await writeSqliteSession({ sessionId: "earlier" });
    const harness = await Harness.create([], true);
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    await harness.catchUp();
    const later = await writeSqliteSession({ sessionId: "later" });
    harness.addPendingSessionTarget({ agentId: "main", sessionId: later.sessionId });

    await flushSessionSync(harness);
    await flushSessionSync(harness, 1);
    expect(harness.indexedPaths).toEqual([earlier.corpusPath, later.corpusPath]);
  });

  it("compares transcript statistics only for indexed SQLite sessions", async () => {
    const indexed = await writeSqliteSession({ sessionId: "indexed" });
    const fresh = await writeSqliteSession({ sessionId: "fresh" });
    const harness = await Harness.create([
      { path: indexed.corpusPath, hash: "old-revision", mtime: 0, size: 1 },
    ]);
    const stats = vi.spyOn(cpuRuntime, "readMemoryTranscriptStatsInWorker");
    try {
      expect((await harness.markStartupDirtyFiles()).toSorted()).toEqual(
        [fresh.sessionKey, indexed.sessionKey].toSorted(),
      );
      const measured = stats.mock.calls.flatMap(([scopes]) =>
        scopes.map((scope) => scope.sessionId),
      );
      expect(measured).toEqual([indexed.sessionId]);
    } finally {
      stats.mockRestore();
    }
  });

  it("prunes indexed sessions that are absent from the live corpus", async () => {
    const stalePath = "sessions/main/deleted.jsonl";
    const harness = await Harness.create(
      [{ path: stalePath, hash: "stale-hash", mtime: 10, size: 20 }],
      true,
    );

    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    await expect(harness.catchUp()).resolves.toEqual([]);
    expect(harness.syncCalls).toEqual([]);
    await flushSessionSync(harness);

    expect(harness.syncCalls).toEqual([{ reason: "session-startup-catchup" }]);
    expect(harness.deletedSources).toEqual([
      { path: stalePath, source: "sessions", expectedHash: "stale-hash" },
    ]);
    expect(harness.getIndexedSourceState(stalePath)).toBeUndefined();
  });

  it.each([true, false])(
    "converges a file mtime rollback (changed content: %s)",
    async (changed) => {
      const archiveName = "thread.jsonl.deleted.2026-08-01T11-00-00.000Z";
      const timestamp = changed ? undefined : "2026-08-01T10:30:00.000Z";
      const original = await writeSessionFile(
        archiveName,
        changed ? "version before" : "unchanged content",
        timestamp,
      );
      const originalEntry = await readEntry(original.filePath);
      const replacement = changed
        ? await writeSessionFile(archiveName, "version after!")
        : original;
      if (changed) {
        expect(replacement.size).toBe(original.size);
      }
      const rollback = new Date(Math.max(1, original.mtimeMs - 60_000));
      await fs.utimes(replacement.filePath, rollback, rollback);
      const restored = changed ? null : await readEntry(replacement.filePath);
      expect((await fs.stat(replacement.filePath)).mtimeMs).toBeLessThan(original.mtimeMs);
      if (restored) {
        expect(restored.hash).toBe(originalEntry.hash);
      }
      const harness = await Harness.create([sourceRow(originalEntry, original.mtimeMs)], true);
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      await expect(harness.catchUp()).resolves.toEqual([replacement.filePath]);
      await flushSessionSync(harness);
      if (changed) {
        expect([harness.syncCalls, harness.indexedPaths, harness.indexedContents]).toEqual([
          [{ reason: "session-startup-catchup" }],
          [`sessions/main/${archiveName}`],
          ["User: version after!"],
        ]);
      } else {
        assert.isNotNull(restored);
        expect(harness.indexedPaths).toEqual([]);
        expect(harness.getIndexedSourceState(originalEntry.path)).toEqual(sourceRow(restored));
        expect(harness.getSourceMetadataUpdateCount()).toBe(1);
        const restarted = harness.restartForStartup();
        await expect(restarted.catchUp()).resolves.toEqual([]);
        expect(restarted).toMatchObject({ syncCalls: [], indexedPaths: [] });
      }
    },
  );

  it("converges a legacy SQLite activity fingerprint without reindexing unchanged text", async () => {
    const session = await writeSqliteSession({ updatedAt: 10 });
    const entry = await readEntry(session.sessionKey, {
      agentId: "main",
      sessionId: session.sessionId,
      storePath: session.storePath,
      sessionKey: session.sessionKey,
      updatedAtMs: 10,
      sessionKind: "interactive",
    });
    const harness = await Harness.create([sourceRow(entry, 20)], true);

    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const observed = observeHostDataSql();
    try {
      await expect(harness.catchUp()).resolves.toEqual([session.sessionKey]);
      await flushSessionSync(harness);
      const sourceSql = observed.queries.filter((sql) =>
        /\b(?:from|update)\s+["`]?memory_index_sources\b/i.test(sql),
      );
      expect(sourceSql).toEqual([]);
    } finally {
      observed.restore();
    }

    expect(harness.syncCalls).toEqual([{ reason: "session-startup-catchup" }]);
    expect(harness.indexedPaths).toEqual([]);
    expect(harness.indexedContents).toEqual([]);
    expect(harness.getIndexedSourceState(entry.path)).toEqual({
      path: entry.path,
      hash: `sqlite:${entry.revisionMs}:${entry.hash}`,
      mtime: entry.mtimeMs,
      size: entry.size,
    });
    expect(harness.getSourceMetadataUpdateCount()).toBe(1);

    const restarted = harness.restartForStartup();
    await expect(restarted.catchUp()).resolves.toEqual([]);
    expect(restarted.syncCalls).toEqual([]);
    expect(restarted.indexedPaths).toEqual([]);
    await restarted.runArchiveSyncForTest();
    expect(restarted.getSourceMetadataUpdateCount()).toBe(1);
  });

  it("skips corpus preflight when an ordinary sync has no session work", async () => {
    const harness = await Harness.create([]);

    await harness.runSyncForTest({ reason: "session-delta" });

    expect(harness.corpusListCalls).toBe(0);
  });

  it("resolves queued identities once and observes committed appends and tombstones", async () => {
    const storePath = path.join(stateDir, "custom-sessions", "sessions.json");
    const session = await writeSqliteSession({
      storePath,
      sessionId: "custom-thread",
      sessionKey: "agent:main:chat:custom",
      content: "custom store target",
    });
    const forgotten = await writeSqliteSession({ storePath, sessionId: "forgotten-thread" });
    await writeSqliteSession({ storePath, sessionId: "unrelated-thread" });
    const harness = await Harness.create([], true, {
      session: { store: storePath },
    });
    harness.addPendingSessionTarget({
      agentId: "main",
      sessionId: "custom-thread",
      sessionKey: "agent:main:chat:custom",
    });
    harness.addPendingSessionTarget({ agentId: "main", sessionId: forgotten.sessionId });
    await append(session, "appended after queuing");
    const db = requireNativeSqliteDatabase(openOpenClawAgentDatabase({ agentId: "main" }).db);
    ensureMemorySessionTombstones(db);
    recordMemorySessionTombstonesInDatabase(db, {
      agentId: "main",
      sessionIds: [forgotten.sessionId, "unrelated-thread"],
    });
    const reads = vi.spyOn(cpuRuntime, "runMemoryOriginRead");
    try {
      await harness.processPendingSessionUpdates();
      await harness.waitForSessionSync();

      expect(harness.syncCalls[0]).toMatchObject({
        sessions: [
          { agentId: "main", sessionId: session.sessionId, sessionKey: session.sessionKey },
          { agentId: "main", sessionId: forgotten.sessionId },
        ],
        archiveFiles: [],
      });
      expect(harness.corpusListCalls).toBe(1);
      expect(harness.indexedPaths).toEqual([session.corpusPath]);
      expect(harness.indexedContents).toEqual([
        "User: custom store target\nUser: appended after queuing",
      ]);
      const queriedSessionIds = reads.mock.calls.flatMap(([request]) =>
        request.kind === "session-tombstones" ? (request.sessionIds ?? []) : [],
      );
      expect(queriedSessionIds.toSorted()).toEqual(
        [session.sessionId, forgotten.sessionId].toSorted(),
      );
    } finally {
      reads.mockRestore();
    }
  });

  const recallRun = {
    sessionId: "active-memory-mabc123-1a2b3c4d",
    sessionKey: "agent:main:explicit:chat-1:active-memory:0123456789ab",
  };

  it("excludes Active Memory recall runs from targeted indexing", async () => {
    const session = await writeSqliteSession({
      ...recallRun,
      content: "Recall prompt that must stay out.",
    });
    const harness = await Harness.create([]);

    await harness.runSyncForTest({
      reason: "queued-sessions",
      sessions: [{ agentId: "main", sessionId: session.sessionId, sessionKey: session.sessionKey }],
    });

    expect(harness.indexedPaths).toEqual([]);
    expect(harness.indexedContents).toEqual([]);
  });

  it("excludes Active Memory recall transcripts that have no session store entry", async () => {
    const suffix = ".jsonl.deleted.2026-08-09T00-00-00.000Z";
    await writeSessionFile(`thread${suffix}`, "ordinary archived conversation");
    await writeSessionFile(`${recallRun.sessionId}${suffix}`, "Recall prompt that must stay out.");
    const harness = await Harness.create([], true);

    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    await harness.catchUp();
    await flushSessionSync(harness);

    expect(harness.indexedPaths).toEqual([`sessions/main/thread${suffix}`]);
  });

  it("prunes Active Memory recall runs indexed by earlier versions", async () => {
    const session = await writeSqliteSession({
      ...recallRun,
      content: "Recall prompt indexed by an older version.",
    });
    const harness = await Harness.create(
      [{ path: session.corpusPath, hash: "old-hash", mtime: 10, size: 10 }],
      true,
    );

    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    await harness.catchUp();
    await flushSessionSync(harness);

    expect(harness.indexedPaths).toEqual([]);
    expect(harness.deletedSources).toEqual([
      { path: session.corpusPath, source: "sessions", expectedHash: "old-hash" },
    ]);
  });

  it("keeps targeted indexing on the SQLite store resolved by its corpus snapshot", async () => {
    const session = await writeSqliteSession({
      storePath: path.join(stateDir, "custom-sessions", "sessions.json"),
      sessionId: "snapshot-thread",
      sessionKey: "agent:main:chat:snapshot",
      content: "original snapshot target",
    });
    const replacement = await writeSqliteSession({
      storePath: path.join(stateDir, "replacement-sessions", "sessions.json"),
      sessionId: session.sessionId,
      sessionKey: session.sessionKey,
      content: "replacement store target",
    });
    await configureTestSessionStore(session.storePath);
    const harness = await Harness.create([], false, {
      session: { store: session.storePath },
    });
    harness.afterNextCorpusListForTest(async () => {
      await configureTestSessionStore(replacement.storePath);
    });

    await harness.runSyncForTest({
      reason: "queued-sessions",
      sessions: [{ agentId: "main", sessionId: session.sessionId, sessionKey: session.sessionKey }],
    });

    expect(harness.corpusListCalls).toBe(1);
    expect(harness.indexedPaths).toEqual([session.corpusPath]);
    expect(harness.indexedContents[0]).toContain("original snapshot target");
    expect(harness.indexedContents[0]).not.toContain("replacement store target");
  });

  it("indexes a persisted SQLite append through the real transcript listener", async () => {
    vi.useFakeTimers();
    const session = await writeSqliteSession();
    const harness = await Harness.create([], true);
    const turnContext = new AsyncLocalStorage<string>();
    const pendingInputContext = new AsyncLocalStorage<string>();
    turnContext.run("opening turn", () => harness.startTranscriptListener());
    const timerContexts: Array<{ turn?: string; pendingInput?: string }> = [];
    const originalSetTimeout = globalThis.setTimeout;
    const timerObserver = vi.spyOn(globalThis, "setTimeout").mockImplementation((...args) => {
      if (args[1] === 30_000) {
        timerContexts.push({
          turn: turnContext.getStore(),
          pendingInput: pendingInputContext.getStore(),
        });
      }
      return originalSetTimeout(...args);
    });

    try {
      await turnContext.run("later turn", () =>
        pendingInputContext.run("later input", async () => {
          await append(session, "persisted listener update", "assistant");
          await publishSessionTranscriptUpdateByIdentity(session);
          expect(turnContext.getStore()).toBe("later turn");
          expect(pendingInputContext.getStore()).toBe("later input");
        }),
      );
      expect(timerContexts).toEqual([{ turn: undefined, pendingInput: undefined }]);

      await vi.advanceTimersByTimeAsync(31_000);
      await harness.waitForSessionSync();

      expect(harness.indexedPaths).toEqual([session.corpusPath]);
      expect(harness.indexedContents).toEqual([
        "User: startup catchup\nAssistant: persisted listener update",
      ]);

      const sibling = await Harness.create([], true);
      const restarted = harness.restartForStartup();
      sibling.startTranscriptListener();
      restarted.startTranscriptListener();
      try {
        harness.stopTranscriptListener();
        await append(session, "after restart", "assistant");
        await publishSessionTranscriptUpdateByIdentity(session);
        await vi.advanceTimersByTimeAsync(31_000);
        await Promise.all([sibling.waitForSessionSync(), restarted.waitForSessionSync()]);
        expect(harness.syncCalls).toHaveLength(1);
        const contents = [
          "User: startup catchup\nAssistant: persisted listener update\nAssistant: after restart",
        ];
        expect(sibling.indexedContents).toEqual(contents);
        expect(restarted.indexedContents).toEqual(contents);
      } finally {
        sibling.stopTranscriptListener();
        restarted.stopTranscriptListener();
      }
    } finally {
      harness.stopTranscriptListener();
      timerObserver.mockRestore();
    }
  });

  function startArchiveListener(harness: Harness) {
    const subscription = vi.spyOn(memoryFoundation, "onInternalSessionTranscriptUpdate");
    try {
      harness.startTranscriptListener();
      const listener = subscription.mock.calls[0]?.[0];
      assert.isDefined(listener);
      return (sessionFile: string, target?: Parameters<typeof listener>[0]["target"]) =>
        listener({ sessionFile, target });
    } finally {
      subscription.mockRestore();
    }
  }

  it("marks a single archive path dirty without deferring it for an empty batch", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const harness = await Harness.create([]);
    const { filePath } = await writeSessionFile("single.jsonl.deleted.2026-08-01T11-00-00.000Z");
    harness["scheduleSessionDirty"](filePath);
    expect(harness.getPendingArchiveFiles()).toEqual([filePath]);
    await flushSessionSync(harness, 15_000);
    harness["scheduleSessionDirty"]([]);
    await flushSessionSync(harness, 15_000);
    expect(harness.getDirtyArchiveFiles()).toEqual([filePath]);
    expect(harness.syncCalls).toEqual([
      { reason: "session-delta", sessions: [], archiveFiles: [filePath] },
    ]);
  });

  it("checks a burst of 200 file-only notifications once and indexes the notified transcripts in order", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const suffix = ".jsonl.deleted.2026-08-01T11-00-00.000Z";
    const first = await writeSessionFile("burst-a" + suffix, "first");
    await fs.appendFile(
      first.filePath,
      JSON.stringify({ type: "message", message: { role: "assistant", content: "reply" } }) + "\n",
    );
    const second = await writeSessionFile("burst-b" + suffix, "second");
    await writeSessionFile("unrelated" + suffix);
    const harness = await Harness.create([], true);
    const notify = startArchiveListener(harness);
    try {
      const paths = [first.filePath, second.filePath, path.join(stateDir, "missing" + suffix)];
      for (let i = 0; i < 200; i++) {
        const file = paths[i % paths.length];
        assert.isDefined(file);
        notify(file);
      }
      await harness.waitForSessionSync();
      expect(harness.corpusListCalls).toBe(1);
      expect(harness.getPendingArchiveFiles()).toEqual([first.filePath, second.filePath]);
      await flushSessionSync(harness, 31_000);
      expect(harness.indexedContents).toEqual(["User: first\nAssistant: reply", "User: second"]);
    } finally {
      harness.stopTranscriptListener();
    }
  });

  it("checks arrivals during discovery in a second batch and ignores results after stop", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const suffix = ".jsonl.deleted.2026-08-01T11-00-00.000Z";
    const first = await writeSessionFile("early" + suffix);
    const later = await writeSessionFile("later" + suffix);
    const harness = await Harness.create([]);
    const notify = startArchiveListener(harness);
    try {
      harness.afterNextCorpusListForTest(async () => {
        notify(later.filePath);
        notify(later.filePath);
      });
      notify(first.filePath);
      await harness.waitForSessionSync();
      expect(harness.corpusListCalls).toBe(2);
      expect(harness.getPendingArchiveFiles()).toEqual([first.filePath, later.filePath]);
      const stopped = await writeSessionFile("stopped" + suffix);
      harness.afterNextCorpusListForTest(async () => harness.stopTranscriptListener());
      notify(stopped.filePath);
      await harness.waitForSessionSync();
      expect(harness.getPendingArchiveFiles()).not.toContain(stopped.filePath);
      await flushSessionSync(harness, 31_000);
      expect(harness.syncCalls).toEqual([]);
    } finally {
      harness.stopTranscriptListener();
    }
  });

  it("admits one operation for a burst while the manager is busy", async () => {
    const file = await writeSessionFile("queued.jsonl.deleted.2026-08-01T11-00-00.000Z");
    const harness = await Harness.create([]);
    const notify = startArchiveListener(harness);
    const gate = Promise.withResolvers<void>();
    const admit = harness["withManagerOperation"].bind(harness);
    const background = harness["runInBackgroundContext"];
    let settled = false;
    let tracked: Promise<void> | undefined;
    Object.defineProperty(harness, "runInBackgroundContext", {
      value: <T>(run: () => T) => {
        const work = background(run);
        tracked = Promise.resolve(work).then(() => {
          settled = true;
        });
        return work;
      },
    });
    let admissions = 0;
    harness["withManagerOperation"] = async (run) => {
      admissions++;
      await gate.promise;
      return admit(run);
    };
    try {
      notify(file.filePath);
      notify(path.relative(process.cwd(), file.filePath));
      for (let i = 2; i < 200; i++) {
        notify(path.join(stateDir, `missing-${i}.jsonl`));
      }
      await Promise.resolve();
      expect(settled).toBe(false);
      gate.resolve();
      await tracked;
      expect(settled).toBe(true);
      expect(admissions).toBe(1);
      expect(harness.corpusListCalls).toBe(1);
      expect(harness.getPendingArchiveFiles()).toEqual([file.filePath]);
    } finally {
      gate.resolve();
      harness.stopTranscriptListener();
    }
  });

  it("accepts the next file notification after background dispatch refuses work", async () => {
    const harness = await Harness.create([]);
    const notify = startArchiveListener(harness);
    const file = await writeSessionFile("accepted.jsonl.deleted.2026-08-01T11-00-00.000Z");
    const background = harness["runInBackgroundContext"];
    Object.defineProperty(harness, "runInBackgroundContext", {
      configurable: true,
      value: () => {
        Object.defineProperty(harness, "runInBackgroundContext", { value: background });
        throw new Error("background dispatch refused");
      },
    });
    try {
      notify(path.join(stateDir, "refused.jsonl"));
      notify(file.filePath);
      await harness.waitForSessionSync();
      expect(harness.getPendingArchiveFiles()).toEqual([file.filePath]);
    } finally {
      harness.stopTranscriptListener();
    }
  });

  it("drains notifications received while the manager operation settles", async () => {
    const file = await writeSessionFile("settling.jsonl.deleted.2026-08-01T11-00-00.000Z");
    const harness = await Harness.create([]);
    const notify = startArchiveListener(harness);
    const foreground = new AsyncLocalStorage<string>();
    const dispatchContexts: (string | undefined)[] = [];
    const secondListing = Promise.withResolvers<void>();
    const background = harness["runInBackgroundContext"];
    Object.defineProperty(harness, "runInBackgroundContext", {
      value: <T>(run: () => T) => {
        dispatchContexts.push(foreground.getStore());
        return background(run);
      },
    });
    const admit = harness["withManagerOperation"].bind(harness);
    harness["withManagerOperation"] = async (run) => {
      const result = await admit(run);
      harness["withManagerOperation"] = admit;
      harness.afterNextCorpusListForTest(async () => secondListing.resolve());
      notify(file.filePath);
      return result;
    };
    try {
      foreground.run("chat", () => notify(path.join(stateDir, "missing.jsonl")));
      await secondListing.promise;
      await harness.waitForSessionSync();
      expect(harness.getPendingArchiveFiles()).toEqual([file.filePath]);
      expect(harness.corpusListCalls).toBe(2);
      expect(dispatchContexts).toEqual(["chat", undefined]);
    } finally {
      harness.stopTranscriptListener();
    }
  });

  it("does not schedule an identity when the listener stops before background dispatch", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const harness = await Harness.create([]);
    const notify = startArchiveListener(harness);
    const background = harness["runInBackgroundContext"];
    Object.defineProperty(harness, "runInBackgroundContext", {
      value: <T>(run: () => T) => {
        harness.stopTranscriptListener();
        return background(run);
      },
    });
    notify("unused.jsonl", {
      agentId: "main",
      sessionId: "stopped",
      sessionKey: "agent:main:chat:stopped",
    });
    await flushSessionSync(harness, 31_000);
    expect(harness.syncCalls).toEqual([]);
    expect(harness.corpusListCalls).toBe(0);
  });

  it("falls back to the session file when the identity cannot be resolved", async () => {
    const file = await writeSessionFile("fallback.jsonl.deleted.2026-08-01T11-00-00.000Z");
    const harness = await Harness.create([]);
    const notify = startArchiveListener(harness);
    try {
      notify(file.filePath, {
        agentId: "other",
        sessionId: "fallback",
        sessionKey: "agent:other:chat:fallback",
      });
      await harness.waitForSessionSync();
      expect(harness.getPendingArchiveFiles()).toEqual([file.filePath]);
    } finally {
      harness.stopTranscriptListener();
    }
  });

  it("does not retry failed listings or suppress the next notification", async () => {
    const file = await writeSessionFile("retry.jsonl.deleted.2026-08-01T11-00-00.000Z");
    const harness = await Harness.create([]);
    const notify = startArchiveListener(harness);
    const list = vi
      .spyOn(memorySessions, "listSessionTranscriptCorpusEntriesForAgent")
      .mockRejectedValueOnce(new Error("temporary inventory failure"))
      .mockRejectedValueOnce(new Error("still unavailable"));
    try {
      for (const count of [1, 2]) {
        notify(file.filePath);
        await harness.waitForSessionSync();
        expect(list).toHaveBeenCalledTimes(count);
        expect(harness.getPendingArchiveFiles()).toEqual([]);
      }
      notify(file.filePath);
      await harness.waitForSessionSync();
      expect(harness.getPendingArchiveFiles()).toEqual([file.filePath]);
    } finally {
      harness.stopTranscriptListener();
      list.mockRestore();
    }
  });

  it("recovers missed archive notifications during periodic reconciliation", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const file = await writeSessionFile("recover.jsonl.deleted.2026-08-01T11-00-00.000Z");
    const harness = await Harness.create([], true);
    const notify = startArchiveListener(harness);
    const list = vi
      .spyOn(memorySessions, "listSessionTranscriptCorpusEntriesForAgent")
      .mockRejectedValueOnce(new Error("inventory unavailable"))
      .mockRejectedValueOnce(new Error("still unavailable"));
    try {
      notify(file.filePath);
      await harness.waitForSessionSync();
      notify(file.filePath);
      await harness.waitForSessionSync();
      expect(list).toHaveBeenCalledTimes(2);
      expect(harness.getPendingArchiveFiles()).toEqual([]);
      await flushSessionSync(harness, 300_000);
      expect(harness.indexedContents).toEqual(["User: startup catchup"]);
      notify(file.filePath);
      await harness.waitForSessionSync();
      expect(harness.getPendingArchiveFiles()).toEqual([file.filePath]);
    } finally {
      harness.stopTranscriptListener();
      list.mockRestore();
    }
  });

  it("indexes a real SQLite delete archive through the transcript listener", async () => {
    vi.useFakeTimers();
    const session = await writeSqliteSession({ content: "lifecycle archive memory" });
    const harness = await Harness.create([], true);
    harness.startTranscriptListener();

    try {
      await expect(
        deleteSessionEntry({
          agentId: "main",
          archiveTranscript: true,
          expectedSessionId: session.sessionId,
          sessionKey: session.sessionKey,
          storePath: session.storePath,
        }),
      ).resolves.toBe(true);
      await harness.waitForSessionSync();
      expect(harness.getPendingArchiveFiles()).toHaveLength(1);

      await flushSessionSync(harness, 31_000);

      expect(harness.indexedPaths).toHaveLength(1);
      expect(harness.indexedPaths[0]).toMatch(
        /^sessions\/main\/thread\.jsonl\.deleted\..+(?:\.zst)?$/,
      );
      expect(harness.indexedContents).toEqual(["User: lifecycle archive memory"]);
    } finally {
      harness.stopTranscriptListener();
    }
  });

  it.each(["thread.trajectory.jsonl.reset.2026-06-23T10-00-00.000Z.zst"])(
    "ignores non-corpus session artifact updates for %s",
    async (fileName) => {
      vi.useFakeTimers();
      const session = await writeSessionFile(fileName);
      const harness = await Harness.create([], true);
      const notify = startArchiveListener(harness);
      try {
        notify(session.filePath);
        await harness.waitForSessionSync();
        await flushSessionSync(harness, 31_000);

        expect([harness.getPendingArchiveFiles(), harness.getDirtyArchiveFiles()]).toEqual([
          [],
          [],
        ]);
        expect([harness.syncCalls, harness.indexedPaths]).toEqual([[], []]);
      } finally {
        harness.stopTranscriptListener();
      }
    },
  );
});
