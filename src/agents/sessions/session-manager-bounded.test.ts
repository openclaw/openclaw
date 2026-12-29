import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  appendTranscriptMessageSync,
  loadTranscriptEvents,
  readSessionTranscriptVisibleMessageDeltaCore,
  readSessionTranscriptWatermark,
  readTranscriptRawDelta,
  SessionTranscriptProjectionUnavailableError,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionTranscriptBoundedActiveContextCore } from "../../config/sessions/session-accessor.sqlite-active-context.js";
import { replaceTranscriptEventsSync } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { resolveSessionTranscriptDatabasePath } from "../../config/sessions/session-accessor.transcript-target.js";
import {
  SYNC_REBUILD_MAX_BYTES,
  SYNC_REBUILD_MAX_ROWS,
} from "../../config/sessions/session-transcript-index.js";
import { runWithSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { waitForSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  deferOpenClawAgentPostCommitPublication,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { sessionScope } from "./session-manager-fixtures.test-support.js";
import type { SessionEntry } from "./session-manager-types.js";
import { keepPendingResults } from "./session-manager-view-types.js";
import { SessionManager } from "./session-manager.js";

const { uuidQueue } = vi.hoisted(() => ({ uuidQueue: [] as string[] }));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomUUID: () =>
      (uuidQueue.shift() ??
        actual.randomUUID()) as `${string}-${string}-${string}-${string}-${string}`,
  };
});

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const dir of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(dir);
      closeOpenClawAgentDatabasesForTest(dir);
    }
    cleanup();
  }),
);

async function createSessionScope(sessionId: string, filename = "sessions.json") {
  const dir = tempDirs.make("openclaw-session-manager-");
  const scope = sessionScope(path.join(dir, filename), sessionId);
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: 1 });
  return {
    dir,
    scope,
    openWindow: (maxEvents: number) =>
      SessionManager.openBounded(scope, { cwd: dir, maxBytes: 4096, maxEvents }),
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
  const { dir, scope } = await createSessionScope("bounded-id-session");
  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "deadbeef",
    message: { role: "user", content: "omitted" },
  });
  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "tail",
    parentId: "deadbeef",
    message: { role: "user", content: "retained" },
  });

  const manager = SessionManager.openBounded(scope, {
    cwd: dir,
    maxBytes: 4096,
    maxEvents: 1,
  });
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
  const { dir, scope } = await createSessionScope("bounded-stale-append");
  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "excluded",
    message: { role: "user", content: "excluded" },
  });
  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "retained",
    parentId: "excluded",
    message: { role: "user", content: "retained" },
  });
  const manager = SessionManager.openBounded(scope, {
    cwd: dir,
    maxBytes: 4096,
    maxEvents: 1,
  });
  const database = openOpenClawAgentDatabase({
    agentId: scope.agentId,
    path: resolveSessionTranscriptDatabasePath(scope),
  });
  database.db
    .prepare("UPDATE transcript_events SET event_json = ? WHERE session_id = ? AND seq = 1")
    .run("{excluded-row-is-not-json", scope.sessionId);
  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "out-of-band",
    parentId: "retained",
    message: { role: "assistant", content: "late" },
  });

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
  const { dir, scope } = await createSessionScope("admitted-assistant");
  const manager = SessionManager.open(scope, dir);
  const admitted = manager.appendMessageWithTranscriptAnchor({
    role: "user",
    content: "current",
    timestamp: 1,
  });
  if (!admitted.anchor) {
    throw new Error("missing admission anchor");
  }

  const database = openOpenClawAgentDatabase({
    agentId: scope.agentId,
    path: resolveSessionTranscriptDatabasePath(scope),
  });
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
    const admission = seed.appendMessageWithTranscriptAnchor({
      role: "user",
      content: "current",
      timestamp: 1,
    });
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
        // Reload already carries canonical rows; walking the old payloads copies discarded history.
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
  const admission = seed.appendMessageWithTranscriptAnchor({
    role: "user",
    content: "current",
    timestamp: 1,
  });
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
      vi.spyOn(corePrototype, "reloadPersistedTranscriptAfterAppend").mockImplementation(function (
        this: SessionManager,
        ...args: unknown[]
      ) {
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

      expect(fenced.getBranch().map((entry) => entry.id)).toEqual([admission.entryId, replyId]);
      expect(fenced.getBranch().some((entry) => entry.id === "post-commit-user")).toBe(false);
    },
  );
});

it("adopts suffix cleanup before earlier-queued post-commit observers run", async () => {
  const { dir, scope } = await createSessionScope("suffix-commit-order");
  const manager = SessionManager.open(scope, dir);
  const retainedId = manager.appendMessage({ role: "user", content: "keep", timestamp: 1 });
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
  const userId = manager.appendMessage({ role: "user", content: "retained", timestamp: 1 });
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
  manager.appendMessage({ role: "user", content: "also retained", timestamp: 1 });
  manager.appendCompaction("summary", userId, 100);
  const tailId = display();
  const limits = { maxEvents: 3, maxBytes: 4096 };
  const read = () => readSessionTranscriptBoundedActiveContextCore(scope, limits);
  const context = read();
  expect(context.events).toHaveLength(4); // Header plus the three real context events.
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
    const { dir, scope } = await createSessionScope(`fenced-${role}`);
    const manager = SessionManager.open(scope, dir);
    manager.appendMessage({ role: "user", content: "previous", timestamp: 1 });
    const admission = manager.appendMessageWithTranscriptAnchor({
      role: "user",
      content: "admitted",
      timestamp: 2,
    });
    manager.appendMessage({ role: "user", content: "newer", timestamp: 3 });
    if (!admission.anchor) {
      throw new Error("missing current-turn anchor");
    }

    runWithSessionTranscriptReadFence(
      { ...admission.anchor, logicalTurnId: `fenced-${role}`, role: "user" },
      () => {
        const fenced = SessionManager.openBounded(scope, {
          cwd: dir,
          maxBytes: 4096,
          maxEvents: 8,
        });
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
          "SQLite transcript changed while preparing rewrite",
        );
      },
    );
  },
);

it("rejects suffix cleanup when the admission fence hides later transcript rows", async () => {
  const { dir, scope } = await createSessionScope("fenced-cleanup");
  const manager = SessionManager.open(scope, dir);
  manager.appendMessage({ role: "user", content: "retained", timestamp: 1 });
  const removableId = manager.appendMessage(buildAssistantMessage("temporary"));
  const admission = manager.appendMessageWithTranscriptAnchor({
    role: "user",
    content: "current turn",
    timestamp: 2,
  });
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
  manager.appendMessage({ role: "user", content: "summarized away", timestamp: 1 });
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
  manager.appendMessage({ role: "user", content: "retained", timestamp: 3 });
  manager.appendCompaction("summary", firstKept, 100);
  const expected = manager.buildSessionContext();
  expect(expected.messages).toMatchObject([
    { role: "compactionSummary", summary: "summary" },
    { role: "user", content: "retained" },
  ]);
  const bounded = SessionManager.openBounded(scope, { maxEvents: 4, maxBytes: 4096 });
  expect(bounded.buildSessionContext()).toEqual(expected);
  bounded.appendMessage({ role: "user", content: "after reopen", timestamp: 4 });
  expect(SessionManager.open(scope, dir).buildSessionContext().messages).toMatchObject([
    ...expected.messages,
    { role: "user", content: "after reopen" },
  ]);
});

it("preserves the durable leaf when bounded cleanup removes the whole selected window", async () => {
  const { dir, scope } = await createSessionScope("whole-window-session");
  const seed = SessionManager.open(scope, dir);
  const durableId = seed.appendMessage({ role: "user", content: "durable", timestamp: 1 });
  const removableId = seed.appendMessage(buildAssistantMessage("temporary"));
  await reconcile(scope);

  const bounded = SessionManager.openBounded(scope, { cwd: dir, maxBytes: 4096, maxEvents: 1 });
  expect(bounded.removeTrailingEntries((entry) => entry.id === removableId)).toBe(1);
  const reopened = SessionManager.open(scope, dir);
  expect(reopened.getAppendParentId()).toBe(durableId);
  expect(reopened.buildSessionContext().messages).toMatchObject([{ content: "durable" }]);
  reopened.appendMessage({ role: "user", content: "after cleanup", timestamp: 2 });
  expect(SessionManager.open(scope, dir).buildSessionContext().messages).toMatchObject([
    { content: "durable" },
    { content: "after cleanup" },
  ]);
});

it("bounds runtime hydration while preserving older durable transcript rows on rewrites", async () => {
  const { dir, scope } = await createSessionScope("bounded-runtime-session");
  for (const content of ["oldest", "middle", "latest"]) {
    await appendTranscriptMessage(scope, { cwd: dir, message: { role: "user", content } });
  }

  const manager = SessionManager.openBounded(scope, {
    cwd: dir,
    maxBytes: 4096,
    maxEvents: 2,
  });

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
  const { dir, scope } = await createSessionScope("bounded-opaque-boundary");
  const seed = SessionManager.open(scope, dir);
  seed.appendMessage({ role: "user", content: "retained", timestamp: 1 });
  seed.appendMessage({ role: "user", content: "remove", timestamp: 2 });
  await appendTranscriptEvent(scope, {
    type: "future-metadata",
    id: "opaque-boundary",
    parentId: null,
  });
  seed.reloadPersistedTranscript();
  seed.appendMessage({ role: "user", content: "remove", timestamp: 3 });
  await reconcile(scope);
  const manager = SessionManager.openBounded(scope, { cwd: dir, maxBytes: 4096, maxEvents: 1 });
  openOpenClawAgentDatabase({
    agentId: scope.agentId,
    path: resolveSessionTranscriptDatabasePath(scope),
  })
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
  "checks for an unloaded $gap after the pending result with an earlier persisted model setting ($mode)",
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
  const { dir, scope } = await createSessionScope("bounded-inactive-boundary");
  const root = await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "root",
    message: { role: "user", content: "retained" },
  });
  await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "inactive-remove",
    message: { role: "assistant", content: "remove" },
    parentId: root.messageId,
  });
  const branchManager = SessionManager.open(scope, dir);
  branchManager.branch(root.messageId);
  const activeId = branchManager.appendMessage(buildAssistantMessage("remove"));
  await reconcile(scope);

  const manager = SessionManager.openBounded(scope, {
    cwd: dir,
    maxBytes: 4096,
    maxEvents: 1,
  });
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
  const { dir, scope } = await createSessionScope("bounded-preserved-noop");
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
  const manager = SessionManager.openBounded(scope, {
    cwd: dir,
    maxBytes: 4096,
    maxEvents: 2,
  });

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
  const { dir, scope } = await createSessionScope(`unparsed-prefix-session-${corruptSeq}`);
  const seed = SessionManager.open(scope, dir);
  seed.appendMessage({ role: "user", content: "older", timestamp: 1 });
  seed.appendMessage({ role: "user", content: "middle", timestamp: 2 });
  seed.appendMessage({ role: "user", content: "retained", timestamp: 3 });
  const removableId = seed.appendMessage(buildAssistantMessage("temporary"));
  await reconcile(scope);
  const manager = SessionManager.openBounded(scope, { cwd: dir, maxBytes: 4096, maxEvents: 2 });

  const database = openOpenClawAgentDatabase({
    agentId: scope.agentId,
    path: resolveSessionTranscriptDatabasePath(scope),
  });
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
  const { dir, scope } = await createSessionScope("cursor-rewrite-session");
  const manager = SessionManager.open(scope, dir);
  manager.appendMessage({ role: "user", content: "retained", timestamp: 1 });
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
  expect(() =>
    SessionManager.openBounded(scope, { cwd: dir, maxBytes: 4096, maxEvents: 4 }),
  ).not.toThrow();
});

it("keeps a long transcript projection available when removing a trailing entry", async () => {
  const { dir, scope } = await createSessionScope("long-suffix-session");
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

  const manager = SessionManager.openBounded(scope, {
    cwd: dir,
    maxBytes: 4096,
    maxEvents: 4,
  });
  expect(
    manager.removeTrailingEntries((entry) => entry.id === `message-${SYNC_REBUILD_MAX_ROWS - 1}`),
  ).toBe(1);

  expect(readSessionTranscriptWatermark(scope)?.generation).not.toBe(generationBefore);
  expect(() =>
    SessionManager.openBounded(scope, {
      cwd: dir,
      maxBytes: 4096,
      maxEvents: 4,
    }),
  ).not.toThrow();
});

it.each([
  { oversized: "retained prefix", temporaryContent: "temporary" },
  { oversized: "removed suffix", temporaryContent: "x".repeat(SYNC_REBUILD_MAX_BYTES + 1) },
])("removes a trailing entry with an oversized $oversized", async ({ temporaryContent }) => {
  const { dir, scope } = await createSessionScope("large-byte-suffix-session");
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
  expect(() =>
    SessionManager.openBounded(scope, { cwd: dir, maxBytes: 4096, maxEvents: 4 }),
  ).not.toThrow();
});

it("preserves inactive siblings when the bounded active branch fits its limits", async () => {
  const { dir, scope } = await createSessionScope("bounded-branch-session");
  const root = await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "root",
    message: { role: "user", content: "root" },
  });
  const inactive = await appendTranscriptMessage(scope, {
    cwd: dir,
    eventId: "inactive",
    message: { role: "assistant", content: "inactive" },
    parentId: root.messageId,
  });
  const branchManager = SessionManager.open(scope, dir);
  branchManager.branch(root.messageId);
  const activeId = branchManager.appendMessage({ role: "user", content: "active", timestamp: 3 });

  const openBounded = () =>
    SessionManager.openBounded(scope, {
      cwd: dir,
      maxBytes: 4096,
      maxEvents: 3,
    });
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
  manager.appendMessage({ role: "user", content: "discarded", timestamp: 1 });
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
