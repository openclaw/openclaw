import assert from "node:assert/strict";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { clearNodeSqliteKyselyCacheForDatabase } from "../../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureRuntimeConfigAsyncReader } from "../io.js";
import {
  loadTranscriptEventsSync as loadEvents,
  persistSessionTranscriptTurn as persistTurn,
  readTranscriptStatsSync as readStats,
} from "./session-accessor.js";
import { readSessionTranscriptBoundedActiveContextCore as readContext } from "./session-accessor.sqlite-active-context.js";
import {
  readRecentSessionTranscriptMessageEvents as readRecent,
  readSessionTranscriptBoundedMessageTailPage as readTail,
  readSessionTranscriptVisibleMessageDeltaCore as readVisible,
} from "./session-accessor.sqlite-active-events.js";
import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";
import { readTranscriptRawDelta as readRaw } from "./session-accessor.sqlite-delta.js";
import {
  readRecentSessionTranscriptHistoryEvents as readHistory,
  readTranscriptDisplayDelta,
} from "./session-accessor.sqlite-history-events.test-support.js";
import { readActiveTranscriptStats } from "./session-accessor.sqlite-history.test-support.js";
import { readTranscriptEventRows } from "./session-accessor.sqlite-read.js";
import { updateSqliteTranscriptEventJsonInTransaction } from "./session-accessor.sqlite-transcript-rewrite.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import type { SessionTranscriptRuntimeScope } from "./session-accessor.types.js";
import {
  shouldRebuildSessionTranscriptIndexSynchronously as shouldRebuild,
  SYNC_REBUILD_MAX_BYTES,
  SYNC_REBUILD_MAX_ROWS,
} from "./session-transcript-index.js";
import {
  transcriptMessage,
  messageEvent as createMessageEvent,
} from "./transcript-message.test-support.js";

type SqliteInstruction = {
  opcode: string;
  p1: number;
  p2: number;
  p4: string | null;
  p5: number;
};

const budgetDatabases: ReturnType<typeof openNodeSqliteDatabase>[] = [];
afterEach(() => {
  for (const db of budgetDatabases.splice(0)) {
    db.close();
  }
});
const page = (events: unknown[], hasMore: boolean, sizes: Record<string, number> = {}) => ({
  kind: "page",
  events,
  hasMore,
  ...sizes,
});
function budgetDatabase() {
  const db = openNodeSqliteDatabase(":memory:");
  budgetDatabases.push(db);
  db.exec(
    "CREATE TABLE transcript_events (session_id TEXT, event_json TEXT, event_utf8_bytes INTEGER)",
  );
  return db;
}
const messageEvent = (id: string, parentId: string | null, content: string, role = "user") =>
  createMessageEvent(id, parentId, { role, content });
const eventBytes = (event: unknown) => Buffer.byteLength(JSON.stringify(event)) + 1;
function countMetadata(
  scope: SessionTranscriptRuntimeScope & { agentId: string },
  ...terms: string[]
) {
  return trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(openOpenClawAgentDatabase(scope).db),
    ["metadata"],
    (sql) =>
      [...terms, "serialized_bytes"].every((term) => sql.includes(term)) ? "metadata" : null,
  );
}

const readers: Array<
  [string, (scope: SessionTranscriptReadScope & { agentId: string }) => unknown]
> = [
  ["raw stats", readStats],
  ["active stats", readActiveTranscriptStats],
  ["display delta", (scope) => readTranscriptDisplayDelta(scope, { maxBytes: 1024 })],
  ["visible delta", (scope) => readVisible(scope, { maxBytes: 1024 })],
  ["active context", (scope) => readContext(scope, { maxBytes: 1024, maxEvents: 10 })],
  ["message tail", (scope) => readTail(scope, { maxBytes: 1024, maxMessages: 10, offset: 0 })],
  [
    "recent usage tail",
    (scope) => readRecent(scope, { maxBytes: 1024, maxLines: 10, maxMessages: 10 }),
  ],
];

async function withByteSizeScope(
  run: (scope: SessionTranscriptRuntimeScope & { agentId: string }) => Promise<void>,
) {
  await withOpenClawTestState({ label: "transcript-byte-size" }, async (state) => {
    await captureRuntimeConfigAsyncReader()();
    await run({
      agentId: "main",
      env: state.env,
      sessionId: "byte-size",
      sessionKey: "agent:main:byte-size",
    });
  });
}

it.each(readers)("sizes %s without reading transcript overflow payloads", async (_name, read) => {
  await withByteSizeScope(async (scope) => {
    await persistTurn(scope, {
      messages: [
        transcriptMessage("large", null, { role: "user", content: "🦞".repeat(4096) }),
        transcriptMessage("display", "large", {
          role: "custom",
          customType: "activity",
          excludeFromContext: true,
          display: true,
          content: "🦞".repeat(4096),
        }),
        transcriptMessage("small", "display", { role: "assistant", content: "done" }),
      ],
      touchSessionEntry: false,
    });
    const db = requireNativeSqliteDatabase(openOpenClawAgentDatabase(scope).db);
    const table = db
      .prepare(
        "SELECT rootpage FROM sqlite_schema WHERE name = 'transcript_events' AND type = 'table'",
      )
      .get();
    const column = db
      .prepare("SELECT cid FROM pragma_table_info('transcript_events') WHERE name = 'event_json'")
      .get();
    expect([table, column]).not.toContain(undefined);
    clearNodeSqliteKyselyCacheForDatabase(db);
    const prepare = db.prepare.bind(db);
    const sizingQueries: string[] = [];
    const readinessQueries: string[] = [];
    const spy = vi.spyOn(db, "prepare").mockImplementation((query) => {
      const statement = prepare(query);
      const columns = new Set(statement.columns().map(({ name }) => name));
      if (
        ["sizeBytes", "size_bytes", "serialized_bytes", "event_bytes"].some((name) =>
          columns.has(name),
        )
      ) {
        sizingQueries.push(query);
      }
      if (
        query.includes("context_eligible") &&
        ["session_id", "has_unclassified"].some((name) => columns.has(name))
      ) {
        readinessQueries.push(query);
      }
      return statement;
    });
    try {
      read(scope);
    } finally {
      spy.mockRestore();
    }

    expect(sizingQueries.length).toBeGreaterThan(0);
    if (_name === "active stats" || _name === "active context") {
      expect(readinessQueries.length).toBeGreaterThan(0);
    }
    for (const query of readinessQueries) {
      const plan = prepare(`EXPLAIN QUERY PLAN ${query}`).all();
      expect(plan.map((row) => row.detail).join("\n")).toContain(
        "idx_agent_transcript_context_pending",
      );
      const instructions = prepare(`EXPLAIN ${query}`).all() as SqliteInstruction[];
      expect(instructions.some((op) => op.opcode === "OpenRead" && op.p2 === table?.rootpage)).toBe(
        false,
      );
    }
    for (const query of sizingQueries) {
      const instructions = prepare(`EXPLAIN ${query}`).all() as SqliteInstruction[];
      const transcriptCursors = new Set(
        instructions
          .filter((op) => op.opcode === "OpenRead" && op.p2 === table?.rootpage)
          .map((op) => op.p1),
      );
      let sizingCalls = 0;
      for (const [index, op] of instructions.entries()) {
        if ((op.opcode !== "Function" && op.opcode !== "PureFunc") || op.p4 !== "octet_length(1)") {
          continue;
        }
        sizingCalls++;
        const input = expectDefined(instructions[index - 1], "byte-length input instruction");
        expect(input).toMatchObject({ opcode: "Column", p2: column?.cid, p3: op.p2 });
        expect(transcriptCursors.has(input.p1)).toBe(true);
        expect(input.p5 & 0xc0).toBe(0xc0);
      }
      expect(sizingCalls).toBeGreaterThan(0);
    }
  });
});

it("advances Files over non-assistant and non-file-tool rows without counting them against maxBytes", async () => {
  await withByteSizeScope(async (scope) => {
    const result = messageEvent("result", null, "x".repeat(16384), "toolResult");
    const user = messageEvent("user", "result", "read this file ".repeat(200), "user");
    const custom = messageEvent("custom", "user", "write something ".repeat(200), "custom");
    const plainAssistant = messageEvent("plain", "custom", "just thinking", "assistant");
    const readTool = {
      type: "message",
      id: "read-tool",
      parentId: "plain",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "read", arguments: { path: "a.ts" } }],
      },
    };
    const raw = messageEvent("raw", "read-tool", "small", "toolResult");
    await replaceTranscriptEvents(scope, [result, user, custom, plainAssistant, readTool, raw]);
    const normal = readVisible(scope, { maxMessages: 1 });
    assert(normal.kind === "page");
    expect(normal.events.map(({ event }) => event)).toEqual([result]);
    const files = { projection: "touched-files" } as const;
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(openOpenClawAgentDatabase(scope).db),
      ["payload"],
      (sql) =>
        !sql.includes("skip_payload") &&
        sql.includes("event_zstd") &&
        sql.includes("message_position")
          ? "payload"
          : null,
    );
    using _ = { [Symbol.dispose]: reads.restore };
    const firstPage = readVisible(scope, { ...files, maxMessages: 3, maxBytes: 64 });
    assert(firstPage.kind === "page");
    expect(firstPage).toEqual({
      ...page([], true, { serializedBytes: 0 }),
      cursor: firstPage.cursor,
    });
    expect(reads.blobBytes.payload).toBe(0);
    const secondPage = readVisible(scope, {
      ...files,
      cursor: firstPage.cursor,
      maxMessages: 3,
      maxBytes: 4_096,
    });
    assert(secondPage.kind === "page");
    expect(secondPage).toMatchObject(page([{ event: readTool, parentId: "plain", seq: 5 }], false));
    // Unprojected reads still return the exact same full pages as before.
    expect(readVisible(scope, { maxMessages: 1 })).toEqual(normal);
    expect(reads.blobBytes.payload).toBeGreaterThan(0);
  });
});

it("keeps assistant file moves when the first stored role says tool result", async () => {
  await withByteSizeScope(async (scope) => {
    const move = {
      type: "message",
      id: "move",
      parentId: null,
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            name: "apply_patch",
            arguments: { input: "*** Update File: old.txt\n*** Move to: new.txt" },
          },
        ],
      },
      padding: "x".repeat(16384),
    };
    await replaceTranscriptEvents(scope, [move]);
    const original = readVisible(scope);
    assert(original.kind === "page");
    const seq = expectDefined(original.events[0], "move event").eventSeq;
    for (const eventJson of [
      JSON.stringify(move).replace('"role":', '"role":"toolResult","role":'),
      JSON.stringify(move).replace('"message":', '"message":{"role":"toolResult"},"message":'),
    ]) {
      runOpenClawAgentWriteTransaction(
        (database) =>
          updateSqliteTranscriptEventJsonInTransaction(database, scope.sessionId, [
            { seq, eventJson },
          ]),
        scope,
      );
      const files = readVisible(scope, { projection: "touched-files" });
      expect(files).toEqual(readVisible(scope));
      expect(files).toMatchObject(page([{ event: move }], false));
    }
  });
});

it("keeps unicode-escaped tool names, long compressed assistant tool calls, concurrent appends, and rewinds", async () => {
  await withByteSizeScope(async (scope) => {
    const escapedRead = {
      type: "message",
      id: "escaped-read",
      parentId: null,
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "read", arguments: { path: "escaped.ts" } }],
      },
    };
    const formFeedRead = {
      type: "message",
      id: "form-feed-read",
      parentId: "escaped-read",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "\fread", arguments: { path: "ff.ts" } }],
      },
    };
    const longWrite = {
      type: "message",
      id: "long-write",
      parentId: "form-feed-read",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "a".repeat(20_000) },
          { type: "toolCall", name: "write", arguments: { path: "middle.ts" } },
          { type: "text", text: "b".repeat(20_000) },
        ],
      },
    };
    const secondLongWrite = {
      type: "message",
      id: "long-write-2",
      parentId: "long-write",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "c".repeat(20_000) },
          { type: "toolCall", name: "write", arguments: { path: "second.ts" } },
          { type: "text", text: "d".repeat(20_000) },
        ],
      },
    };
    const filler = messageEvent("filler", "long-write-2", "x".repeat(16_384), "toolResult");
    await replaceTranscriptEvents(scope, [
      escapedRead,
      formFeedRead,
      longWrite,
      secondLongWrite,
      filler,
    ]);
    const original = readVisible(scope);
    assert(original.kind === "page");
    const escapedSeq = expectDefined(original.events[0], "escaped event").eventSeq;
    runOpenClawAgentWriteTransaction(
      (database) =>
        updateSqliteTranscriptEventJsonInTransaction(database, scope.sessionId, [
          {
            seq: escapedSeq,
            eventJson: JSON.stringify(escapedRead).replace('"read"', '"\\u0072ead"'),
          },
        ]),
      scope,
    );
    const files = { projection: "touched-files" } as const;
    // Page 1 returns escapedRead and formFeedRead, then stops before longWrite because of maxBytes.
    const p1 = readVisible(scope, { ...files, maxMessages: 10, maxBytes: 1_000 });
    assert(p1.kind === "page");
    expect(p1).toMatchObject(
      page(
        [
          { event: escapedRead, parentId: null, seq: 1 },
          { event: formFeedRead, parentId: "escaped-read", seq: 2 },
        ],
        true,
      ),
    );
    // Page 2 reports requiredBytes for oversized longWrite without reading secondLongWrite's payload.
    const payloadReads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(openOpenClawAgentDatabase(scope).db),
      ["payload"],
      (sql) =>
        !sql.includes("skip_payload") &&
        sql.includes("event_zstd") &&
        sql.includes("message_position")
          ? "payload"
          : null,
    );
    using payloadReadsGuard = { [Symbol.dispose]: payloadReads.restore };
    void payloadReadsGuard;
    const p2Oversized = readVisible(scope, {
      ...files,
      cursor: p1.cursor,
      maxMessages: 10,
      maxBytes: 1_000,
    });
    assert(p2Oversized.kind === "page");
    expect(p2Oversized.events).toEqual([]);
    expect(p2Oversized.hasMore).toBe(true);
    expect(p2Oversized.requiredBytes).toBeGreaterThan(40_000);
    expect(payloadReads.rowCounts.payload).toBe(0);
    // Page 2 retry with exact budget for longWrite fetches only longWrite, not secondLongWrite.
    const p2Fit = readVisible(scope, {
      ...files,
      cursor: p1.cursor,
      maxMessages: 10,
      maxBytes: p2Oversized.requiredBytes!,
    });
    assert(p2Fit.kind === "page");
    expect(p2Fit.events.map(({ event }) => event)).toEqual([longWrite]);
    expect(p2Fit.hasMore).toBe(true);
    expect(payloadReads.rowCounts.payload).toBe(1);
    // Append a new edit message in place while paging is in progress (same generation).
    const appendedEditMessage = {
      role: "assistant" as const,
      content: [{ type: "toolCall" as const, name: "Edit", arguments: { path: "late.ts" } }],
    };
    await persistTurn(scope, {
      touchSessionEntry: false,
      messages: [
        {
          eventId: "appended-edit",
          parentId: "filler",
          message: appendedEditMessage,
        },
      ],
    });
    const p3Continued = readVisible(scope, {
      ...files,
      cursor: p2Fit.cursor,
      maxMessages: 10,
      maxBytes: p2Oversized.requiredBytes! + 4_096,
    });
    assert(p3Continued.kind === "page");
    expect(p3Continued.events.map(({ event }) => event)).toMatchObject([
      secondLongWrite,
      { type: "message", id: "appended-edit", message: appendedEditMessage },
    ]);
    expect(p3Continued.hasMore).toBe(false);
    // Rewind to escapedRead with a new side branch -> old cursor resets, new scan drops later writes.
    const rewoundEdit = {
      type: "message",
      id: "rewound-edit",
      parentId: "escaped-read",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "edit", arguments: { path: "rewound.ts" } }],
      },
    };
    await replaceTranscriptEvents(scope, [escapedRead, longWrite, filler, rewoundEdit]);
    const afterRewind = readVisible(scope, { ...files, cursor: p3Continued.cursor });
    assert(afterRewind.kind === "reset");
    const rewoundFull = readVisible(scope, { ...files, cursor: afterRewind.cursor });
    assert(rewoundFull.kind === "page");
    expect(rewoundFull.events.map(({ event }) => event)).toEqual([escapedRead, rewoundEdit]);
    expect(rewoundFull.hasMore).toBe(false);
  });
});

it("bounds display delta sizing before its byte limit and resumes in order", async () => {
  const read = readTranscriptDisplayDelta;
  await withByteSizeScope(async (scope) => {
    const events = Array.from({ length: 512 }, (_, index) =>
      messageEvent(`event-${index}`, index === 0 ? null : `event-${index - 1}`, `🦞\0-${index}`),
    );
    await replaceTranscriptEvents(scope, events);
    const limits = { maxBytes: 1, maxEvents: 1_000 };
    read(scope, limits);
    const counter = countMetadata(scope, 'from "transcript_events"');
    using _ = { [Symbol.dispose]: counter.restore };
    expect(read(scope, limits)).toMatchObject(
      page([], true, {
        requiredBytes: eventBytes(events[0]),
        serializedBytes: 0,
      }),
    );
    expect(counter.rowCounts.metadata).toBeLessThanOrEqual(128);

    const expected = events.slice(0, 70);
    const maxBytes = expected.reduce((total, event) => total + eventBytes(event), 0);
    const first = read(scope, { ...limits, maxBytes });
    assert(first.kind === "page", "Expected the first delta page");
    expect(first.events.map(({ event }) => event)).toEqual(expected);
    expect(first).toMatchObject({ hasMore: true, serializedBytes: maxBytes });
    expect(first).not.toHaveProperty("requiredBytes");
    expect(counter.rowCounts.metadata).toBeLessThanOrEqual(256);

    const rest = read(scope, { cursor: first.cursor, maxEvents: 1_000, maxBytes: 1_000_000 });
    assert(rest.kind === "page", "Expected the remaining delta page");
    expect(rest.events.map(({ event }) => event)).toEqual(events.slice(expected.length));
    expect(rest.hasMore).toBe(false);
    expect(read(scope, { cursor: rest.cursor })).toMatchObject(page([], false));
  });
});

it.each(["incoming", "stored"])(
  "defers a rebuild when %s UTF-8 bytes exceed the synchronous budget",
  (source) => {
    const db = budgetDatabase();
    const event = { message: { role: "user", content: "🦞".repeat(SYNC_REBUILD_MAX_BYTES / 4) } };
    const serialized = JSON.stringify(event);
    expect(serialized.length).toBeLessThan(SYNC_REBUILD_MAX_BYTES);
    expect(Buffer.byteLength(serialized)).toBeGreaterThan(SYNC_REBUILD_MAX_BYTES);
    expect(shouldRebuild(db, "budget", [{ message: "small" }])).toBe(true);
    if (source === "stored") {
      db.prepare("INSERT INTO transcript_events (session_id, event_json) VALUES (?, ?)").run(
        "budget",
        serialized,
      );
    }
    expect(shouldRebuild(db, "budget", source === "incoming" ? [event] : [])).toBe(false);
  },
);

it("admits compressed transcript bytes before decoding and preserves canonical snapshot text", async () => {
  await withByteSizeScope(async (scope) => {
    const events = [
      messageEvent("large", null, "雪🦞".repeat(4096)),
      messageEvent("small", "large", "done", "assistant"),
    ];
    await replaceTranscriptEvents(scope, events);
    const database = openOpenClawAgentDatabase(scope);
    const compressed = database.db
      .prepare("SELECT seq FROM transcript_events WHERE session_id = ? AND event_zstd IS NOT NULL")
      .get(scope.sessionId);
    expect(compressed).toBeDefined();
    const canonical = events.map((event) => JSON.stringify(event));
    const sizeBytes = Buffer.byteLength(canonical.join("\n"));
    expect(readStats(scope).sizeBytes).toBe(sizeBytes);
    expect(loadEvents({ ...scope, maxEventBytes: sizeBytes })).toEqual(events);
    expect(readTranscriptEventRows(database, scope.sessionId).map((row) => row.eventJson)).toEqual(
      canonical,
    );
    const raw = (maxBytes: number) => readRaw(scope, { maxBytes });
    expect(raw(sizeBytes + events.length)).toMatchObject(
      page(
        events.map((event, seq) => ({ event, seq })),
        false,
        { serializedBytes: sizeBytes + 1 },
      ),
    );

    database.db
      .prepare(
        "UPDATE transcript_events SET event_zstd = x'010203' WHERE session_id = ? AND seq = ?",
      )
      .run(scope.sessionId, compressed!.seq!);
    expect(readStats(scope).sizeBytes).toBe(sizeBytes);
    expect(raw(1)).toMatchObject(
      page([], true, { requiredBytes: Buffer.byteLength(canonical[0]!) + 1, serializedBytes: 0 }),
    );
    expect(() => raw(sizeBytes + events.length)).toThrow();
    expect(() => loadEvents({ ...scope, maxEventBytes: sizeBytes - 1 })).toThrow(
      /transcript store is too large to export/u,
    );
    expect(() => loadEvents({ ...scope, maxEventBytes: sizeBytes })).toThrow();
  });
});

it.each([
  { incomingRows: 1, storedRows: SYNC_REBUILD_MAX_ROWS * 2, synchronous: false },
  { incomingRows: SYNC_REBUILD_MAX_ROWS + 1, storedRows: 1, synchronous: false },
])(
  "bounds rebuild preflight with $storedRows stored and $incomingRows incoming rows",
  ({ incomingRows, storedRows, synchronous }) => {
    const db = budgetDatabase();
    const event = { message: { role: "user", content: "small" } };
    const serialized = JSON.stringify(event);
    const insert = db.prepare(
      "INSERT INTO transcript_events (session_id, event_json) VALUES (?, ?)",
    );
    for (let index = 0; index < storedRows; index++) {
      insert.run("budget", serialized);
    }
    let sizedRows = 0;
    db.function("octet_length", (value) => {
      sizedRows++;
      return Buffer.byteLength(String(value));
    });
    expect(
      shouldRebuild(
        db,
        "budget",
        Array.from({ length: incomingRows }, () => event),
      ),
    ).toBe(synchronous);
    const remainingRows = SYNC_REBUILD_MAX_ROWS - incomingRows;
    expect(sizedRows).toBeLessThanOrEqual(Math.max(0, remainingRows + 1));
  },
);

it("bounds history tail sizing while retaining an oversized newest event", async () => {
  const read = readHistory;
  await withByteSizeScope(async (scope) => {
    await replaceTranscriptEvents(
      scope,
      [...Array.from({ length: 1_000 }, (_, index) => `old-${index}`), "large", "new"].map(
        (eventId, index, ids) =>
          messageEvent(
            eventId,
            ids[index - 1] ?? null,
            eventId === "large" || eventId === "new" ? "🦞".repeat(1024) : eventId,
            "assistant",
          ),
      ),
    );
    const options = { maxBytes: 1024, maxLines: 1_000, maxMessages: 1_000 };
    read(scope, options);
    const counter = countMetadata(scope, "session_transcript_active_events", "message_position");
    using _ = { [Symbol.dispose]: counter.restore };
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = read(scope, options);
      expect(result.totalMessages).toBe(1_002);
      expect(result.events).toEqual([
        expect.objectContaining({ event: expect.objectContaining({ id: "new" }) }),
      ]);
    }
    expect(counter.rowCounts.metadata).toBeLessThanOrEqual(6);
    await persistTurn(scope, {
      messages: [transcriptMessage("next", "new", { role: "user", content: "next" })],
      touchSessionEntry: false,
    });
    expect(read(scope, options).events.at(-1)?.event).toMatchObject({ id: "next" });
  });
});
