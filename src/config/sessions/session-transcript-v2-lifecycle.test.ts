import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import type { TranscriptV2Database } from "../../state/openclaw-agent-transcript-v2-schema.js";
import { appendTranscriptMessage, replaceSessionEntry } from "./session-accessor.js";
import { resolveSqliteTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { resolveSessionColdArchivePath } from "./session-cold-storage-codec.js";
import { restoreSessionColdTranscriptInWorker } from "./session-cold-storage-restore.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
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
import { messageEvent } from "./transcript-message.test-support.js";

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
  const reader = getNodeSqliteKysely<TranscriptV2Database>(db);
  return {
    heads: executeSqliteQuerySync(
      db,
      reader
        .selectFrom("transcript_v2_heads")
        .select(["session_id", "next_seq"])
        .orderBy("session_id"),
    ).rows,
    owners: executeSqliteQuerySync(
      db,
      reader
        .selectFrom("transcript_v2_spans")
        .select("session_id")
        .distinct()
        .orderBy("session_id"),
    ).rows.map((row) => row.session_id),
    cells: executeSqliteQuerySync(
      db,
      reader.selectFrom("transcript_v2_cells").select("seq").orderBy("seq"),
    ).rows.map((row) => row.seq),
  };
}

async function forkFixture(extraParentMessages = 0) {
  const parent = { storePath, sessionKey: "agent:main:source", sessionId: "source" };
  const child = { storePath, sessionKey: "agent:main:child", sessionId: "child" };
  const shared = messageEvent("question", null, {
    role: "user",
    content: "shared marker ".repeat(300),
  });
  const seed = async (scope: typeof parent, content: string, transcriptSourceId?: string) => {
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
    runOpenClawAgentWriteTransaction(
      (owner) => {
        appendTranscriptEventsInTransaction(owner, resolved, events, {
          transcriptStorage: "v2",
          transcriptSourceId,
        });
      },
      { agentId: "main", path: database().path },
    );
    return events;
  };
  const sourceHistory = await seed(parent, "parent only");
  const childHistory = await seed(child, "child only", parent.sessionId);
  const options = { agentId: "main", path: database().path };
  await waitForSessionTranscriptIndexReconcile(options);
  expect(layout().cells).toEqual([
    1,
    2,
    2,
    ...Array.from({ length: extraParentMessages }, (_, i) => i + 3),
  ]);
  await replaceSessionEntry(
    { storePath, sessionKey: parent.sessionKey },
    { sessionId: "replacement", updatedAt: Date.now() },
  );
  setTranscriptActivity(options, parent.sessionId, 1);
  return { parent, child, sourceHistory, childHistory };
}

it("archives V2 history, reclaims only the cold owner's cells and restores writable V2 history", async () => {
  const { parent, child, sourceHistory, childHistory } = await forkFixture();
  expect(
    await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) }),
  ).toMatchObject({ archivedTranscripts: 1 });
  expect(layout()).toEqual({
    heads: [
      { session_id: "child", next_seq: 3 },
      { session_id: "source", next_seq: 3 },
    ],
    owners: ["child"],
    cells: [1, 2],
  });
  expect(await loadSessionTranscriptEvents(parent)).toEqual(sourceHistory);
  expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
  await restoreSessionColdTranscript(parent);
  expect(await loadSessionTranscriptEvents(parent)).toEqual(sourceHistory);
  expect(layout()).toMatchObject({ owners: ["child", "source"], cells: [1, 1, 2, 2] });
  await appendTranscriptMessage(parent, { message: { role: "user", content: "after restore" } });
  expect((await loadSessionTranscriptEvents(parent)).at(-1)).toMatchObject({
    message: { content: "after restore" },
  });
  expect(layout().cells).toEqual([1, 1, 2, 2, 3]);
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
  expect(layout()).toEqual({
    heads: [{ session_id: "child", next_seq: 3 }],
    owners: ["child"],
    cells: [1, 2],
  });
  expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
});

it("recovers after a partial V2 restore without publishing the prefix or leaking replayed cells", async () => {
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
  expect(partial.cells.length).toBeGreaterThan(2);
  expect(partial.cells.length).toBeLessThan(sourceHistory.length + 1);
  expect(await loadSessionTranscriptEvents(parent)).toEqual(sourceHistory);
  expect(await loadSessionTranscriptEvents(child)).toEqual(childHistory);
  await restoreSessionColdTranscript(parent);
  expect(readSessionColdTranscript(database().db, parent.sessionId)).toBeUndefined();
  expect(layout().cells).toEqual([1, 1, 2, 2, ...Array.from({ length: 300 }, (_, i) => i + 3)]);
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
