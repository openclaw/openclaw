import fs from "node:fs/promises";
import { expect, it } from "vitest";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { appendTranscriptMessage, replaceSessionEntry } from "./session-accessor.js";
import { deleteSqliteSessionStateRows } from "./session-accessor.sqlite-lifecycle-state.js";
import { resolveSqliteTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { resolveSessionColdArchivePath } from "./session-cold-storage-codec.js";
import { restoreSessionColdTranscriptInWorker } from "./session-cold-storage-restore.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { sweepSessionColdInTransaction } from "./session-cold-storage-worker.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "./session-cold-storage.js";
import { maintenanceConfig, setTranscriptActivity } from "./session-cold-storage.test-support.js";
import { installHistoryBudgetState } from "./session-history-budget-state.test-support.js";
import { createSessionHistoryBudgetFixture } from "./session-history-budget.test-support.js";
import { enforceSqliteSessionHistoryDiskBudget } from "./session-history-eviction.js";
import { loadSessionTranscriptEvents } from "./session-transcript-events.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { searchSessionTranscripts } from "./session-transcript-search.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { appendSharedFork } from "./transcript-v2-fork.test-support.js";
import { assertTranscriptV2Coverage } from "./transcript-v2-read.js";

let storePath: string;
let tempDir: string;
installHistoryBudgetState("session-v2-life-", (_state, dir, store) => {
  storePath = store;
  tempDir = dir;
});
const { database, sessionExists } = createSessionHistoryBudgetFixture(() => ({
  storePath,
  tempDir,
}));

function layout() {
  const { db } = database();
  const rows = (sql: string) => db.prepare(sql).all();
  return {
    heads: rows("SELECT session_id FROM transcript_v2_heads ORDER BY session_id").map(
      (row) => row.session_id,
    ),
    ranges: rows(
      "SELECT session_id, owner_id, first_seq, end_seq FROM transcript_v2_ranges ORDER BY session_id",
    ),
    payloads: rows(
      "SELECT session_id, seq FROM transcript_events WHERE seq > 0 AND (event_json IS NOT NULL OR event_zstd IS NOT NULL) ORDER BY session_id, seq",
    ).map((row) => String(row.session_id) + ":" + String(row.seq)),
  };
}

async function forkFixture(extraParentMessages = 0) {
  const parent = { storePath, sessionKey: "agent:main:source", sessionId: "source" };
  const child = { storePath, sessionKey: "agent:main:child", sessionId: "child" };
  const shared = messageEvent("question", null, {
    role: "user",
    content: "shared marker ".repeat(300),
  });
  const seed = async (scope: typeof parent, content: string, source?: typeof parent) => {
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: Date.now() });
    const resolved = resolveSqliteTranscriptScope(scope);
    const events = [
      { type: "session", id: scope.sessionId, version: 3 },
      shared,
      messageEvent("answer", "question", { role: "assistant", content }),
      ...Array.from({ length: scope === parent ? extraParentMessages : 0 }, (_, i) =>
        messageEvent(`extra-${i}`, i ? `extra-${i - 1}` : "answer", {
          role: "user",
          content: `Parent history ${i}`,
        }),
      ),
    ];
    if (source) {
      appendSharedFork(database(), source.sessionId, resolved, events[0]!, 1);
    }
    runOpenClawAgentWriteTransaction(
      (owner) => {
        appendTranscriptEventsInTransaction(owner, resolved, source ? events.slice(2) : events, {
          transcriptStorage: "v2",
        });
      },
      { agentId: "main", path: database().path },
    );
    return events;
  };
  const sourceHistory = await seed(parent, "parent only");
  const options = { agentId: "main", path: database().path };
  await waitForSessionTranscriptIndexReconcile(options);
  const childHistory = await seed(child, "child only", parent);
  await waitForSessionTranscriptIndexReconcile(options);
  expect(layout().ranges).toEqual([
    { session_id: "child", owner_id: "source", first_seq: 1, end_seq: 2 },
  ]);
  await replaceSessionEntry(
    { storePath, sessionKey: parent.sessionKey },
    { sessionId: "replacement", updatedAt: Date.now() },
  );
  setTranscriptActivity(options, parent.sessionId, 1);
  return { parent, child, sourceHistory, childHistory };
}

it("archives V2 history, reclaims only the cold owner's text and restores writable V2 history", async () => {
  const { parent, child, sourceHistory, childHistory } = await forkFixture();
  expect(
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) }),
  ).toMatchObject({ archivedTranscripts: 1 });
  expect(layout()).toEqual({
    heads: ["child", "source"],
    ranges: [],
    payloads: ["child:1", "child:2"],
  });
  expect(await loadSessionTranscriptEvents(parent)).toEqual(sourceHistory);
  expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
  await restoreSessionColdTranscript(parent);
  expect(await loadSessionTranscriptEvents(parent)).toEqual(sourceHistory);
  expect(layout().payloads).toEqual(["child:1", "child:2", "source:1", "source:2"]);
  await appendTranscriptMessage(parent, { message: { role: "user", content: "after restore" } });
  expect((await loadSessionTranscriptEvents(parent)).at(-1)).toMatchObject({
    message: { content: "after restore" },
  });
  expect(layout().payloads).toContain("source:3");
  expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
});

it("evicts a retired V2 window without losing the active fork's shared prefix", async () => {
  const { parent, child, childHistory } = await forkFixture();
  const result = await enforceSqliteSessionHistoryDiskBudget({
    storePath,
    mode: "enforce",
    maintenance: { maxDiskBytes: 1, highWaterBytes: 1 },
  });
  expect(result?.removedEntries).toBe(1);
  expect(sessionExists(parent.sessionId)).toBe(false);
  expect(sessionExists("replacement")).toBe(true);
  expect(layout()).toEqual({ heads: ["child"], ranges: [], payloads: ["child:1", "child:2"] });
  expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
});

it("recovers after a partial V2 restore without publishing the prefix or leaking replayed text", async () => {
  const { parent, child, sourceHistory, childHistory } = await forkFixture(300);
  expect(
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) }),
  ).toMatchObject({ archivedTranscripts: 1 });
  const archive = readSessionColdTranscript(database().db, parent.sessionId);
  expect.assert(archive);
  const plan = {
    kind: "cold-restore" as const,
    sessionId: parent.sessionId,
    archive,
    databaseOptions: { agentId: "main", path: database().path },
  };
  let wroteBatch = false;
  await expect(
    restoreSessionColdTranscriptInWorker(
      plan,
      async (run) => {
        if (wroteBatch) {
          throw new Error("interrupted between V2 batches");
        }
        const result = run();
        wroteBatch = result.restorePending === true && result.restoreCleanupRows === undefined;
        return result;
      },
      () => {},
    ),
  ).rejects.toThrow("interrupted between V2 batches");
  await closeOpenClawAgentDatabasesAsync();
  expect(readSessionColdTranscript(database().db, parent.sessionId)).toEqual(archive);
  const partial = layout();
  expect(partial.payloads.length).toBeGreaterThan(2);
  expect(partial.payloads.length).toBeLessThan(sourceHistory.length + 1);
  expect(await loadSessionTranscriptEvents(parent)).toEqual(sourceHistory);
  expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
  await restoreSessionColdTranscript(parent);
  expect(readSessionColdTranscript(database().db, parent.sessionId)).toBeUndefined();
  expect(layout().payloads).toHaveLength(304);
  expect(await loadSessionTranscriptEvents(parent)).toEqual(sourceHistory);
  expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
});

it("rejects missing V2 archive data without disturbing the surviving hot fork", async () => {
  const { parent, child, sourceHistory, childHistory } = await forkFixture();
  expect(
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) }),
  ).toMatchObject({ archivedTranscripts: 1 });
  const archive = readSessionColdTranscript(database().db, parent.sessionId);
  expect.assert(archive);
  const file = resolveSessionColdArchivePath(database().path, archive.archive_name);
  const held = `${file}.held`;
  const before = layout();
  await fs.rename(file, held);
  try {
    await expect(loadSessionTranscriptEvents(parent)).rejects.toThrow(/missing or unreadable/);
    await expect(restoreSessionColdTranscript(parent)).rejects.toThrow(/missing or unreadable/);
    expect(readSessionColdTranscript(database().db, parent.sessionId)).toEqual(archive);
    expect(layout()).toEqual(before);
    expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
  } finally {
    await fs.rename(held, file);
  }
  await restoreSessionColdTranscript(parent);
  expect(await loadSessionTranscriptEvents(parent)).toEqual(sourceHistory);
  expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
});

it("restores an archived fork with the search text it inherited", async () => {
  const { child, childHistory } = await forkFixture();
  const options = { agentId: "main", path: database().path };
  await replaceSessionEntry(
    { storePath, sessionKey: child.sessionKey },
    { sessionId: "child-replacement", updatedAt: Date.now() },
  );
  setTranscriptActivity(options, child.sessionId, 1);
  expect(
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) }),
  ).toMatchObject({ archivedTranscripts: 2 });
  await restoreSessionColdTranscript(child);
  expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
  const search = database()
    .db.prepare(
      "SELECT m.message_id, c.text FROM session_transcript_fts_rows AS m JOIN session_transcript_fts AS c ON c.rowid = m.id WHERE m.session_id = 'child' ORDER BY m.message_id",
    )
    .all();
  expect(search).toEqual([
    { message_id: "answer", text: "child only" },
    { message_id: "question", text: expect.stringContaining("shared marker") },
  ]);
});

it("restores chats archived before cleanup without damaging the forks that share them", async () => {
  const { parent, child, sourceHistory, childHistory } = await forkFixture(4);
  const options = { agentId: "main", path: database().path };
  const grandchild = { storePath, sessionKey: "agent:main:grandchild", sessionId: "grandchild" };
  await replaceSessionEntry(grandchild, { sessionId: "grandchild", updatedAt: Date.now() });
  appendSharedFork(
    database(),
    child.sessionId,
    resolveSqliteTranscriptScope(grandchild),
    { type: "session", id: "grandchild", version: 3 },
    2,
  );
  await replaceSessionEntry(
    { storePath, sessionKey: child.sessionKey },
    { sessionId: "child-replacement", updatedAt: Date.now() },
  );
  setTranscriptActivity(options, child.sessionId, 1);
  await expect(
    runSessionColdStorageMaintenance({
      config: maintenanceConfig(storePath),
      onProgress({ archivedTranscripts }) {
        if (archivedTranscripts === 2) {
          throw new Error("stopped before cleanup");
        }
      },
    }),
  ).rejects.toThrow("stopped before cleanup");
  for (const { sessionId } of [parent, child]) {
    expect(readSessionColdTranscript(database().db, sessionId)).toBeDefined();
  }
  const liveSearch = async () =>
    (
      await searchSessionTranscripts({
        ...grandchild,
        agentId: "main",
        query: "marker",
        limit: 5,
      })
    ).hits.map((hit) => [hit.sessionId, hit.messageId]);
  const everywhere = async () =>
    (
      await searchSessionTranscripts({
        ...grandchild,
        agentId: "main",
        sessionId: undefined,
        sessionKeys: undefined,
        query: "marker",
        limit: 25,
      })
    ).hits.flatMap((hit) =>
      [hit.sessionId].concat((hit.otherForks ?? []).map((fork) => fork.sessionId)),
    );
  const liveHistory = await loadSessionTranscriptEvents(grandchild);
  expect(liveHistory.slice(1)).toEqual(childHistory.slice(1));
  expect(await liveSearch()).toEqual([["grandchild", "question"]]);
  expect(await everywhere()).toEqual(["grandchild"]);
  const archive = readSessionColdTranscript(database().db, parent.sessionId);
  expect.assert(archive);
  await expect(
    restoreSessionColdTranscriptInWorker(
      {
        kind: "cold-restore",
        sessionId: parent.sessionId,
        archive,
        databaseOptions: options,
      },
      async (run) => {
        if (run().restoreCleanupRows !== undefined) {
          throw new Error("stopped after clearing");
        }
        throw new Error("expected the clearing step first");
      },
      () => {},
    ),
  ).rejects.toThrow("stopped after clearing");
  expect(await liveSearch()).toEqual([["grandchild", "question"]]);
  for (const [scope, history] of [
    [child, childHistory],
    [parent, sourceHistory],
  ] as const) {
    await restoreSessionColdTranscript(scope);
    assertTranscriptV2Coverage(database().db, scope.sessionId);
    expect(await loadSessionTranscriptEvents(scope)).toEqual(history);
    expect(await loadSessionTranscriptEvents(grandchild)).toEqual(liveHistory);
    expect(await liveSearch()).toEqual([["grandchild", "question"]]);
  }
  runOpenClawAgentWriteTransaction((owner) => {
    deleteSqliteSessionStateRows(owner, parent.sessionId);
    deleteSqliteSessionStateRows(owner, child.sessionId);
  }, options);
  expect(await loadSessionTranscriptEvents(grandchild)).toEqual(liveHistory);
  expect(await liveSearch()).toEqual([["grandchild", "question"]]);
});

it("restores a fork whose cleanup stopped partway through its shared history", async () => {
  const { parent, sourceHistory } = await forkFixture(4);
  const options = { agentId: "main", path: database().path };
  const wide = { storePath, sessionKey: "agent:main:wide", sessionId: "wide" };
  await replaceSessionEntry(wide, { sessionId: "wide", updatedAt: Date.now() });
  const header = { type: "session", id: "wide", version: 3 };
  appendSharedFork(database(), parent.sessionId, resolveSqliteTranscriptScope(wide), header, 6);
  await replaceSessionEntry(
    { storePath, sessionKey: wide.sessionKey },
    { sessionId: "wide-replacement", updatedAt: Date.now() },
  );
  setTranscriptActivity(options, wide.sessionId, 1);
  await expect(
    runSessionColdStorageMaintenance({
      config: maintenanceConfig(storePath),
      onProgress({ archivedTranscripts }) {
        if (archivedTranscripts === 2) {
          throw new Error("stopped before cleanup");
        }
      },
    }),
  ).rejects.toThrow("stopped before cleanup");
  runOpenClawAgentWriteTransaction(
    (owner) =>
      sweepSessionColdInTransaction(owner, { sessionId: "wide", afterSeq: -1, maxRows: 3 }),
    options,
  );
  expect(layout().ranges).toContainEqual({
    session_id: "wide",
    owner_id: "source",
    first_seq: 3,
    end_seq: 7,
  });
  await restoreSessionColdTranscript(wide);
  assertTranscriptV2Coverage(database().db, "wide");
  expect(await loadSessionTranscriptEvents(wide)).toEqual([header, ...sourceHistory.slice(1)]);
  await restoreSessionColdTranscript(parent);
  expect(await loadSessionTranscriptEvents(parent)).toEqual(sourceHistory);
});
