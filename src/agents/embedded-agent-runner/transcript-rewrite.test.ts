import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFileBackedSessionManagerForTest,
  openFileBackedSessionManagerForTest,
} from "../../../test/helpers/session-manager-file-fixture.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  appendSessionTranscriptReport,
  appendTranscriptMessage,
  appendTranscriptMessageSync,
  loadTranscriptEvents,
  readActiveTranscriptEntryAnchor,
  readSessionSubmittedInput,
  resolveSessionTranscriptDatabasePath,
} from "../../config/sessions/session-accessor.js";
import {
  bindSessionPendingInputSources,
  listSessionPendingInputs,
  stageSessionPendingInput,
  withSessionPendingInputPersistence,
} from "../../config/sessions/session-accessor.pending-inputs.js";
import {
  importSqliteSessionRows,
  seedUnindexedTranscriptForTest,
} from "../../config/sessions/session-accessor.sqlite-import.test-support.js";
import { replaceTranscriptEventsSync } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { capturePreparedTranscriptModelPromptProjection } from "../../config/sessions/session-message-rewrite.js";
import { readSessionPendingInputReceiptsInWorker } from "../../config/sessions/session-pending-input-receipts.js";
import { markSessionTranscriptIndexDirtyInTransaction } from "../../config/sessions/session-transcript-index.js";
import * as projectionRecovery from "../../config/sessions/session-transcript-projection-recovery.js";
import { waitForSessionTranscriptProjection } from "../../config/sessions/session-transcript-reconcile.js";
import { messageEvent } from "../../config/sessions/transcript-message.test-support.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import * as writeAdmission from "../../state/openclaw-agent-write-admission.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { installSessionToolResultGuard } from "../session-tool-result-guard.js";
import { sessionManagerReadInitialContext } from "../sessions/session-manager-current-turn.js";
import { sessionManagerReadTranscriptBranch } from "../sessions/session-manager-view-types.js";
import { withSessionManagerRewrite } from "../sessions/session-manager-write-admission.js";
import { textToolResult } from "../test-helpers/sparse-transcript.test-support.js";
import { resolveEmbeddedSessionContextLimits } from "./run/session-context-limits.js";
import { repairRejectedThinkingReplayInSessionManager } from "./thinking-replay-repair.js";
import { rewriteTranscriptEntriesInSessionManager } from "./transcript-rewrite.js";
import {
  appendMessages,
  asAppendMessage,
  createTextContent,
  useTranscriptRewriteTargets,
} from "./transcript-rewrite.test-support.js";
const persistedTarget = useTranscriptRewriteTargets(afterEach);

it.each([false, true])(
  "preserves released collection positions during a later thinking repair (projected: %s)",
  async (projected) => {
    const { target, directory } = await persistedTarget("released-collection");
    const manager = await SessionManager.openAsync(target, directory);
    await manager.appendMessageAsync(
      asAppendMessage({
        role: "assistant",
        timestamp: 1,
        content: [
          { type: "thinking", thinking: "old reasoning", thinkingSignature: "rejected" },
          { type: "text", text: "original answer" },
        ],
      }),
    );
    const stage = async (id: string) =>
      expectDefined(
        await stageSessionPendingInput(target, {
          runId: id,
          message: { ...makeUserMessage(id, 2), idempotencyKey: id },
          assertCurrent() {},
        }),
        "queued source",
      );
    const keys = ["earlier-a", "earlier-b"] as const;
    const a = await stage(keys[0]);
    const b = await stage(keys[1]);
    const group = expectDefined(
      bindSessionPendingInputSources([a, b], {
        ...makeUserMessage("earlier collection", 3),
        idempotencyKey: "earlier:group",
      }),
      "earlier collection",
    );
    const original = await group.run(() =>
      appendTranscriptMessage(target, { message: group.message }),
    );
    group.release();
    await group.settled?.();
    await manager.reloadPersistedTranscriptAsync();
    await manager.appendMessageAsync(assistant("answered earlier collection", 4));
    const current = await stage("later-c");
    const readSources = async () => {
      await waitForSessionTranscriptProjection(target);
      return Promise.all(
        keys.map((key) => readSessionSubmittedInput(target, key, { includeSource: true })),
      );
    };
    try {
      const append = await current.run(() =>
        appendTranscriptMessage(target, { message: current.message }),
      );
      if (projected) {
        await capturePreparedTranscriptModelPromptProjection(
          expectDefined(append?.anchor, "current anchor"),
          "recorded prompt",
          () => {},
        );
      }
      await manager.reloadPersistedTranscriptAsync();
      const expected = keys.map((key) => ({
        message: { content: key, idempotencyKey: key },
        messageSeq: 2,
      }));
      expect(await readSources()).toMatchObject(expected);
      await expect(
        current.run(() =>
          repairRejectedThinkingReplayInSessionManager({ sessionManager: manager }),
        ),
      ).resolves.toMatchObject({ repaired: true });
      const reopened = await SessionManager.openAsync(target, directory);
      const copy = expectDefined(
        reopened
          .getBranch()
          .find(
            (entry) => entry.type === "message" && entry.supersedesEntryId === original?.messageId,
          ),
        "copied collection",
      );
      expect(copy).toMatchObject({ message: group.message });
      expect(await readSources()).toMatchObject(expected);
      await expect(
        readSessionPendingInputReceiptsInWorker(target, { runIds: keys }),
      ).resolves.toEqual(
        keys.map((runId) => ({ runId, state: "consumed", consumedByEventId: copy.id })),
      );
      await current.run(() =>
        rewrite(reopened, copy.id, { ...group.message, content: "edited collection" }),
      );
      expect((await readSources()).map((source) => source?.messageSeq)).toEqual([
        undefined,
        undefined,
      ]);
    } finally {
      current.finish("interrupted", "failed");
      await current.settled?.();
    }
  },
);

it("moves released receipts atomically without a reverse lookup in the synchronous SDK", async () => {
  const { target, directory } = await persistedTarget("sync-released-collection");
  const runIds = ["sync-a", "sync-b"];
  const sources = [];
  for (const runId of runIds) {
    sources.push(
      expectDefined(
        await stageSessionPendingInput(target, {
          runId,
          message: { ...makeUserMessage(runId, 1), idempotencyKey: runId },
          assertCurrent() {},
        }),
        "queued source",
      ),
    );
  }
  const group = expectDefined(
    bindSessionPendingInputSources(sources, {
      ...makeUserMessage("collected", 2),
      idempotencyKey: "sync-group",
    }),
    "collected input",
  );
  const original = expectDefined(
    await group.run(() => appendTranscriptMessage(target, { message: group.message })),
    "original entry",
  );
  group.release();
  await group.settled?.();
  const manager = SessionManager.open(target, directory);
  const ordinary = { ...makeUserMessage("ordinary", 3), idempotencyKey: "ordinary" };
  const ordinaryId = expectDefined(await manager.appendMessageAsync(ordinary), "ordinary entry");
  function copy() {
    const prepared = manager.prepareTranscriptRewrite();
    prepared.sessionManager.resetLeaf();
    const copied = prepared.sessionManager.appendMessage(group.message);
    const tail = prepared.sessionManager.appendMessage(ordinary);
    prepared.commit(
      new Map([
        [original.messageId, copied],
        [ordinaryId, tail],
      ]),
    );
    return [copied, tail] as const;
  }
  const expectReceipts = async ([id, tail]: readonly [string, string]) => {
    expect(
      SessionManager.open(target, directory)
        .getBranch()
        .map((entry) => entry.id),
    ).toEqual([id, tail]);
    await expect(readSessionPendingInputReceiptsInWorker(target, { runIds })).resolves.toEqual(
      runIds.map((runId) => ({ runId, state: "consumed", consumedByEventId: id })),
    );
  };
  using connection = new DatabaseSync(resolveSessionTranscriptDatabasePath(target));
  connection.exec(
    "CREATE TRIGGER refuse_receipt BEFORE UPDATE OF consumed_event_id ON session_pending_inputs WHEN OLD.run_id = 'sync-b' BEGIN SELECT RAISE(ABORT, 'refused receipt'); END",
  );
  expect(copy).toThrow(/refused receipt/);
  await expectReceipts([original.messageId, ordinaryId]);
  connection.exec("DROP TRIGGER refuse_receipt");
  const receiptSql: string[] = [];
  const observation = observeMainThreadSql({
    onStatement(sql) {
      if (sql.includes('"session_pending_inputs"')) {
        receiptSql.push(sql);
      }
    },
  });
  try {
    await expectReceipts(copy());
  } finally {
    observation.restore();
  }
  expect(receiptSql.filter((sql) => sql.includes('update "session_pending_inputs"'))).toHaveLength(
    1,
  );
  expect(
    receiptSql.filter((sql) =>
      /^select .*from "session_pending_inputs" where .*"consumed_event_id" (in|=)/i.test(sql),
    ),
  ).toEqual([]);
});

function rewrite(sessionManager: SessionManager, entryId: string, message: AgentMessage) {
  return rewriteTranscriptEntriesInSessionManager({
    sessionManager,
    replacements: [{ entryId, message }],
  });
}

function expectKeptSelection(reader: SessionManager, first: string) {
  const repaired = reader.getBranch();
  expect(repaired[0]!.id).not.toBe(first);
  expect(repaired.at(-1)).toMatchObject({
    type: "compaction",
    firstKeptEntryId: repaired[0]!.id,
  });
  expect(
    reader.buildSessionContext().messages.filter((message) => message.role === "user"),
  ).toMatchObject([{ content: "after" }, { content: "second" }]);
}

it.each(["resident", "bounded"] as const)(
  "keeps a compaction anchored through a leaf selection on the repaired branch (%s)",
  async (mode) => {
    const { target, directory } = await persistedTarget(`rewrite-kept-selection-${mode}`);
    const seed = await SessionManager.openAsync(target, directory);
    const first = expectDefined(
      await seed.appendMessageAsync(makeUserMessage("before", 1)),
      "kept message",
    );
    await seed.appendMessageAsync(makeUserMessage("abandoned", 2));
    const control = await seed.appendLeafControlAsync({ targetId: first, appendParentId: first });
    await seed.appendMessageAsync(makeUserMessage("second", 3));
    await seed.appendCompactionAsync("summary", control.id, 10);
    await waitForSessionTranscriptProjection(target);
    const view =
      mode === "bounded" ? await SessionManager.openAsync(target, directory, boundedOptions) : seed;
    expect(getBranchMessages(view)).toMatchObject([{ content: "before" }, { content: "second" }]);
    await expect(rewrite(view, first, makeUserMessage("after", 1))).resolves.toMatchObject({
      changed: true,
    });
    await waitForSessionTranscriptProjection(target);
    for (const reader of [view, await SessionManager.openAsync(target, directory)]) {
      expectKeptSelection(reader, first);
    }
  },
);

it("remaps the boundary itself when a checkpoint keeps no earlier messages", async () => {
  const manager = SessionManager.inMemory();
  const first = expectDefined(
    await manager.appendMessageAsync(makeUserMessage("earlier", 1)),
    "earlier",
  );
  await manager.appendCompactionAsync(
    "summary",
    "checkpoint",
    10,
    undefined,
    undefined,
    undefined,
    undefined,
    "checkpoint",
  );
  await expect(rewrite(manager, first, makeUserMessage("edited", 1))).resolves.toMatchObject({
    changed: true,
  });
  const boundary = expectDefined(manager.getBranch().at(-1), "checkpoint");
  expect(boundary.id).not.toBe("checkpoint");
  expect(boundary).toMatchObject({ type: "compaction", firstKeptEntryId: boundary.id });
});

it.each(["resident", "bounded"])(
  "keeps custom notices hidden on replay and honors visible SDK replacements (%s)",
  async (mode) => {
    const { target, directory } = await persistedTarget("rewrite-custom-" + mode);
    const seed = await SessionManager.openAsync(target, directory);
    const first = expectDefined(
      await seed.appendMessageAsync(makeUserMessage("before", 1)),
      "first",
    );
    const customType = "transcript-notice";
    await expect(
      appendSessionTranscriptReport(target, {
        kind: "custom",
        customTypes: [customType],
        selectReport: () => ({
          customType,
          display: true,
          content: "hidden",
          excludeFromContext: true,
        }),
      }),
    ).resolves.toMatchObject({ ok: true });
    await waitForSessionTranscriptProjection(target);
    const view = await SessionManager.openAsync(
      target,
      directory,
      mode === "bounded" ? boundedOptions : undefined,
    );
    await expect(rewrite(view, first, makeUserMessage("edited", 1))).resolves.toMatchObject({
      changed: true,
    });
    const custom = (reader: SessionManager) =>
      reader.buildSessionContext().messages.filter((message) => message.role === "custom");
    const full = await SessionManager.openAsync(target, directory);
    const copied = expectDefined(full.getBranch().at(-1), "copied notice");
    expect(copied).toMatchObject({
      type: "custom_message",
      content: "hidden",
      excludeFromContext: true,
    });
    expect(custom(full)).toEqual([]);
    const staged = await full.prepareTranscriptRewriteAsync();
    const writer = staged.sessionManager;
    await writer.branchAsync(expectDefined(copied.parentId ?? undefined, "rewritten parent"));
    const replacement = await writer.appendCustomMessageEntryAsync(customType, "visible", true);
    await staged.commit(new Map([[copied.id, replacement]]));
    for (const reader of [full, await SessionManager.openAsync(target, directory)]) {
      expect(custom(reader)).toMatchObject([{ content: "visible" }]);
    }
  },
);

it.each(["before", "after"])(
  "keeps only retained turns when editing %s a hidden compaction start",
  async (side) => {
    const { target, directory } = await persistedTarget(`rewrite-hidden-${side}`);
    const seed = await SessionManager.openAsync(target, directory);
    const first = expectDefined(
      await seed.appendMessageAsync(makeUserMessage("earlier", 1)),
      "earlier",
    );
    const hidden = expectDefined(
      await seed.appendMessageAsync(
        asAppendMessage({
          role: "user",
          content: "/status",
          timestamp: 2,
          excludeFromContext: true,
        }),
      ),
      "hidden",
    );
    const control = await seed.appendLeafControlAsync({ targetId: hidden, appendParentId: hidden });
    const last = expectDefined(await seed.appendMessageAsync(makeUserMessage("kept", 3)), "kept");
    await seed.appendCompactionAsync("summary", control.id, 10);
    await waitForSessionTranscriptProjection(target);
    const view = await SessionManager.openAsync(target, directory, boundedOptions);
    expect(getBranchMessages(view)).toMatchObject([{ content: "earlier" }, { content: "kept" }]);
    const contextUsers = (reader: SessionManager) =>
      reader.buildSessionContext().messages.filter((message) => message.role === "user");
    expect(contextUsers(view)).toMatchObject([{ content: "kept" }]);
    const compacting = await SessionManager.openAsync(target, directory, { compaction: true });
    expect(contextUsers(compacting)).toEqual(contextUsers(view));
    const editFirst = side === "before";
    await expect(
      rewrite(view, editFirst ? first : last, makeUserMessage("edited", editFirst ? 1 : 3)),
    ).resolves.toMatchObject({
      changed: true,
    });
    const branch = view.getBranch();
    expect(branch.at(-1)).toMatchObject({ firstKeptEntryId: branch[1]!.id });
    const full = await SessionManager.openAsync(target, directory);
    expect(full.getBranch().at(-1)).toMatchObject({ firstKeptEntryId: full.getBranch()[1]!.id });
    expect(full.getBranch()[1]).toMatchObject({
      message: { content: "/status", excludeFromContext: true },
    });
    await waitForSessionTranscriptProjection(target);
    const reopened = await SessionManager.openAsync(target, directory, boundedOptions);
    for (const reader of [view, reopened]) {
      expect(contextUsers(reader)).toMatchObject([{ content: editFirst ? "kept" : "edited" }]);
    }
    expect(contextUsers(full)).not.toContainEqual(
      expect.objectContaining({ content: editFirst ? "edited" : "earlier" }),
    );
  },
);

it.each([
  { mode: "bounded", action: "keep", label: "bookmark" },
  { mode: "bounded", action: "rename", label: "changed" },
  { mode: "bounded", action: "clear", label: undefined },
  { mode: "resident", action: "rename", label: "changed" },
  { mode: "resident", action: "clear", label: undefined },
])(
  "preserves a bookmark across a rewind and edit ($mode, $action)",
  async ({ mode, action, label }) => {
    const { target, directory } = await persistedTarget("rewrite-clipped-label");
    const seed = await SessionManager.openAsync(target, directory);
    const first = expectDefined(
      await seed.appendMessageAsync(makeUserMessage("kept", 1)),
      "original",
    );
    const second = expectDefined(
      await seed.appendMessageAsync(makeUserMessage("before", 2)),
      "edit",
    );
    const bookmark = await seed.appendLabelChangeAsync(first, "bookmark");
    if (action !== "keep") {
      await seed.appendLabelChangeAsync(first, label);
      await seed.appendLeafControlAsync({ targetId: bookmark, appendParentId: bookmark });
    }
    await waitForSessionTranscriptProjection(target);
    const limits = { maxEvents: 2, maxBytes: 4096 };
    const view =
      mode === "resident" ? seed : await SessionManager.openAsync(target, directory, limits);
    expect(view.getAppendParentId()).toBe(bookmark);
    if (mode === "bounded") {
      expect(view.getLeafId()).toBe(second);
      await expect(view.appendLabelChangeAsync(first, "new")).rejects.toThrow("not found");
    } else {
      expect(view.getLabel(first)).toBe(label);
    }
    await expect(rewrite(view, second, makeUserMessage("after", 2))).resolves.toMatchObject({
      changed: true,
    });
    await waitForSessionTranscriptProjection(target);
    const full = await SessionManager.openAsync(target, directory);
    const branch = full.getBranch();
    expect(branch).toMatchObject([
      { type: "message", id: first },
      { type: "message", parentId: first, message: { content: "after" } },
      { type: "label", targetId: first },
    ]);
    const edited = branch[1]!.id;
    const copied = branch[2]!.id;
    expect(copied).not.toBe(bookmark);
    expect(branch[2]!.parentId).toBe(edited);
    expect(full.getLabel(first)).toBe(label);
    if (mode === "resident") {
      expect(view.getLabel(first)).toBe(label);
    }
    const reopened = await SessionManager.openAsync(target, directory, limits);
    for (const bounded of mode === "resident" ? [reopened] : [view, reopened]) {
      expect(bounded.getLeafId()).toBe(edited);
      expect(bounded.getAppendParentId()).toBe(copied);
      expect(bounded.getLabel(first)).toBeUndefined();
    }
    await reopened.appendMessageAsync(makeUserMessage("more", 3));
    const final = await SessionManager.openAsync(target, directory);
    expect(final.getBranch().at(-1)?.parentId).toBe(copied);
  },
);

it.each([
  { action: "rename", label: "updated" },
  { action: "clear", label: undefined },
  { action: "restore", label: "original" },
])("publishes a deliberate bookmark $action in a staged rewrite", async ({ label }) => {
  const { target, directory } = await persistedTarget("rewrite-explicit-label");
  const owner = await SessionManager.openAsync(target, directory);
  const id = expectDefined(await owner.appendMessageAsync(makeUserMessage("kept", 1)), "target");
  const source = await owner.appendLabelChangeAsync(id, "original");
  await owner.appendLabelChangeAsync(id, "later");
  const staged = await owner.prepareTranscriptRewriteAsync();
  await staged.sessionManager.branchAsync(id);
  const replacement = await staged.sessionManager.appendLabelChangeAsync(id, label);
  await staged.commit(new Map([[source, replacement]]));
  expect(owner.getLabel(id)).toBe(label);
  await waitForSessionTranscriptProjection(target);
  const reopened = await SessionManager.openAsync(target, directory);
  expect(reopened.getLabel(id)).toBe(label);
  expect(reopened.getBranch().at(-1)?.id).toBe(replacement);
});

it.each(["full", "bounded"] as const)(
  "honors an SDK rewrite that deliberately shortens the kept range (%s)",
  async (mode) => {
    const { target, directory } = await persistedTarget("rewrite-explicit-start");
    const seed = await SessionManager.openAsync(target, directory);
    const first = expectDefined(await seed.appendMessageAsync(makeUserMessage("old", 1)), "first");
    const middle = expectDefined(
      await seed.appendMessageAsync(makeUserMessage("middle", 2)),
      "middle",
    );
    const last = expectDefined(await seed.appendMessageAsync(makeUserMessage("last", 3)), "last");
    const checkpoint = await seed.appendCompactionAsync("summary", first, 10);
    await waitForSessionTranscriptProjection(target);
    const bounded = mode === "bounded";
    const owner = bounded
      ? await SessionManager.openAsync(target, directory, { maxEvents: 3, maxBytes: 4096 })
      : seed;
    const start = bounded ? middle : first;
    expect(owner.getBranch().at(-1)).toMatchObject({ firstKeptEntryId: start });
    const staged = await owner.prepareTranscriptRewriteAsync();
    const writer = staged.sessionManager;
    await writer.resetLeafAsync();
    const ids = new Map<string, string>();
    if (!bounded) {
      ids.set(
        first,
        expectDefined(await writer.appendMessageAsync(makeUserMessage("old", 1)), "first copy"),
      );
    }
    ids.set(
      middle,
      expectDefined(await writer.appendMessageAsync(makeUserMessage("middle", 2)), "middle copy"),
    );
    const kept = expectDefined(
      await writer.appendMessageAsync(makeUserMessage("last", 3)),
      "last copy",
    );
    ids.set(last, kept);
    ids.set(checkpoint, await writer.appendCompactionAsync("summary", kept, 10));
    await staged.commit(ids);
    await waitForSessionTranscriptProjection(target);
    for (const reader of [owner, await SessionManager.openAsync(target, directory)]) {
      expect(reader.getBranch().at(-1)).toMatchObject({
        type: "compaction",
        firstKeptEntryId: kept,
      });
      expect(
        reader.buildSessionContext().messages.filter((message) => message.role === "user"),
      ).toMatchObject([{ content: "last" }]);
    }
  },
);

it.each(["full", "bounded"] as const)(
  "preserves the SDK-selected parent and original anchor after copying its message (%s)",
  async (mode) => {
    const { target, directory } = await persistedTarget("rewrite-retain-original");
    const seed = await SessionManager.openAsync(target, directory);
    await seed.appendMessageAsync(makeUserMessage("prefix", 0));
    const first = expectDefined(
      await seed.appendMessageAsync(makeUserMessage("retained", 1)),
      "first",
    );
    const next = expectDefined(
      await seed.appendMessageAsync(makeUserMessage("old tail", 2)),
      "next",
    );
    const checkpoint = await seed.appendCompactionAsync("summary", first, 10);
    await waitForSessionTranscriptProjection(target);
    const owner =
      mode === "bounded"
        ? await SessionManager.openAsync(target, directory, { maxEvents: 3, maxBytes: 4096 })
        : seed;
    expect(
      owner
        .getBranch()
        .slice(-3)
        .map((entry) => entry.id),
    ).toEqual([first, next, checkpoint]);
    const staged = await owner.prepareTranscriptRewriteAsync();
    const writer = staged.sessionManager;
    await writer.branchAsync(first);
    const firstCopy = expectDefined(
      await writer.appendMessageAsync(makeUserMessage("copy", 3)),
      "first copy",
    );
    const nextCopy = expectDefined(
      await writer.appendMessageAsync(makeUserMessage("tail", 4)),
      "next copy",
    );
    const replacement = await writer.appendCompactionAsync("summary", first, 10);
    expect(writer.getBranch().at(-3)).toMatchObject({ id: firstCopy, parentId: first });
    await staged.commit(
      new Map([
        [first, firstCopy],
        [next, nextCopy],
        [checkpoint, replacement],
      ]),
    );
    await waitForSessionTranscriptProjection(target);
    for (const reader of [owner, await SessionManager.openAsync(target, directory)]) {
      expect(reader.getLeafId()).toBe(replacement);
      expect(
        reader
          .getBranch()
          .slice(-4)
          .map((entry) => entry.id),
      ).toEqual([first, firstCopy, nextCopy, replacement]);
      expect(reader.getBranch().at(-1)).toMatchObject({ id: replacement, firstKeptEntryId: first });
      expect(
        reader.buildSessionContext().messages.filter((entry) => entry.role === "user"),
      ).toMatchObject([{ content: "retained" }, { content: "copy" }, { content: "tail" }]);
    }
  },
);

it.each(["SDK", "replay"] as const)(
  "keeps the selected parent across an excluded message (%s)",
  async (mode) => {
    const { target, directory } = await persistedTarget("rewrite-bridge-" + mode);
    const seed = await SessionManager.openAsync(target, directory);
    const first = expectDefined(
      await seed.appendMessageAsync(makeUserMessage("first", 1)),
      "first",
    );
    const hidden = expectDefined(
      await seed.appendMessageAsync(
        asAppendMessage({
          role: "user",
          content: "/status",
          timestamp: 2,
          excludeFromContext: true,
        }),
      ),
      "hidden",
    );
    const last = expectDefined(await seed.appendMessageAsync(makeUserMessage("last", 3)), "last");
    await waitForSessionTranscriptProjection(target);
    const view = await SessionManager.openAsync(target, directory, boundedOptions);
    expect(view.getBranch().map((entry) => entry.id)).toEqual([first, last]);
    const replacement = makeUserMessage("updated", 3);
    if (mode === "SDK") {
      const staged = await view.prepareTranscriptRewriteAsync();
      await staged.sessionManager.branchAsync(first);
      const stagedCopy = expectDefined(
        await staged.sessionManager.appendMessageAsync(replacement),
        "copy",
      );
      await staged.commit(new Map([[last, stagedCopy]]));
    } else {
      await expect(rewrite(view, last, replacement)).resolves.toMatchObject({ changed: true });
    }
    await waitForSessionTranscriptProjection(target);
    const copy = expectDefined(view.getLeafId(), "published replacement");
    expect(copy).not.toBe(last);
    const parentId = mode === "SDK" ? first : hidden;
    const events = await loadTranscriptEvents(target);
    expect(events).toContainEqual(expect.objectContaining({ id: hidden }));
    expect(events).toContainEqual(expect.objectContaining({ id: copy, parentId }));
    const full = await SessionManager.openAsync(target, directory);
    expect(full.getBranch().map((entry) => entry.id)).toEqual(
      mode === "SDK" ? [first, copy] : [first, hidden, copy],
    );
  },
);

it("detaches a new SDK root and drops the old tail from a bounded branch", async () => {
  const { target, directory } = await persistedTarget("rewrite-detached-root");
  const seed = await SessionManager.openAsync(target, directory);
  await seed.appendMessageAsync(makeUserMessage("prefix", 1));
  const start = expectDefined(await seed.appendMessageAsync(makeUserMessage("old", 2)), "start");
  const tail = expectDefined(await seed.appendMessageAsync(makeUserMessage("tail", 3)), "tail");
  await waitForSessionTranscriptProjection(target);
  const view = await SessionManager.openAsync(target, directory, { maxEvents: 2, maxBytes: 4096 });
  expect(view.getBranch()).toMatchObject([
    { id: start, parentId: null },
    { id: tail, parentId: start },
  ]);
  const staged = await view.prepareTranscriptRewriteAsync();
  const writer = staged.sessionManager;
  await writer.resetLeafAsync();
  const root = await writer.appendCustomEntryAsync("rewrite-root");
  const copy = expectDefined(await writer.appendMessageAsync(makeUserMessage("new", 4)), "copy");
  await staged.commit(new Map([[start, copy]]));
  await waitForSessionTranscriptProjection(target);
  expect(await loadTranscriptEvents(target)).toContainEqual(expect.objectContaining({ id: tail }));
  for (const reader of [view, await SessionManager.openAsync(target, directory)]) {
    expect(reader.getBranch()).toMatchObject([
      { id: root, parentId: null },
      { id: copy, parentId: root },
    ]);
  }
});

it("respects an SDK rewrite that clears the reset anchor", () => {
  const owner = SessionManager.inMemory();
  const message = owner.appendMessage(makeUserMessage("before", 1));
  const reset = owner.appendResetBoundary("reset", message);
  const staged = owner.prepareTranscriptRewrite();
  const writer = staged.sessionManager;
  writer.resetLeaf();
  const copied = writer.appendMessage(makeUserMessage("before", 1));
  staged.commit(
    new Map([
      [message, copied],
      [reset, writer.appendResetBoundary("reset")],
    ]),
  );
  expect(owner.getBranch().at(-1)).not.toHaveProperty("firstKeptEntryId");
  expect(owner.buildSessionContext().messages).toEqual([]);
});

it.each([
  { mode: "checkpoint", expected: ["last"] },
  { mode: "reattach", expected: ["copy"] },
  { mode: "detach", expected: [] },
  { mode: "extend", expected: ["last", "copy"] },
])("clips an SDK checkpoint only along its stored prefix ($mode)", async ({ mode, expected }) => {
  const { target, directory } = await persistedTarget("rewrite-sdk-clipped-start");
  const seed = await SessionManager.openAsync(target, directory);
  const first = expectDefined(
    await seed.appendMessageAsync(makeUserMessage("kept", 1)),
    "stored start",
  );
  const second = expectDefined(
    await seed.appendMessageAsync(makeUserMessage("last", 2)),
    "visible start",
  );
  const checkpoint = await seed.appendCompactionAsync("summary", first, 10);
  await waitForSessionTranscriptProjection(target);
  const view = await SessionManager.openAsync(target, directory, { maxEvents: 2, maxBytes: 4096 });
  expect(view.getBranch().at(-1)).toMatchObject({ firstKeptEntryId: second });
  const staged = await view.prepareTranscriptRewriteAsync();
  const writer = staged.sessionManager;
  const ids = new Map<string, string>();
  const detached = mode === "detach";
  if (detached || mode === "reattach") {
    await writer.resetLeafAsync();
    if (detached) {
      await writer.appendCustomEntryAsync("other-root");
    }
  } else {
    await writer.branchAsync(second);
  }
  if (mode !== "checkpoint") {
    ids.set(
      second,
      expectDefined(await writer.appendMessageAsync(makeUserMessage("copy", 3)), "copy"),
    );
  }
  ids.set(checkpoint, await staged.replayBoundary(checkpoint));
  await staged.commit(ids);
  await waitForSessionTranscriptProjection(target);
  const users = (reader: SessionManager) =>
    reader
      .buildSessionContext()
      .messages.filter((entry) => entry.role === "user")
      .map((entry) => entry.content);

  const full = await SessionManager.openAsync(target, directory);
  expect(full.getBranch().at(-1)).toMatchObject({ firstKeptEntryId: first });
  expect(users(full)).toEqual(detached ? [] : ["kept", ...expected]);
  expect(users(view)).toEqual(expected);
  if (detached) {
    const reopened = await SessionManager.openAsync(target, directory, {
      maxEvents: 2,
      maxBytes: 4096,
    });
    expect(users(reopened)).toEqual([]);
  } else {
    expect(view.getBranch().at(-1)).toMatchObject({
      firstKeptEntryId: mode === "reattach" ? ids.get(second) : second,
    });
  }
});

it("keeps the stored compaction start even when the window starts later", async () => {
  const { target, directory } = await persistedTarget("rewrite-truncated-retention");
  const seed = await SessionManager.openAsync(target, directory);
  const first = expectDefined(
    await seed.appendMessageAsync(makeUserMessage("kept", 1)),
    "stored start",
  );
  const second = expectDefined(
    await seed.appendMessageAsync(makeUserMessage("edited", 2)),
    "visible start",
  );
  await seed.appendCompactionAsync("summary", first, 10);
  await waitForSessionTranscriptProjection(target);
  const view = await SessionManager.openAsync(target, directory, { maxEvents: 2, maxBytes: 4096 });
  expect(view.getBranch().at(-1)).toMatchObject({ type: "compaction", firstKeptEntryId: second });
  await expect(rewrite(view, second, makeUserMessage("updated", 2))).resolves.toMatchObject({
    changed: true,
  });
  const visible = view.getBranch();
  expect(visible.at(-1)).toMatchObject({ type: "compaction", firstKeptEntryId: visible[0]!.id });
  const full = await SessionManager.openAsync(target, directory);
  expect(full.getBranch().at(-1)).toMatchObject({ type: "compaction", firstKeptEntryId: first });
  expect(getBranchMessages(full)).toMatchObject([{ content: "kept" }, { content: "updated" }]);
});

const boundedOptions = { maxBytes: 64_000, maxEvents: 20 };
it("moves a kept legacy selection to the rewritten message on bounded reopen", async () => {
  const { target, directory } = await persistedTarget("rewrite-imported-anchor");
  const { sessionId } = target;
  await seedUnindexedTranscriptForTest({
    ...target,
    entry: { sessionId, updatedAt: 2 },
    events: [
      { type: "session", id: sessionId, version: 3 },
      { type: "message", id: "old", parentId: null, message: makeUserMessage("before", 1) },
      { type: "leaf", id: "kept", parentId: "old", targetId: "old" },
      { type: "leaf", id: "cursor", parentId: "old", targetId: "old", appendParentId: "kept" },
      { type: "message", id: "next", parentId: "kept", message: makeUserMessage("second", 2) },
      {
        type: "compaction",
        id: "summary",
        parentId: "next",
        summary: "summary",
        firstKeptEntryId: "kept",
        tokensBefore: 10,
      },
    ].map((event, seq) => ({
      seq,
      session_id: sessionId,
      created_at: seq,
      event_json: JSON.stringify(event),
    })),
  });
  await waitForSessionTranscriptProjection(target);
  const view = await SessionManager.openAsync(target, directory, boundedOptions);
  await expect(rewrite(view, "old", makeUserMessage("after", 1))).resolves.toMatchObject({
    changed: true,
  });
  await waitForSessionTranscriptProjection(target);
  for (const reader of [
    view,
    await SessionManager.openAsync(target, directory),
    await SessionManager.openAsync(target, directory, boundedOptions),
  ]) {
    expectKeptSelection(reader, "old");
  }
});

const opaqueRewriteCases = [
  ["resident", "first"],
  ["bounded", "first"],
  ["resident", "next"],
  ["bounded", "next"],
] as const;

it.each(opaqueRewriteCases)(
  "rewrites across a page of imported opaque links (%s, edit %s)",
  async (mode, edit) => {
    const { target, directory } = await persistedTarget("rewrite-opaque-" + mode + "-" + edit);
    const { sessionId } = target;
    const links = Array.from({ length: 127 }, (_, i) => ({
      id: "link-" + i,
      parentId: i ? "link-" + (i - 1) : "first",
    }));
    const events = [
      { type: "session", id: sessionId, version: 3 },
      messageEvent("first", null, makeUserMessage("before", 1)),
      ...links,
      messageEvent("abandoned", "first", makeUserMessage("abandoned", 2)),
      messageEvent("next", "link-126", makeUserMessage("second", 3)),
      {
        type: "compaction",
        id: "summary",
        parentId: "next",
        summary: "summary",
        firstKeptEntryId: "link-126",
        tokensBefore: 10,
      },
    ];
    const result = await importSqliteSessionRows({
      ...target,
      entry: { sessionId, updatedAt: 3 },
      repairLegacyTranscript: true,
      readTranscriptEvents(append) {
        for (const event of events) {
          append(event);
        }
      },
    });
    expect(result.transcriptEvents).toBe(events.length);
    await waitForSessionTranscriptProjection(target);
    const limits = { ...boundedOptions, maxEvents: 132 };
    const view = await SessionManager.openAsync(
      target,
      directory,
      mode === "bounded" ? limits : undefined,
    );
    expect(getBranchMessages(view)).toMatchObject([{ content: "before" }, { content: "second" }]);
    const editFirst = edit === "first";
    await expect(
      rewrite(view, edit, makeUserMessage("after", editFirst ? 1 : 3)),
    ).resolves.toMatchObject({
      changed: true,
    });
    await waitForSessionTranscriptProjection(target);
    for (const reader of [
      view,
      await SessionManager.openAsync(target, directory),
      await SessionManager.openAsync(target, directory, limits),
    ]) {
      const branch = reader.getBranch();
      const start = branch[0]!.id;
      expect(branch.map((entry) => entry.id)).not.toContain(edit);
      expect(start).toEqual(editFirst ? expect.any(String) : "first");
      expect(branch.at(-1)).toMatchObject({ type: "compaction", firstKeptEntryId: start });
      const expected = editFirst
        ? [{ content: "after" }, { content: "second" }]
        : [{ content: "before" }, { content: "after" }];
      expect(getBranchMessages(reader)).toMatchObject(expected);
      expect(
        reader.buildSessionContext().messages.filter((message) => message.role === "user"),
      ).toMatchObject(expected);
    }
    expect((await loadTranscriptEvents(target)).slice(2, 2 + links.length)).toEqual(links);
  },
);

it.each(["imported", "indexed"])("rewrites the %s turn across imported history", async (side) => {
  const { target, directory } = await persistedTarget("rewrite-imported-" + side);
  const { sessionId } = target;
  await seedUnindexedTranscriptForTest({
    ...target,
    entry: { sessionId, updatedAt: 2 },
    events: [
      { type: "session", id: sessionId, version: 3 },
      { type: "message", id: "prior", parentId: null, message: makeUserMessage("before", 1) },
      { type: "message", id: "imported", parentId: "prior", message: makeUserMessage("old", 2) },
    ].map((event, seq) => ({
      seq,
      session_id: sessionId,
      created_at: seq,
      event_json: JSON.stringify(event),
    })),
  });
  const seed = await SessionManager.openAsync(target, directory);
  const last = expectDefined(
    await seed.appendMessageAsync(makeUserMessage("recent", 3)),
    "indexed",
  );
  await waitForSessionTranscriptProjection(target);
  const view = await SessionManager.openAsync(target, directory, boundedOptions);
  const old = side === "imported";
  await expect(
    rewrite(view, old ? "imported" : last, makeUserMessage("edited", old ? 2 : 3)),
  ).resolves.toMatchObject({ changed: true });
  const expected = [
    { content: "before" },
    { content: old ? "edited" : "old" },
    { content: old ? "recent" : "edited" },
  ];
  expect(getBranchMessages(view)).toMatchObject(expected);
  expect(getBranchMessages(await SessionManager.openAsync(target, directory))).toMatchObject(
    expected,
  );
});

function getBranchMessages(sessionManager: SessionManager): AgentMessage[] {
  return sessionManager
    .getBranch()
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message);
}

function assistant(text: string, timestamp: number) {
  return asAppendMessage({ role: "assistant", content: createTextContent(text), timestamp });
}

it("keeps entries the bounded view omits when a thinking repair rewrites the branch", async () => {
  const { target, directory } = await persistedTarget("bounded-repair-loss");
  const seed = await SessionManager.openAsync(target, directory);
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const storedAssistant = (content: unknown[], extra: Record<string, unknown> = {}) =>
    asAppendMessage({
      role: "assistant",
      content,
      timestamp: 1,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "m",
      stopReason: "stop",
      usage,
      ...extra,
    });
  for (const message of [
    asAppendMessage({ role: "user", content: "question", timestamp: 1 }),
    storedAssistant([
      { type: "thinking", thinking: "t", thinkingSignature: "sig" },
      { type: "toolCall", id: "c1", name: "exec", arguments: {} },
    ]),
    asAppendMessage({
      role: "toolResult",
      toolCallId: "c1",
      toolName: "exec",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 1,
    }),
    asAppendMessage({
      role: "custom",
      customType: "openclaw.nested-tool.v1",
      content: "",
      display: true,
      excludeFromContext: true,
      details: {},
      timestamp: 1,
    }),
    storedAssistant([{ type: "text", text: "answer" }]),
    asAppendMessage({ role: "user", content: "/status", timestamp: 1, excludeFromContext: true }),
    storedAssistant([{ type: "text", text: "status reply" }], { excludeFromContext: true }),
    asAppendMessage({ role: "user", content: "next question", timestamp: 1 }),
  ]) {
    await seed.appendMessageAsync(message);
  }
  await waitForSessionTranscriptProjection(target);

  const describeMessages = (manager: SessionManager) =>
    manager
      .getBranch()
      .filter((entry) => entry.type === "message")
      .map((entry) => {
        const message = entry.message as { role: string; content: unknown };
        const content = message.content;
        return `${message.role}:${
          typeof content === "string"
            ? content
            : (content as Array<{ type: string; text?: string }>)
                .map((block) => (block.type === "text" ? block.text : block.type))
                .join("+")
        }`;
      });
  const before = describeMessages(await SessionManager.openAsync(target, directory));
  expect(before).toHaveLength(8);

  const view = await SessionManager.openAsync(
    target,
    directory,
    resolveEmbeddedSessionContextLimits({}),
  );
  await expect(
    repairRejectedThinkingReplayInSessionManager({
      sessionManager: view,
      sessionKey: target.sessionKey,
    }),
  ).resolves.toMatchObject({ repaired: true });
  expect(describeMessages(view)).toEqual([
    "user:question",
    "assistant:toolCall",
    "toolResult:ok",
    "assistant:answer",
    "user:next question",
  ]);

  const last = view.getBranch().at(-1);
  if (last?.type !== "message" || last.message.role !== "user") {
    throw new Error("missing repaired tail");
  }
  await rewrite(view, last.id, { ...last.message, content: "next question (edited)" });
  const after = describeMessages(await SessionManager.openAsync(target, directory));
  expect(after).toEqual([
    "user:question",
    "assistant:toolCall",
    "toolResult:ok",
    "custom:",
    "assistant:answer",
    "user:/status",
    "assistant:status reply",
    "user:next question (edited)",
  ]);
});

it("repairs the selected branch when the append parent is on a sibling branch", async () => {
  const { target, directory } = await persistedTarget("bounded-repair-selected-branch");
  const seed = await SessionManager.openAsync(target, directory);
  const questionId = await seed.appendMessageAsync(
    asAppendMessage({ role: "user", content: "question", timestamp: 1 }),
  );
  await seed.appendMessageAsync(
    asAppendMessage({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "t", thinkingSignature: "sig" },
        { type: "text", text: "answer" },
      ],
      timestamp: 1,
    }),
  );
  await seed.appendMessageAsync(
    asAppendMessage({
      role: "custom",
      customType: "openclaw.nested-tool.v1",
      content: "",
      display: true,
      excludeFromContext: true,
      details: {},
      timestamp: 1,
    }),
  );
  const tailId = await seed.appendMessageAsync(
    asAppendMessage({ role: "user", content: "follow-up", timestamp: 1 }),
  );
  await seed.branchAsync(expectDefined(questionId, "question entry"));
  const siblingId = await seed.appendMessageAsync(
    asAppendMessage({ role: "user", content: "sibling", timestamp: 2 }),
  );
  seed.appendLeafControl({
    targetId: expectDefined(tailId, "tail entry"),
    appendParentId: expectDefined(siblingId, "sibling entry"),
    appendMode: "side",
  });
  await waitForSessionTranscriptProjection(target);

  const view = await SessionManager.openAsync(
    target,
    directory,
    resolveEmbeddedSessionContextLimits({}),
  );
  await expect(
    repairRejectedThinkingReplayInSessionManager({
      sessionManager: view,
      sessionKey: target.sessionKey,
    }),
  ).resolves.toMatchObject({ repaired: true });

  const reopened = await SessionManager.openAsync(target, directory);
  expect(
    reopened
      .getBranch()
      .filter((entry) => entry.type === "message")
      .map((entry) => {
        const message = entry.message as { role: string; content: unknown };
        return `${message.role}:${
          typeof message.content === "string"
            ? message.content
            : (message.content as Array<{ type: string; text?: string }>)
                .map((block) => (block.type === "text" ? block.text : block.type))
                .join("+")
        }`;
      }),
  ).toEqual(["user:question", "assistant:answer", "custom:", "user:follow-up"]);
});

it("preserves a paged hidden gap after reselecting a resident sibling", async () => {
  const { target, directory } = await persistedTarget("bounded-paged-sibling");
  const question = makeUserMessage("question", 1);
  const tail = makeUserMessage("selected follow-up", 3);
  const next = makeUserMessage("next", 4);
  const gap = Array.from({ length: 130 }, (_, index) => ({
    ...makeUserMessage(`status ${index}`, 2),
    excludeFromContext: true,
  }));
  expect(
    replaceTranscriptEventsSync(target, [
      { type: "session", id: target.sessionId, version: 3 },
      messageEvent("question", null, question),
      messageEvent("answer", "question", assistant("original", 1)),
      ...gap.map((message, index) =>
        messageEvent(`gap-${index}`, index ? `gap-${index - 1}` : "answer", message),
      ),
      messageEvent("tail", "gap-129", tail),
    ]),
  ).toBe(true);
  await waitForSessionTranscriptProjection(target);
  const view = await SessionManager.openAsync(
    target,
    directory,
    resolveEmbeddedSessionContextLimits({}),
  );
  await view.appendLeafControlAsync({ targetId: "question", appendParentId: "question" });
  await view.appendMessageAsync(asAppendMessage(makeUserMessage("alternative", 3)));
  await view.branchAsync("tail");
  const repaired = assistant("repaired", 1);
  await expect(rewrite(view, "answer", repaired)).resolves.toMatchObject({ changed: true });
  expect(getBranchMessages(view)).toEqual([question, repaired, tail]);
  await view.appendMessageAsync(asAppendMessage(next));
  expect(getBranchMessages(view)).toEqual([question, repaired, tail, next]);
  expect(getBranchMessages(await SessionManager.openAsync(target, directory))).toEqual([
    question,
    repaired,
    ...gap,
    tail,
    next,
  ]);
});

it.each([
  "later turn",
  "omitted rewind",
  "omitted tail",
  "rebuilding tail",
  "navigation after rebuild",
  "cancel before rebuild",
  "branch before visible",
  "branch before hidden",
  "resident sibling",
  "imported sibling",
] as const)(
  "preserves the selected continuation through thinking repair (%s)",
  async (scenario) => {
    const { target, directory } = await persistedTarget("bounded-repair-rewound");
    const seed = await SessionManager.openAsync(target, directory);
    const questionId = await seed.appendMessageAsync(
      asAppendMessage({ role: "user", content: "question", timestamp: 1 }),
    );
    const answerId = await seed.appendMessageAsync(
      asAppendMessage({
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t", thinkingSignature: "sig" },
          { type: "text", text: "answer" },
        ],
        timestamp: 1,
      }),
    );
    const omittedId = await seed.appendMessageAsync(
      asAppendMessage({
        role: "custom",
        customType: "openclaw.nested-tool.v1",
        content: "",
        display: true,
        excludeFromContext: true,
        details: {},
        timestamp: 1,
      }),
    );
    const laterId =
      scenario === "later turn" || scenario === "branch before visible"
        ? await seed.appendMessageAsync(
            asAppendMessage({ role: "user", content: "later turn", timestamp: 1 }),
          )
        : omittedId;
    if (scenario === "imported sibling") {
      const rows = (await loadTranscriptEvents(target)).filter(isRecord);
      const message = (id: unknown) =>
        expectDefined(
          rows.find((row) => row.id === id),
          "seed entry",
        );
      const seeded = replaceTranscriptEventsSync(target, [
        { type: "session", id: target.sessionId, version: 3 },
        { ...message(answerId), appendMode: "side" },
        { ...message(questionId), appendMode: "side" },
        {
          type: "leaf",
          id: "selected",
          parentId: questionId,
          targetId: answerId,
          appendParentId: answerId,
        },
        message(omittedId),
      ]);
      expect(seeded).toBe(true);
      const stored = (await loadTranscriptEvents(target)).filter(isRecord);
      expect(
        stored.map((row) => row.id).filter((id) => id === answerId || id === questionId),
      ).toEqual([answerId, questionId]);
    }
    await waitForSessionTranscriptProjection(target);

    const view = await SessionManager.openAsync(
      target,
      directory,
      resolveEmbeddedSessionContextLimits({}),
    );
    const pending = scenario === "branch before visible" || scenario === "branch before hidden";
    const rebuilding =
      scenario === "rebuilding tail" ||
      scenario === "navigation after rebuild" ||
      scenario === "cancel before rebuild";
    const selectedTail = scenario === "omitted tail" || rebuilding;
    const sibling = scenario === "resident sibling" || scenario === "imported sibling";
    if (sibling) {
      const question = expectDefined(questionId, "question");
      await view.appendLeafControlAsync({ targetId: question, appendParentId: question });
      await view.appendMessageAsync(asAppendMessage(makeUserMessage("alternative", 2)));
      await view.branchAsync(expectDefined(answerId, "resident answer"));
    } else if (pending) {
      await view.branchAsync(expectDefined(answerId, "answer entry"));
    } else if (!selectedTail) {
      view.appendLeafControl({
        targetId: expectDefined(answerId, "answer entry"),
        appendParentId: expectDefined(laterId, "later entry"),
        appendMode: "side",
      });
    }
    const roles = (manager: SessionManager) =>
      getBranchMessages(manager).map((message) => message.role);
    expect(roles(view)).toEqual(["user", "assistant"]);
    const expected = selectedTail ? ["user", "assistant", "custom"] : ["user", "assistant"];
    const persisted = sibling
      ? ["user", "user"]
      : pending
        ? ["user", "assistant", "custom"]
        : [...expected];
    if (scenario === "branch before visible") {
      persisted.push("user");
    }
    const initial = await SessionManager.openAsync(target, directory);
    expect(roles(initial)).toEqual(persisted);
    const persistedBranch = initial.getBranch();
    if (rebuilding) {
      runOpenClawAgentWriteTransaction(
        (database) => markSessionTranscriptIndexDirtyInTransaction(database.db, target.sessionId),
        { agentId: target.agentId, path: resolveSessionTranscriptDatabasePath(target) },
      );
    }
    if (scenario === "cancel before rebuild") {
      const controller = new AbortController();
      const reason = new Error("cancelled before recovery");
      const recover = projectionRecovery.recoverSessionTranscriptProjection;
      using recovery = vi
        .spyOn(projectionRecovery, "recoverSessionTranscriptProjection")
        .mockImplementation((...args) => {
          controller.abort(reason);
          return recover(...args);
        });
      await expect(
        withSessionManagerRewrite(
          view,
          () =>
            repairRejectedThinkingReplayInSessionManager({
              sessionManager: view,
              sessionKey: target.sessionKey,
            }),
          { abortSignal: controller.signal },
        ),
      ).rejects.toBe(reason);
      expect(recovery).toHaveBeenCalledOnce();
      expect(recovery.mock.calls[0]?.[1]).toBe(controller.signal);
      expect((await SessionManager.openAsync(target, directory)).getBranch()).toEqual(
        persistedBranch,
      );
      return;
    }
    if (scenario === "navigation after rebuild") {
      let recovered = false;
      const recover = projectionRecovery.recoverSessionTranscriptProjection;
      using recovery = vi
        .spyOn(projectionRecovery, "recoverSessionTranscriptProjection")
        .mockImplementation(async (...args) => {
          await recover(...args);
          recovered = true;
        });
      const admit = writeAdmission.runOpenClawAgentWriteAdmission;
      using writer = vi
        .spyOn(writeAdmission, "runOpenClawAgentWriteAdmission")
        .mockImplementation((...args) => {
          if (recovered && args[5] === "session-manager.write") {
            recovered = false;
            view.resetLeaf();
          }
          return admit(...args);
        });
      await expect(
        repairRejectedThinkingReplayInSessionManager({
          sessionManager: view,
          sessionKey: target.sessionKey,
        }),
      ).rejects.toThrow("Session transcript navigation changed before publication");
      expect(recovery).toHaveBeenCalledOnce();
      expect(recovery.mock.calls[0]?.[1]).toBeUndefined();
      expect(writer).toHaveBeenCalled();
      expect(view.getLeafId()).toBeNull();
      expect((await SessionManager.openAsync(target, directory)).getBranch()).toEqual(
        persistedBranch,
      );
      return;
    }
    await expect(
      repairRejectedThinkingReplayInSessionManager({
        sessionManager: view,
        sessionKey: target.sessionKey,
      }),
    ).resolves.toMatchObject({ repaired: true });

    expect(roles(view)).toEqual(["user", "assistant"]);
    expect(roles(await SessionManager.openAsync(target, directory))).toEqual(expected);

    await view.appendMessageAsync(asAppendMessage(makeUserMessage("next", 2)));
    expect(roles(view)).toEqual(["user", "assistant", "user"]);
    expect(roles(await SessionManager.openAsync(target, directory))).toEqual([...expected, "user"]);
  },
);

async function expectReaderContexts(
  target: Parameters<typeof SessionManager.open>[0],
  expected: ReturnType<SessionManager["buildSessionContext"]>,
) {
  for (const reader of [
    SessionManager.openBounded(target, boundedOptions),
    SessionManager.openModelContext(target),
    await SessionManager.openModelContextAsync(target),
    SessionManager.openDetachedBounded(target, boundedOptions),
  ]) {
    expect(reader.buildSessionContext()).toEqual(expected);
  }
}

function appendReadExchange(manager: SessionManager, text: string) {
  return expectDefined(
    appendMessages(manager, [
      makeUserMessage("read file", 1),
      asAppendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
        timestamp: 2,
      }),
      toolResult("read", text, 3),
    ])[2],
    "tool result",
  );
}

function createReadRewriteSession(tail = "summarized") {
  const sessionManager = SessionManager.inMemory();
  const toolResultEntryId = appendReadExchange(sessionManager, "x".repeat(8_000));
  const tailAssistantEntryId = sessionManager.appendMessage(assistant(tail, 4));
  return { sessionManager, toolResultEntryId, tailAssistantEntryId };
}

function toolResult(
  toolName: string,
  text: string,
  timestamp: number,
): Extract<AgentMessage, { role: "toolResult" }> {
  return { ...textToolResult("call_1", toolName, text), isError: false, timestamp };
}

function findToolEntry(manager: SessionManager) {
  return expectDefined(
    manager
      .getBranch()
      .find((entry) => entry.type === "message" && entry.message.role === "toolResult"),
    "tool result",
  );
}

function findAssistant(sessionManager: SessionManager, text: string) {
  return sessionManager
    .getBranch()
    .find(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "assistant" &&
        Array.isArray(entry.message.content) &&
        entry.message.content.some((part) => part.type === "text" && part.text === text),
    );
}

describe("rewriteTranscriptEntriesInSessionManager", () => {
  it("shares sealed history during rewrite and detaches only writable SDK exposure", async () => {
    const { directory, target } = await persistedTarget("sealed-rewrite");
    const seed = await SessionManager.openAsync(target, directory);
    const first = expectDefined(
      await seed.appendMessageAsync(toolResult("read", "unchanged", 1)),
      "first seed entry",
    );
    const last = expectDefined(
      await seed.appendMessageAsync(toolResult("read", "replace", 2)),
      "last seed entry",
    );
    const manager = await SessionManager.openAsync(target);
    const original = manager[sessionManagerReadTranscriptBranch]()[0];
    if (original?.type !== "message" || original.message.role !== "toolResult") {
      throw new Error("Missing sealed history");
    }
    const message = original.message;
    const context = await manager[sessionManagerReadInitialContext]();
    const before = JSON.stringify(context);
    await rewrite(manager, last, toolResult("read", "replacement", 2));
    const retained = manager[sessionManagerReadTranscriptBranch]()[0];
    expect(retained?.type === "message" && retained.message).toBe(message);
    expect(() => {
      message.content.push({ type: "text", text: "shared mutation" });
    }).toThrow(TypeError);
    const writable = manager.getEntry(first);
    if (writable?.type !== "message" || writable.message.role !== "toolResult") {
      throw new Error("Missing writable SDK message");
    }
    writable.message.content.push({ type: "text", text: "SDK mutation" });
    expect(JSON.stringify(context)).toBe(before);
    expect((await SessionManager.openAsync(target)).buildSessionContext().messages).toMatchObject([
      { content: [{ text: "unchanged" }] },
      { content: [{ text: "replacement" }] },
    ]);
  });

  it.each([false, true])(
    "keeps the committed model prompt and submitted input positions when rewriting history (collected: %s)",
    async (collected) => {
      const { directory, target } = await persistedTarget("projected-input-rewrite");
      const manager = await SessionManager.openAsync(target, directory);
      const earlier = await manager.appendMessageAsync(assistant("original", 1));
      const stage = async (key: string) =>
        expectDefined(
          await stageSessionPendingInput(target, {
            runId: key,
            message: { ...makeUserMessage(key, 2), idempotencyKey: key },
            assertCurrent: () => {},
          }),
          "queued input",
        );
      const first = await stage("first:user");
      const sources = collected ? [first, await stage("second:user")] : [first];
      const receipt = collected
        ? expectDefined(
            bindSessionPendingInputSources(sources, {
              ...first.message,
              content: "combined input",
              idempotencyKey: "aggregate:user",
            }),
            "collected input",
          )
        : first;
      const expectSourcePositions = async (entryId: string) => {
        await waitForSessionTranscriptProjection(target);
        if (collected) {
          const runIds = sources.map(({ message }) =>
            expectDefined(message.idempotencyKey, "source key"),
          );
          await expect(
            readSessionPendingInputReceiptsInWorker(target, { runIds }),
          ).resolves.toEqual(
            runIds.map((runId) => ({ runId, state: "consumed", consumedByEventId: entryId })),
          );
        }
        for (const { message } of sources) {
          await expect(
            readSessionSubmittedInput(target, expectDefined(message.idempotencyKey, "source key"), {
              includeSource: true,
            }),
          ).resolves.toMatchObject({
            message: { content: message.content, idempotencyKey: message.idempotencyKey },
            messageSeq: 2,
          });
        }
      };
      try {
        const result = await receipt.run(() =>
          appendTranscriptMessage(target, { message: receipt.message }),
        );
        const anchor = expectDefined(result?.anchor, "promoted input");
        await expectSourcePositions(anchor.entryId);
        const text = "captured provider prompt";
        await capturePreparedTranscriptModelPromptProjection(anchor, text, () => {});
        await manager.reloadPersistedTranscriptAsync();
        const projected = {
          ...receipt.message,
          __openclaw: { modelPromptProjection: { version: 1, text } },
        };
        await receipt.run(() =>
          rewrite(manager, expectDefined(earlier, "first assistant"), assistant("repaired", 1)),
        );
        const relocated = expectDefined(manager.getLeafId(), "relocated input");
        expect(relocated).not.toBe(receipt.inputId);
        await expectSourcePositions(relocated);
        for (const invalid of [
          receipt.message,
          { ...projected, __openclaw: { modelPromptProjection: { version: 1, text: "forged" } } },
        ]) {
          await expect(receipt.run(() => rewrite(manager, relocated, invalid))).rejects.toThrow(
            "Pending input relocation",
          );
        }
        const replay = () => appendTranscriptMessage(target, { message: receipt.message });
        const expected = { appended: false, messageId: relocated, message: projected };
        await expect(receipt.run(replay)).resolves.toMatchObject(expected);
        receipt.finish("cancelled", "failed");
        await expect(withSessionPendingInputPersistence(receipt, replay)).resolves.toMatchObject(
          expected,
        );
        const reopened = await SessionManager.openAsync(target, directory);
        expect(getBranchMessages(reopened)).toEqual([assistant("repaired", 1), projected]);
      } finally {
        receipt.finish("interrupted", "failed");
        await receipt.settled?.();
      }
    },
  );

  it.each([
    { collected: false, excludeFromContext: false },
    { collected: true, excludeFromContext: true },
  ])(
    "preserves admitted input custody through repeated history rewrites ($collected, $excludeFromContext)",
    async ({ collected, excludeFromContext }) => {
      const { directory, target } = await persistedTarget("admitted-rewrite");
      const manager = SessionManager.open(target, directory);
      const toolEntryId = appendReadExchange(manager, "large original result");
      const message: Parameters<typeof stageSessionPendingInput>[1]["message"] = {
        role: "user" as const,
        content: "Continue the work",
        timestamp: 4,
        idempotencyKey: "admitted-rewrite:user",
        ...(excludeFromContext ? { excludeFromContext: true } : {}),
      };
      const stage = async (runId: string) =>
        expectDefined(
          await stageSessionPendingInput(target, {
            runId,
            message: { ...message, idempotencyKey: runId + ":user" },
            assertCurrent: () => {},
          }),
          "pending input receipt",
        );
      const source = await stage("admitted-rewrite");
      const sources = collected ? [source, await stage("admitted-rewrite-second")] : [source];
      const receipt = collected
        ? expectDefined(
            bindSessionPendingInputSources(sources, {
              ...message,
              idempotencyKey: "collected-rewrite:user",
            }),
            "collected input receipt",
          )
        : source;
      const appendAdmitted = () =>
        receipt.run(() => appendTranscriptMessage(target, { message: receipt.message }));
      try {
        await appendAdmitted();
        manager.reloadPersistedTranscript();
        const originalRows = await loadTranscriptEvents(target);
        const { idempotencyKey: _key, ...unkeyed } = receipt.message;
        for (const invalid of [
          { ...receipt.message, idempotencyKey: "not-the-admitted-key" },
          unkeyed,
          toolResult("read", "not the admitted user", 4),
        ]) {
          await expect(
            receipt.run(() => rewrite(manager, receipt.inputId, invalid)),
          ).rejects.toThrow("Pending input relocation");
          expect(await loadTranscriptEvents(target)).toEqual(originalRows);
        }
        let rewriteTarget = toolEntryId;
        let currentEntryId = receipt.inputId;
        const beforeNested = getBranchMessages(manager);
        runOpenClawAgentWriteTransaction(
          () => {
            expect(() => receipt.run(() => manager.prepareTranscriptRewrite())).toThrow(
              "Transcript rewrite must own its commit",
            );
          },
          { agentId: target.agentId, path: resolveSessionTranscriptDatabasePath(target) },
        );
        expect(getBranchMessages(manager)).toEqual(beforeNested);
        expect(await loadTranscriptEvents(target)).toEqual(originalRows);
        expect(await appendAdmitted()).toMatchObject({
          appended: false,
          messageId: receipt.inputId,
        });
        for (const replacementText of ["short result", "shorter"]) {
          const rewritten = await receipt.run(() =>
            rewrite(manager, rewriteTarget, toolResult("read", replacementText, 3)),
          );
          expect(rewritten.changed).toBe(true);
          if (replacementText === "short result") {
            const currentTool = findToolEntry(manager);
            expect(currentTool).toMatchObject({
              message: { content: [{ type: "text", text: "short result" }] },
            });
            const observedRewrite = await receipt.run(() =>
              rewrite(manager, currentTool.id, toolResult("read", "observer rewrite", 3)),
            );
            expect(observedRewrite.changed).toBe(true);
          }
          expect(
            receipt.run(() => appendTranscriptMessageSync(target, { message: receipt.message })),
          ).toMatchObject({ ok: true, value: { appended: false } });
          await waitForSessionTranscriptProjection(target);
          const reopened = SessionManager.open(target, directory);
          const activeUsers = reopened
            .getBranch()
            .filter(
              (entry) =>
                entry.type === "message" &&
                entry.message.role === "user" &&
                "idempotencyKey" in entry.message &&
                entry.message.idempotencyKey === receipt.message.idempotencyKey,
            );
          expect(activeUsers).toHaveLength(1);
          currentEntryId = expectDefined(activeUsers[0], "active admitted user").id;
          expect(currentEntryId).not.toBe(receipt.inputId);
          expect(
            readActiveTranscriptEntryAnchor({ ...target, entryId: currentEntryId }),
          ).toBeDefined();
          expect(
            await receipt.run(() => appendTranscriptMessage(target, { message: receipt.message })),
          ).toMatchObject({ appended: false, messageId: currentEntryId });
          rewriteTarget = findToolEntry(reopened).id;
        }
        expect((await loadTranscriptEvents(target)).slice(0, originalRows.length)).toEqual(
          originalRows,
        );
        expect(await listSessionPendingInputs(target)).toEqual({ items: [], total: 0 });
        receipt.finish("cancelled", "failed");
        expect(() => receipt.run(() => {})).toThrow("ownership ended");
        expect(
          await withSessionPendingInputPersistence(receipt, () =>
            appendTranscriptMessage(target, { message: receipt.message }),
          ),
        ).toMatchObject({ appended: false, messageId: currentEntryId });
      } finally {
        receipt.finish("interrupted", "failed");
      }
    },
  );

  it("persists replayed labels through the file-backed rewrite fixture", async () => {
    const { directory } = await persistedTarget("file-backed-label");
    const manager = createFileBackedSessionManagerForTest(directory);
    const file = expectDefined(manager.getSessionFile(), "session file");
    const entryId = appendReadExchange(manager, "x".repeat(8_000));
    manager.appendLabelChange(entryId, "bookmark");

    const result = await rewrite(manager, entryId, toolResult("read", "shorter", 3));
    expect(result.changed).toBe(true);
    const reopened = openFileBackedSessionManagerForTest(file, directory);
    const rewritten = findToolEntry(reopened);
    expect(rewritten.id).not.toBe(entryId);
    expect(reopened.getLabel(rewritten.id)).toBe("bookmark");
  });

  it("preserves active-branch labels after rewritten entries are re-appended", async () => {
    const { sessionManager, toolResultEntryId } = createReadRewriteSession();
    const summaryEntry = expectDefined(
      findAssistant(sessionManager, "summarized"),
      "summary entry",
    );
    sessionManager.appendLabelChange(summaryEntry.id, "bookmark");

    const result = await rewrite(
      sessionManager,
      toolResultEntryId,
      toolResult("read", "[externalized file_123]", 3),
    );

    expect(result.changed).toBe(true);
    expect(result.rewrittenEntries).toBe(1);
    expect(result.bytesFreed).toBeGreaterThan(0);

    const branchMessages = getBranchMessages(sessionManager);
    expect(branchMessages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    const rewrittenToolResult = branchMessages[2] as Extract<AgentMessage, { role: "toolResult" }>;
    expect(rewrittenToolResult.content).toEqual([
      { type: "text", text: "[externalized file_123]" },
    ]);
    const rewrittenSummaryEntry = expectDefined(
      findAssistant(sessionManager, "summarized"),
      "rewritten summary entry",
    );
    expect(sessionManager.getLabel(rewrittenSummaryEntry.id)).toBe("bookmark");
    expect(sessionManager.getBranch().map((entry) => entry.type)).toContain("label");
  });

  it.each([
    { identity: undefined, tokensAfter: undefined },
    { identity: { runId: "run-original", itemId: "compaction-original" }, tokensAfter: 45 },
  ])(
    "preserves compaction measurements and identity %j when rewriting keep markers",
    async ({ identity, tokensAfter }) => {
      const {
        sessionManager,
        toolResultEntryId,
        tailAssistantEntryId: keptAssistantEntryId,
      } = createReadRewriteSession("keep me");
      const originalCompactionId = sessionManager.appendCompaction(
        "summary",
        keptAssistantEntryId,
        123,
        undefined,
        undefined,
        identity,
        tokensAfter,
      );
      installSessionToolResultGuard(sessionManager, { runId: "run-rewrite" });

      const result = await rewrite(
        sessionManager,
        toolResultEntryId,
        toolResult("read", "[externalized file_123]", 3),
      );

      expect(result.changed).toBe(true);
      const branch = sessionManager.getBranch();

      const keptAssistant = expectDefined(
        findAssistant(sessionManager, "keep me"),
        "kept assistant entry",
      );
      const compaction = expectDefined(
        branch.find((entry) => entry.type === "compaction"),
        "compaction entry",
      );
      expect(compaction).toMatchObject({ firstKeptEntryId: keptAssistant.id, tokensBefore: 123 });
      expect(compaction.tokensAfter).toBe(tokensAfter);
      expect(compaction.firstKeptEntryId).not.toBe(keptAssistantEntryId);
      expect(compaction.id).not.toBe(originalCompactionId);
      const { __openclaw: rewrittenIdentity } = compaction;
      expect(rewrittenIdentity).toEqual(identity);
    },
  );

  it("keeps one active suffix after repeated successful rewrites (with reset)", async () => {
    const { directory: dir, target } = await persistedTarget("rewrite-reset");
    let manager = SessionManager.open(target, dir);
    manager.appendMessage(makeUserMessage("prefix", 1));
    manager.appendMessage(makeUserMessage("replacement-0", 2));
    manager.appendMessage(makeUserMessage("suffix", 3));

    manager.appendResetBoundary("new");
    manager.appendMessage(makeUserMessage("current task", 4));

    const originalRows = await loadTranscriptEvents(target);
    const expectedLength = manager.getBranch().length;
    for (let iteration = 1; iteration <= 3; iteration++) {
      const entry = manager.getBranch()[1];
      if (entry?.type !== "message" || entry.message.role !== "user") {
        throw new Error("missing rewrite target");
      }
      expect(
        (
          await rewrite(manager, entry.id, {
            ...entry.message,
            content: `replacement-${iteration}`,
          })
        ).changed,
      ).toBe(true);
      const reopened = SessionManager.open(target, dir);
      expect(reopened.getBranch()).toHaveLength(expectedLength);
      expect(reopened.getBranch()).toEqual(manager.getBranch());
      expect(
        getBranchMessages(reopened).map((message) =>
          "content" in message ? message.content : undefined,
        ),
      ).toEqual(["prefix", `replacement-${iteration}`, "suffix", "current task"]);
      expect(reopened.getBoundaryCount()).toBe(1);

      expect(reopened.buildSessionContext().messages).toMatchObject([{ content: "current task" }]);

      expect((await loadTranscriptEvents(target)).slice(0, originalRows.length)).toEqual(
        originalRows,
      );
      manager = reopened;
    }
    await waitForSessionTranscriptProjection(target);
    const bounded = SessionManager.openBounded(target, boundedOptions);
    expect(bounded.buildSessionContext()).toEqual(manager.buildSessionContext());
    const detached = SessionManager.openDetachedBounded(target, boundedOptions);
    expect(detached.buildSessionContext()).toEqual(manager.buildSessionContext());
    const rowsBeforeDetachedAppend = await loadTranscriptEvents(target);
    detached.appendMessage(makeUserMessage("detached turn", 5));
    expect(detached.buildSessionContext().messages).toEqual([
      ...manager.buildSessionContext().messages,
      makeUserMessage("detached turn", 5),
    ]);
    expect(await loadTranscriptEvents(target)).toEqual(rowsBeforeDetachedAppend);
    expect(SessionManager.openModelContext(target).buildSessionContext()).toEqual(
      manager.buildSessionContext(),
    );
    expect((await SessionManager.openModelContextAsync(target)).buildSessionContext()).toEqual(
      manager.buildSessionContext(),
    );
    const unchanged = manager.getBranch()[1];
    if (unchanged?.type !== "message") {
      throw new Error("missing unchanged rewrite target");
    }
    const rowsBeforeNoop = await loadTranscriptEvents(target);
    expect((await rewrite(manager, unchanged.id, unchanged.message)).changed).toBe(false);
    expect(await loadTranscriptEvents(target)).toEqual(rowsBeforeNoop);
    SessionManager.openBounded(target, boundedOptions).appendMessage(
      makeUserMessage("next turn", 5),
    );
    manager = SessionManager.open(target);
    expect(manager.getBranch()).toHaveLength(expectedLength + 1);
    await waitForSessionTranscriptProjection(target);
    const expected = manager.buildSessionContext();
    expect(expected.messages.map((message) => "content" in message && message.content)).toEqual([
      "current task",
      "next turn",
    ]);
    await expectReaderContexts(target, expected);
    const originalHistory = await loadTranscriptEvents(target);
    await manager.createBranchedSession(expectDefined(manager.getLeafId(), "selected leaf"));
    const branched = expectDefined(manager.getSessionTarget(), "branched target");
    expect(await loadTranscriptEvents(target)).toEqual(originalHistory);
    await waitForSessionTranscriptProjection(branched);
    expect(manager.buildSessionContext()).toEqual(expected);
    expect(SessionManager.open(branched).buildSessionContext()).toEqual(expected);
    await expectReaderContexts(branched, expected);
  });

  it.each(["keyed suffix", "keyed replacement"])(
    "preserves original SQLite rows and the rewritten %s branch (bounded)",
    async (variant) => {
      const { directory: dir, target } = await persistedTarget("runtime-sqlite-branch-rewrite");
      let sessionManager = SessionManager.open(target, dir);
      appendMessages(sessionManager, [
        makeUserMessage("run tool", 1),
        toolResult("exec", "before rewrite", 2),
        asAppendMessage({
          role: "user",
          content: "keep this later turn",
          idempotencyKey: "rewrite-later-user",
          timestamp: 3,
        }),
        assistant("summarized", 4),
      ]);

      await waitForSessionTranscriptProjection(target);
      sessionManager = SessionManager.openBounded(target, boundedOptions);

      const originalBranch = sessionManager.getBranch();
      const originalRows = await loadTranscriptEvents(target);
      const replacementIndex = variant === "keyed replacement" ? 2 : 1;
      const originalEntry = originalBranch[replacementIndex];
      if (originalEntry?.type !== "message") {
        throw new Error("expected a persisted rewrite target");
      }
      let replacement: AgentMessage = toolResult("exec", "[runtime rewrite]", 2);
      if (variant === "keyed replacement") {
        if (originalEntry.message.role !== "user") {
          throw new Error("expected a keyed user replacement");
        }
        replacement = { ...originalEntry.message, content: "rewritten later turn" };
      }

      const result = await rewrite(sessionManager, originalEntry.id, replacement);

      expect(result.changed).toBe(true);
      const storedEvents = await loadTranscriptEvents(target);
      expect(storedEvents.slice(0, originalRows.length)).toEqual(originalRows);
      const reopened = SessionManager.open(target, dir);
      const activeBranch = reopened.getBranch();
      expect(getBranchMessages(reopened)).toEqual(
        originalBranch.flatMap((entry, index) =>
          entry.type === "message"
            ? [index === replacementIndex ? replacement : entry.message]
            : [],
        ),
      );
      expect(activeBranch.slice(0, replacementIndex)).toEqual(
        originalBranch.slice(0, replacementIndex),
      );
      const originalIds = new Set(originalBranch.map((entry) => entry.id));
      for (const [index, entry] of activeBranch.entries()) {
        expect(entry.parentId).toBe(activeBranch[index - 1]?.id ?? null);
        if (index >= replacementIndex) {
          expect(originalIds.has(entry.id)).toBe(false);
        }
      }
      expect(reopened.getLeafId()).toBe(activeBranch.at(-1)?.id);

      const activeKeyedEntry = activeBranch.find(
        (entry) =>
          entry.type === "message" &&
          "idempotencyKey" in entry.message &&
          entry.message.idempotencyKey === "rewrite-later-user",
      );
      if (!activeKeyedEntry || activeKeyedEntry.type !== "message") {
        throw new Error("expected active keyed replay entry");
      }
      const retry = await appendTranscriptMessage(target, { message: activeKeyedEntry.message });
      expect(retry).toMatchObject({ appended: false, messageId: activeKeyedEntry.id });
    },
  );

  it("rejects stale loaded suffix bytes even when persisted entry ids are unchanged", async () => {
    const { directory, target } = await persistedTarget("stale-rewrite");
    const manager = SessionManager.open(target, directory);
    const first = manager.appendMessage(makeUserMessage("first", 1));
    const tail = manager.appendMessage(makeUserMessage("old tail", 2));
    const current = await loadTranscriptEvents(target);
    for (const event of current) {
      if (isRecord(event) && event.id === tail) {
        event.message = makeUserMessage("new tail", 2);
      }
    }
    replaceTranscriptEventsSync(target, current);
    await expect(
      rewrite(manager, first, { role: "user", content: "replacement", timestamp: 1 }),
    ).rejects.toThrow("Session transcript changed");
    expect(await loadTranscriptEvents(target)).toEqual(current);
  });

  it.each(["replace", "append"])(
    "rejects a view loaded before an opaque navigation %s (bounded)",
    async (mutation) => {
      const { directory, target } = await persistedTarget("navigation-snapshot");
      let manager = SessionManager.open(target, directory);
      const first = manager.appendMessage(makeUserMessage("first", 1));
      const second = manager.appendMessage(makeUserMessage("second", 2));
      const control = manager.appendLeafControl({
        targetId: first,
        appendParentId: second,
        appendMode: "side",
      });
      const tail = manager.appendMessage(makeUserMessage("tail", 3));
      await waitForSessionTranscriptProjection(target);

      manager = SessionManager.openBounded(target, { maxEvents: 1, maxBytes: 4096 });

      if (mutation === "replace") {
        const events = await loadTranscriptEvents(target);
        for (const event of events) {
          if (isRecord(event) && event.id === control.id) {
            event.targetId = second;
          }
        }
        replaceTranscriptEventsSync(target, events);
      } else {
        SessionManager.open(target, directory).appendLeafControl({
          targetId: second,
          appendParentId: tail,
          appendMode: "side",
        });
      }
      const current = await loadTranscriptEvents(target);
      await expect(
        rewrite(manager, tail, { role: "user", content: "replacement", timestamp: 3 }),
      ).rejects.toThrow("Session transcript changed");
      expect(await loadTranscriptEvents(target)).toEqual(current);
    },
  );

  it.each([3, 1])(
    "preserves the selected logical parent across a rewrite (maxEvents=%s)",
    async (maxEvents) => {
      const { directory, target } = await persistedTarget("logical-rewrite");
      let manager = SessionManager.open(target, directory);
      const first = manager.appendMessage(makeUserMessage("selected", 1));
      const abandoned = manager.appendMessage(makeUserMessage("abandoned", 2));
      manager.appendLeafControl({ targetId: first, appendParentId: abandoned, appendMode: "side" });
      const current = manager.appendMessage(makeUserMessage("current", 3));
      await waitForSessionTranscriptProjection(target);
      manager = SessionManager.openBounded(target, { maxBytes: 4096, maxEvents });
      expect(getBranchMessages(manager)).toMatchObject(
        (maxEvents === 1 ? ["current"] : ["selected", "current"]).map((content) => ({
          role: "user",
          content,
        })),
      );
      await rewrite(manager, current, { role: "user", content: "rewritten", timestamp: 3 });
      expect(getBranchMessages(SessionManager.open(target, directory))).toMatchObject([
        { role: "user", content: "selected" },
        { role: "user", content: "rewritten" },
      ]);
    },
  );

  it("keeps an unhydrated prefix when rewriting the first bounded entry", async () => {
    const { directory, target } = await persistedTarget("bounded-rewrite");
    const full = SessionManager.open(target, directory);
    for (let index = 0; index < 24; index++) {
      full.appendMessage(makeUserMessage(`Archived ${index}: ${"x".repeat(16_384)}`, index));
    }
    for (const content of ["first retained", "second retained", "last retained"]) {
      full.appendMessage(makeUserMessage(content, 30));
    }
    const expected = getBranchMessages(full);
    const bounded = SessionManager.openBounded(target, { maxEvents: 3, maxBytes: 2048 });
    expect(bounded.getEntries()).toHaveLength(3);
    const entry = bounded.getBranch()[0];
    if (entry?.type !== "message" || entry.message.role !== "user") {
      throw new Error("missing bounded rewrite target");
    }
    const replacement = { ...entry.message, content: "bounded replacement" };
    await rewrite(bounded, entry.id, replacement);
    expected[24] = replacement;
    expect(bounded.getEntries().length).toBeLessThanOrEqual(6);
    expect(getBranchMessages(SessionManager.open(target, directory))).toEqual(expected);
    bounded.appendMessage(makeUserMessage("next turn", 31));
    expect(getBranchMessages(SessionManager.open(target, directory))).toEqual([
      ...expected,
      makeUserMessage("next turn", 31),
    ]);
  });

  it("keeps the complete active branch when the worker refuses rewrite commit (with reset)", async () => {
    const { directory: dir, target } = await persistedTarget("interrupted-runtime-rewrite");
    const sessionManager = SessionManager.open(target, dir);
    const entryIds = appendMessages(sessionManager, [
      makeUserMessage("run tool", 1),
      toolResult("exec", "before rewrite", 2),
      assistant("before reset", 3),
    ]);

    sessionManager.appendResetBoundary("reset");
    sessionManager.appendMessage(assistant("replay interruption sentinel", 4));

    const originalMessages = getBranchMessages(sessionManager);
    const originalRows = await loadTranscriptEvents(target);
    await waitForSessionTranscriptProjection(target);
    const admission = probe.admission(workerAdmission, (request, grant, admit) => {
      if (request.stage === "commit") {
        throw new Error("suffix replay interrupted");
      }
      admit(request, grant);
    });
    try {
      await expect(
        rewrite(
          sessionManager,
          expectDefined(entryIds[1], "tool result entry id"),
          toolResult("exec", "rewritten before interruption", 2),
        ),
      ).rejects.toThrow("suffix replay interrupted");
    } finally {
      admission.mockRestore();
    }

    expect(getBranchMessages(sessionManager)).toEqual(originalMessages);
    expect(getBranchMessages(SessionManager.open(target, dir))).toEqual(originalMessages);
    expect(await loadTranscriptEvents(target)).toEqual(originalRows);
    await rewrite(
      sessionManager,
      expectDefined(entryIds[1], "tool result entry id"),
      toolResult("exec", "rewritten after interruption", 2),
    );
    const reopened = SessionManager.open(target, dir);
    expect(getBranchMessages(reopened)).toHaveLength(originalMessages.length);
    expect(getBranchMessages(reopened).at(-1)).toEqual(originalMessages.at(-1));
    expect(reopened.getBranch()).toEqual(sessionManager.getBranch());
  });
});
