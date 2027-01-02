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
import type { AgentWorkerOperationContext } from "../../state/openclaw-agent-operation-context.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  appendTranscriptMessage,
  forkSessionEntryFromParentTarget,
  forkSessionFromParentTranscript,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "./session-accessor.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { deleteSqliteSessionStateRows } from "./session-accessor.sqlite-lifecycle-state.js";
import { mutateSqliteSessionAtMessage } from "./session-accessor.sqlite-message-cut.js";
import {
  forkSessionEntryFromParentTargetWithPatch,
  prepareSessionForkTranscript,
} from "./session-accessor.sqlite-parent-session.js";
import {
  appendTranscriptEventsInTransaction,
  replaceSqliteTranscriptEventsInTransaction,
} from "./session-accessor.sqlite-transcript-store.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "./session-cold-storage.js";
import { maintenanceConfig, setTranscriptActivity } from "./session-cold-storage.test-support.js";
import { readSessionForkPlan } from "./session-fork-plan.js";
import { commitSessionForkMessageCut } from "./session-message-cut.worker.js";
import { capturePreparedTranscriptModelPromptProjection } from "./session-message-rewrite.js";
import { commitParentFork } from "./session-parent-fork.worker.js";
import {
  prepareSharedSessionFork,
  readSharedMessageCutPath,
  readSharedParentFork,
} from "./session-shared-fork-plan.js";
import { commitSharedSessionFork } from "./session-shared-fork.js";
import {
  transcriptScope,
  withTranscriptDatabase,
} from "./session-transcript-fixture.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { hasTranscriptV2Storage, isTranscriptV2 } from "./transcript-v2-read.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

const EXPECTED_V2_READER_FLOOR = 50;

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

const forkOf = (parent: Scope, id: string) =>
  forkSessionFromParentTranscript({
    agentId: "main",
    parentEntry: { sessionId: parent.sessionId, updatedAt: Date.now() },
    parentSessionKey: parent.sessionKey,
    sessionKey: "agent:main:" + id,
    storePath: parent.storePath,
  });

const forkBy = {
  direct: async (parent: Scope) => {
    const fork = await forkOf(parent, "direct");
    expect.assert(fork.status === "created");
    return fork.transcript.sessionId;
  },
  thread: async (parent: Scope) => {
    const target = (id: string) => ({
      canonicalKey: "agent:main:" + id,
      storeKeys: ["agent:main:" + id],
    });
    const thread = await forkSessionEntryFromParentTarget({
      agentId: "main",
      storePath: parent.storePath,
      parentTarget: target(parent.sessionId),
      sessionTarget: target("thread"),
      fallbackEntry: { sessionId: "", updatedAt: 2 },
    });
    expect.assert(thread.status === "forked");
    return thread.fork.sessionId;
  },
  message: async (
    parent: Scope,
    preconditions?: Parameters<typeof mutateSqliteSessionAtMessage>[3],
    lifecycleRevision = loadSessionEntry(parent)!.lifecycleRevision,
  ) => {
    const message = await mutateSqliteSessionAtMessage(
      {
        agentId: "main",
        entryId: parent.sessionId + "-2",
        sessionKey: parent.sessionKey,
        storePath: parent.storePath,
        targetKey: "agent:main:message",
      },
      "fork",
      {
        sessionId: parent.sessionId,
        lifecycleRevision,
      },
      preconditions,
    );
    expect.assert(message.status === "created");
    return message.entry.sessionId;
  },
};

it.each(["direct", "thread", "message"] as const)(
  "converts only the older chat that a %s fork is made from",
  (route) =>
    withTranscriptDatabase("old", async ({ scope: old }) => {
      const other = transcriptScope(old.env, "other", old.storePath);
      choose();
      await startChat(old);
      await startChat(other);
      const history = await loadTranscriptEvents(old);
      choose("v2");
      await startChat(transcriptScope(old.env, "fresh", old.storePath));
      expect([format(old), format(other)]).toEqual(["v1", "v1"]);
      const sessionId = await forkBy[route](old);
      expect([format(old), format(other), owners(old, sessionId)]).toEqual(["v2", "v1", ["old"]]);
      expect(await loadTranscriptEvents(old)).toEqual(history);
      const inherited = route === "message" ? history.slice(1, 3) : history.slice(1);
      const child = { ...old, sessionId, sessionKey: "agent:main:" + route };
      expect((await loadTranscriptEvents(child)).slice(1)).toEqual(inherited);
      runOpenClawAgentWriteTransaction(
        (database) =>
          replaceSqliteTranscriptEventsInTransaction(database, old, history.slice(0, 2)),
        { agentId: "main", path: old.storePath },
      );
      expect(await loadTranscriptEvents(old)).toHaveLength(2);
      expect((await loadTranscriptEvents(child)).slice(1)).toEqual(inherited);
    }),
);

it("leaves an older chat on V1 when its fork is refused", () =>
  withTranscriptDatabase("old", async ({ scope: old }) => {
    choose();
    await startChat(old);
    choose("v2");
    await startChat(transcriptScope(old.env, "fresh", old.storePath));
    const refused = new Error("refused");
    const refuse = () => {
      throw refused;
    };
    await expect(forkBy.message(old, { assertUpstreamCurrent: refuse })).rejects.toBe(refused);
    await expect(forkBy.message(old, { assertForkVisibilityAllowed: refuse })).rejects.toBe(
      refused,
    );
    const { lifecycleRevision } = loadSessionEntry(old)!;
    await replaceSessionEntry(old, {
      sessionId: "old",
      lifecycleRevision: "two",
      updatedAt: Date.now(),
    });
    await expect(forkBy.message(old, {}, lifecycleRevision)).rejects.toThrow();
    expect(format(old)).toBe("v1");
  }));

it("shares an old chat from cold storage once it is restored", () =>
  withTranscriptDatabase("old", async ({ scope: old }) => {
    choose();
    await startChat(old);
    const history = await loadTranscriptEvents(old);
    const options = { agentId: "main", path: old.storePath };
    setTranscriptActivity(options, "old", 1);
    runOpenClawAgentWriteTransaction(
      ({ db }) =>
        db.exec(
          "UPDATE session_nodes SET updated_at = 1, last_activity_at = 1, last_interaction_at = 1",
        ),
      options,
    );
    expect(
      await runSessionColdStorageMaintenance({ config: maintenanceConfig(old.storePath) }),
    ).toMatchObject({ archivedTranscripts: 1 });
    choose("v2");
    await startChat(transcriptScope(old.env, "fresh", old.storePath));
    await restoreSessionColdTranscript(old);
    const fork = await forkOf(old, "fork");
    expect.assert(fork.status === "created");
    expect(owners(old, fork.transcript.sessionId)).toEqual(["old"]);
    expect(await loadTranscriptEvents(old)).toEqual(history);
  }));

it("shares an older chat with two forks at once and copies one that cannot convert", () =>
  withTranscriptDatabase("whole", async ({ scope: whole }) => {
    const trimmed = transcriptScope(whole.env, "trimmed", whole.storePath);
    const misindexed = transcriptScope(whole.env, "misindexed", whole.storePath);
    choose();
    for (const chat of [whole, trimmed, misindexed]) {
      await startChat(chat);
    }
    runOpenClawAgentWriteTransaction(
      ({ db }) => {
        for (const table of ["transcript_event_identities", "transcript_events"]) {
          db.exec(`DELETE FROM ${table} WHERE session_id = 'trimmed' AND seq = 2`);
        }
        db.exec(
          "UPDATE session_transcript_index_state SET indexed_seq = 99 WHERE session_id = 'misindexed'",
        );
      },
      { agentId: "main", path: whole.storePath },
    );
    choose("v2");
    await startChat(transcriptScope(whole.env, "fresh", whole.storePath));
    const forks = await Promise.all([forkOf(whole, "one"), forkOf(whole, "two")]);
    for (const fork of forks) {
      expect.assert(fork.status === "created");
      expect(owners(whole, fork.transcript.sessionId)).toEqual(["whole"]);
    }
    for (const chat of [trimmed, misindexed]) {
      const before = await loadTranscriptEvents(chat);
      const fork = await forkOf(chat, chat.sessionId + "-copy");
      expect.assert(fork.status === "created");
      const { sessionId } = fork.transcript;
      expect([format(chat), owners(chat, sessionId)]).toEqual(["v1", []]);
      const copy = { ...chat, sessionId, sessionKey: `agent:main:${chat.sessionId}-copy` };
      expect((await loadTranscriptEvents(copy)).length).toBe(before.length);
      expect(await loadTranscriptEvents(chat)).toEqual(before);
    }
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
    expect(oldestReader()).toBeLessThan(EXPECTED_V2_READER_FLOOR);
    choose("v2");
    await appendTranscriptMessage(old, {
      message: { role: "user", content: "before any V2 chat" },
    });
    const plan = await readSessionForkPlan(
      { agentId: "main", path: old.storePath },
      { message: { sessionId: "old", entryId: "old-2" } },
    );
    expect(plan.message).toBeUndefined();
    expect(oldestReader()).toBeLessThan(EXPECTED_V2_READER_FLOOR);
    await startChat(transcriptScope(old.env, "fresh", old.storePath));
    expect(oldestReader()).toBe(EXPECTED_V2_READER_FLOOR);
    choose("v1");
    await closeOpenClawAgentDatabasesAsync();
    expect(oldestReader()).toBe(EXPECTED_V2_READER_FLOOR);
    choose("v2");
    expect(oldestReader(old.storePath + ".new.sqlite")).toBe(EXPECTED_V2_READER_FLOOR);
  }));

it("shares history through every fork route once new chats use V2", () =>
  withTranscriptDatabase("parent", async ({ scope: parent }) => {
    choose("v2");
    await startChat(parent);
    for (const fork of Object.values(forkBy)) {
      const id = await fork(parent);
      expect([format(parent, id), owners(parent, id)]).toEqual(["v2", ["parent"]]);
    }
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

it("reads a parent's history before a fork's write transaction, not inside it", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    choose("v2");
    await startChat(parent);
    const options = { agentId: "main", path: parent.storePath };
    const wholeHistoryReads = (commit: (context: AgentWorkerOperationContext) => void) => {
      const observer = observeSqliteReadSql(StatementSync.prototype);
      try {
        commit({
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
        });
      } finally {
        observer.restore();
      }
      const reads = observer.queries.filter((query) => query.includes("count(*)"));
      return {
        walks: reads.filter((query) => query.includes("lag(") && !query.includes(" >= ?) as "))
          .length,
        checks: reads.filter((query) => query.includes('"transcript_v2_ranges"')).length,
      };
    };
    const prepare = (targetSessionId: string) => {
      const shared = readSharedParentFork(database, {
        sessionKey: parent.sessionKey,
        sessionId: parent.sessionId,
        parentSessionFile: "parent",
        targetSessionId,
      });
      expect.assert(shared && "sharedFork" in shared);
      return () =>
        wholeHistoryReads((context) =>
          commitParentFork(
            {
              kind: "transcript",
              agentId: "main",
              params: {
                parentEntry: { sessionId: parent.sessionId, updatedAt: 1 },
                parentSessionKey: parent.sessionKey,
                sessionKey: "agent:main:" + targetSessionId,
                storePath: parent.storePath,
              },
              parentSessionFile: "parent",
              shared: { ...shared, targetSessionId },
            },
            context,
          ),
        );
    };
    const inherited = async (sessionId: string) =>
      (await loadTranscriptEvents(transcriptScope(parent.env, sessionId, parent.storePath))).slice(
        1,
      );

    expect(prepare("unchanged")()).toEqual({ walks: 0, checks: 0 });
    expect(owners(parent, "unchanged")).toEqual(["parent"]);

    const commitAfterReply = prepare("replied");
    for (const role of ["user", "assistant"]) {
      await appendTranscriptMessage(parent, { message: { role, content: "meanwhile" } });
    }
    expect(commitAfterReply()).toEqual({ walks: 0, checks: 0 });
    expect(owners(parent, "replied")).toEqual(["parent"]);
    const replied = await loadTranscriptEvents(parent);
    expect(await inherited("replied")).toEqual(replied.slice(1));

    const cut = { sessionId: parent.sessionId, entryId: "parent-2" };
    const sharedPath = readSharedMessageCutPath(database, cut);
    const forkAtMessage = (targetKey: string, path?: typeof sharedPath) =>
      wholeHistoryReads((context) =>
        commitSessionForkMessageCut(
          {
            agentId: "main",
            intent: {
              mode: "fork",
              entryId: cut.entryId,
              canonicalSourceKey: parent.sessionKey,
              sourceKey: parent.sessionKey,
              targetKey,
              expectedState: {
                sessionId: parent.sessionId,
                lifecycleRevision: loadSessionEntry(parent)!.lifecycleRevision,
              },
            },
            sharedPath: path,
          },
          context,
        ),
      );
    expect(forkAtMessage("agent:main:message", sharedPath).walks).toBe(0);
    const message = loadSessionEntry({ ...parent, sessionKey: "agent:main:message" });
    expect(await inherited(message!.sessionId)).toEqual(replied.slice(1, 3));

    const commitAfterRewrite = prepare("rewritten");
    const rewritten = replied.slice(0, 3);
    runOpenClawAgentWriteTransaction(
      (writer) => replaceSqliteTranscriptEventsInTransaction(writer, parent, rewritten),
      options,
    );
    await waitForSessionTranscriptIndexReconcile(options);
    expect(commitAfterRewrite().walks).toBe(1);
    expect(await inherited("rewritten")).toEqual(rewritten.slice(1));
  }));

it("checks a waiting fork's size limit against messages added or edited since it was planned", () =>
  withTranscriptDatabase("parent", async ({ database, scope: parent }) => {
    choose("v2");
    await startChat(parent);
    runOpenClawAgentWriteTransaction(
      (writer) =>
        appendTranscriptEventsInTransaction(
          writer,
          parent,
          Array.from({ length: 400 }, (_, index) =>
            messageEvent("later-" + index, index ? "later-" + (index - 1) : "parent-3", {
              role: index % 2 ? "assistant" : "user",
              content: "later " + index,
            }),
          ),
        ),
      { agentId: "main", path: parent.storePath },
    );
    await waitForSessionTranscriptIndexReconcile({ agentId: "main", path: parent.storePath });
    const plan = async (id: string, maxTokens = 30_000) => {
      const child = transcriptScope(parent.env, id, parent.storePath);
      const prepared = await prepareSessionForkTranscript({
        agentId: "main",
        parentEntry: { sessionId: parent.sessionId, updatedAt: Date.now() },
        parentSessionKey: parent.sessionKey,
        sessionKey: child.sessionKey,
        storePath: parent.storePath,
        targetSessionId: id,
        enforceTokenLimit: true,
        maxTokens,
      });
      expect.assert(prepared.status === "prepared" && prepared.sharedFork);
      const { events, sharedFork } = prepared;
      return () =>
        runOpenClawAgentWriteTransaction(
          (writer) => {
            writeSessionEntry(writer, child.sessionKey, { sessionId: id, updatedAt: 1 });
            commitSharedSessionFork(writer, child, events, sharedFork);
          },
          { agentId: "main", path: parent.storePath },
        );
    };
    const reply = (content: string) =>
      appendTranscriptMessage(parent, { message: { role: "assistant", content } });
    const fits = await plan("fits");
    const outgrown = await plan("outgrown");
    await reply("short reply");
    const readOldest = database.db.prepare(
      "SELECT event_json, event_zstd FROM transcript_events WHERE session_id = 'parent' AND seq = 1",
    );
    const oldest = readOldest.get()!;
    const store = database.db.prepare(
      "UPDATE transcript_events SET event_json = ?, event_zstd = ? WHERE session_id = 'parent' AND seq = 1",
    );
    store.run("unreadable", null);
    fits();
    expect(owners(parent, "fits")).toEqual(["parent"]);
    store.run(oldest.event_json!, oldest.event_zstd!);
    await reply("long reply ".repeat(12_000));
    expect(outgrown).toThrow("too large to fork (");
    expect(owners(parent, "outgrown")).toEqual([]);
    const content = "question ".repeat(24_000);
    const question = await appendTranscriptMessage(parent, { message: { role: "user", content } });
    expect.assert(question?.anchor);
    const edited = await plan("edited", 130_000);
    await capturePreparedTranscriptModelPromptProjection(question.anchor, content, () => {});
    expect(edited).toThrow("too large to fork (");
    expect(owners(parent, "edited")).toEqual([]);
  }));

it.each(["v1", "v2"] as const)(
  "plans a fork of a %s chat while another is still saving",
  (stored) =>
    withTranscriptDatabase("parent", async ({ scope: parent }) => {
      choose("v2");
      await startChat(transcriptScope(parent.env, "fresh", parent.storePath));
      choose(stored);
      await startChat(parent);
      choose("v2");
      const database = { agentId: "main", path: parent.storePath };
      const saving = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const save = runOpenClawAgentWorkerWrite(database, async () => {
        saving.resolve();
        await finish.promise;
      });
      await saving.promise;
      try {
        const { message } = await readSessionForkPlan(database, {
          message: { sessionId: parent.sessionId, entryId: "parent-2" },
        });
        expect(message?.path.runs).toEqual([{ first: 1, end: 3 }]);
        const whole = await prepareSessionForkTranscript({
          agentId: "main",
          parentEntry: { sessionId: parent.sessionId, updatedAt: Date.now() },
          parentSessionKey: parent.sessionKey,
          sessionKey: "agent:main:planned",
          storePath: parent.storePath,
        });
        expect(whole).toMatchObject({
          status: "prepared",
          sharedFork: { path: { runs: [{ first: 1, end: 5 }] } },
        });
        expect(format(parent)).toBe(stored);
      } finally {
        finish.resolve();
        await save;
      }
    }),
);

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
