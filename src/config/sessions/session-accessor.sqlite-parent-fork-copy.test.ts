import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { ensureSessionUsageTables } from "../../state/openclaw-agent-session-usage-schema.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  appendPreparedTranscriptInTransaction,
  ParentForkSourceChangedError,
} from "./session-accessor.sqlite-parent-fork-copy.js";
import {
  buildForkedChildTranscriptEvents,
  resolveParentForkSourceTranscript,
} from "./session-accessor.sqlite-parent-fork.js";
import { planSqliteParentForkCopy } from "./session-accessor.sqlite-parent-plan.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { createTranscriptEventInserter } from "./transcript-payload.js";
import type { SessionEntry } from "./types.js";

const dirs = useSessionStoreTempDirs(afterAll, "parent-fork-copy-");
const parentKey = "agent:main:parent";
const childKey = "agent:main:child";
const marker = "sqlite:main:parent:/synthetic";
const parentEntry = { sessionId: "parent", updatedAt: 0 } as SessionEntry;
const body = (label: string) => `${label} ${"large body ".repeat(400)}`;
const header = { type: "session", id: "parent", version: 3, cwd: "/synthetic" };

let clock = 0;
const stamp = () => new Date(Date.UTC(2026, 0, 1) + (clock += 1)).toISOString();
const user = (id: string, parentId: string | null, text = body(id)) => ({
  type: "message",
  id,
  parentId,
  timestamp: stamp(),
  message: { role: "user", content: text, timestamp: 1 },
});
const assistant = (id: string, parentId: string | null, extra: Record<string, unknown> = {}) => ({
  type: "message",
  id,
  parentId,
  timestamp: stamp(),
  message: {
    role: "assistant",
    content: [{ type: "text", text: body(id) }],
    provider: "openai",
    model: "gpt-test",
    stopReason: "stop",
    usage: { input: 10, output: 5, totalTokens: 15 },
    timestamp: 1,
    ...extra,
  },
});
const toolCall = (id: string, parentId: string) =>
  assistant(id, parentId, {
    content: [{ type: "toolCall", id: `${id}-call`, name: "lookup", arguments: { q: "x" } }],
    stopReason: "toolUse",
  });
const toolResult = (id: string, parentId: string, callId: string) => ({
  type: "message",
  id,
  parentId,
  timestamp: stamp(),
  message: {
    role: "toolResult",
    toolCallId: callId,
    toolName: "lookup",
    content: [{ type: "text", text: body(id) }],
    isError: false,
    timestamp: 1,
  },
});

const fixtures: Record<string, () => Record<string, unknown>[]> = {
  linear: () => [
    user("u1", null),
    toolCall("a1", "u1"),
    toolResult("r1", "a1", "a1-call"),
    assistant("a2", "r1"),
    user("u2", "a2", "short"),
    assistant("a3", "u2"),
  ],
  branch: () => [
    user("u1", null),
    assistant("first", "u1"),
    assistant("hidden", "first"),
    { type: "leaf", id: "select", parentId: "hidden", targetId: "first", timestamp: stamp() },
    { type: "plugin", id: "opaque", parentId: "hidden", payload: "opaque", timestamp: stamp() },
    {
      type: "label",
      id: "label",
      parentId: "opaque",
      targetId: "first",
      label: "chosen",
      timestamp: stamp(),
    },
    {
      type: "leaf",
      id: "side",
      parentId: "label",
      targetId: "first",
      appendParentId: "opaque",
      appendMode: "side",
      timestamp: stamp(),
    },
  ],
  compaction: () => [
    user("u1", null),
    assistant("first", "u1"),
    { type: "plugin", id: "opaque", parentId: "first", data: "keep", timestamp: stamp() },
    {
      type: "compaction",
      id: "cut",
      parentId: "opaque",
      summary: "summary",
      firstKeptEntryId: "opaque",
      tokensBefore: 100,
      timestamp: stamp(),
    },
    assistant("last", "cut"),
  ],
  reset: () => [
    user("u1", null),
    assistant("a1", "u1"),
    { type: "reset", id: "reset", parentId: "a1", reason: "new", timestamp: stamp() },
    user("u2", "reset"),
    assistant("a2", "u2"),
  ],
  pending: () => [user("u1", null), assistant("a1", "u1"), user("u2", "a1"), toolCall("a2", "u2")],
  stale: () => [user("u1", null), assistant("a1", "u1"), assistant("last", "missing")],
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 5, 1) });
});
afterEach(() => {
  vi.useRealTimers();
});

function seed(name: string, events: Record<string, unknown>[]) {
  const options = { agentId: "main", path: path.join(dirs.make(), `${name}.sqlite`) };
  const database = openOpenClawAgentDatabase(options);
  runOpenClawAgentWriteTransaction((db) => {
    ensureSessionUsageTables(db.db);
    appendTranscriptEventsInTransaction(
      db,
      { ...options, sessionKey: parentKey, sessionId: "parent" },
      [header, ...events],
    );
  }, options);
  return { database, options };
}

function forkChild(
  seeded: ReturnType<typeof seed>,
  mode: "copy" | "full",
  forkFrom?: "last-completed",
) {
  const { options } = seeded;
  return runOpenClawAgentWriteTransaction((db) => {
    const scope = { ...options, sessionKey: childKey, sessionId: "child" };
    if (mode === "full") {
      const source = resolveParentForkSourceTranscript(
        loadTranscriptEventsFromDatabase(db, "parent"),
        forkFrom,
      );
      if (!source) {
        throw new Error("missing source");
      }
      return appendTranscriptEventsInTransaction(
        db,
        scope,
        buildForkedChildTranscriptEvents({
          parentSessionFile: marker,
          source,
          targetSessionId: "child",
        }),
      );
    }
    const plan = planSqliteParentForkCopy(db, {
      sessionId: "parent",
      parentSessionFile: marker,
      targetSessionId: "child",
      limit: { parentEntry, forkFrom },
    });
    if (plan.status !== "prepared") {
      throw new Error(`unexpected plan ${plan.status}`);
    }
    return appendPreparedTranscriptInTransaction(db, scope, {
      sessionKey: childKey,
      sessionId: "child",
      events: plan.events,
      inheritedTranscript: plan.inheritedTranscript,
    });
  }, options);
}

function readChildState(seeded: ReturnType<typeof seed>) {
  const { db } = seeded.database;
  const tables = db
    .prepare(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
    )
    .all()
    .map((row) => String(row.name))
    .filter((name) =>
      db
        .prepare(`select name from pragma_table_info('${name}')`)
        .all()
        .some((column) => column.name === "session_id"),
    );
  const state = JSON.stringify(
    Object.fromEntries(
      tables.map((name) => [
        name,
        db.prepare(`select * from "${name}" where session_id = 'child' order by 1, 2, 3`).all(),
      ]),
    ),
  );
  const parentIds = new Set(
    loadTranscriptEventsFromDatabase(seeded.database, "parent").flatMap((event) =>
      typeof event?.id === "string" ? [event.id] : [],
    ),
  );
  const replacements = new Map<string, string>([[seeded.options.path, "<database>"]]);
  const generation = db
    .prepare("select generation from transcript_rewrite_watermarks where session_id = 'child'")
    .get()?.generation;
  if (typeof generation === "string") {
    replacements.set(generation, "<generation>");
  }
  for (const event of loadTranscriptEventsFromDatabase(seeded.database, "child").slice(1)) {
    if (typeof event?.id === "string" && !parentIds.has(event.id)) {
      replacements.set(event.id, `<generated-${replacements.size}>`);
    }
  }
  let normalized = state;
  for (const [from, to] of replacements) {
    normalized = normalized.replaceAll(from, to);
  }
  return Object.fromEntries(
    Object.entries(JSON.parse(normalized) as Record<string, unknown[]>).map(([name, rows]) => [
      name,
      rows.map((row) => JSON.stringify(row)).toSorted(),
    ]),
  );
}

it.each(
  Object.keys(fixtures).flatMap((name) => [
    [name, undefined],
    [name, "last-completed"],
  ]) as Array<[string, "last-completed" | undefined]>,
)("copies the same child state as full-event forks: %s %s", (name, forkFrom) => {
  clock = 0;
  const full = seed(`${name}-full`, fixtures[name]!());
  clock = 0;
  const copied = seed(`${name}-copy`, fixtures[name]!());
  const fullCount = forkChild(full, "full", forkFrom);
  const copiedCount = forkChild(copied, "copy", forkFrom);
  expect(copiedCount).toBe(fullCount);
  expect(readChildState(copied)).toEqual(readChildState(full));
});

it("reuses stored parent payloads instead of re-encoding inherited rows", () => {
  const seeded = seed("stored", [user("u1", null), assistant("a1", "u1")]);
  const pretty = JSON.stringify(assistant("a2", "a1"), null, 2);
  runOpenClawAgentWriteTransaction(() => {
    createTranscriptEventInserter(
      seeded.database.db,
      "parent",
    )({
      seq: 3,
      eventJson: pretty,
      createdAt: 1,
    });
  }, seeded.options);
  forkChild(seeded, "copy");
  const rows = seeded.database.db
    .prepare(
      "select session_id, event_json, event_zstd from transcript_events where seq = 3 order by session_id",
    )
    .all();
  expect(rows.map((row) => row.session_id)).toEqual(["child", "parent"]);
  expect(rows[0]!.event_zstd).toEqual(rows[1]!.event_zstd);
  expect(rows[0]!.event_json).toBe(rows[1]!.event_json);
});

it("refuses a plan whose source transcript was rewritten and writes nothing", () => {
  const seeded = seed("changed", fixtures.linear!());
  expect(() =>
    runOpenClawAgentWriteTransaction((db) => {
      const plan = planSqliteParentForkCopy(db, {
        sessionId: "parent",
        parentSessionFile: marker,
        targetSessionId: "child",
        limit: { parentEntry },
      });
      if (plan.status !== "prepared") {
        throw new Error("expected a plan");
      }
      db.db
        .prepare(
          "update transcript_rewrite_watermarks set generation = 'rewritten' where session_id = 'parent'",
        )
        .run();
      appendPreparedTranscriptInTransaction(
        db,
        { ...seeded.options, sessionKey: childKey, sessionId: "child" },
        {
          sessionKey: childKey,
          sessionId: "child",
          events: plan.events,
          inheritedTranscript: plan.inheritedTranscript,
        },
      );
    }, seeded.options),
  ).toThrow(ParentForkSourceChangedError);
  expect(
    seeded.database.db
      .prepare("select count(*) as count from transcript_events where session_id = 'child'")
      .get()?.count,
  ).toBe(0);
});
