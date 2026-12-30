import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { isPendingBackgroundResultMessage } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { iterateSessionContextEntries } from "../../../packages/agent-core/src/harness/session/session.js";
import { parseSessionEntries } from "../../agents/sessions/session-manager-jsonl.js";
import * as sqliteQueries from "../../infra/kysely-sync.js";
import * as agentDatabase from "../../state/openclaw-agent-db.js";
import {
  applySessionEntryLifecycleMutation,
  loadSessionEntry,
  loadTranscriptEvents,
  resetSessionEntryLifecycle,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { withoutPayloadReads } from "./session-accessor.observation.test-support.js";
import {
  readRecentSessionTranscriptActiveEvents,
  waitForSessionTranscriptProjection,
} from "./session-accessor.sqlite-active-events.js";
import * as transcriptReads from "./session-accessor.sqlite-read.js";
import { appendSessionResetBoundary } from "./session-accessor.sqlite-reset-boundary.js";
import * as transcriptMetadata from "./session-accessor.sqlite-transcript-metadata-read.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { appendTranscriptMessageSync } from "./session-accessor.sqlite-transcript-write.kernel.js";
import { buildSessionResetBoundaryEvent } from "./session-reset-boundary-event.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";
import {
  reconcileSessionTranscriptIndexInTransaction,
  sessionTranscriptIndexNeedsReconcile,
} from "./session-transcript-index.js";
import { useTempSessionsFixture } from "./test-helpers.js";
import { createTranscriptEventInserter } from "./transcript-payload.js";

const transactionInjection = vi.hoisted(() => ({ run: null as (() => void) | null }));

vi.mock("../../state/openclaw-agent-execution.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/openclaw-agent-execution.js")>();
  const { decorateSessionExecutionCaptures } =
    await import("./session-execution-delivery.test-support.js");
  return {
    ...actual,
    ...decorateSessionExecutionCaptures(actual, (worker) => ({
      execute: (command, commandOptions) => {
        if (
          command.type === "session.lifecycle.reset" ||
          command.type === "session.lifecycle.project"
        ) {
          const inject = transactionInjection.run;
          transactionInjection.run = null;
          inject?.();
        }
        return worker.execute(command, commandOptions);
      },
    })),
  };
});

const fixture = useTempSessionsFixture("openclaw-reset-boundary-race-");
let storePath: string;

beforeEach(() => {
  storePath = fixture.storePath();
});

afterEach(() => {
  transactionInjection.run = null;
});

it("does not commit a reset after its caller closes during entry preparation", async () => {
  const sessionKey = "agent:main:closing-reset";
  const scope = { sessionKey, storePath };
  await upsertSessionEntryCore(scope, { sessionId: "current-reset", updatedAt: 10 });
  let current = true;
  const commitGuard = () => {
    if (!current) {
      throw new Error("reset caller closed");
    }
  };
  await expect(
    resetSessionEntryLifecycle({
      storePath,
      target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
      commitGuard,
      buildNextEntry: () => {
        commitGuard();
        queueMicrotask(() => {
          current = false;
        });
        return { sessionId: "stale-reset", updatedAt: 20 };
      },
    }),
  ).rejects.toThrow("reset caller closed");
  expect(loadSessionEntry(scope)?.sessionId).toBe("current-reset");
});

it.each(["single reset", "bulk lifecycle reset"])(
  "parents the %s boundary without hydrating caller message bodies",
  async (kind) => {
    const scope = {
      sessionId: "current-session",
      sessionKey: "agent:main:reset-race",
      storePath,
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 10 });
    const body = "retained reset message body ".repeat(8_192);
    appendTranscriptMessageSync(scope, {
      eventId: "initial",
      message: { role: "user", content: body },
      parentId: null,
    });
    const entry = { sessionId: "next-session", updatedAt: 20 };
    const resetBoundary = {
      context: "preserve-tail",
      reason: "reset",
      cwd: "/tmp/workspace",
    } as const;
    transactionInjection.run = () => {
      appendTranscriptMessageSync(scope, {
        eventId: "concurrent",
        message: { role: "user", content: "accepted concurrently" },
        parentId: "initial",
      });
    };

    await withoutPayloadReads("event_json", body, async () => {
      if (kind === "single reset") {
        await resetSessionEntryLifecycle({
          buildNextEntry: () => entry,
          resetBoundary,
          storePath,
          target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
        });
      } else {
        await applySessionEntryLifecycleMutation({
          skipMaintenance: true,
          storePath,
          upserts: [{ entry, resetBoundary, sessionKey: scope.sessionKey }],
        });
      }
    });

    const raw = await loadTranscriptEvents(scope);
    expect(raw).toContainEqual(
      expect.objectContaining({
        id: "initial",
        message: expect.objectContaining({ role: "user", content: body }),
      }),
    );
    const boundary = raw.find((event) => isRecord(event) && event.type === "reset");
    expect(boundary).toMatchObject({ parentId: "concurrent" });
    const expectConcurrent = async () => {
      await waitForSessionTranscriptProjection(scope);
      expect(
        readRecentSessionTranscriptActiveEvents(scope, 10).map(
          (event) => (event as { id?: unknown }).id,
        ),
      ).toContain("concurrent");
    };
    await expectConcurrent();

    await agentDatabase.closeOpenClawAgentDatabasesAsync();
    agentDatabase.closeOpenClawAgentDatabasesForTest();
    await expectConcurrent();
  },
);

it.each([
  ["without reading all of it", [], "m399", 100],
  [
    "on the selected branch when the last entry is beside it",
    [
      { type: "leaf", id: "select", parentId: "m399", targetId: "m398" },
      {
        type: "thinking_level_change",
        id: "beside-the-branch",
        parentId: "m398",
        appendMode: "side",
        thinkingLevel: "high",
      },
    ],
    "m398",
    500,
  ],
  [
    "under the last entry's exact ID",
    [{ type: "custom", id: " last ", parentId: "m399", customType: "note" }],
    " last ",
    500,
  ],
  [
    "under the end of the conversation when that was stored earlier",
    [
      { type: "custom", id: "end", parentId: "late", appendMode: "side", customType: "note" },
      { type: "leaf", id: "select", parentId: "m399", targetId: "end" },
      { type: "custom", id: "late", parentId: "m399", appendMode: "side", customType: "note" },
    ],
    "end",
    500,
  ],
])("writes the /reset marker for a long chat %s", async (_name, last, parentId, maxRowsRead) => {
  const sessionId = "long-chat";
  const sessionKey = "agent:main:long-chat";
  const entry = { sessionId, updatedAt: 10 };
  await upsertSessionEntryCore({ sessionKey, storePath }, entry);
  const options = {
    agentId: "main",
    path: resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" }).path,
  };
  const scope = { ...options, sessionId, sessionKey };
  const timestamp = "2026-12-01T00:00:00.000Z";
  agentDatabase.runOpenClawAgentWriteTransaction((writer) => {
    appendTranscriptEventsInTransaction(writer, scope, [
      ...Array.from({ length: 400 }, (_, index) => ({
        type: "message",
        id: `m${index}`,
        parentId: index === 0 ? null : `m${index - 1}`,
        timestamp,
        message: { role: index % 2 === 0 ? "user" : "assistant", content: `text ${index}` },
      })),
      ...last.map((event) => ({ ...event, timestamp })),
    ]);
    reconcileSessionTranscriptIndexInTransaction(writer.db, sessionId);
  }, options);

  const iterate = sqliteQueries.iterateSqliteQuerySync;
  let rowsRead = 0;
  const reads = vi.spyOn(sqliteQueries, "iterateSqliteQuerySync").mockImplementation(function* <
    Row,
  >(...args: Parameters<typeof sqliteQueries.iterateSqliteQuerySync<Row>>) {
    for (const row of iterate<Row>(...args)) {
      rowsRead++;
      yield row;
    }
  });
  try {
    agentDatabase.runOpenClawAgentWriteTransaction((writer) => {
      appendSessionResetBoundary(writer, scope, entry, {
        context: "clear",
        reason: "reset",
        boundaryId: "boundary",
        cwd: "/tmp/workspace",
      });
    }, options);
  } finally {
    reads.mockRestore();
  }

  expect(rowsRead).toBeLessThan(maxRowsRead);
  const boundary = (await loadTranscriptEvents({ sessionId, sessionKey, storePath })).at(-1);
  expect(boundary).toMatchObject({ type: "reset", id: "boundary", parentId });
  expect(boundary).not.toHaveProperty("firstKeptEntryId");
  if (last.length > 0) {
    await waitForSessionTranscriptProjection({ sessionId, sessionKey, storePath });
  }
  const database = agentDatabase.openOpenClawAgentDatabase(options);
  expect(sessionTranscriptIndexNeedsReconcile(database.db, sessionId)).toBe(false);
});

const tailMessage = (id: string, parentId: string, role: "user" | "assistant", extra = {}) => ({
  type: "message",
  id,
  parentId,
  message: { role, content: id, ...extra },
});
const waitingResult = tailMessage("result", "m399", "assistant", {
  provider: "openclaw",
  model: "automation-result",
  excludeFromContext: true,
  openclawModelPlacement: "pending",
});

it.each([
  ["ordinary replies", "daily", [], true],
  ["a waiting background result", "idle", [waitingResult], false],
  [
    "an earlier reset",
    "daily",
    [
      { type: "reset", id: "earlier", parentId: "m399", reason: "daily" },
      tailMessage("after", "earlier", "user"),
    ],
    true,
  ],
  [
    "an earlier reset that a stale automation looks past",
    "cron-stale",
    [
      { type: "reset", id: "earlier", parentId: "m399", reason: "daily", firstKeptEntryId: "m396" },
      tailMessage("after", "earlier", "user"),
    ],
    false,
  ],
  [
    "a rewind",
    "daily",
    [
      { type: "leaf", id: "rewind", parentId: "m399", targetId: "m396" },
      tailMessage("after", "m396", "assistant"),
    ],
    false,
  ],
  [
    "a branch that stored a reply before its question",
    "daily",
    [
      { type: "leaf", id: "pick", parentId: "m399", targetId: "m399" },
      { ...tailMessage("a1", "u1", "assistant"), appendMode: "side" },
      { ...tailMessage("u1", "m399", "user"), appendMode: "side" },
      tailMessage("u2", "a1", "user"),
      tailMessage("a2", "u2", "assistant"),
      tailMessage("u3", "a2", "user"),
      tailMessage("a3", "u3", "assistant"),
    ],
    false,
  ],
  [
    "a compaction",
    "daily",
    [
      {
        type: "compaction",
        id: "summary",
        parentId: "m399",
        summary: "s",
        tokensBefore: 1,
        firstKeptEntryId: "m398",
      },
    ],
    false,
  ],
  [
    "messages stored after the end of the conversation",
    "daily",
    [
      { ...tailMessage("end", "u4", "assistant"), appendMode: "side" },
      { type: "leaf", id: "pick", parentId: "m399", targetId: "end" },
      ...["u1", "a1", "u2", "a2", "u3", "u4"].map((id, index, ids) =>
        Object.assign(
          tailMessage(id, ids[index - 1] ?? "m399", id.startsWith("a") ? "assistant" : "user"),
          { appendMode: "side" },
        ),
      ),
    ],
    false,
  ],
  [
    "a background result placed six messages later",
    "daily",
    [
      waitingResult,
      ...["u1", "a1", "u2", "a2", "u3", "a3"].map((id, index, ids) =>
        tailMessage(id, ids[index - 1] ?? "result", id.startsWith("a") ? "assistant" : "user"),
      ),
      {
        type: "custom",
        id: "placement",
        parentId: "a3",
        customType: "openclaw.background-result-placement",
        data: { afterEntryId: "a3", resultEntryIds: ["result"] },
      },
    ],
    false,
  ],
] as const)(
  "keeps the same messages as a full read when a long chat ends in %s",
  async (_name, reason, last, fromTail) => {
    const sessionId = "long-tail";
    const sessionKey = "agent:main:long-tail";
    const entry = { sessionId, updatedAt: 10 };
    await upsertSessionEntryCore({ sessionKey, storePath }, entry);
    const options = {
      agentId: "main",
      path: resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" }).path,
    };
    const scope = { ...options, sessionId, sessionKey };
    const events = [
      { type: "message", id: "m0", parentId: null, message: { role: "user", content: "m0" } },
      ...Array.from({ length: 399 }, (_, index) =>
        tailMessage(`m${index + 1}`, `m${index}`, index % 2 === 0 ? "assistant" : "user"),
      ),
      ...last,
    ].map((event) => Object.assign({ timestamp: "2026-12-01T00:00:00.000Z" }, event));
    const boundary = { context: "preserve-tail", reason, boundaryId: "boundary" } as const;
    let expected: unknown;
    const reads = vi.spyOn(transcriptReads, "loadTranscriptEventsFromDatabase");
    let fullReads: number;
    try {
      agentDatabase.runOpenClawAgentWriteTransaction((writer) => {
        appendTranscriptEventsInTransaction(writer, scope, events);
        reconcileSessionTranscriptIndexInTransaction(writer.db, sessionId);
        expected = buildSessionResetBoundaryEvent({
          events: transcriptReads.loadTranscriptEventsFromDatabase(writer, sessionId, {
            projection: "reset-boundary",
          }),
          ...boundary,
        });
        reads.mockClear();
        appendSessionResetBoundary(writer, scope, entry, { ...boundary, cwd: "/tmp/workspace" });
      }, options);
      fullReads = reads.mock.calls.filter(
        (call) => call[2]?.projection === "reset-boundary",
      ).length;
    } finally {
      reads.mockRestore();
    }

    const stored = (await loadTranscriptEvents({ sessionId, sessionKey, storePath })).at(-1);
    expect(stored).toEqual({ ...Object(expected), timestamp: expect.any(String) });
    expect(fullReads).toBe(fromTail ? 0 : 1);
  },
);

const replyEvent = (id: string, parentId: string, content: unknown = id) => ({
  ...tailMessage(id, parentId, "assistant"),
  message: { role: "assistant", content },
});
const notices = Array.from({ length: 7 }, (_, index) =>
  replyEvent("n" + index, index === 0 ? "m0" : "n" + (index - 1)),
);
const toolSteps = Array.from({ length: 6 }, (_, index) => [
  replyEvent("c" + index, index === 0 ? "m0" : "r" + (index - 1), [
    { type: "toolCall", id: "t" + index, name: "read", arguments: {} },
  ]),
  {
    type: "message",
    id: "r" + index,
    parentId: "c" + index,
    message: { role: "toolResult", toolCallId: "t" + index, content: "ok" },
  },
]).flat();
const question = replyEvent("question", "r5", [{ type: "text", text: "Save it as is?" }]);
const phased = (text: string, phase = "final_answer") => ({
  type: "text",
  text,
  textSignature: JSON.stringify({ v: 1, id: phase, phase }),
});
const placedResults = (count: number, parentId: string) => {
  const ids = Array.from({ length: count }, (_, index) => "p" + index);
  const pending = ids.map((id, index) => ({
    ...waitingResult,
    id,
    parentId: ids[index - 1] ?? parentId,
  }));
  const data = { afterEntryId: ids.at(-1), resultEntryIds: ids };
  const customType = "openclaw.background-result-placement";
  return [...pending, { type: "custom", id: "placed", parentId: ids.at(-1), customType, data }];
};
const displayOnly = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    tailMessage("g" + index, index ? "g" + (index - 1) : "question", "assistant", {
      provider: "openclaw",
      model: "gateway-injected",
    }),
  );
const besideChat = {
  type: "custom",
  id: "beside",
  parentId: "m0",
  customType: "x",
  appendMode: "side",
};

it.each([
  ["scheduled notices", "daily", notices, ["n1", "n2", "n3", "n4", "n5", "n6"], 0],
  ["a question after a long tool turn", "daily", [...toolSteps, question], ["question"], 0],
  ["a silent reply", "daily", [...notices, replyEvent("silent", "n6", "NO_REPLY")], [], 0],
  ["an unfinished tool step", "daily", toolSteps.slice(0, -1), [], 0],
  [
    "part of an unfinished reply",
    "daily",
    [
      ...notices,
      tailMessage("part", "n6", "assistant", {
        openclawStreamFallback: { source: "segment", itemId: "part" },
      }),
    ],
    [],
    0,
  ],
  [
    "an interrupted reply",
    "daily",
    [...notices, tailMessage("cut", "n6", "assistant", { stopReason: "aborted" })],
    [],
    0,
  ],
  [
    "a note with a silent final answer",
    "daily",
    [
      ...notices,
      replyEvent("silent", "n6", [phased("Checking", "commentary"), phased("NO_REPLY")]),
    ],
    [],
    0,
  ],
  [
    "a question after a private reply",
    "daily",
    [
      ...notices,
      tailMessage("private", "n6", "assistant", { display: false, excludeFromContext: true }),
      replyEvent("question", "private"),
    ],
    ["question"],
    1,
  ],
  [
    "background results that still wait for their place",
    "daily",
    [...notices, ...placedResults(6, "n6").slice(0, -1)],
    ["n1", "n2", "n3", "n4", "n5", "n6"],
    1,
  ],
  [
    "display-only notices after a question",
    "daily",
    [...toolSteps, question, ...displayOnly(6)],
    ["question", "g0", "g1", "g2", "g3", "g4", "g5"],
    1,
  ],
  [
    "more display-only notices than a reset examines",
    "daily",
    [...toolSteps, question, ...displayOnly(24)],
    [],
    1,
  ],
  ["scheduled notices before an idle reset", "idle", notices, [], 0],
  [
    "a placed background result",
    "daily",
    [...notices, ...placedResults(1, "n6")],
    ["n2", "n3", "n4", "n5", "n6", "p0"],
    1,
  ],
  ["more placed results than fit", "daily", [...notices, ...placedResults(7, "n6")], [], 1],
] as const)(
  "carries over the last replies when a chat ends in %s",
  async (_name, reason, last, kept, newestEntriesFullReads) => {
    const reads = vi.spyOn(transcriptReads, "loadTranscriptEventsFromDatabase");
    const bodies = vi.spyOn(transcriptMetadata, "readTranscriptEventAtSeqInTransaction");
    onTestFinished(() => {
      reads.mockRestore();
      bodies.mockRestore();
    });
    const waiting = last.some((event) => event.id === "placed")
      ? []
      : last.filter(
          (event) => "message" in event && isPendingBackgroundResultMessage(event.message),
        );
    for (const [sessionId, extra, fullReads] of [
      ["newest-entries", [], newestEntriesFullReads],
      ["whole-chat", [besideChat], 1],
    ] as const) {
      const sessionKey = "agent:main:" + sessionId;
      const entry = { sessionId, updatedAt: 10 };
      await upsertSessionEntryCore({ sessionKey, storePath }, entry);
      const options = {
        agentId: "main",
        path: resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" }).path,
      };
      const events = [
        { type: "message", id: "m0", parentId: null, message: { role: "user", content: "m0" } },
        ...last,
        ...extra,
      ].map((event) => Object.assign({ timestamp: "2026-12-01T00:00:00.000Z" }, event));
      agentDatabase.runOpenClawAgentWriteTransaction((writer) => {
        const scope = { ...options, sessionId, sessionKey };
        appendTranscriptEventsInTransaction(writer, scope, events);
        reconcileSessionTranscriptIndexInTransaction(writer.db, sessionId);
        reads.mockClear();
        bodies.mockClear();
        appendSessionResetBoundary(writer, scope, entry, {
          context: "preserve-tail",
          reason,
          boundaryId: "boundary",
          cwd: "/tmp/workspace",
        });
      }, options);
      const read = bodies.mock.results.map((result) => Object(result.value?.event).id);
      expect(read.filter((id) => waiting.some((event) => event.id === id))).toEqual([]);
      expect(read.length).toBeLessThanOrEqual(48);
      expect(
        reads.mock.calls.filter((call) => call[2]?.projection === "reset-boundary"),
      ).toHaveLength(fullReads);
      const stored = await loadTranscriptEvents({ sessionId, sessionKey, storePath });
      const inMemory = buildSessionResetBoundaryEvent({
        events: stored.slice(0, -1),
        context: "preserve-tail",
        reason,
      });
      expect(Object(stored.at(-1)).firstKeptEntryId).toBe(inMemory.firstKeptEntryId);
      const entries = parseSessionEntries(
        stored.map((event) => JSON.stringify(event)).join("\n"),
      ).filter((parsed) => parsed.type !== "session");
      const context = Array.from(iterateSessionContextEntries(entries), (item) => item.entry.id);
      expect(context, sessionId).toEqual(["boundary", ...kept]);
    }
  },
);

it("preserves navigation nulls and raw parser semantics in reset reads", async () => {
  const sessionId = "reset-projection";
  await upsertSessionEntryCore(
    { sessionKey: "agent:main:reset-projection", storePath },
    { sessionId, updatedAt: 10 },
  );
  const database = agentDatabase.openOpenClawAgentDatabase({
    agentId: "main",
    path: resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" }).path,
  });
  const navigationEvents = [
    { type: "message", id: "user", timestamp: 1, message: { role: "user", content: "body" } },
    { type: "leaf", id: "empty", parentId: null, targetId: null },
    {
      type: "leaf",
      id: "selected",
      parentId: "empty",
      targetId: "user",
      appendParentId: null,
      appendMode: "side",
    },
    { type: "reset", id: "reset", parentId: "user", firstKeptEntryId: "user" },
  ] as const;
  const events = [
    ...navigationEvents,
    null,
    "opaque",
    ["opaque"],
    JSON.parse(`{"type":"opaque","body":${"[".repeat(1_001)}0${"]".repeat(1_001)}}`) as unknown,
  ];
  const insert = createTranscriptEventInserter(database.db, sessionId);
  events.forEach((event, seq) => insert({ seq, eventJson: JSON.stringify(event), createdAt: seq }));

  const read = (options?: Parameters<typeof transcriptReads.loadTranscriptEventsFromDatabase>[2]) =>
    transcriptReads.loadTranscriptEventsFromDatabase(database, sessionId, options);
  const projected = read({
    projection: "reset-boundary",
  });
  expect(projected[0]).toEqual({ ...navigationEvents[0], message: { role: "user" } });
  expect(projected.slice(1, 4)).toMatchObject(navigationEvents.slice(1));
  expect(projected[1]).not.toHaveProperty("appendParentId");
  expect(projected.slice(4)).toEqual(events.slice(4));
  expect(read()).toEqual(events);
  expect(read({ beforeEventSeq: 2 })).toEqual(events.slice(0, 2));

  insert({ seq: events.length, eventJson: "{", createdAt: events.length });
  for (const projection of [undefined, "reset-boundary"] as const) {
    expect(() => read({ projection })).toThrow(SyntaxError);
  }
});
