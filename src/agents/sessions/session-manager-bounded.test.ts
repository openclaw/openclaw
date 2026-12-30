import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { keepSqliteWorkersWarm } from "../../../test/setup-removed-databases.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  appendTranscriptMessageSync,
  loadTranscriptEvents,
  readSessionTranscriptVisibleMessageDeltaCore,
  readSessionTranscriptWatermark,
  readTranscriptRawDelta,
  rewindSessionToMessage,
  SessionTranscriptProjectionUnavailableError,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { stageSessionPendingInput } from "../../config/sessions/session-accessor.pending-inputs.js";
import { readSessionTranscriptBoundedActiveContextCore } from "../../config/sessions/session-accessor.sqlite-active-context.js";
import { replaceTranscriptEventsSync } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { resolveSessionTranscriptDatabasePath } from "../../config/sessions/session-accessor.transcript-target.js";
import {
  SYNC_REBUILD_MAX_BYTES,
  SYNC_REBUILD_MAX_ROWS,
} from "../../config/sessions/session-transcript-index.js";
import { runWithSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { waitForSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import { buildSessionTranscriptTurnExpectedState } from "../../config/sessions/session-transcript-turn-state.js";
import { useAgentDatabaseDirectories } from "../../state/openclaw-agent-db-lifecycle.test-support.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  deferOpenClawAgentPostCommitPublication,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import * as agentExecution from "../../state/openclaw-agent-execution.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { repairRejectedThinkingReplayInSessionManager } from "../embedded-agent-runner/thinking-replay-repair.js";
import { isRecordedModelFallbackStop } from "../model-fallback-stop.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { sessionScope } from "./session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "./session-manager-reader.test-support.js";
import * as reloads from "./session-manager-reload.js";
import * as reloadKernel from "./session-manager-reload.kernel.js";
import type { SessionEntry } from "./session-manager-types.js";
import { keepPendingResults } from "./session-manager-view-types.js";
import {
  withSessionManagerWrite,
  withSessionManagerWriteAssertion,
} from "./session-manager-write-admission.js";
import { SessionManager } from "./session-manager.js";
import { toolResult } from "./session-message-fixtures.test-support.js";

const { uuidQueue } = vi.hoisted(() => ({ uuidQueue: [] as string[] }));
keepSqliteWorkersWarm();

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomUUID: () =>
      (uuidQueue.shift() ??
        actual.randomUUID()) as `${string}-${string}-${string}-${string}-${string}`,
  };
});

const tempDirs = useAgentDatabaseDirectories();

async function createSessionScope(sessionId: string, filename = "sessions.json") {
  const dir = tempDirs.make("openclaw-session-manager-");
  const scope = sessionScope(path.join(dir, filename), sessionId);
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: 1 });
  return {
    dir,
    scope,
    openWindow: (maxEvents: number) =>
      SessionManager.openBounded(scope, { cwd: dir, maxBytes: 4096, maxEvents }),
    openDatabase: () =>
      openOpenClawAgentDatabase({
        agentId: scope.agentId,
        path: resolveSessionTranscriptDatabasePath(scope),
      }),
    appendText: (
      eventId: string,
      role: "user" | "assistant",
      content: string,
      parentId?: string | null,
    ) =>
      appendTranscriptMessage(scope, {
        cwd: dir,
        eventId,
        ...(parentId === undefined ? {} : { parentId }),
        message: { role, content },
      }),
  };
}

function reconcile(scope: ReturnType<typeof sessionScope>) {
  return waitForSessionTranscriptIndexReconcile({
    agentId: scope.agentId,
    path: resolveSessionTranscriptDatabasePath(scope),
  });
}

function buildAssistantMessage(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "messages" as const,
    provider: "anthropic" as const,
    model: "sonnet-4.6" as const,
    usage: createZeroUsageFixture(),
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };
}

afterEach(() => {
  uuidQueue.length = 0;
});

it("keeps generated entry ids unique outside a bounded transcript tail", async () => {
  const { scope, openWindow, appendText } = await createSessionScope("bounded-id-session");
  await appendText("deadbeef", "user", "omitted");
  await appendText("tail", "user", "retained", "deadbeef");

  const manager = openWindow(1);
  expect(manager.getEntry("deadbeef")).toBeUndefined();

  const messageId = "deadbeef-0000-4000-8000-000000000000";
  const thinkingId = "deadbeef-0000-4000-8000-000000000001";
  uuidQueue.push(messageId);
  const appended = manager.appendMessageWithTranscriptAnchor(makeUserMessage("persisted", 2));

  expect(appended).toMatchObject({ entryId: messageId, anchor: { effectiveParentId: "tail" } });
  uuidQueue.push(thinkingId);
  expect(await manager.appendThinkingLevelChange("high")).toBe(thinkingId);
  await expect(loadTranscriptEvents(scope)).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: messageId, parentId: "tail" }),
      expect.objectContaining({ id: thinkingId, parentId: messageId }),
    ]),
  );
});

it("retries a stale bounded append without parsing transcript rows outside the bounded context", async () => {
  const { scope, openWindow, openDatabase, appendText } =
    await createSessionScope("bounded-stale-append");
  await appendText("excluded", "user", "excluded");
  await appendText("retained", "user", "retained", "excluded");
  const manager = openWindow(1);
  const database = openDatabase();
  database.db
    .prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = ? AND seq = 1")
    .run("{excluded-row-is-not-json", scope.sessionId);
  await appendText("out-of-band", "assistant", "late", "retained");

  const appendedId = await manager.appendModelChange("openai", "gpt-5.6");

  expect(
    database.db
      .prepare(
        "SELECT parent_id FROM transcript_event_identities WHERE session_id = ? AND event_id = ?",
      )
      .get(scope.sessionId, appendedId),
  ).toEqual({ parent_id: "out-of-band" });
  expect(
    database.db
      .prepare("SELECT event_json FROM transcript_events WHERE session_id = ? AND seq = 1")
      .get(scope.sessionId),
  ).toEqual({ event_json: "{excluded-row-is-not-json" });
});

it("accepts a prepared assistant whose parent is the admitted user", async () => {
  const { dir, scope, openDatabase } = await createSessionScope("admitted-assistant");
  const manager = SessionManager.open(scope, dir);
  const admitted = manager.appendMessageWithTranscriptAnchor(makeUserMessage("current", 1));
  if (!admitted.anchor) {
    throw new Error("missing admission anchor");
  }

  const database = openDatabase();
  const reads = trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(database.db),
    ["identity"],
    (sql) =>
      /^select\b/iu.test(sql) &&
      /from "transcript_event_identities" where/iu.test(sql) &&
      /"event_id" = \?/u.test(sql)
        ? "identity"
        : null,
  );
  const reply = buildAssistantMessage("reply");
  let replyId: string;
  try {
    replyId = runWithSessionTranscriptReadFence(
      { ...admitted.anchor, logicalTurnId: "current", role: "user" },
      () => manager.appendMessage(reply),
    );
  } finally {
    reads.restore();
  }

  expect(manager.getBranch().map((entry) => entry.id)).toEqual([admitted.entryId, replyId]);
  await closeOpenClawAgentDatabasesAsync(dir);
  closeOpenClawAgentDatabasesForTest(dir);
  const reopened = SessionManager.open(scope, dir);
  expect(reopened.getBranch().map((entry) => entry.id)).toEqual([admitted.entryId, replyId]);
  expect(reopened.getEntry(replyId)).toMatchObject({
    type: "message",
    parentId: admitted.entryId,
    message: reply,
  });
  expect(reopened.buildSessionContext().messages).toMatchObject([
    { role: "user", content: "current", timestamp: 1 },
    reply,
  ]);
  expect(reads.counts.identity).toBeGreaterThan(0);
  expect(reads.counts.identity).toBeLessThanOrEqual(2);
});

it.each(["sync", "async"] as const)(
  "rebases a fenced %s append without reading the obsolete payloads",
  async (mode) => {
    const { dir, scope } = await createSessionScope("fenced-assistant-rebase");
    const seed = SessionManager.open(scope, dir);
    const earlierUserId = seed.appendMessage(makeUserMessage("earlier retained payload", 0));
    const admission = seed.appendMessageWithTranscriptAnchor(makeUserMessage("current", 1));
    if (!admission.anchor) {
      throw new Error("missing admission anchor");
    }

    await runWithSessionTranscriptReadFence(
      { ...admission.anchor, logicalTurnId: "current", role: "user" },
      async () => {
        const fenced = SessionManager.open(scope, dir);
        expect(
          appendTranscriptMessageSync(scope, {
            eventId: "concurrent-assistant",
            message: {
              ...buildAssistantMessage("concurrent"),
              details: JSON.parse(`${"[".repeat(1100)}1${"]".repeat(1100)}`),
            },
            now: 2,
          }).ok,
        ).toBe(true);
        const retained = fenced.getEntry(earlierUserId);
        if (retained?.type !== "message" || retained.message.role !== "user") {
          throw new Error("missing retained user");
        }
        const content = retained.message.content;
        const readObsoletePayload = vi.fn(() => content);
        Object.defineProperty(retained.message, "content", {
          enumerable: true,
          get: readObsoletePayload,
        });
        const reply = buildAssistantMessage("reply");
        const replyId =
          mode === "sync" ? fenced.appendMessage(reply) : await fenced.appendMessageAsync(reply);
        expect(readObsoletePayload).not.toHaveBeenCalled();
        expect(fenced.getBranch().map((entry) => entry.id)).toEqual([
          earlierUserId,
          admission.entryId,
          "concurrent-assistant",
          replyId,
        ]);
        expect(fenced.buildSessionContext().messages.at(-1)).toMatchObject({
          role: "assistant",
          content: [{ text: "reply" }],
        });
      },
    );
  },
);

it("adopts a fenced assistant when another append commits before its reload", async () => {
  const { dir, scope } = await createSessionScope("post-commit-append");
  const seed = SessionManager.open(scope, dir);
  const admission = seed.appendMessageWithTranscriptAnchor(makeUserMessage("current", 1));
  if (!admission.anchor) {
    throw new Error("missing admission anchor");
  }

  runWithSessionTranscriptReadFence(
    { ...admission.anchor, logicalTurnId: "current", role: "user" },
    () => {
      const fenced = SessionManager.open(scope, dir);
      const corePrototype = Object.getPrototypeOf(
        Object.getPrototypeOf(Object.getPrototypeOf(fenced)),
      ) as { reloadPersistedTranscriptAfterAppend: () => void };
      const originalReload = corePrototype.reloadPersistedTranscriptAfterAppend;
      using reload = vi
        .spyOn(corePrototype, "reloadPersistedTranscriptAfterAppend")
        .mockImplementation(function (this: SessionManager, ...args: unknown[]) {
          expect(
            appendTranscriptMessageSync(scope, {
              appendIntent: "active-branch",
              eventId: "post-commit-user",
              message: { role: "user", content: "later", timestamp: 3 },
              now: 3,
            }).ok,
          ).toBe(true);
          return originalReload.apply(this, args as []);
        });

      const replyId = fenced.appendMessage(buildAssistantMessage("reply"));
      expect(reload).toHaveBeenCalledOnce();

      expect(fenced.getBranch().map((entry) => entry.id)).toEqual([admission.entryId, replyId]);
      expect(fenced.getBranch().some((entry) => entry.id === "post-commit-user")).toBe(false);
    },
  );
});

it("adopts suffix cleanup before earlier-queued post-commit observers run", async () => {
  const { dir, scope } = await createSessionScope("suffix-commit-order");
  const manager = SessionManager.open(scope, dir);
  const retainedId = manager.appendMessage(makeUserMessage("keep", 1));
  const removedId = manager.appendMessage(buildAssistantMessage("remove"));
  let observedIds: string[] | undefined;

  runOpenClawAgentWriteTransaction((database) => {
    expect(
      deferOpenClawAgentPostCommitPublication(database, () => {
        observedIds = manager.getBranch().map((entry) => entry.id);
      }),
    ).toBe(true);
    expect(manager.removeTrailingEntries((entry) => entry.id === removedId)).toBe(1);
  }, scope);

  expect(observedIds).toEqual([retainedId]);
  expect(manager.getBranch().map((entry) => entry.id)).toEqual([retainedId]);
});

it("excludes interleaved display payloads without inventing events or losing fenced append ancestry", async () => {
  const { dir, scope } = await createSessionScope("display");
  const manager = SessionManager.open(scope, dir);
  const userId = manager.appendMessage(makeUserMessage("retained", 1));
  const display = () =>
    manager.appendMessage({
      role: "custom",
      customType: "display-test",
      content: "x".repeat(20_000),
      display: true,
      excludeFromContext: true,
      timestamp: 1,
    });
  display();
  manager.appendMessage(makeUserMessage("also retained", 1));
  manager.appendCompaction("summary", userId, 100);
  const tailId = display();
  const limits = { maxEvents: 3, maxBytes: 4096 };
  const read = () => readSessionTranscriptBoundedActiveContextCore(scope, limits);
  const context = read();
  expect(context.events).toHaveLength(4);
  expect(context.serializedBytes).toBe(
    context.events.reduce<number>(
      (sum, event) => sum + Buffer.byteLength(JSON.stringify(event)) + 1,
      0,
    ),
  );
  expect(context.serializedBytes).toBeLessThan(limits.maxBytes);
  expect(context.activeLeafEntryId).toBe(tailId);
  const bounded = SessionManager.openBounded(scope, limits);
  expect(bounded.getAppendParentId()).toBe(tailId);
  expect(bounded.buildSessionContext()).toEqual(manager.buildSessionContext());
  const appended = bounded.appendMessageWithTranscriptAnchor(makeUserMessage("current", 2));
  expect(appended.anchor?.effectiveParentId).toBe(tailId);
  if (!appended.anchor) {
    throw new Error("missing admission anchor");
  }
  runWithSessionTranscriptReadFence(
    { ...appended.anchor, logicalTurnId: "display-turn", role: "user" },
    () => {
      expect(read().events).toEqual(context.events);
      const fenced = SessionManager.openBounded(scope, limits);
      expect(fenced.getAppendParentId()).toBe(tailId);
      expect(fenced.buildSessionContext()).toEqual(manager.buildSessionContext());
      expect(SessionManager.open(scope, dir).buildSessionContext()).toEqual(
        manager.buildSessionContext(),
      );
      const retargeted = SessionManager.inMemory(dir);
      retargeted.setSessionTarget(scope);
      expect(retargeted.buildSessionContext()).toEqual(manager.buildSessionContext());
    },
  );
  expect(SessionManager.open(scope, dir).getBranch().at(-1)?.id).toBe(appended.entryId);
});

it.each(["sync", "async"])(
  "keeps appended display payloads out of a bounded view (%s)",
  async (mode) => {
    const { dir, scope } = await createSessionScope(`display-append-${mode}`);
    const manager = await SessionManager.openBoundedAsync(scope, {
      cwd: dir,
      maxBytes: 4096,
      maxEvents: 10,
    });
    const user = await manager.appendMessageWithTranscriptAnchorAsync(makeUserMessage("keep", 1));
    const side = await manager.appendMessageWithTranscriptAnchorAsync(makeUserMessage("side", 2));
    await manager.appendLeafControlAsync({
      targetId: user.entryId,
      appendParentId: side.entryId,
      appendMode: "side",
    });
    const displayIds: string[] = [];
    for (let index = 0; index < 3; index++) {
      const message = {
        role: "custom" as const,
        customType: "display-test",
        content: `display-${index}:` + "x".repeat(20_000),
        display: true,
        excludeFromContext: true as const,
        timestamp: index + 2,
      };
      const appended =
        mode === "async"
          ? await manager.appendMessageWithTranscriptAnchorAsync(message)
          : manager.appendMessageWithTranscriptAnchor(message);
      displayIds.push(appended.entryId);
      expect(manager.getEntry(appended.entryId)).toBeUndefined();
      expect(manager.getAppendParentId()).toBe(appended.entryId);
      expect(manager.getBranch().map((entry) => entry.id)).toEqual([user.entryId]);
    }
    const answer = await manager.appendMessageWithTranscriptAnchorAsync(
      buildAssistantMessage("reply"),
    );
    expect(manager.getBranch().map((entry) => entry.id)).toEqual([user.entryId, answer.entryId]);
    await reconcile(scope);
    const reopened = await SessionManager.openBoundedAsync(scope, {
      maxBytes: 4096,
      maxEvents: 10,
    });
    expect(manager.getBranch()).toEqual(reopened.getBranch());
    const events = await loadTranscriptEvents(scope);
    expect(
      events.filter((entry) => displayIds.includes((entry as { id: string }).id)),
    ).toHaveLength(3);
    expect(
      [...displayIds, answer.entryId].map((id) =>
        events.find((entry) => (entry as { id: string }).id === id),
      ),
    ).toEqual(
      [side.entryId, ...displayIds].map((parentId) => expect.objectContaining({ parentId })),
    );
  },
);

it.each(["assistant", "toolResult"] as const)(
  "rejects a fenced %s when a later hidden user has advanced the turn",
  async (role) => {
    const { dir, scope, openWindow } = await createSessionScope(`fenced-${role}`);
    const manager = SessionManager.open(scope, dir);
    manager.appendMessage(makeUserMessage("previous", 1));
    const admission = manager.appendMessageWithTranscriptAnchor(makeUserMessage("admitted", 2));
    manager.appendMessage(makeUserMessage("newer", 3));
    if (!admission.anchor) {
      throw new Error("missing current-turn anchor");
    }

    runWithSessionTranscriptReadFence(
      { ...admission.anchor, logicalTurnId: `fenced-${role}`, role: "user" },
      () => {
        const fenced = openWindow(8);
        const reply =
          role === "assistant"
            ? buildAssistantMessage("stale reply")
            : {
                role,
                toolCallId: "stale-tool-call",
                toolName: "test_tool",
                content: [{ type: "text" as const, text: "stale result" }],
                isError: false,
                timestamp: 4,
              };
        expect(() => fenced.appendMessage(reply)).toThrow(
          "Transcript changed while preparing rewrite",
        );
      },
    );
  },
);

it("rejects suffix cleanup when the admission fence hides later transcript rows", async () => {
  const { dir, scope } = await createSessionScope("fenced-cleanup");
  const manager = SessionManager.open(scope, dir);
  manager.appendMessage(makeUserMessage("retained", 1));
  const removableId = manager.appendMessage(buildAssistantMessage("temporary"));
  const admission = manager.appendMessageWithTranscriptAnchor(makeUserMessage("current turn", 2));
  manager.appendMessage(buildAssistantMessage("hidden response"));
  const raw = await loadTranscriptEvents(scope);
  if (!admission.anchor) {
    throw new Error("missing current-turn anchor");
  }

  runWithSessionTranscriptReadFence(
    { ...admission.anchor, logicalTurnId: "fenced-cleanup", role: "user" },
    () => {
      const fenced = SessionManager.open(scope, dir);
      const entries = fenced.getEntries();
      expect(() => fenced.removeTrailingEntries((entry) => entry.id === removableId)).toThrow(
        /admission hides rows needed for suffix mutation/,
      );
      expect(fenced.getEntries()).toEqual(entries);
    },
  );
  await expect(loadTranscriptEvents(scope)).resolves.toEqual(raw);
});

it("retains the forward cut after consecutive excluded first-kept entries", async () => {
  const count = 2;
  const { dir, scope } = await createSessionScope("excluded-cut", "openclaw-agent.sqlite");
  const manager = SessionManager.open(scope, dir);
  manager.appendMessage(makeUserMessage("summarized away", 1));
  const excluded = Array.from({ length: count }, () =>
    manager.appendMessage({
      role: "custom",
      customType: "display-test",
      content: "display only",
      display: true,
      excludeFromContext: true,
      timestamp: 2,
    }),
  );
  const firstKept = excluded.at(0);
  if (!firstKept) {
    throw new Error("missing first-kept fixture");
  }
  manager.appendMessage(makeUserMessage("retained", 3));
  manager.appendCompaction("summary", firstKept, 100);
  const expected = manager.buildSessionContext();
  expect(expected.messages).toMatchObject([
    { role: "compactionSummary", summary: "summary" },
    { role: "user", content: "retained" },
  ]);
  const bounded = SessionManager.openBounded(scope, { maxEvents: 4, maxBytes: 4096 });
  expect(bounded.buildSessionContext()).toEqual(expected);
  bounded.appendMessage(makeUserMessage("after reopen", 4));
  expect(SessionManager.open(scope, dir).buildSessionContext().messages).toMatchObject([
    ...expected.messages,
    { role: "user", content: "after reopen" },
  ]);
});

it("preserves the durable leaf when bounded cleanup removes the whole selected window", async () => {
  const { dir, scope, openWindow } = await createSessionScope("whole-window-session");
  const seed = SessionManager.open(scope, dir);
  const durableId = seed.appendMessage(makeUserMessage("durable", 1));
  const removableId = seed.appendMessage(buildAssistantMessage("temporary"));
  await reconcile(scope);

  const bounded = openWindow(1);
  expect(bounded.removeTrailingEntries((entry) => entry.id === removableId)).toBe(1);
  const reopened = SessionManager.open(scope, dir);
  expect(reopened.getAppendParentId()).toBe(durableId);
  expect(reopened.buildSessionContext().messages).toMatchObject([{ content: "durable" }]);
  reopened.appendMessage(makeUserMessage("after cleanup", 2));
  expect(SessionManager.open(scope, dir).buildSessionContext().messages).toMatchObject([
    { content: "durable" },
    { content: "after cleanup" },
  ]);
});

it("bounds runtime hydration while preserving older durable transcript rows on rewrites", async () => {
  const { dir, scope, openWindow } = await createSessionScope("bounded-runtime-session");
  for (const content of ["oldest", "middle", "latest"]) {
    await appendTranscriptMessage(scope, { cwd: dir, message: { role: "user", content } });
  }

  const manager = openWindow(2);

  expect(manager.buildSessionContext().messages).toMatchObject([
    { content: "middle" },
    { content: "latest" },
  ]);
  expect(manager.getEntries()).toHaveLength(2);
  expect(
    manager.removeTrailingEntries(
      (entry) =>
        entry.type === "message" &&
        "content" in entry.message &&
        entry.message.content === "latest",
    ),
  ).toBe(1);
  await expect(loadTranscriptEvents(scope)).resolves.toMatchObject([
    { type: "session" },
    { message: { content: "oldest" } },
    { message: { content: "middle" } },
  ]);
});

it("rejects bounded cleanup across opaque hydration-boundary rows", async () => {
  const { dir, scope, openWindow, openDatabase } =
    await createSessionScope("bounded-opaque-boundary");
  const seed = SessionManager.open(scope, dir);
  seed.appendMessage(makeUserMessage("retained", 1));
  seed.appendMessage(makeUserMessage("remove", 2));
  await appendTranscriptEvent(scope, {
    type: "future-metadata",
    id: "opaque-boundary",
    parentId: null,
  });
  seed.reloadPersistedTranscript();
  seed.appendMessage(makeUserMessage("remove", 3));
  await reconcile(scope);
  const manager = openWindow(1);
  openDatabase()
    .db.prepare("UPDATE transcript_events SET event_json = '{' WHERE session_id = ? AND seq = 3")
    .run(scope.sessionId);

  expect(() =>
    manager.removeTrailingEntries(
      (entry) =>
        entry.type === "message" &&
        "content" in entry.message &&
        entry.message.content === "remove",
    ),
  ).toThrow("Bounded transcript cleanup cannot cross the hydrated removal window");
});

it("trims a bounded reply when the row before the window is a pending result", async () => {
  const { dir, scope, openWindow } = await createSessionScope("bounded-pending-result");
  const seed = SessionManager.open(scope, dir);
  const user = await seed.appendMessageAsync(makeUserMessage("Continue", 1));
  const result = await seed.appendMessageAsync(
    Object.assign(buildAssistantMessage("Finding"), {
      provider: "openclaw",
      model: "automation-result",
      excludeFromContext: true as const,
      openclawModelPlacement: "pending" as const,
    }),
  );
  await seed.appendMessageAsync(buildAssistantMessage("remove"));
  await reconcile(scope);

  expect(
    await openWindow(1).removeTrailingEntriesAsync(
      (entry) => entry.type === "message" && entry.message.role === "assistant",
      { [keepPendingResults]: true },
    ),
  ).toBe(1);
  const reopened = SessionManager.open(scope, dir);
  expect(reopened.getBranch().map((entry) => entry.id)).toEqual([user, result]);
  expect(reopened.getLeafId()).toBe(result);
});

it.each(
  (["behind", "between"] as const).flatMap((older) =>
    (["sync", "async", "keep results"] as const).map((mode) => ({ older, mode })),
  ),
)(
  "refuses a bounded trim with an unloaded matching reply $older the pending result ($mode)",
  async ({ older, mode }) => {
    const { dir, scope, openWindow } = await createSessionScope(`gap-${older}-${mode}`);
    const seed = SessionManager.open(scope, dir);
    const names = new Map<string, string>();
    const add = async (name: string, message: Parameters<typeof seed.appendMessageAsync>[0]) =>
      names.set((await seed.appendMessageAsync(message))!, name);
    const pending = () =>
      Object.assign(buildAssistantMessage("Finding"), {
        provider: "openclaw",
        model: "automation-result",
        excludeFromContext: true as const,
        openclawModelPlacement: "pending" as const,
      });
    await add("user", makeUserMessage("Continue", 1));
    if (older === "behind") {
      await add("older", buildAssistantMessage("remove first"));
      await add("result", pending());
    } else {
      await add("result", pending());
      await add("older", buildAssistantMessage("remove first"));
    }
    await add("newer", buildAssistantMessage("remove last"));
    await reconcile(scope);
    const manager = openWindow(1);
    const loaded = manager.getBranch().map((entry) => names.get(entry.id) ?? entry.type);
    const matches = (entry: SessionEntry) =>
      entry.type === "message" && entry.message.role === "assistant";
    const outcome = await (async () =>
      mode === "sync"
        ? manager.removeTrailingEntries(matches)
        : await manager.removeTrailingEntriesAsync(
            matches,
            mode === "keep results" ? { [keepPendingResults]: true } : undefined,
          ))().catch((error: unknown) => String(error));
    const stored = SessionManager.open(scope, dir)
      .getBranch()
      .map((entry) => names.get(entry.id) ?? entry.type);
    expect({ loaded, outcome, stored }).toEqual({
      loaded: ["result", "newer"],
      outcome: "RangeError: Bounded transcript cleanup cannot cross the hydrated removal window",
      stored: [
        "user",
        ...(older === "behind" ? ["older", "result"] : ["result", "older"]),
        "newer",
      ],
    });
  },
);

it.each(["sync", "async", "keep results"] as const)(
  "never drops a pending result before an unloaded question ($0)",
  async (mode) => {
    const { dir, scope, openWindow } = await createSessionScope(`question-gap-${mode}`);
    const seed = SessionManager.open(scope, dir);
    const ids = [
      await seed.appendMessageAsync(makeUserMessage("First", 1)),
      await seed.appendMessageAsync(buildAssistantMessage("Reply")),
      await seed.appendMessageAsync(
        Object.assign(buildAssistantMessage("Finding"), {
          provider: "openclaw",
          model: "automation-result",
          excludeFromContext: true as const,
          openclawModelPlacement: "pending" as const,
        }),
      ),
      await seed.appendMessageAsync(makeUserMessage("Second", 2)),
      await seed.appendMessageAsync(buildAssistantMessage("remove")),
    ];
    await reconcile(scope);
    const manager = openWindow(1);
    expect(manager.getBranch().map((entry) => entry.id)).toEqual([ids[2], ids[4]]);
    const matches = (entry: SessionEntry) =>
      entry.type === "message" && entry.message.role === "assistant";
    const outcome = await (async () =>
      mode === "sync"
        ? manager.removeTrailingEntries(matches)
        : await manager.removeTrailingEntriesAsync(
            matches,
            mode === "keep results" ? { [keepPendingResults]: true } : undefined,
          ))().catch((error: unknown) => String(error));
    const stored = SessionManager.open(scope, dir)
      .getBranch()
      .map((entry) => entry.id);
    expect({ outcome, stored }).toEqual(
      mode === "keep results"
        ? { outcome: 1, stored: ids.slice(0, 4) }
        : {
            outcome:
              "RangeError: Bounded transcript cleanup cannot cross the hydrated removal window",
            stored: ids,
          },
    );
  },
);

it.each([
  { gap: "reply", mode: "sync" },
  { gap: "reply", mode: "async" },
  { gap: "reply", mode: "keep results" },
  { gap: "question", mode: "keep results" },
] as const)(
  "checks for an unloaded $gap after the pending result when a model setting is loaded ($mode)",
  async ({ gap, mode }) => {
    const { dir, scope, openWindow } = await createSessionScope(
      `setting-${gap}-${mode.replace(" ", "-")}`,
    );
    const seed = SessionManager.open(scope, dir);
    const ids = [
      await seed.appendModelChange("openai", "gpt-test"),
      await seed.appendMessageAsync(makeUserMessage("First", 1)),
      await seed.appendMessageAsync(
        Object.assign(buildAssistantMessage("Finding"), {
          provider: "openclaw",
          model: "automation-result",
          excludeFromContext: true as const,
          openclawModelPlacement: "pending" as const,
        }),
      ),
      await seed.appendMessageAsync(
        gap === "reply" ? buildAssistantMessage("older") : makeUserMessage("Second", 2),
      ),
      await seed.appendMessageAsync(buildAssistantMessage("newer")),
    ];
    await reconcile(scope);
    const manager = openWindow(1);
    expect(manager.getBranch().map((entry) => entry.id)).toEqual([ids[0], ids[2], ids[4]]);
    const matches = (entry: SessionEntry) =>
      entry.type === "message" && entry.message.role === "assistant";
    const outcome = await (async () =>
      mode === "sync"
        ? manager.removeTrailingEntries(matches)
        : await manager.removeTrailingEntriesAsync(
            matches,
            mode === "keep results" ? { [keepPendingResults]: true } : undefined,
          ))().catch((error: unknown) => String(error));
    const stored = SessionManager.open(scope, dir)
      .getBranch()
      .map((entry) => entry.id);
    expect({ outcome, stored }).toEqual(
      gap === "question"
        ? { outcome: 1, stored: ids.slice(0, 4) }
        : {
            outcome:
              "RangeError: Bounded transcript cleanup cannot cross the hydrated removal window",
            stored: ids,
          },
    );
  },
);

it.each(
  (["reply", "result"] as const).flatMap((matched) =>
    (["sync", "async"] as const).map((mode) => ({ matched, mode })),
  ),
)("follows a plugin filter that matches only the $matched ($mode)", async ({ matched, mode }) => {
  const { dir, scope } = await createSessionScope(`plugin-filter-${matched}-${mode}`);
  const manager = SessionManager.open(scope, dir);
  const user = await manager.appendMessageAsync(makeUserMessage("Continue", 1));
  const reply = await manager.appendMessageAsync(buildAssistantMessage("Reply"));
  const result = await manager.appendMessageAsync(
    Object.assign(buildAssistantMessage("Finding"), {
      provider: "openclaw",
      model: "automation-result",
      excludeFromContext: true as const,
      openclawModelPlacement: "pending" as const,
    }),
  );
  const matches = (entry: SessionEntry) => entry.id === (matched === "reply" ? reply : result);
  const removed =
    mode === "sync"
      ? manager.removeTrailingEntries(matches)
      : await manager.removeTrailingEntriesAsync(matches);
  expect(removed).toBe(matched === "reply" ? 0 : 1);
  expect(
    SessionManager.open(scope, dir)
      .getBranch()
      .map((entry) => entry.id),
  ).toEqual(matched === "reply" ? [user, reply, result] : [user, reply]);
});

it("ignores inactive matching rows before the bounded active cleanup window", async () => {
  const { dir, scope, openWindow, appendText } = await createSessionScope(
    "bounded-inactive-boundary",
  );
  const root = await appendText("root", "user", "retained");
  await appendText("inactive-remove", "assistant", "remove", root.messageId);
  const branchManager = SessionManager.open(scope, dir);
  branchManager.branch(root.messageId);
  const activeId = branchManager.appendMessage(buildAssistantMessage("remove"));
  await reconcile(scope);

  const manager = openWindow(1);
  expect(manager.removeTrailingEntries((entry) => entry.id === activeId)).toBe(1);
  expect(SessionManager.open(scope, dir).buildSessionContext().messages).toMatchObject([
    { content: "retained" },
  ]);
});

it("keeps the original hydration boundary after a partial bounded trim", async () => {
  const { dir, scope } = await createSessionScope("bounded-partial-trim");
  for (let index = 0; index < 12; index += 1) {
    await appendTranscriptMessage(scope, {
      eventId: `event-${index}`,
      message: { role: index % 2 === 0 ? "user" : "assistant", content: `message-${index}` },
      now: index + 1,
    });
  }
  const manager = SessionManager.open(scope, dir, { maxBytes: 1024 * 1024, maxEvents: 8 });
  expect(manager.removeTrailingEntries((entry) => entry.id === "event-11")).toBe(1);
  expect(manager.removeTrailingEntries((entry) => entry.id !== "event-3")).toBe(7);
  expect(
    (await loadTranscriptEvents(scope))
      .map((entry) => (entry as { id?: string }).id)
      .filter((id) => id?.startsWith("event-")),
  ).toEqual(["event-0", "event-1", "event-2", "event-3"]);
});

it("keeps an all-preserved bounded window as a no-op", async () => {
  const { dir, scope, openWindow } = await createSessionScope("bounded-preserved-noop");
  expect(
    replaceTranscriptEventsSync(scope, [
      {
        type: "session",
        version: 3,
        id: scope.sessionId,
        timestamp: new Date(0).toISOString(),
        cwd: dir,
      },
      ...Array.from({ length: 4 }, (_value, index) => ({
        type: "custom" as const,
        id: `preserved-${index}`,
        parentId: index === 0 ? null : `preserved-${index - 1}`,
        timestamp: new Date(index + 1).toISOString(),
        customType: "preserved-metadata",
        data: { index },
      })),
    ]),
  ).toBe(true);
  const manager = openWindow(2);

  expect(
    manager.removeTrailingEntries(() => true, {
      preserveTrailing: (entry) => entry.type === "custom",
    }),
  ).toBe(0);
  expect((await loadTranscriptEvents(scope)).map((entry) => (entry as { id?: string }).id)).toEqual(
    [scope.sessionId, "preserved-0", "preserved-1", "preserved-2", "preserved-3"],
  );
});

it.each([
  { corruptSeq: 1, name: "older raw prefix" },
  { corruptSeq: 2, name: "newly exposed bounded row" },
])("removes a bounded tail without parsing a $name", async ({ corruptSeq }) => {
  const { dir, scope, openWindow, openDatabase } = await createSessionScope(
    `unparsed-prefix-session-${corruptSeq}`,
  );
  const seed = SessionManager.open(scope, dir);
  seed.appendMessage(makeUserMessage("older", 1));
  seed.appendMessage(makeUserMessage("middle", 2));
  seed.appendMessage(makeUserMessage("retained", 3));
  const removableId = seed.appendMessage(buildAssistantMessage("temporary"));
  await reconcile(scope);
  const manager = openWindow(2);

  const database = openDatabase();
  database.db
    .prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = ? AND seq = ?")
    .run("{excluded-row-is-not-json", scope.sessionId, corruptSeq);

  expect(manager.removeTrailingEntries((entry) => entry.id === removableId)).toBe(1);
  expect(manager.buildSessionContext().messages).toMatchObject([{ content: "retained" }]);
  expect(
    database.db
      .prepare("SELECT event_json FROM transcript_events WHERE session_id = ? AND seq = ?")
      .get(scope.sessionId, corruptSeq),
  ).toEqual({ event_json: "{excluded-row-is-not-json" });
});

it("invalidates raw and visible cursors while keeping the projection available", async () => {
  const { dir, scope, openWindow } = await createSessionScope("cursor-rewrite-session");
  const manager = SessionManager.open(scope, dir);
  manager.appendMessage(makeUserMessage("retained", 1));
  const removableId = manager.appendMessage(buildAssistantMessage("temporary"));
  await reconcile(scope);
  const raw = readTranscriptRawDelta(scope);
  const visible = readSessionTranscriptVisibleMessageDeltaCore(scope);
  if (raw.kind !== "page" || visible.kind !== "page") {
    throw new Error("missing cursor fixture");
  }

  expect(manager.removeTrailingEntries((entry) => entry.id === removableId)).toBe(1);
  manager.appendMessage(buildAssistantMessage("replacement"));

  expect(readTranscriptRawDelta(scope, { cursor: raw.cursor })).toMatchObject({
    kind: "reset",
    reason: "generation_mismatch",
  });
  expect(
    readSessionTranscriptVisibleMessageDeltaCore(scope, { cursor: visible.cursor }),
  ).toMatchObject({ kind: "reset", reason: "generation_mismatch" });
  expect(() => openWindow(4)).not.toThrow();
});

it("keeps a long transcript projection available when removing a trailing entry", async () => {
  const { dir, scope, openWindow } = await createSessionScope("long-suffix-session");
  const events = [
    {
      type: "session",
      version: 3,
      id: scope.sessionId,
      timestamp: new Date(0).toISOString(),
      cwd: dir,
    },
    ...Array.from({ length: SYNC_REBUILD_MAX_ROWS }, (_value, index) => ({
      type: "message",
      id: `message-${index}`,
      parentId: index === 0 ? null : `message-${index - 1}`,
      timestamp: new Date(index + 1).toISOString(),
      message: { role: index % 2 === 0 ? "user" : "assistant", content: `message ${index}` },
    })),
  ];
  expect(replaceTranscriptEventsSync(scope, events)).toBe(true);
  await reconcile(scope);
  const generationBefore = readSessionTranscriptWatermark(scope)?.generation;

  const manager = openWindow(4);
  expect(
    manager.removeTrailingEntries((entry) => entry.id === `message-${SYNC_REBUILD_MAX_ROWS - 1}`),
  ).toBe(1);

  expect(readSessionTranscriptWatermark(scope)?.generation).not.toBe(generationBefore);
  expect(() => openWindow(4)).not.toThrow();
});

it.each([
  { oversized: "retained prefix", temporaryContent: "temporary" },
  { oversized: "removed suffix", temporaryContent: "x".repeat(SYNC_REBUILD_MAX_BYTES + 1) },
])("removes a trailing entry with an oversized $oversized", async ({ temporaryContent }) => {
  const { dir, scope, openWindow } = await createSessionScope("large-byte-suffix-session");
  const manager = SessionManager.open(scope, dir);
  manager.appendMessage({
    role: "user",
    content: temporaryContent === "temporary" ? "x".repeat(SYNC_REBUILD_MAX_BYTES + 1) : "retained",
    timestamp: 1,
  });
  const removableId = manager.appendMessage({
    role: "user",
    content: temporaryContent,
    timestamp: 2,
  });
  await reconcile(scope);

  expect(manager.removeTrailingEntries((entry) => entry.id === removableId)).toBe(1);
  await reconcile(scope);
  expect(() => openWindow(4)).not.toThrow();
});

it.each(["a revised answer", "rejected thinking"])(
  "keeps a large chat readable after %s",
  async (cause) => {
    const { dir, scope, openDatabase } = await createSessionScope("large-go-back");
    const manager = await SessionManager.openAsync(scope, dir);
    const question = await manager.appendMessageAsync(
      makeUserMessage("x".repeat(SYNC_REBUILD_MAX_BYTES + 1), 1),
    );
    assert(question);
    await manager.appendMessageAsync({
      ...buildAssistantMessage("answer"),
      content: [
        { type: "thinking", thinking: "private", thinkingSignature: "sig_bad" },
        { type: "text", text: "answer" },
      ],
    });
    if (cause === "rejected thinking") {
      expect(
        await repairRejectedThinkingReplayInSessionManager({ sessionManager: manager }),
      ).toEqual({ repaired: true });
    } else {
      await manager.appendLeafControlAsync({ targetId: question, appendParentId: question });
    }

    expect(
      openDatabase()
        .db.prepare(
          "SELECT needs_rebuild, leaf_event_id FROM session_transcript_index_state WHERE session_id = ?",
        )
        .get(scope.sessionId),
    ).toEqual({ needs_rebuild: 0, leaf_event_id: manager.getLeafId() });
    const context = readSessionTranscriptBoundedActiveContextCore(scope, {
      maxBytes: 2 * SYNC_REBUILD_MAX_BYTES,
      maxEvents: 4,
    });
    expect(
      context.events.flatMap((event) => {
        const { message } = event as { message?: { role: string; content: unknown } };
        return message?.role === "assistant" ? [message.content] : [];
      }),
    ).toEqual(cause === "rejected thinking" ? [[{ type: "text", text: "answer" }]] : []);
    expect(context.activeLeafEntryId).toBe(manager.getLeafId());
  },
);

it("rewinds a large chat that began with a captured reply without a rebuild", async () => {
  const { scope, openDatabase, appendText } = await createSessionScope("captured-reply-first");
  await appendTranscriptEvent(scope, {
    type: "custom",
    id: "captured",
    appendMode: "side",
    customType: "openclaw.conversation-turn-reply",
  });
  await appendText("question", "user", "x".repeat(SYNC_REBUILD_MAX_BYTES + 1));
  await appendText("answer", "assistant", "kept answer");
  await appendText("next", "user", "rewound question");
  await reconcile(scope);

  expect(await rewindSessionToMessage({ ...scope, entryId: "next" })).toMatchObject({
    status: "created",
  });
  expect(
    openDatabase()
      .db.prepare(
        "SELECT needs_rebuild, leaf_event_id FROM session_transcript_index_state WHERE session_id = ?",
      )
      .get(scope.sessionId),
  ).toEqual({ needs_rebuild: 0, leaf_event_id: "answer" });
});

it("preserves inactive siblings when the bounded active branch fits its limits", async () => {
  const { dir, scope, openWindow, appendText } = await createSessionScope("bounded-branch-session");
  const root = await appendText("root", "user", "root");
  const inactive = await appendText("inactive", "assistant", "inactive", root.messageId);
  const branchManager = SessionManager.open(scope, dir);
  branchManager.branch(root.messageId);
  const activeId = branchManager.appendMessage(makeUserMessage("active", 3));

  const openBounded = () => openWindow(3);
  expect(openBounded).toThrow(SessionTranscriptProjectionUnavailableError);
  await reconcile(scope);
  const manager = openBounded();
  const generationBefore = readSessionTranscriptWatermark(scope).generation;

  expect(manager.buildSessionContext().messages).toMatchObject([
    { content: "root" },
    { content: "active" },
  ]);
  expect(manager.removeTrailingEntries((entry) => entry.id === activeId)).toBe(1);
  expect(readSessionTranscriptWatermark(scope).generation).not.toBe(generationBefore);
  expect(openBounded).not.toThrow();
  await expect(loadTranscriptEvents(scope)).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: inactive.messageId,
        message: { role: "assistant", content: "inactive" },
      }),
    ]),
  );
});

it("preserves explicit reset retention of excluded user input in a bounded reopen", async () => {
  const { dir, scope } = await createSessionScope("reset-excluded");
  const manager = SessionManager.open(scope, dir);
  manager.appendMessage(makeUserMessage("discarded", 1));
  const retained = manager.appendMessage({
    role: "user",
    content: "explicitly retained",
    timestamp: 2,
    display: false,
    excludeFromContext: true,
  } as Parameters<SessionManager["appendMessage"]>[0]);
  manager.appendResetBoundary("new", retained);
  const current = manager.appendMessageWithTranscriptAnchor(makeUserMessage("fresh", 3));
  const raw = await loadTranscriptEvents(scope);
  expect(manager.buildSessionContext().messages).toMatchObject([
    { content: "explicitly retained" },
    { content: "fresh" },
  ]);
  expect(
    SessionManager.openBounded(scope, { maxEvents: 8, maxBytes: 4096 }).buildSessionContext(),
  ).toEqual(manager.buildSessionContext());
  expect(await loadTranscriptEvents(scope)).toEqual(raw);
  manager.appendResetBoundary("new");
  expect(
    SessionManager.openBounded(scope, { maxEvents: 8, maxBytes: 4096 }).buildSessionContext()
      .messages,
  ).toEqual([]);
  if (!current.anchor) {
    throw new Error("Missing current-turn anchor");
  }
  runWithSessionTranscriptReadFence(
    { ...current.anchor, logicalTurnId: "current", role: "user" },
    () => {
      expect(
        SessionManager.openBounded(scope, { maxEvents: 8, maxBytes: 4096 }).buildSessionContext()
          .messages,
      ).toMatchObject([{ content: "explicitly retained" }]);
    },
  );
});

async function prepareBoundedBranch() {
  const { scope } = await createSessionScope("bounded-append-rebuild");
  const writer = await SessionManager.openAsync(scope);
  const root = await writer.appendMessageAsync(makeUserMessage("current", 1));
  if (!root) {
    throw new Error("Missing branch root");
  }
  await writer.appendMessageAsync(buildAssistantMessage("previous"));
  const manager = await SessionManager.openBoundedAsync(scope, { maxBytes: 4096, maxEvents: 4 });
  await manager.branchAsync(root);
  await writer.appendMessageAsync(makeUserMessage("concurrent", 2));
  return { manager, root, scope };
}

it.each(["worker", "actor"] as const)(
  "adopts one committed %s message when the branch projection rebuilds",
  async (owner) => {
    const { manager, root, scope } = await prepareBoundedBranch();
    const reply = owner === "actor" ? toolResult("result") : buildAssistantMessage("replacement");
    const append = () => manager.appendMessageWithTranscriptAnchorAsync(reply);
    const result =
      owner === "actor" ? await withSelectedTranscriptReader(scope, append, true) : await append();
    expect(result.appended).toBe(true);
    expect(manager.getBranch().map((entry) => entry.id)).toEqual([root, result.entryId]);
    const stored = await SessionManager.openAsync(scope);
    expect(stored.getBranch()).toEqual(manager.getBranch());
    expect(stored.getEntries()).toHaveLength(4);
    expect(stored.getEntry(result.entryId)).toMatchObject({ message: reply, parentId: root });
  },
);

function adoptRun(scope: ReturnType<typeof sessionScope>, runId: string) {
  const authority = { assertCurrent() {}, authorize() {} };
  return withSelectedTranscriptReader(
    scope,
    async (actor) => {
      const entry = actor?.snapshot(authority)?.entry;
      if (!actor || !entry) {
        throw new Error("Expected a durable actor and session");
      }
      const result = await actor.adoptRun(
        {
          commandId: `adopt-${runId}`,
          phaseId: "turn",
          sessionId: scope.sessionId,
          expectedState: buildSessionTranscriptTurnExpectedState(entry),
          lifecycle: {},
          runId,
        },
        authority,
      );
      expect(result.kind).toBe("committed");
      return actor.snapshot(authority)?.entry?.lifecycleRevision;
    },
    true,
  );
}

it("refreshes a stale view after its append commits without replaying a failed read", async () => {
  const { dir, scope } = await createSessionScope("stale-view-append");
  const databasePath = resolveSessionTranscriptDatabasePath(scope);
  const appendOther = async (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
    await (await SessionManager.openAsync(scope)).appendMessageAsync(message);
  const first = await appendOther(makeUserMessage("first", 1));
  await withSelectedTranscriptReader(
    scope,
    async () => {
      const limits = { cwd: dir, maxBytes: 64 * 1024, maxEvents: 20 };
      const manager = await SessionManager.openBoundedAsync(scope, limits);
      const other = await appendOther(buildAssistantMessage("from another writer"));
      const read = reloads.readCommittedSessionManagerReload;
      let later: string | undefined;
      using reload = vi
        .spyOn(reloads, "readCommittedSessionManagerReload")
        .mockImplementationOnce(async (...args) => {
          const reader = new DatabaseSync(databasePath, { readOnly: true });
          const stored = reader.prepare(
            "SELECT count(*) AS count FROM transcript_events WHERE session_id = ? AND seq > 0",
          );
          try {
            expect(stored.get(scope.sessionId)).toEqual({ count: 3 });
          } finally {
            reader.close();
          }
          later = await appendOther(buildAssistantMessage("after the commit"));
          return read(...args);
        });
      const saved = await manager.appendMessageAsync(makeUserMessage("saved", 2));
      expect(reload).toHaveBeenCalledOnce();
      expect(manager.getBranch().map(({ id }) => id)).toEqual([first, other, saved, later]);
      const next = await manager.appendMessageAsync(makeUserMessage("next", 3));
      expect(reload).toHaveBeenCalledOnce();
      expect(manager.getEntry(next!)).toMatchObject({ parentId: later });

      await appendOther(buildAssistantMessage("from another writer"));
      const cause = new Error("reader stopped");
      reload.mockRejectedValueOnce(cause);
      await expect(manager.appendMessageAsync(makeUserMessage("kept", 4))).rejects.toMatchObject({
        name: "SessionMessageCommittedError",
        cause,
      });
      expect((await SessionManager.openAsync(scope)).getEntries()).toHaveLength(7);
    },
    true,
  );
});

it.each([
  { label: "a newer user", newer: {} },
  { label: "a newer user outside the context", newer: { excludeFromContext: true } },
])("keeps the saving turn when the post-commit refresh sees $label", async ({ newer }) => {
  const { dir, scope } = await createSessionScope("stale-view-newer-user");
  const appendOther = async (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
    await (await SessionManager.openAsync(scope)).appendMessageAsync(message);
  const first = await appendOther(makeUserMessage("first", 1));
  await withSelectedTranscriptReader(
    scope,
    async () => {
      const manager = await SessionManager.openBoundedAsync(scope, {
        cwd: dir,
        maxBytes: 64 * 1024,
        maxEvents: 20,
      });
      const other = await appendOther(buildAssistantMessage("from another writer"));
      const read = reloads.readCommittedSessionManagerReload;
      using reload = vi
        .spyOn(reloads, "readCommittedSessionManagerReload")
        .mockImplementationOnce(async (...args) => {
          await appendOther({ ...makeUserMessage("newer", 2), ...newer });
          return read(...args);
        });
      const saved = await manager.appendMessageAsync(buildAssistantMessage("tool call"));
      expect(reload).toHaveBeenCalledOnce();
      expect(manager.getBranch().map(({ id }) => id)).toEqual([first, other, saved]);
      await expect(manager.appendMessageAsync(toolResult("result"))).rejects.toMatchObject({
        name: "SqliteTranscriptMutationConflictError",
      });
    },
    true,
  );
});

it.each([
  { api: "async", maxEvents: 1 },
  { api: "sync", maxEvents: 20 },
  { api: "sync", maxEvents: 1 },
] as const)(
  "never saves under a newer user after a $api refresh of $maxEvents events",
  async ({ api, maxEvents }) => {
    const { dir, scope } = await createSessionScope("stale-view-selection");
    const first = SessionManager.open(scope).appendMessage(makeUserMessage("first", 1));
    await withSelectedTranscriptReader(
      scope,
      async () => {
        const manager = SessionManager.openBounded(scope, {
          cwd: dir,
          maxBytes: 64 * 1024,
          maxEvents,
        });
        const appendOther = async (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
          await (await SessionManager.openAsync(scope)).appendMessageAsync(message);
        const other = await appendOther(buildAssistantMessage("from another writer"));
        const readAsync = reloads.readCommittedSessionManagerReload;
        const readSync = reloadKernel.readSessionManagerReload;
        using asyncReload = vi
          .spyOn(reloads, "readCommittedSessionManagerReload")
          .mockImplementationOnce(async (...args) => {
            await appendOther(makeUserMessage("newer", 2));
            return readAsync(...args);
          });
        using syncReload = vi
          .spyOn(reloadKernel, "readSessionManagerReload")
          .mockImplementationOnce((...args) => {
            SessionManager.open(scope).appendMessage(makeUserMessage("newer", 2));
            return readSync(...args);
          });
        const append = async (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
          api === "sync"
            ? manager.appendMessage(message)
            : await manager.appendMessageAsync(message);
        const save = append(buildAssistantMessage("tool call"));
        if (maxEvents === 1) {
          await expect(save).rejects.toMatchObject({
            name: "SessionMessageCommittedError",
            cause: { message: "SQLite transcript changed before adopting the committed append" },
          });
          await expect(append(toolResult("result"))).rejects.toMatchObject({
            name: "SessionMessageCommittedError",
          });
        } else {
          const saved = await save;
          expect(manager.getBranch().map(({ id }) => id)).toEqual([first, other, saved]);
          await expect(append(toolResult("result"))).rejects.toMatchObject({
            name: "SqliteTranscriptMutationConflictError",
          });
        }
        expect(api === "sync" ? syncReload : asyncReload).toHaveBeenCalledOnce();
        expect((await SessionManager.openAsync(scope)).getEntries()).toHaveLength(4);
      },
      true,
    );
  },
);

const excludedMessage = (text: string) =>
  ({ ...buildAssistantMessage(text), excludeFromContext: true }) as Parameters<
    SessionManager["appendMessageAsync"]
  >[0];

it.each(["async", "sync"] as const)(
  "keeps the view when two saves outside the context follow each other through the %s append",
  async (api) => {
    const { dir, scope } = await createSessionScope("stale-view-two-excluded");
    const appendBefore = async (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
      await (await SessionManager.openAsync(scope)).appendMessageAsync(message);
    const first = await appendBefore(makeUserMessage("first", 1));
    await withSelectedTranscriptReader(
      scope,
      async () => {
        const manager = SessionManager.openBounded(scope, {
          cwd: dir,
          maxBytes: 64 * 1024,
          maxEvents: 20,
        });
        const appendOther = (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
          SessionManager.open(scope).appendMessage(message);
        const other = await appendBefore(buildAssistantMessage("from another writer"));
        const readAsync = reloads.readCommittedSessionManagerReload;
        const readSync = reloadKernel.readSessionManagerReload;
        let later: string | undefined;
        using asyncReload = vi
          .spyOn(reloads, "readCommittedSessionManagerReload")
          .mockImplementationOnce((...args) => {
            later = appendOther(excludedMessage("other mirror"));
            return readAsync(...args);
          });
        using syncReload = vi
          .spyOn(reloadKernel, "readSessionManagerReload")
          .mockImplementationOnce((...args) => {
            later = appendOther(excludedMessage("other mirror"));
            return readSync(...args);
          });
        const mirror = excludedMessage("mirror");
        await (api === "sync" ? manager.appendMessage(mirror) : manager.appendMessageAsync(mirror));
        expect(api === "sync" ? syncReload : asyncReload).toHaveBeenCalledOnce();
        expect(manager.getAppendParentId()).toBe(later);
        expect(manager.getBranch().map(({ id }) => id)).toEqual([first, other]);
        const next = await manager.appendMessageAsync(buildAssistantMessage("next"));
        expect(manager.getBranch().map(({ id }) => id)).toEqual([first, other, next]);
      },
      true,
    );
  },
);

it.each(["async", "sync"] as const)(
  "keeps a save outside the context when no earlier message fits the view through the %s append",
  async (api) => {
    const { dir, scope } = await createSessionScope("stale-view-empty-window");
    const appendOther = (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
      SessionManager.open(scope).appendMessage(message);
    const appendBefore = async (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
      await (await SessionManager.openAsync(scope)).appendMessageAsync(message);
    await appendBefore(makeUserMessage("x".repeat(8 * 1024), 1));
    await withSelectedTranscriptReader(
      scope,
      async () => {
        const manager = SessionManager.openBounded(scope, {
          cwd: dir,
          maxBytes: 4 * 1024,
          maxEvents: 20,
        });
        await appendBefore(buildAssistantMessage("y".repeat(8 * 1024)));
        const readAsync = reloads.readCommittedSessionManagerReload;
        const readSync = reloadKernel.readSessionManagerReload;
        let later: string | undefined;
        using asyncReload = vi
          .spyOn(reloads, "readCommittedSessionManagerReload")
          .mockImplementationOnce(async (...args) => {
            later = await appendBefore(excludedMessage("other mirror"));
            return readAsync(...args);
          });
        using syncReload = vi
          .spyOn(reloadKernel, "readSessionManagerReload")
          .mockImplementationOnce((...args) => {
            later = appendOther(excludedMessage("other mirror"));
            return readSync(...args);
          });
        const mirror = excludedMessage("mirror");
        await (api === "sync" ? manager.appendMessage(mirror) : manager.appendMessageAsync(mirror));
        expect(api === "sync" ? syncReload : asyncReload).toHaveBeenCalledOnce();
        expect(manager.getAppendParentId()).toBe(later);
        expect(manager.getBranch()).toEqual([]);
        const next = await manager.appendMessageAsync(buildAssistantMessage("next"));
        expect(manager.getBranch().map(({ id }) => id)).toEqual([next]);
      },
      true,
    );
  },
);

it.each([
  { excluded: false, role: "assistant" },
  { excluded: false, role: "user" },
  { excluded: true, role: "assistant" },
  { excluded: true, role: "user" },
] as const)(
  "places a save outside the context before a later $role message (another excluded: $excluded)",
  async ({ excluded, role }) => {
    const { dir, scope } = await createSessionScope("stale-view-excluded");
    const appendOther = async (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
      await (await SessionManager.openAsync(scope)).appendMessageAsync(message);
    const first = await appendOther(makeUserMessage("first", 1));
    await withSelectedTranscriptReader(
      scope,
      async () => {
        const manager = await SessionManager.openBoundedAsync(scope, {
          cwd: dir,
          maxBytes: 64 * 1024,
          maxEvents: 20,
        });
        const other = await appendOther(buildAssistantMessage("from another writer"));
        const read = reloads.readCommittedSessionManagerReload;
        let later: string | undefined;
        using reload = vi
          .spyOn(reloads, "readCommittedSessionManagerReload")
          .mockImplementationOnce(async (...args) => {
            if (excluded) {
              await appendOther(excludedMessage("other mirror"));
            }
            later = await appendOther(
              role === "user" ? makeUserMessage("later", 2) : buildAssistantMessage("later"),
            );
            return read(...args);
          });
        const saved = await manager.appendMessageAsync(excludedMessage("mirror"));
        expect(reload).toHaveBeenCalledOnce();
        expect(manager.getAppendParentId()).toBe(role === "user" ? saved : later);
        expect(manager.getBranch().map(({ id }) => id)).toEqual(
          role === "user" ? [first, other] : [first, other, later],
        );
      },
      true,
    );
  },
);

it.each(["current", "replaced"])(
  "reads a complete stale view under a %s claim while its branch projection rebuilds",
  async (claim) => {
    const { scope } = await createSessionScope("stale-full-view");
    const appendOther = async (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
      await (await SessionManager.openAsync(scope)).appendMessageAsync(message);
    const first = await appendOther(makeUserMessage("first", 1));
    await appendOther(buildAssistantMessage("second"));
    const manager = await SessionManager.openAsync(scope);
    await manager.branchAsync(first!);
    await appendOther(buildAssistantMessage("from another writer"));
    await adoptRun(scope, "first");
    const read = reloads.readCommittedSessionManagerReload;
    using reload = vi
      .spyOn(reloads, "readCommittedSessionManagerReload")
      .mockImplementationOnce(async (...args) => {
        if (claim === "replaced") {
          await adoptRun(scope, "second");
        }
        return read(...args);
      });
    const target = { ...scope, expectedWriterRunId: "first" };
    const append = withSelectedTranscriptReader(
      target,
      () => manager.appendMessageAsync(toolResult("saved")),
      true,
    );
    if (claim === "replaced") {
      await expect(append).rejects.toMatchObject({
        name: "SessionMessageCommittedError",
        cause: { name: "SessionTranscriptWriterClaimReboundError" },
      });
    } else {
      const saved = await append;
      expect(manager.getBranch().map(({ id }) => id)).toEqual([first, saved]);
    }
    expect(reload).toHaveBeenCalledOnce();
    expect((await SessionManager.openAsync(scope)).getEntries()).toHaveLength(4);
  },
);

it("adopts a staged user message under its stored ID when the branch projection rebuilds", async () => {
  const { manager, root, scope } = await prepareBoundedBranch();
  const staged = await stageSessionPendingInput(scope, {
    runId: "staged-steer",
    message: { ...makeUserMessage("one more thing", 3), idempotencyKey: "staged-steer:user" },
    assertCurrent() {},
  });
  if (!staged) {
    throw new Error("Expected a staged input");
  }
  try {
    const result = await staged.run(() =>
      manager.appendMessageWithTranscriptAnchorAsync(staged.message),
    );
    expect(result.appended).toBe(true);
    expect(manager.getBranch().map((entry) => entry.id)).toEqual([root, result.entryId]);
    const stored = await SessionManager.openAsync(scope);
    expect(stored.getEntry(result.entryId)).toMatchObject({
      message: { content: "one more thing" },
      parentId: root,
    });
  } finally {
    staged.release();
    await staged.settled?.();
  }
});

it("keeps a promoted user message selected when the refresh sees a newer user", async () => {
  const { dir, scope } = await createSessionScope("stale-view-promoted");
  const appendOther = async (message: Parameters<SessionManager["appendMessageAsync"]>[0]) =>
    await (await SessionManager.openAsync(scope)).appendMessageAsync(message);
  const first = await appendOther(makeUserMessage("first", 1));
  await withSelectedTranscriptReader(
    scope,
    async () => {
      const manager = await SessionManager.openBoundedAsync(scope, {
        cwd: dir,
        maxBytes: 64 * 1024,
        maxEvents: 20,
      });
      const other = await appendOther(buildAssistantMessage("from another writer"));
      const staged = await stageSessionPendingInput(scope, {
        runId: "staged-steer",
        message: { ...makeUserMessage("one more thing", 3), idempotencyKey: "staged-steer:user" },
        assertCurrent() {},
      });
      if (!staged) {
        throw new Error("Expected a staged input");
      }
      const read = reloads.readCommittedSessionManagerReload;
      using reload = vi
        .spyOn(reloads, "readCommittedSessionManagerReload")
        .mockImplementationOnce(async (...args) => {
          await appendOther(makeUserMessage("newer", 4));
          return read(...args);
        });
      try {
        const saved = await staged.run(() =>
          manager.appendMessageWithTranscriptAnchorAsync(staged.message),
        );
        expect(reload).toHaveBeenCalledOnce();
        expect(saved.appended).toBe(true);
        expect(manager.getBranch().map(({ id }) => id)).toEqual([first, other, saved.entryId]);
        await expect(
          manager.appendMessageAsync(buildAssistantMessage("reply")),
        ).rejects.toMatchObject({ name: "SqliteTranscriptMutationConflictError" });
      } finally {
        staged.release();
        await staged.settled?.();
      }
    },
    true,
  );
});

it("preserves a newer published branch while recovering a committed message", async () => {
  const { manager, scope } = await prepareBoundedBranch();
  const read = reloads.readCommittedSessionManagerReload;
  using _ = vi
    .spyOn(reloads, "readCommittedSessionManagerReload")
    .mockImplementationOnce(async (...args) => {
      await manager.reloadPersistedTranscriptAsync();
      await manager.appendMessageAsync(makeUserMessage("later", 3));
      return read(...args);
    });
  const result = await manager.appendMessageWithTranscriptAnchorAsync(
    buildAssistantMessage("replacement"),
  );
  expect(result.viewWasSuperseded).toBe(true);
  const reopened = await SessionManager.openAsync(scope);
  expect(reopened.getEntries()).toHaveLength(5);
  expect(manager.getBranch()).toEqual(reopened.getBranch());
});

it.each([
  ["writer", "current"],
  ["writer", "replaced"],
  ["owner", "current"],
  ["owner", "replaced"],
] as const)("checks a %s %s claim during committed recovery", async (mode, claim) => {
  const { manager, scope } = await prepareBoundedBranch();
  const lifecycleRevision = await adoptRun(scope, "first");
  const read = reloads.readCommittedSessionManagerReload;
  using reload = vi
    .spyOn(reloads, "readCommittedSessionManagerReload")
    .mockImplementationOnce(async (...args) => {
      if (claim === "replaced") {
        await adoptRun(scope, "second");
      }
      return read(...args);
    });
  const target =
    mode === "owner"
      ? { ...scope, expectedOwner: { lifecycleRevision, activeWriterRunId: "first" } }
      : { ...scope, expectedWriterRunId: "first" };
  const append = withSelectedTranscriptReader(
    target,
    () => manager.appendMessageWithTranscriptAnchorAsync(toolResult("result")),
    true,
  );
  if (claim === "replaced") {
    await expect(append).rejects.toMatchObject({
      name: "SessionMessageCommittedError",
      cause: { name: "SessionTranscriptWriterClaimReboundError" },
    });
  } else {
    await expect(append).resolves.toMatchObject({ appended: true });
  }
  expect(reload).toHaveBeenCalledOnce();
  expect((await SessionManager.openAsync(scope)).getEntries()).toHaveLength(4);
});

it.each(["stopped", "stale", "missing"] as const)(
  "rejects a %s committed message reload without replay",
  async (reason) => {
    const { manager, scope } = await prepareBoundedBranch();
    const read = reloads.readCommittedSessionManagerReload;
    const controller = new AbortController();
    const stop = new Error("Stopped during recovery");
    const reload = vi
      .spyOn(reloads, "readCommittedSessionManagerReload")
      .mockImplementationOnce(async (...args) => {
        const current = await read(...args);
        if (reason === "stopped") {
          controller.abort(stop);
        } else if (reason === "stale") {
          current.snapshot.version = { ...current.snapshot.version, generation: "other" };
        } else {
          current.snapshot.events = current.snapshot.events.slice(0, -1);
        }
        return current;
      });
    try {
      const failure = await withSessionManagerWriteAssertion(
        manager,
        () => controller.signal.throwIfAborted(),
        () => manager.appendMessageAsync(buildAssistantMessage("replacement")),
      ).catch((error: unknown) => error);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(failure).toMatchObject({
        name: "SessionMessageCommittedError",
        cause:
          reason === "stopped" ? stop : expect.any(SessionTranscriptProjectionUnavailableError),
      });
      expect(isRecordedModelFallbackStop(failure)).toBe(true);
      expect(() => manager.getEntries()).toThrow("Session entry committed");
      expect((await SessionManager.openAsync(scope)).getEntries()).toHaveLength(4);
    } finally {
      reload.mockRestore();
    }
  },
);

it("releases captured database executions when queued write admission rejects before callback entry", async () => {
  const { scope } = await createSessionScope("queued-write-rejection-release");
  const manager = await SessionManager.openAsync(scope);
  const capture = agentExecution.captureOpenClawAgentDatabaseExecutionAsync;
  let acquired = 0;
  let released = 0;
  using _ = vi
    .spyOn(agentExecution, "captureOpenClawAgentDatabaseExecutionAsync")
    .mockImplementation(async (...args) => {
      const handle = await capture(...args);
      acquired += 1;
      const release = handle.release.bind(handle);
      return {
        ...handle,
        release: async () => {
          released += 1;
          return release();
        },
      };
    });

  const entered = createDeferred();
  const unblock = createDeferred();
  const first = withSessionManagerWrite(manager, async () => {
    entered.resolve();
    await unblock.promise;
    return "first";
  });
  await entered.promise;

  let revoked = false;
  const revokedError = new Error("Queued writer revoked");
  const secondCallback = vi.fn(async () => "second");
  const second = withSessionManagerWriteAssertion(
    manager,
    () => {
      if (revoked) {
        throw revokedError;
      }
    },
    () => withSessionManagerWrite(manager, secondCallback),
  );
  await vi.waitFor(() => expect(acquired).toBe(2));
  revoked = true;
  unblock.resolve();

  await expect(first).resolves.toBe("first");
  await expect(second).rejects.toBe(revokedError);
  expect(secondCallback).not.toHaveBeenCalled();
  expect(released).toBe(2);
});
