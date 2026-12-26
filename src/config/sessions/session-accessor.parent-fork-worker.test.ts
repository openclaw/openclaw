import path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createSessionEntryWithTranscript } from "./session-accessor.entry-mutation.js";
import { loadSessionEntry, replaceSessionEntry } from "./session-accessor.sqlite-entry.js";
import { forkSessionEntryFromParentTargetWithPatch } from "./session-accessor.sqlite-parent-session.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-parent-fork-worker-");

it("forks 512 MiB historical bodies within the production worker heap and confirms the copy", async () => {
  const storePath = path.join(sessionDirs.make(), "large.sqlite");
  const parentKey = "agent:main:large-parent";
  const childKey = "agent:main:large-child";
  const parentScope = { agentId: "main", sessionKey: parentKey, storePath };
  await replaceSessionEntry(parentScope, {
    sessionId: "large-parent",
    updatedAt: 1,
  });
  const count = 8192;
  const content = "x".repeat(64 * 1024);
  function* events() {
    yield { type: "session", version: 3, id: "large-parent", timestamp: "2026-09-15T00:00:00Z" };
    for (let index = 0; index < count; index++) {
      const last = index === count - 1;
      if (last) {
        yield {
          type: "compaction",
          id: "cut",
          parentId: "event-" + (index - 1),
          firstKeptEntryId: "event-0",
          summary: "Earlier",
          tokensBefore: 100,
        };
      }
      yield {
        type: "message",
        id: "event-" + index,
        parentId: index === 0 ? null : last ? "cut" : "event-" + (index - 1),
        message: { role: "assistant", content, usage: { input: 10, output: 10 } },
      };
    }
  }
  runOpenClawAgentWriteTransaction(
    (database) => {
      appendTranscriptEventsInTransaction(
        database,
        { agentId: "main", path: storePath, sessionKey: parentKey, sessionId: "large-parent" },
        events(),
      );
    },
    { agentId: "main", path: storePath },
  );
  const parent = loadSessionEntry(parentScope);
  const result = await forkSessionEntryFromParentTargetWithPatch({
    agentId: "main",
    contextOnly: true,
    storePath,
    parentTarget: { canonicalKey: parentKey, storeKeys: [parentKey] },
    sessionTarget: { canonicalKey: childKey, storeKeys: [childKey] },
    fallbackEntry: { sessionId: "", updatedAt: 1 },
  });
  expect(result.status).toBe("forked");
  if (result.status !== "forked") {
    throw new Error("expected fork");
  }
  const database = openOpenClawAgentDatabase({ agentId: "main", path: storePath });
  expect(
    database.db
      .prepare("SELECT COUNT(*) AS count FROM transcript_events WHERE session_id = ?")
      .get(result.fork.sessionId)?.count,
  ).toBe(count + 2);
  expect(
    readTranscriptEventAtSeqInTransaction(database, result.fork.sessionId, 0)?.event,
  ).toMatchObject({
    inheritedThrough: ["event-" + (count - 1)],
  });
  expect(result.decision).toMatchObject({ status: "fork", parentTokens: 20 });
  for (const [seq, index] of [
    [1, 0],
    [count + 1, count - 1],
  ] as const) {
    expect(
      readTranscriptEventAtSeqInTransaction(database, result.fork.sessionId, seq)?.event,
    ).toMatchObject({
      id: "event-" + index,
      message: { role: "assistant", content, usage: { input: 10, output: 10 } },
    });
  }
  expect(loadSessionEntry(parentScope)).toEqual(parent);
});

it("publishes a prepared fork larger than the worker heap exactly once", async () => {
  const storePath = path.join(sessionDirs.make(), "prepared.sqlite");
  const sessionId = "prepared-child";
  const scope = { agentId: "main", sessionKey: "agent:main:prepared-child", storePath };
  const count = 160;
  const details = () => Array.from({ length: 100_000 }, () => ({}));
  const entry = { sessionId, updatedAt: 1 };
  const header = { type: "session", version: 3, id: sessionId, parentSession: "parent" };
  const event = (index: number) => ({
    type: "custom",
    customType: "fork-details",
    id: `event-${index}`,
    parentId: index === 0 ? null : `event-${index - 1}`,
    get data() {
      return details();
    },
  });
  let committed = 0;
  const result = await createSessionEntryWithTranscript(
    scope,
    () => ({
      ok: true,
      entry,
      transcriptEvents: [header, ...Array.from({ length: count }, (_, index) => event(index))],
    }),
    { onLifecycleCommitted: () => committed++ },
  );
  expect(result.ok).toBe(true);
  expect(committed).toBe(1);
  expect(loadSessionEntry(scope)?.sessionId).toBe(sessionId);
  const database = openOpenClawAgentDatabase({ agentId: "main", path: storePath });
  const ids = database.db
    .prepare(
      "SELECT event_id AS id FROM transcript_event_identities WHERE session_id = ? ORDER BY seq",
    )
    .all(sessionId)
    .map((row) => row.id);
  expect(ids).toEqual([
    sessionId,
    ...Array.from({ length: count }, (_, index) => `event-${index}`),
  ]);
  const last = readTranscriptEventAtSeqInTransaction(database, sessionId, count)?.event;
  expect(JSON.stringify(last)).toBe(JSON.stringify(event(count - 1)));
});
