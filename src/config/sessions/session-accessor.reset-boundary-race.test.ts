import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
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
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { appendSessionResetBoundary } from "./session-accessor.sqlite-reset-boundary.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { appendTranscriptMessageSync } from "./session-accessor.sqlite-transcript-write.kernel.js";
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
  ["reads little for /reset", { context: "clear", reason: "reset" }, undefined, undefined, 100],
  ["reads little for daily", { context: "preserve-tail", reason: "daily" }, undefined, "m394", 100],
  [
    "reads little for daily after an earlier reset dropped an old result",
    { context: "preserve-tail", reason: "daily" },
    {
      393: { type: "reset", reason: "new", message: undefined },
      392: {
        type: "custom",
        message: undefined,
        customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
        data: { afterEntryId: "m391", resultEntryIds: ["m1"] },
      },
    },
    "m394",
    100,
  ],
  [
    "reads everything for daily when the first kept message is not indexed",
    { context: "preserve-tail", reason: "daily" },
    {
      396: {
        type: "compaction",
        message: undefined,
        summary: "summary",
        tokensBefore: 1,
        firstKeptEntryId: "unindexed",
      },
      100: { id: "unindexed" },
      101: { parentId: "unindexed" },
    },
    "m394",
    500,
  ],
] as const)(
  "writes the reset marker for a long chat: %s",
  async (_name, request, rows, kept, maxRowsRead) => {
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
          ...(rows as Record<number, object> | undefined)?.[index],
        })),
        {
          type: "thinking_level_change",
          id: "beside-the-branch",
          parentId: "m399",
          timestamp,
          appendMode: "side",
          thinkingLevel: "high",
        },
      ]);
      reconcileSessionTranscriptIndexInTransaction(writer.db, sessionId);
      writer.db
        .prepare("DELETE FROM transcript_event_identities WHERE session_id = ? AND event_id = ?")
        .run(sessionId, "unindexed");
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
          ...request,
          boundaryId: "boundary",
          cwd: "/tmp/workspace",
        });
      }, options);
    } finally {
      reads.mockRestore();
    }

    expect(rowsRead).toBeLessThan(maxRowsRead);
    const boundary = (await loadTranscriptEvents({ sessionId, sessionKey, storePath })).at(-1);
    expect(boundary).toMatchObject({
      type: "reset",
      id: "boundary",
      parentId: "beside-the-branch",
    });
    expect((boundary as { firstKeptEntryId?: string }).firstKeptEntryId).toBe(kept);
    const database = agentDatabase.openOpenClawAgentDatabase(options);
    expect(sessionTranscriptIndexNeedsReconcile(database.db, sessionId)).toBe(false);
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

  const read = (options?: Parameters<typeof loadTranscriptEventsFromDatabase>[2]) =>
    loadTranscriptEventsFromDatabase(database, sessionId, options);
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
