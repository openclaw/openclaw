import { StatementSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import {
  createSqliteWorkerOperationAdmission,
  withSqliteWorkerOperationAdmission,
} from "../../infra/sqlite-worker-operation-admission.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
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
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { deleteSqliteSessionStateRows } from "./session-accessor.sqlite-lifecycle-state.js";
import {
  forkSessionEntryFromParentTargetWithPatch,
  prepareSessionForkTranscript,
} from "./session-accessor.sqlite-parent-session.js";
import {
  appendTranscriptEventsInTransaction,
  replaceSqliteTranscriptEventsInTransaction,
} from "./session-accessor.sqlite-transcript-store.js";
import { commitParentFork, readSharedParentFork } from "./session-parent-fork.worker.js";
import { commitSharedSessionFork, prepareSharedSessionFork } from "./session-shared-fork.js";
import {
  transcriptScope,
  withTranscriptDatabase,
} from "./session-transcript-fixture.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { hasTranscriptV2Storage, isTranscriptV2 } from "./transcript-v2-read.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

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

it("forks a long chat automatically without opening its older messages", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    choose("v2");
    await startChat(parent);
    const messages = Array.from({ length: 80 }, (_, index) =>
      messageEvent("later-" + index, index ? "later-" + (index - 1) : "parent-3", {
        role: index % 2 ? "assistant" : "user",
        content: "later " + index,
        ...(index % 2 ? { usage: { input: 100, output: 10, totalTokens: 110 } } : {}),
      }),
    );
    runOpenClawAgentWriteTransaction(
      (writer) => appendTranscriptEventsInTransaction(writer, parent, messages),
      { agentId: "main", path: parent.storePath },
    );
    await waitForSessionTranscriptIndexReconcile({ agentId: "main", path: parent.storePath });
    database.db
      .prepare(
        "UPDATE transcript_events SET event_json = 'unreadable', event_zstd = NULL WHERE session_id = 'parent' AND seq = 1",
      )
      .run();
    const parentEntry = { sessionId: parent.sessionId, updatedAt: Date.now() };
    const direct = await forkSessionFromParentTranscript({
      agentId: "main",
      parentEntry,
      parentSessionKey: parent.sessionKey,
      sessionKey: "agent:main:direct",
      storePath: parent.storePath,
    });
    expect.assert(direct.status === "created");
    const child = await forkSessionEntryFromParentTargetWithPatch({
      agentId: "main",
      contextOnly: true,
      storePath: parent.storePath,
      parentTarget: { canonicalKey: parent.sessionKey, storeKeys: [parent.sessionKey] },
      sessionTarget: { canonicalKey: "agent:main:sub", storeKeys: ["agent:main:sub"] },
      fallbackEntry: { sessionId: "", updatedAt: 2 },
    });
    expect.assert(child.status === "forked");
    const limited = (maxTokens: number) =>
      prepareSessionForkTranscript({
        agentId: "main",
        parentEntry,
        parentSessionKey: parent.sessionKey,
        sessionKey: "agent:main:limited",
        storePath: parent.storePath,
        enforceTokenLimit: true,
        maxTokens,
      });
    expect(await limited(50)).toMatchObject({ status: "too-large" });
    expect(await limited(5_000)).toMatchObject({
      status: "prepared",
      sharedFork: { sourceSessionId: "parent" },
    });
    for (const id of [direct.transcript.sessionId, child.fork.sessionId]) {
      expect(owners(parent, id)).toEqual(["parent"]);
    }
  }));

it("walks the parent's history before the write transaction of an automatic fork", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    choose("v2");
    await startChat(parent);
    const options = { agentId: "main", path: parent.storePath };
    const prepare = (targetSessionId: string) => {
      const shared = readSharedParentFork(
        {
          sessionKey: parent.sessionKey,
          sessionId: parent.sessionId,
          parentSessionFile: "parent",
          targetSessionId,
        },
        { open: () => database },
      );
      expect.assert(shared && "sharedFork" in shared);
      return { ...shared, targetSessionId };
    };
    const historyWalks = (shared: ReturnType<typeof prepare>) => {
      const observer = observeSqliteReadSql(StatementSync.prototype);
      try {
        commitParentFork(
          {
            kind: "transcript",
            agentId: "main",
            params: {
              parentEntry: { sessionId: parent.sessionId, updatedAt: 1 },
              parentSessionKey: parent.sessionKey,
              sessionKey: "agent:main:" + shared.targetSessionId,
              storePath: parent.storePath,
            },
            parentSessionFile: "parent",
            shared,
          },
          {
            options,
            open: () => database,
            admit() {},
            writeTransaction: (operationLabel, _owner, write) =>
              runOpenClawAgentWriteTransaction(
                (writer) => {
                  const admission = createSqliteWorkerOperationAdmission((_request, grant) =>
                    grant(),
                  );
                  return withSqliteWorkerOperationAdmission({ port: admission.port }, () =>
                    write(writer),
                  );
                },
                options,
                { operationLabel },
              ),
          },
        );
      } finally {
        observer.restore();
      }
      return observer.queries.filter((query) => /\blag\(|count\(\*\)/u.test(query)).length;
    };

    const prepared = prepare("prepared");
    expect(historyWalks(prepared)).toBe(0);
    expect(owners(parent, "prepared")).toEqual(["parent"]);

    const stale = prepare("stale");
    const rewritten = (await loadTranscriptEvents(parent)).slice(0, 3);
    runOpenClawAgentWriteTransaction(
      (writer) => replaceSqliteTranscriptEventsInTransaction(writer, parent, rewritten),
      options,
    );
    await waitForSessionTranscriptIndexReconcile(options);
    expect(historyWalks(stale)).toBeGreaterThan(0);
    const child = transcriptScope(parent.env, "stale", parent.storePath);
    expect((await loadTranscriptEvents(child)).slice(1)).toEqual(rewritten.slice(1));
  }));

it("reads a reused session ID by the way its new chat is stored, even before it is saved", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    choose("v2");
    await startChat(parent);
    const reused = transcriptScope(parent.env, "reused", parent.storePath);
    const count = () =>
      executeSqliteQuerySync(
        database.db,
        getTranscriptKysely<DB>(database.db)
          .selectFrom("transcript_events")
          .select("seq")
          .where("session_id", "=", "reused"),
      ).rows.length;
    await startChat(reused);
    expect(count()).toBe(5);
    runOpenClawAgentWriteTransaction(
      (writer) => {
        deleteSqliteSessionStateRows(writer, "reused");
        expect(count()).toBe(0);
        const shared = prepareSharedSessionFork(writer, {
          sessionKey: parent.sessionKey,
          sessionId: parent.sessionId,
          parentSessionFile: "parent",
          targetSessionId: "reused",
        });
        expect.assert(shared);
        writeSessionEntry(writer, reused.sessionKey, { sessionId: "reused", updatedAt: 1 });
        commitSharedSessionFork(writer, reused, shared.events, shared.sharedFork);
        expect(count()).toBe(5);
      },
      { agentId: "main", path: parent.storePath },
    );
    expect(owners(parent, "reused")).toEqual(["parent"]);
    expect(count()).toBe(5);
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
