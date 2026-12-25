import { afterEach, expect, it } from "vitest";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { TRANSCRIPT_V2_MIN_READER } from "../../state/openclaw-agent-transcript-v2-schema.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  appendTranscriptMessage,
  forkSessionAtMessage,
  forkSessionEntryFromParentTarget,
  forkSessionFromParentTranscript,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "./session-accessor.js";
import { prepareSessionForkTranscript } from "./session-accessor.sqlite-parent-session.js";
import { replaceSqliteTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import {
  transcriptScope,
  withTranscriptDatabase,
} from "./session-transcript-fixture.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { hasTranscriptV2Storage, isTranscriptV2 } from "./transcript-v2-read.js";

afterEach(() => clearRuntimeConfigSnapshot());

const choose = (transcriptStorage?: "v1" | "v2") =>
  setRuntimeConfigSnapshot(transcriptStorage ? { session: { transcriptStorage } } : {});

type Scope = ReturnType<typeof transcriptScope>;

async function startChat(scope: Scope) {
  await replaceSessionEntry(scope, {
    sessionId: scope.sessionId,
    lifecycleRevision: "one",
    updatedAt: Date.now(),
  });
  for (const [index, role] of ["user", "assistant", "user", "assistant"].entries()) {
    await appendTranscriptMessage(scope, {
      eventId: scope.sessionId + "-" + String(index),
      message: { role, content: role + " " + String(index) },
    });
  }
  await waitForSessionTranscriptIndexReconcile({ agentId: "main", path: scope.storePath });
}

const format = (scope: Scope, sessionId = scope.sessionId) =>
  isTranscriptV2(
    openOpenClawAgentDatabase({ agentId: "main", path: scope.storePath }).db,
    sessionId,
  )
    ? "v2"
    : "v1";

const owners = (scope: Scope, sessionId: string) => {
  const { db } = openOpenClawAgentDatabase({ agentId: "main", path: scope.storePath });
  return hasTranscriptV2Storage(db)
    ? db
        .prepare("SELECT DISTINCT owner_id FROM transcript_v2_ranges WHERE session_id = ?")
        .all(sessionId)
        .map((row) => row.owner_id)
    : [];
};

it("stores a chat that starts with a message in the configured format and never changes it", () =>
  withTranscriptDatabase("old", async ({ scope: old }) => {
    const fresh = transcriptScope(old.env, "fresh", old.storePath);
    choose();
    await startChat(old);
    choose("v2");
    await startChat(fresh);
    expect([format(old), format(fresh)]).toEqual(["v1", "v2"]);

    const rewritten = await loadTranscriptEvents(old);
    runOpenClawAgentWriteTransaction(
      (database) => replaceSqliteTranscriptEventsInTransaction(database, old, rewritten),
      { agentId: "main", path: old.storePath },
    );
    choose("v1");
    await appendTranscriptMessage(fresh, { message: { role: "user", content: "still shared" } });
    expect([format(old), format(fresh)]).toEqual(["v1", "v2"]);
    expect(await loadTranscriptEvents(old)).toEqual(rewritten);
  }));

it("lets older builds open a database until it can hold V2 chats", () =>
  withTranscriptDatabase("old", async ({ scope: old }) => {
    const oldestReader = (path = old.storePath) => {
      const row = openOpenClawAgentDatabase({ agentId: "main", path })
        .db.prepare("SELECT coalesce(min_reader, schema_version) AS oldest FROM schema_meta")
        .get();
      return row?.oldest;
    };
    choose();
    await startChat(old);
    expect(oldestReader()).toBeLessThan(TRANSCRIPT_V2_MIN_READER);
    choose("v2");
    await startChat(transcriptScope(old.env, "fresh", old.storePath));
    expect(oldestReader()).toBe(TRANSCRIPT_V2_MIN_READER);
    choose("v1");
    await closeOpenClawAgentDatabasesAsync();
    expect(oldestReader()).toBe(TRANSCRIPT_V2_MIN_READER);
    choose("v2");
    expect(oldestReader(old.storePath + ".new.sqlite")).toBe(TRANSCRIPT_V2_MIN_READER);
  }));

it("shares history through every fork route once new chats use V2", () =>
  withTranscriptDatabase("parent", async ({ scope: parent }) => {
    choose("v2");
    await startChat(parent);
    const child = (id: string) => ({ canonicalKey: "agent:main:" + id, storeKeys: [] });
    const direct = await forkSessionFromParentTranscript({
      agentId: "main",
      parentEntry: { sessionId: parent.sessionId, updatedAt: Date.now() },
      parentSessionKey: parent.sessionKey,
      sessionKey: "agent:main:direct",
      storePath: parent.storePath,
    });
    expect.assert(direct.status === "created");
    const thread = await forkSessionEntryFromParentTarget({
      agentId: "main",
      storePath: parent.storePath,
      parentTarget: { ...child("parent"), storeKeys: [parent.sessionKey] },
      sessionTarget: { ...child("thread"), storeKeys: ["agent:main:thread"] },
      fallbackEntry: { sessionId: "", updatedAt: 2 },
    });
    expect.assert(thread.status === "forked");
    const message = await forkSessionAtMessage(
      {
        agentId: "main",
        entryId: "parent-2",
        sessionKey: parent.sessionKey,
        storePath: parent.storePath,
        targetKey: "agent:main:message",
      },
      { sessionId: "parent", lifecycleRevision: loadSessionEntry(parent)!.lifecycleRevision },
    );
    expect.assert(message.status === "created");
    const forks = [direct.transcript.sessionId, thread.fork.sessionId, message.entry.sessionId];
    expect(forks.map((id) => [format(parent, id), owners(parent, id)])).toEqual(
      forks.map(() => ["v2", ["parent"]]),
    );
  }));

it("shares the whole history with a side chat instead of copying its recent context", () =>
  withTranscriptDatabase("parent", async ({ scope: parent }) => {
    choose("v2");
    await startChat(parent);
    const side = await prepareSessionForkTranscript({
      agentId: "main",
      contextOnly: true,
      parentEntry: { sessionId: parent.sessionId, updatedAt: Date.now() },
      parentSessionKey: parent.sessionKey,
      sessionKey: "agent:main:side",
      storePath: parent.storePath,
    });
    expect.assert(side.status === "prepared");
    expect(side.sharedFork?.sourceSessionId).toBe("parent");
    expect(side.events).toHaveLength(1);
  }));

it("copies the history when new chats use V1, even from a V2 chat", () =>
  withTranscriptDatabase("parent", async ({ scope: parent }) => {
    choose("v2");
    await startChat(parent);
    choose("v1");
    const fork = await forkSessionFromParentTranscript({
      agentId: "main",
      parentEntry: { sessionId: parent.sessionId, updatedAt: Date.now() },
      parentSessionKey: parent.sessionKey,
      sessionKey: "agent:main:copy",
      storePath: parent.storePath,
    });
    expect.assert(fork.status === "created");
    expect(format(parent, fork.transcript.sessionId)).toBe("v1");
    expect(owners(parent, fork.transcript.sessionId)).toEqual([]);
  }));
