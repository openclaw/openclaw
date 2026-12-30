import assert from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import * as sqliteRuntime from "../../infra/node-sqlite.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly-open.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  appendTranscriptMessage,
  listSessionBranches,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import {
  branchMessage as message,
  branchSummary as branch,
  expectBranchList,
} from "./session-accessor.sqlite-branch-fixtures.test-support.js";
import { advanceSessionBranchScan } from "./session-accessor.sqlite-branches.js";
import {
  readSessionBranchSnapshot,
  readSessionBranchSummariesInWorker,
} from "./session-accessor.sqlite-branches.worker.js";
import { recordSessionParticipant } from "./session-accessor.sqlite-participants.native.js";
import { loadTranscriptEventsSync } from "./session-accessor.sqlite-read.js";
import { getSessionKysely, resolveSqliteTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { readSessionTranscriptHotWatermark } from "./session-accessor.sqlite-transcript-watermark-read.js";
import { replaceTranscriptSuffixEventsSync } from "./session-accessor.sqlite-transcript-write.js";
import { replaceTranscriptEventsSync } from "./session-accessor.sqlite-transcript-write.test-support.js";
import type { SessionBranchSummary } from "./session-accessor.types.js";
import type { SessionBranchSummarySnapshot } from "./session-history-read.types.js";
import { createTranscriptEventInserter, prepareTranscriptPayload } from "./transcript-payload.js";

const tempDirs = createTempDirTracker();

afterEach(async () => {
  vi.restoreAllMocks();
  for (const stateDir of tempDirs.dirs) {
    await cleanupSessionStateForTest({ stateDir });
  }
  tempDirs.cleanup();
  clearRuntimeConfigSnapshot();
});

function leaf(
  id: string,
  parentId: string,
  targetId: string,
  fields: Record<string, unknown> = {},
) {
  return { type: "leaf", id, parentId, targetId, ...fields };
}

const cases: Array<{
  name: string;
  events: Record<string, unknown>[];
  branches: SessionBranchSummary[];
}> = [
  {
    name: "validates a cycle before accepting its leaf's nonempty text",
    events: [
      message("root", null, "root"),
      { type: "extension", id: "cycle-parent", parentId: "cycle-message" },
      message("cycle-message", "cycle-parent", "must not bypass the cycle", {
        role: "assistant",
        appendMode: "side",
      }),
      leaf("selected", "root", "cycle-message"),
    ],
    branches: [branch("cycle-message", "", 0, true), branch("root", "root", 1)],
  },
  {
    name: "duplicate tip occurrences use the final record without reordering",
    events: [
      message("root", null, "root"),
      message("duplicate", "root", "old", { appendMode: "side", timestamp: "old time" }),
      message("middle", "root", "middle", { appendMode: "side" }),
      message("duplicate", "root", "new", { appendMode: "side", timestamp: "  new time  " }),
    ],
    branches: [
      branch("root", "root", 1, true),
      branch("duplicate", "new", 2, false, "  new time  "),
      branch("middle", "middle", 2),
      branch("duplicate", "new", 2, false, "  new time  "),
    ],
  },
  {
    name: "duplicate IDs can change from message to leaf control",
    events: [
      message("root", null, "root"),
      message("duplicate", "root", "discarded payload", { appendMode: "side" }),
      leaf("duplicate", "root", "root", { timestamp: "  marker time  " }),
      message("tail", "duplicate", "tail"),
    ],
    branches: [
      branch("tail", "tail", 2, true),
      branch("duplicate", "root", 1, false, "  marker time  "),
    ],
  },
  {
    name: "parentless rows and invalid controls retain reset navigation",
    events: [
      message("root", null, "root"),
      {
        type: "message",
        id: "parentless",
        message: { role: "assistant", content: "continuation" },
      },
      message("invalid", "", "must stay hidden"),
      { type: "extension", id: "opaque", parentId: "parentless", payload: "opaque" },
      leaf("selected", "opaque", "parentless", { appendParentId: "opaque" }),
      message("next", "opaque", "next"),
      leaf("invalid-control", "next", "root", { appendParentId: "missing" }),
      message("child", "invalid-control", "child"),
      { type: "reset", id: "reset", parentId: "child" },
      leaf("old-control", "reset", "root"),
      message("fresh", null, "fresh"),
    ],
    branches: [branch("fresh", "fresh", 5, true), branch("opaque", "continuation", 2)],
  },
  {
    name: "headlines count messages and preserve phase and timestamp rules",
    events: [
      message("root", null, [
        { type: "text", text: "user " },
        { type: "text", text: "joined" },
      ]),
      message("analysis", "root", "not the headline", { role: "assistant", phase: "commentary" }),
      message("answer", "analysis", "## **final**\n  [answer](https://example.com) ", {
        role: "assistant",
        phase: "final_answer",
      }),
      message("tool", "answer", { unrelated: "tool result" }, { role: "toolResult" }),
      { type: "message", id: "malformed", parentId: "tool", message: null },
      {
        type: "custom_message",
        id: "custom",
        parentId: "malformed",
        content: "not a message",
        timestamp: "  exact timestamp  ",
      },
      message(
        "joined",
        "root",
        [
          { type: "text", text: "café" },
          { type: "text", text: "🦞" },
        ],
        {
          appendMode: "side",
        },
      ),
    ],
    branches: [
      branch("custom", "final answer", 5, true, "  exact timestamp  "),
      branch("joined", "café🦞", 2),
    ],
  },
];

async function seedStoredBranchEvents(events: Record<string, unknown>[], canonical = false) {
  setRuntimeConfigSnapshot({});
  const agentId = "main";
  const env = { ...process.env, OPENCLAW_STATE_DIR: tempDirs.make("openclaw-branch-summary-") };
  const scope = {
    agentId,
    env,
    sessionId: "branch-summary",
    sessionKey: "agent:main:branch-summary",
  };
  await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const header = { type: "session", id: scope.sessionId, version: 3 };
  expect(replaceTranscriptEventsSync(scope, canonical ? [header, ...events] : [header])).toBe(true);
  if (!canonical && events.length) {
    runOpenClawAgentWriteTransaction(
      ({ db }) => {
        createTranscriptEventInserter(db, scope.sessionId).batch(
          events.map((event, index) => ({
            seq: index + 2,
            eventJson: JSON.stringify(event),
            createdAt: 1,
          })),
        );
      },
      { agentId, env },
    );
  }
  return scope;
}

it.each(cases)("$name", async ({ events, branches }) => {
  const scope = await seedStoredBranchEvents(events);
  await expectBranchList(scope, branches);
});

const seedCanonicalBranchEvents = (events: Record<string, unknown>[]) =>
  seedStoredBranchEvents(events, true);

it("reads branch summaries without loading participant display data", async () => {
  const scope = await seedCanonicalBranchEvents([
    message("root", null, "root headline"),
    message("answer", "root", "final answer", { role: "assistant" }),
  ]);
  recordSessionParticipant(scope, {
    identity: { type: "profile", id: "branch-viewer" },
    promptedAt: 1,
  });
  const result = withFreshOpenClawAgentDatabaseReadOnly((database) => {
    const tracked = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["participants"],
      (sql) => (sql.includes('from "session_participants"') ? "participants" : null),
    );
    using _ = { [Symbol.dispose]: tracked.restore };
    const snapshot = readSessionBranchSnapshot(database, scope);
    expect(snapshot).toMatchObject({
      status: "ok",
      branches: [branch("answer", "final answer", 2, true)],
    });
    expect(tracked.counts.participants).toBe(0);
    return snapshot;
  }, scope);
  expect(result.found).toBe(true);
});

const append = (
  scope: Awaited<ReturnType<typeof seedStoredBranchEvents>>,
  eventId: string,
  parentId: string,
  content: string,
  role = "user",
  now = 1_000,
  phase?: string,
) =>
  appendTranscriptMessage(scope, {
    eventId,
    parentId,
    now,
    message: { role, content, ...(phase ? { phase } : {}) },
  });

function branchSnapshot(
  scope: Awaited<ReturnType<typeof seedStoredBranchEvents>>,
  appendSafe: boolean,
) {
  const database = openOpenClawAgentDatabase(scope);
  const previous = readSessionBranchSnapshot(database, scope);
  assert(previous.status === "ok");
  expect(previous.appendSafe).toBe(appendSafe);
  return { database, read: () => readSessionBranchSnapshot(database, { ...scope, previous }) };
}

it("extends a selected ancestor while retaining its inactive descendants and headline", async () => {
  const events = [
    message("root", null, "root headline", { timestamp: "old time" }),
    message("side", "root", "side headline", { appendMode: "side" }),
    leaf("selected", "side", "root"),
  ];
  const scope = await seedCanonicalBranchEvents(events);
  await append(scope, "tool", "root", "tool result", "toolResult", 2_000);
  await append(scope, "analysis", "tool", "hidden", "assistant", 3_000, "commentary");
  await expectBranchList(scope, [
    branch("analysis", "root headline", 3, true, "1970-01-01T00:00:03.000Z"),
    branch("side", "side headline", 2),
  ]);
});

it("rescans when an append resolves an older opaque forward reference", async () => {
  const scope = await seedCanonicalBranchEvents([
    message("root", null, "root headline"),
    { type: "extension", id: "forward", parentId: "future" },
  ]);
  await expect(listSessionBranches(scope)).resolves.toMatchObject({
    status: "ok",
    branches: [
      { leafEntryId: "root", messageCount: 1, active: true },
      { leafEntryId: "forward", messageCount: 0, active: false },
    ],
  });
  await append(scope, "future", "root", "new headline");
  await expectBranchList(scope, [
    branch("future", "new headline", 2, true, "1970-01-01T00:00:01.000Z"),
    branch("forward", "new headline", 2),
  ]);
});

const trackHeadlineReads = (database: ReturnType<typeof openOpenClawAgentDatabase>) =>
  trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(database.db),
    ["headlines", "unbounded"],
    (sqlText) =>
      sqlText.includes('from "transcript_events"') &&
      sqlText.includes('as "event_json"') &&
      sqlText.includes('"seq" = ?')
        ? "headlines"
        : sqlText.includes('order by "seq" desc') && !sqlText.includes(" limit ")
          ? "unbounded"
          : null,
  );

it("reads only the newest usable appended headline while retaining cached history", async () => {
  const scope = await seedCanonicalBranchEvents([message("root", null, "original headline")]);
  const { database, read } = branchSnapshot(scope, true);
  let parentId = "root";
  for (const [eventId, content, role, phase] of [
    ["superseded", "large superseded body ".repeat(1_000), "user", undefined],
    ["answer", "latest visible answer", "assistant", "final_answer"],
    ["empty", "  ", "user", undefined],
    ["commentary", "not a headline", "assistant", "commentary"],
    ["tool", "tool payload", "toolResult", undefined],
  ] as const) {
    await append(scope, eventId, parentId, content, role, 1_000, phase);
    parentId = eventId;
  }
  const tracked = trackHeadlineReads(database);
  using _ = { [Symbol.dispose]: tracked.restore };
  expect(read()).toMatchObject({
    status: "ok",
    appendSafe: true,
    branches: [branch("tool", "latest visible answer", 6, true)],
  });
  expect(tracked.counts.headlines).toBe(3);
  expect(tracked.textBytes.headlines).toBeLessThan(1_000);
});

it.each([
  ["finds the newest headline of a long append first", 5_000, "new headline", [0, 1]],
  ["searches a long append without a headline in bounded parts", 5_001, undefined, [0, 5_000, 1]],
])("%s", async (_name, blank, headline, expectedReads) => {
  const scope = await seedCanonicalBranchEvents([message("root", null, "root headline")]);
  const { database, read } = branchSnapshot(scope, true);
  const listed = read();
  assert(listed.status === "ok");
  const id = (index: number) => (index < 0 ? "root" : `event-${index}`);
  const events = Array.from({ length: blank }, (_unused, index) =>
    message(id(index), id(index - 1), "hidden", { role: "assistant", phase: "commentary" }),
  );
  if (headline) {
    events.push(message(id(blank), id(blank - 1), headline));
  }
  runSqliteImmediateTransactionSync(database.db, () => {
    appendTranscriptEventsInTransaction(database, resolveSqliteTranscriptScope(scope), events);
  });
  const tracked = trackHeadlineReads(database);
  using _ = { [Symbol.dispose]: tracked.restore };
  let previous: SessionBranchSummarySnapshot = listed;
  for (const [part, reads] of expectedReads.entries()) {
    const before = tracked.counts.headlines;
    const result = readSessionBranchSnapshot(database, { ...scope, previous });
    expect(tracked.counts.headlines - before).toBe(reads);
    expect(tracked.counts.unbounded).toBe(0);
    const last = part === expectedReads.length - 1;
    assert(result.status === (last ? "ok" : "partial"));
    if (!last) {
      const next = advanceSessionBranchScan(database.path, scope.sessionKey, previous, result);
      expect(next).toMatchObject({ maxSeq: result.maxSeq, headlineSearch: result.headlineSearch });
      expect(
        advanceSessionBranchScan(database.path, scope.sessionKey, listed, {
          ...result,
          headlineSearch: { after: listed.maxSeq ?? 0 },
        }),
      ).toMatchObject({ headlineSearch: result.headlineSearch });
      previous = next;
    } else {
      expect(result.branches).toMatchObject([
        { headline: headline ?? "root headline", messageCount: 5_002, active: true },
      ]);
    }
  }
});

it.each(["unchanged", "extended", "rewritten", "truncated"] as const)(
  "looks up the headlines of a first scan in bounded parts (chat %s)",
  async (chat) => {
    const events = [
      message("root", null, "root headline"),
      ...Array.from({ length: 2_500 }, (_unused, index) =>
        message(`event-${index}`, index ? `event-${index - 1}` : "root", "hidden", {
          role: "assistant",
          phase: "commentary",
        }),
      ),
      // Only a row that extends the active path can be removed as a certified suffix.
      chat === "truncated"
        ? message("last", "event-2499", "hidden", { role: "assistant", phase: "commentary" })
        : message("last", "root", "last headline"),
    ];
    const scope = await seedCanonicalBranchEvents(events);
    const database = openOpenClawAgentDatabase(scope);
    const tracked = trackHeadlineReads(database);
    using _ = { [Symbol.dispose]: tracked.restore };
    let parts = 0;
    const read = (previous?: SessionBranchSummarySnapshot) => {
      parts++;
      const before = tracked.counts.headlines;
      const result = readSessionBranchSnapshot(database, { ...scope, previous });
      expect(tracked.counts.headlines - before).toBeLessThanOrEqual(1_000);
      return result;
    };
    const first = read();
    assert(first.status === "partial");
    const advance = (
      current: SessionBranchSummarySnapshot | undefined,
      next: SessionBranchSummarySnapshot,
    ) => advanceSessionBranchScan(database.path, scope.sessionKey, current, next);
    let previous: SessionBranchSummarySnapshot =
      chat === "truncated" ? advance(undefined, first) : first;
    if (chat === "truncated") {
      const stored = loadTranscriptEventsSync(scope);
      expect(replaceTranscriptSuffixEventsSync(scope, stored, stored.slice(0, -1))).toBe(true);
    } else if (chat === "extended") {
      await append(scope, "next", "last", "hidden", "assistant", 1_000, "commentary");
    } else if (chat === "rewritten") {
      replaceTranscriptEventsSync(scope, [
        { type: "session", id: scope.sessionId, version: 3 },
        ...events.slice(0, -1),
        message("last", "root", "rewritten headline"),
      ]);
      // A certified tail rewrite moves the kept position to the new generation.
      const { generation } = readSessionTranscriptHotWatermark(database, scope.sessionId);
      previous = { ...first, generation };
    }
    let result = read(previous);
    for (let tries = 0; result.status === "partial" && tries < 8; tries++) {
      previous = advance(previous, result);
      result = read(previous);
    }
    expect(result.status).toBe("ok");
    expect(parts).toBeLessThanOrEqual(chat === "truncated" ? 5 : 3);
    expect(result).toEqual(readSessionBranchSnapshot(database, { ...scope, whole: true }));
    expect(result).toMatchObject({
      appendSafe: true,
      branches:
        chat === "truncated"
          ? [{ headline: "root headline", active: true }]
          : [
              {
                headline: chat === "rewritten" ? "rewritten headline" : "last headline",
                active: true,
              },
              { headline: "root headline" },
            ],
    });
  },
);

it("rescans an unindexed legacy prefix after an append reuses one of its IDs", async () => {
  const scope = await seedStoredBranchEvents([message("legacy", null, "legacy headline")]);
  const { read } = branchSnapshot(scope, false);

  await append(scope, "legacy", "legacy", "duplicate creates a cycle");

  expect(read()).toMatchObject({
    status: "ok",
    appendSafe: false,
    branches: [branch("legacy", "", 0, true), branch("legacy", "", 0, true)],
  });
});

it("rejects a malformed unused row before choosing an available headline", async () => {
  const scope = await seedStoredBranchEvents([message("root", null, "available headline")]);
  const database = openOpenClawAgentDatabase(scope);
  executeSqliteQuerySync(
    database.db,
    getSessionKysely(database.db).insertInto("transcript_events").values({
      session_id: scope.sessionId,
      seq: 3,
      event_json: "{invalid",
      created_at: 1,
    }),
  );
  await expect(listSessionBranches(scope)).resolves.toEqual({ status: "failed" });
  expect(database.db.isTransaction).toBe(false);
});

it("uses one snapshot for navigation and lazy headline reads", async () => {
  const scope = await seedStoredBranchEvents([
    message("root", null, "original headline"),
    message("tail", "root", "tool payload", { role: "toolResult" }),
  ]);
  const database = openOpenClawAgentDatabase(scope);
  const writer = sqliteRuntime.openNodeSqliteDatabase(database.path);
  admitSqliteSchema(writer);
  const request = {
    database: { agentId: scope.agentId, path: database.path },
    sessionKey: scope.sessionKey,
  };
  const openSqlite = sqliteRuntime.openNodeSqliteDatabase;
  let changed = false;
  const spy = vi
    .spyOn(sqliteRuntime, "openNodeSqliteDatabase")
    .mockImplementation((pathname, options) => {
      const connection = openSqlite(pathname, options);
      if (pathname === database.path && options?.readOnly) {
        const prepare = connection.prepare.bind(connection);
        vi.spyOn(connection, "prepare").mockImplementation((sqlText) => {
          if (
            !changed &&
            sqlText.includes('from "transcript_events"') &&
            sqlText.includes('as "event_json"') &&
            sqlText.includes('"seq" = ?')
          ) {
            changed = true;
            expect(connection.isTransaction).toBe(true);
            runSqliteImmediateTransactionSync(writer, () => {
              executeSqliteQuerySync(
                writer,
                getSessionKysely(writer)
                  .updateTable("transcript_events")
                  .set(
                    prepareTranscriptPayload(
                      writer,
                      JSON.stringify(message("root", null, "replacement headline")),
                    ),
                  )
                  .where("session_id", "=", scope.sessionId)
                  .where("seq", "=", 2),
              );
              executeSqliteQuerySync(
                writer,
                getSessionKysely(writer)
                  .updateTable("transcript_rewrite_watermarks")
                  .set({ generation: "external-rewrite" })
                  .where("session_id", "=", scope.sessionId),
              );
            });
          }
          return prepare(sqlText);
        });
      }
      return connection;
    });
  try {
    expect(readSessionBranchSummariesInWorker(request)).toMatchObject({
      status: "ok",
      branches: [{ headline: "original headline", messageCount: 2 }],
    });
    expect(changed).toBe(true);
  } finally {
    spy.mockRestore();
    writer.close();
  }
  expect(readSessionBranchSummariesInWorker(request)).toMatchObject({
    status: "ok",
    branches: [{ headline: "replacement headline", messageCount: 2 }],
  });
});
