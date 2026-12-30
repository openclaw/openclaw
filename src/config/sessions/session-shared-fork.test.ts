import path from "node:path";
import { afterAll, afterEach, assert, expect, it } from "vitest";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { confirmPersistedRecording } from "../../sessions/user-turn-transcript-updates.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptV2Database } from "../../state/openclaw-agent-transcript-v2-schema.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { createSessionEntryWithTranscript } from "./session-accessor.entry-mutation.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  replaceSessionEntry,
} from "./session-accessor.js";
import { withoutHostSql } from "./session-accessor.observation.test-support.js";
import { prepareSessionForkTranscript } from "./session-accessor.sqlite-parent-session.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { readActiveTranscriptEntryAnchor } from "./session-accessor.sqlite-transcript-admitted-read.js";
import { appendTranscriptEvent } from "./session-accessor.sqlite-transcript-write.js";
import { loadSessionTranscriptEvents } from "./session-transcript-events.js";
import { searchSessionTranscripts } from "./session-transcript-search.js";
import { createExactAssistantMessage, messageEvent } from "./transcript-message.test-support.js";
import { transcriptRowOwner } from "./transcript-v2-ranges.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "./types.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "shared-fork-intent-");

afterEach(() => clearRuntimeConfigSnapshot());

function configureStorage(transcriptStorage: "v1" | "v2") {
  const config = { session: { transcriptStorage } };
  setRuntimeConfigSnapshot(config);
  return config;
}

async function fixture(format: "v1" | "v2" = "v2", textRepeats = 800) {
  const root = sessionDirs.make();
  const storePath = path.join(root, "sessions.json");
  const parent = {
    agentId: "main",
    storePath,
    sessionKey: "agent:main:source",
    sessionId: "shared-source",
  };
  const child = { ...parent, sessionKey: "agent:main:child", sessionId: "shared-child" };
  const events = [
    {
      type: "session",
      version: 3,
      id: parent.sessionId,
      cwd: root,
      timestamp: "2026-12-22T20:00:00.000Z",
    },
    ...Array.from({ length: 40 }, (_, i) =>
      messageEvent(`turn-${i}`, i ? `turn-${i - 1}` : null, {
        role: i % 2 ? "assistant" : "user",
        content: [
          {
            type: "text",
            text:
              `unique marker ${i} 项目评审会议排期 ` + "synthetic large event ".repeat(textRepeats),
          },
        ],
        ...(i % 2 ? { stopReason: "stop" } : {}),
      }),
    ),
  ];
  configureStorage(format);
  const entry = { sessionId: parent.sessionId, updatedAt: Date.now() };
  expect(
    await withoutHostSql(() =>
      createSessionEntryWithTranscript(parent, () => ({
        ok: true,
        entry,
        transcriptEvents: events,
      })),
    ),
  ).toMatchObject({ ok: true });
  configureStorage("v2");
  const request = {
    agentId: "main",
    parentEntry: entry,
    parentSessionKey: parent.sessionKey,
    sessionKey: child.sessionKey,
    storePath,
    targetSessionId: child.sessionId,
  };
  return { parent, child, events, entry, request };
}

it("prepares a bounded same-store V2 fork without inherited event bodies and publishes independent writable projections", async () => {
  const { parent, child, events, request } = await fixture();
  const prepared = await withoutHostSql(() => prepareSessionForkTranscript(request));
  assert(prepared.status === "prepared");
  expect(prepared.events).toHaveLength(1);
  expect(prepared.sharedFork).toMatchObject({
    sourceSessionId: parent.sessionId,
    path: { lastSeq: 40 },
  });
  expect(JSON.stringify(prepared).length).toBeLessThan(2048);
  const options = toDatabaseOptions(resolveSqliteTranscriptScope(parent));
  const database = openOpenClawAgentDatabase(options);
  const db = getNodeSqliteKysely<
    TranscriptV2Database &
      Pick<
        DB,
        "transcript_events" | "session_transcript_fts_rows" | "session_transcript_index_state"
      >
  >(database.db);
  expect(
    await withoutHostSql(() =>
      createSessionEntryWithTranscript(child, () => ({
        ok: true,
        entry: { sessionId: child.sessionId, updatedAt: Date.now() },
        transcriptEvents: prepared.events,
        sharedFork: prepared.sharedFork,
      })),
    ),
  ).toMatchObject({ ok: true });
  expect(
    executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_v2_ranges")
        .select(["session_id", "owner_id", "first_seq", "end_seq"]),
    ).rows,
  ).toEqual([
    { session_id: child.sessionId, owner_id: parent.sessionId, first_seq: 1, end_seq: 41 },
  ]);
  expect(
    executeSqliteQuerySync(
      database.db,
      db.selectFrom("transcript_events").select("seq").where("session_id", "=", child.sessionId),
    ).rows,
  ).toEqual([{ seq: 0 }]);
  expect(
    executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("session_transcript_fts_rows")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .where("session_id", "=", child.sessionId),
    ).rows,
  ).toEqual([{ count: 0 }]);
  expect(
    executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("session_transcript_index_state")
        .select(["needs_rebuild", "indexed_seq", "active_message_count"])
        .where("session_id", "=", child.sessionId),
    ).rows,
  ).toEqual([{ needs_rebuild: 0, indexed_seq: 40, active_message_count: 40 }]);
  const search = await withoutHostSql(() =>
    searchSessionTranscripts({ ...child, query: "unique", limit: 10 }),
  );
  expect(search.indexing).toBe(false);
  expect(search.hits).toHaveLength(10);
  expect(search.hits.every((hit) => hit.sessionId === child.sessionId)).toBe(true);
  const grouped = await withoutHostSql(() =>
    searchSessionTranscripts({ ...parent, sessionId: undefined, query: "unique", limit: 25 }),
  );
  expect(new Set(grouped.hits.map((hit) => hit.messageId)).size).toBe(grouped.hits.length);
  expect(grouped.hits[0]).toMatchObject({
    sessionId: parent.sessionId,
    otherForks: [{ sessionKey: child.sessionKey, sessionId: child.sessionId }],
  });
  const restricted = await withoutHostSql(() =>
    searchSessionTranscripts(
      { ...parent, sessionId: undefined, query: "unique", limit: 25 },
      undefined,
      async (keys) => keys.map((key) => key === child.sessionKey),
    ),
  );
  expect(restricted.hits).toHaveLength(grouped.hits.length);
  expect(restricted.hits.every((hit) => hit.sessionId === child.sessionId)).toBe(true);
  expect(restricted.hits.some((hit) => hit.otherForks)).toBe(false);
  const page = await withoutHostSql(() =>
    searchSessionTranscripts(
      { ...parent, sessionId: undefined, query: "unique", limit: 3 },
      undefined,
      async (keys) => keys.map(() => true),
    ),
  );
  expect(page.hits).toEqual(grouped.hits.slice(0, 3));
  const substring = await withoutHostSql(() =>
    searchSessionTranscripts(
      { ...parent, sessionId: undefined, query: "会议", limit: 3 },
      undefined,
      async (keys) => keys.map(() => true),
    ),
  );
  expect(substring.hits.map((hit) => [hit.sessionId, hit.otherForks])).toEqual(
    Array.from({ length: 3 }, () => [
      parent.sessionId,
      [{ sessionKey: child.sessionKey, sessionId: child.sessionId }],
    ]),
  );
  expect(await loadSessionTranscriptEvents(parent)).toEqual(events);
  expect((await loadSessionTranscriptEvents(child)).slice(1)).toEqual(events.slice(1));
  expect(loadSessionEntry(child)).toMatchObject({ sessionId: child.sessionId });
  await appendTranscriptMessage(child, { message: { role: "user", content: "child later" } });
  expect((await loadSessionTranscriptEvents(child)).at(-1)).toMatchObject({
    message: { content: "child later" },
  });
  expect(await loadSessionTranscriptEvents(parent)).toEqual(events);
});

it.each(["v1", "v2"] as const)(
  "confirms only the fork's recording from a %s source",
  async (format) => {
    const { parent, child, request } = await fixture(format, 1);
    const held = {
      role: "user",
      content: "",
      excludeFromContext: true,
      __openclaw: { chatSendRuntime: { recordingRevision: "audio" } },
    };
    await appendTranscriptMessage(parent, { eventId: "clip", message: held });
    const prepared = await prepareSessionForkTranscript(request);
    assert(prepared.status === "prepared");
    expect(Boolean(prepared.sharedFork)).toBe(format === "v2");
    expect(
      await createSessionEntryWithTranscript(child, () => ({
        ok: true,
        entry: { sessionId: child.sessionId, updatedAt: Date.now() },
        transcriptEvents: prepared.events,
        sharedFork: prepared.sharedFork,
      })),
    ).toMatchObject({ ok: true });
    const anchor = readActiveTranscriptEntryAnchor({ ...child, entryId: "clip" });
    assert(anchor);
    const { db } = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteTranscriptScope(child)),
    );
    const owner = (seq: number) => transcriptRowOwner(db, child.sessionId, seq);
    const original = format === "v2" ? parent.sessionId : child.sessionId;
    expect(owner(anchor.rawSeq)).toBe(original);
    expect(
      await confirmPersistedRecording({ ...anchor, logicalTurnId: "clip", role: "user" }, "audio"),
    ).toBeDefined();
    expect(owner(anchor.rawSeq)).toBe(child.sessionId);
    expect(owner(anchor.rawSeq - 1)).toBe(original);
    const eligibility = db.prepare(
      "SELECT context_eligible FROM session_transcript_active_events WHERE session_id = ? AND event_seq = ?",
    );
    expect(eligibility.get(parent.sessionId, anchor.rawSeq)).toEqual({ context_eligible: 0 });
    expect(eligibility.get(child.sessionId, anchor.rawSeq)).toEqual({ context_eligible: 1 });
    expect((await loadSessionTranscriptEvents(parent)).at(-1)).toMatchObject({ message: held });
    expect((await loadSessionTranscriptEvents(child)).at(-1)).not.toHaveProperty(
      "message.excludeFromContext",
    );
  },
);

it("keeps the independent-copy path for V1 sources even when creation opts into V2", async () => {
  const { request, events } = await fixture("v1");
  const prepared = await withoutHostSql(() => prepareSessionForkTranscript(request));
  assert(prepared.status === "prepared");
  expect(prepared.events).toHaveLength(events.length);
  expect(prepared.sharedFork).toBeUndefined();
});

it("shares the committed last-completed compaction with unchanged boundaries", async () => {
  const { parent, child, request, events } = await fixture();
  const checkpoint = {
    type: "compaction",
    id: "checkpoint",
    parentId: "turn-39",
    timestamp: new Date().toISOString(),
    firstKeptEntryId: "turn-38",
    summary: "Retired history is summarized. Keep the latest exchange.",
    tokensBefore: 20000,
  };
  expect(await appendTranscriptEvent(parent, checkpoint)).toBe(true);
  const prepared = await withoutHostSql(() =>
    prepareSessionForkTranscript({ ...request, forkFrom: "last-completed" }),
  );
  assert(prepared.status === "prepared");
  expect(prepared.events).toHaveLength(1);
  expect(prepared.sharedFork?.path.lastSeq).toBe(41);
  expect(
    await withoutHostSql(() =>
      createSessionEntryWithTranscript(child, () => ({
        ok: true,
        entry: { sessionId: child.sessionId, updatedAt: Date.now() },
        transcriptEvents: prepared.events,
        sharedFork: prepared.sharedFork,
      })),
    ),
  ).toMatchObject({ ok: true });
  expect((await loadSessionTranscriptEvents(child)).slice(1)).toEqual([
    ...events.slice(1),
    checkpoint,
  ]);
});

it("shares the completed prefix while the parent has an unfinished turn", async () => {
  const { parent, request, events } = await fixture();
  await appendTranscriptMessage(parent, { message: { role: "user", content: "Not completed" } });
  const prepared = await withoutHostSql(() =>
    prepareSessionForkTranscript({ ...request, forkFrom: "last-completed" }),
  );
  assert(prepared.status === "prepared");
  expect(prepared.events).toHaveLength(1);
  expect(prepared.sharedFork).toMatchObject({ path: { lastSeq: events.length - 1 } });
});

async function prepareCreation(forkFrom?: "last-completed", maxTokens?: number) {
  const { parent, child, request, events } = await fixture("v2", 1);
  const prepared = await withoutHostSql(() =>
    prepareSessionForkTranscript({
      ...request,
      forkFrom,
      ...(maxTokens ? { enforceTokenLimit: true, maxTokens } : {}),
    }),
  );
  assert(prepared.status === "prepared" && prepared.sharedFork);
  const sharedFork = prepared.sharedFork;
  const create = (intent = sharedFork) =>
    withoutHostSql(() =>
      createSessionEntryWithTranscript(child, () => ({
        ok: true,
        entry: { sessionId: child.sessionId, updatedAt: Date.now() },
        transcriptEvents: prepared.events,
        sharedFork: intent,
      })),
    );
  return { parent, child, events, sharedFork, create };
}

it("refuses a fork whose parent outgrew the token limit before creation", async () => {
  const { parent, child, create } = await prepareCreation(undefined, 5_000);
  const recordContext = async (totalTokens: number) => {
    const entry = loadSessionEntry(parent);
    assert(entry);
    await replaceSessionEntry(parent, {
      ...entry,
      totalTokens,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    });
  };
  await recordContext(9_000);
  await expect(create()).rejects.toThrow("too large to fork (9000/5000");
  const reply = (totalTokens: number) =>
    appendTranscriptMessage(parent, {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "progress" }],
        stopReason: "stop",
        usage: { input: totalTokens - 10, output: 10, totalTokens },
      },
    });
  await recordContext(4_000);
  await reply(9_000);
  await expect(create()).rejects.toThrow("too large to fork (");
  expect(loadSessionEntry(child)).toBeUndefined();
  expect(await loadSessionTranscriptEvents(child)).toEqual([]);
  await reply(4_000);
  await recordContext(9_000);
  await expect(create()).rejects.toThrow("too large to fork (9000/5000");
  await recordContext(4_000);
  expect(await create()).toMatchObject({ ok: true });
});

it("selects the current parent at creation and ignores later appends", async () => {
  const { parent, child, create } = await prepareCreation();
  await appendTranscriptMessage(parent, {
    message: { role: "user", content: "progressbeforecreation" },
  });
  const selected = await loadSessionTranscriptEvents(parent);
  expect(await create()).toMatchObject({ ok: true });
  await appendTranscriptMessage(parent, {
    message: { role: "user", content: "progressaftercreation" },
  });
  expect((await loadSessionTranscriptEvents(child)).slice(1)).toEqual(selected.slice(1));
  const results = await searchSessionTranscripts({ ...child, query: "progressbeforecreation" });
  expect(results.hits.map((hit) => hit.sessionId)).toEqual([child.sessionId]);
  expect(
    (await searchSessionTranscripts({ ...child, query: "progressaftercreation" })).hits,
  ).toEqual([]);
});

it.each([false, true])(
  "selects the latest completed reply at creation with pending tail: %s",
  async (pending) => {
    const { parent, child, create, events } = await prepareCreation("last-completed");
    await appendTranscriptMessage(parent, { message: { role: "user", content: "latestquestion" } });
    await appendTranscriptMessage(parent, {
      message: createExactAssistantMessage({ text: "latestreply" }),
    });
    const selected = await loadSessionTranscriptEvents(parent);
    expect(selected).toHaveLength(events.length + 2);
    if (pending) {
      await appendTranscriptMessage(parent, {
        message: { role: "user", content: "unfinishedquestion" },
      });
    }
    expect(await create()).toMatchObject({ ok: true });
    const inherited = await loadSessionTranscriptEvents(child);
    expect(inherited.slice(1)).toEqual(selected.slice(1));
    const last = selected.at(-1);
    assert(last && typeof last === "object" && "id" in last);
    expect(inherited[0]).toMatchObject({ inheritedThrough: [last.id] });
    const database = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteTranscriptScope(parent)),
    );
    const db = getNodeSqliteKysely<
      TranscriptV2Database & Pick<DB, "session_windows" | "session_transcript_index_state">
    >(database.db);
    const shared = executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_v2_ranges")
        .where("owner_id", "=", parent.sessionId)
        .where("session_id", "=", child.sessionId)
        .select(["first_seq", "end_seq"]),
    ).rows;
    expect(shared).toEqual([{ first_seq: 1, end_seq: selected.length }]);
    const [state] = executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("session_transcript_index_state as state")
        .innerJoin("session_windows as window", "window.session_id", "state.session_id")
        .select([
          "state.indexed_seq",
          "state.leaf_event_id",
          "state.active_message_count",
          "window.row_transcript_json",
        ])
        .where("state.session_id", "=", child.sessionId),
    ).rows;
    expect(state).toMatchObject({
      indexed_seq: selected.length - 1,
      leaf_event_id: last.id,
      active_message_count: selected.length - 1,
    });
    assert(state?.row_transcript_json);
    expect(JSON.parse(state.row_transcript_json)).toMatchObject({
      indexedSeq: selected.length - 1,
      lastMessagePreview: "latestreply",
    });
    const results = await searchSessionTranscripts({ ...child, query: "latestreply" });
    expect(results.hits.map((hit) => hit.sessionId)).toEqual([child.sessionId]);
    expect(
      (await searchSessionTranscripts({ ...child, query: "unfinishedquestion" })).hits,
    ).toEqual([]);
    await appendTranscriptMessage(child, {
      message: { role: "user", content: "privatechildquestion" },
    });
    expect((await loadSessionTranscriptEvents(child)).at(-1)).toMatchObject({
      message: { content: "privatechildquestion" },
    });
    expect(
      (await searchSessionTranscripts({ ...parent, query: "privatechildquestion" })).hits,
    ).toEqual([]);
  },
);

it("rejects a different physical owner without publishing partial child state", async () => {
  const { child, create, sharedFork } = await prepareCreation();
  await expect(
    create({ ...sharedFork, databasePath: sharedFork.databasePath + ".other" }),
  ).rejects.toThrow(/changed|conflict/i);
  expect(loadSessionEntry(child)).toBeUndefined();
  expect(await loadSessionTranscriptEvents(child)).toEqual([]);
});

it("keeps commit guards out of worker discovery messages", async () => {
  const { request } = await fixture();
  let assertions = 0;
  const prepared = await withoutHostSql(() =>
    prepareSessionForkTranscript({
      ...request,
      commitGuard: () => {
        assertions++;
      },
    }),
  );
  assert(prepared.status === "prepared");
  expect(prepared.sharedFork).toBeDefined();
  expect(assertions).toBeGreaterThan(0);
});

it.each([
  ["v1", "v1"],
  ["v1", "v2"],
  ["v2", "v1"],
  ["v2", "v2"],
] as const)(
  "selects %s → %s for direct-worker forks and preserves the committed format on replay",
  async (source, destination) => {
    const { parent, child, events, entry } = await fixture(source);
    const { forkSessionFromParent } = await import("../../auto-reply/reply/session-fork.js");
    const request = {
      agentId: parent.agentId,
      parentEntry: entry,
      parentSessionKey: parent.sessionKey,
      sessionKey: child.sessionKey,
      targetSessionId: child.sessionId,
      storePath: parent.storePath,
    };
    expect(
      await withoutHostSql(() =>
        forkSessionFromParent({
          ...request,
          config: configureStorage(destination),
        }),
      ),
    ).toMatchObject({ sessionId: child.sessionId });
    const { isTranscriptV2 } = await import("./transcript-v2-read.js");
    const database = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteTranscriptScope(parent)),
    );
    expect(isTranscriptV2(database.db, child.sessionId)).toBe(destination === "v2");
    expect(isTranscriptV2(database.db, parent.sessionId)).toBe(source === "v2");
    expect((await loadSessionTranscriptEvents(child)).slice(1)).toEqual(events.slice(1));
    await appendTranscriptMessage(child, {
      message: { role: "user", content: "private child progress" },
    });
    const before = await loadSessionTranscriptEvents(child);
    expect(
      await withoutHostSql(() =>
        forkSessionFromParent({
          ...request,
          config: configureStorage(destination === "v2" ? "v1" : "v2"),
        }),
      ),
    ).toMatchObject({ sessionId: child.sessionId });
    expect(isTranscriptV2(database.db, child.sessionId)).toBe(destination === "v2");
    expect(await loadSessionTranscriptEvents(child)).toEqual(before);
    expect(await loadSessionTranscriptEvents(parent)).toEqual(events);
  },
);

it.each(["v1", "v2"] as const)(
  "selects %s for the direct entry-worker destination",
  async (destination) => {
    const { parent, child } = await fixture("v1", 1);
    const { forkSessionEntryFromParent } = await import("../../auto-reply/reply/session-fork.js");
    const result = await withoutHostSql(() =>
      forkSessionEntryFromParent({
        agentId: parent.agentId,
        parentSessionKey: parent.sessionKey,
        sessionKey: child.sessionKey,
        storePath: parent.storePath,
        fallbackEntry: { sessionId: child.sessionId, updatedAt: Date.now() },
        config: configureStorage(destination),
      }),
    );
    assert(result.status === "forked");
    const { isTranscriptV2 } = await import("./transcript-v2-read.js");
    const database = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteTranscriptScope(parent)),
    );
    expect(isTranscriptV2(database.db, result.fork.sessionId)).toBe(destination === "v2");
    expect(isTranscriptV2(database.db, parent.sessionId)).toBe(false);
    expect(loadSessionEntry(child)?.sessionId).toBe(result.fork.sessionId);
  },
);

it("creates an independently owned V2 worker fork in a different store", async () => {
  const { parent, child, events, entry } = await fixture();
  const targetStorePath = path.join(path.dirname(parent.storePath), "destination.sqlite");
  const target = { ...child, storePath: targetStorePath };
  expect(
    await withoutHostSql(() =>
      createSessionEntryWithTranscript(
        { ...target, sessionKey: "agent:main:destination-template" },
        () => ({ ok: true, entry: { sessionId: "destination-template", updatedAt: Date.now() } }),
      ),
    ),
  ).toMatchObject({ ok: true });
  const { forkSessionFromParent } = await import("../../auto-reply/reply/session-fork.js");
  expect(
    await withoutHostSql(() =>
      forkSessionFromParent({
        agentId: parent.agentId,
        parentEntry: entry,
        parentSessionKey: parent.sessionKey,
        sessionKey: child.sessionKey,
        targetSessionId: child.sessionId,
        storePath: parent.storePath,
        targetStorePath,
        config: configureStorage("v2"),
      }),
    ),
  ).toMatchObject({ sessionId: child.sessionId });
  const sourceDatabase = openOpenClawAgentDatabase(
    toDatabaseOptions(resolveSqliteTranscriptScope(parent)),
  );
  const targetDatabase = openOpenClawAgentDatabase(
    toDatabaseOptions(resolveSqliteTranscriptScope(target)),
  );
  for (const { db } of [sourceDatabase, targetDatabase]) {
    expect(
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<TranscriptV2Database>(db)
          .selectFrom("transcript_v2_ranges")
          .select("session_id"),
      ).rows,
    ).toEqual([]);
  }
  expect((await loadSessionTranscriptEvents(target)).slice(1)).toEqual(events.slice(1));
  expect(await loadSessionTranscriptEvents(parent)).toEqual(events);
});
