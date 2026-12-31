import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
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
import { replaceTranscriptEventsSync } from "../../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import type { SessionTranscriptContextSelection } from "../../config/sessions/session-history-read.types.js";
import { capturePreparedTranscriptModelPromptProjection } from "../../config/sessions/session-message-rewrite.js";
import { readSessionPendingInputReceiptsInWorker } from "../../config/sessions/session-pending-input-receipts.js";
import { runWithSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { waitForSessionTranscriptProjection } from "../../config/sessions/session-transcript-reconcile.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { observeMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { installSessionToolResultGuard } from "../session-tool-result-guard.js";
import { sessionManagerReadInitialContext } from "../sessions/session-manager-current-turn.js";
import { withSelectedTranscriptReader } from "../sessions/session-manager-reader.test-support.js";
import { sessionManagerReadTranscriptBranch } from "../sessions/session-manager-view-types.js";
import { textToolResult } from "../test-helpers/sparse-transcript.test-support.js";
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

const boundedOptions = { maxBytes: 64_000, maxEvents: 20 };

function getBranchMessages(sessionManager: SessionManager): AgentMessage[] {
  return sessionManager
    .getBranch()
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message);
}

function assistant(text: string, timestamp: number) {
  return asAppendMessage({ role: "assistant", content: createTextContent(text), timestamp });
}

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

  it.each([1, 2, 3])("keeps the whole chat when rewriting message %i", async (index) => {
    const { directory, target } = await persistedTarget("gap-rewrite");
    const full = await SessionManager.openAsync(target, directory);
    const result = { ...assistant("result", 2), provider: "openclaw", model: "automation-result" };
    const messages: ReturnType<typeof asAppendMessage>[] = [
      makeUserMessage("x".repeat(4_096), 1),
      asAppendMessage({ ...result, excludeFromContext: true, openclawModelPlacement: "pending" }),
      makeUserMessage("replaced", 3),
      makeUserMessage("kept", 4),
    ];
    const ids: string[] = [];
    for (const message of messages) {
      ids.push((await full.appendMessageAsync(message))!);
    }
    await full.appendCompactionAsync("Earlier work.", ids[3]!, 100);
    const current = makeUserMessage("current", 5);
    const { anchor } = await full.appendMessageWithTranscriptAnchorAsync(current);
    const limits = { maxBytes: 4096, maxEvents: 9, omitReplacedMessages: true as const };
    const bounded = await SessionManager.openAsync(target, directory, limits);
    expect(bounded.getEntry(ids[2]!)).toBeUndefined();
    const pending = bounded.getEntry(ids[1]!);
    if (pending?.type !== "message") {
      throw new Error("missing loaded background result");
    }
    const whole = await SessionManager.openAsync(target, directory, {
      maxBytes: 4096,
      maxEvents: 9,
    });
    const loaded = [...bounded.getEntries()];
    const leaf = bounded.getLeafId();
    expect(loaded).not.toEqual(whole.getEntries());
    const replacements = full
      .getBranch()
      .flatMap((entry) =>
        entry.type === "message" ? { entryId: entry.id, message: entry.message } : [],
      );
    const same = { sessionManager: bounded, replacements };
    expect((await rewriteTranscriptEntriesInSessionManager(same)).changed).toBe(false);
    expect(bounded.getEntries()).toEqual(loaded);
    const changed = makeUserMessage("rewritten", index);
    const admission = probe.admission(workerAdmission, (request, grant, admit) => {
      if (request.stage === "commit") {
        throw new Error("commit refused");
      }
      admit(request, grant);
    });
    try {
      await expect(rewrite(bounded, ids[index]!, changed)).rejects.toThrow("commit refused");
    } finally {
      admission.mockRestore();
    }
    expect(bounded.getEntries()).toEqual(loaded);
    expect(bounded.getLeafId()).toBe(leaf);
    const again = bounded.getEntry(ids[1]!);
    expect(again?.type === "message" && again.message).toBe(pending.message);
    await runWithSessionTranscriptReadFence(
      { ...anchor!, logicalTurnId: "current", role: "user" },
      () => rewrite(bounded, ids[index]!, changed),
    );
    const reopened = await SessionManager.openAsync(target, directory);
    expect(getBranchMessages(reopened)).toMatchObject([...messages.with(index, changed), current]);
  });

  it("rewrites the branch selected in a view without replaced messages", async () => {
    const { directory, target } = await persistedTarget("selected-rewrite");
    const full = await SessionManager.openAsync(target, directory);
    const ids: string[] = [];
    for (const text of ["beyond", "replaced", "kept"]) {
      ids.push((await full.appendMessageAsync(makeUserMessage(text, 1)))!);
    }
    await full.appendCompactionAsync("Earlier work.", ids[2]!, 100);
    const selected = (await full.appendMessageAsync(makeUserMessage("selected", 2)))!;
    await full.appendMessageAsync(makeUserMessage("left behind", 3));
    const limits = { maxBytes: 65_536, maxEvents: 5, omitReplacedMessages: true as const };
    const bounded = await SessionManager.openAsync(target, directory, limits);
    expect(bounded.getEntry(ids[1]!)).toBeUndefined();
    const earlier = await SessionManager.openAsync(target, directory, limits);
    await earlier.branchAsync(ids[2]!);
    expect(getBranchMessages(earlier)).toMatchObject([
      { content: "replaced" },
      { content: "kept" },
    ]);
    await bounded.branchAsync(selected);
    await rewrite(bounded, selected, makeUserMessage("rewritten", 2));
    const reopened = await SessionManager.openAsync(target, directory);
    expect(
      getBranchMessages(reopened).map((message) => "content" in message && message.content),
    ).toEqual(["beyond", "replaced", "kept", "rewritten"]);
  });

  it("reads replaced messages back once for a rewrite", async () => {
    const { directory, target } = await persistedTarget("one-restore");
    const full = await SessionManager.openAsync(target, directory);
    const ids: string[] = [];
    for (const text of ["beyond", "replaced", "kept"]) {
      ids.push((await full.appendMessageAsync(makeUserMessage(text, 1)))!);
    }
    await full.appendCompactionAsync("Earlier work.", ids[2]!, 100);
    await full.appendMessageAsync(makeUserMessage("after", 2));
    const limits = { maxBytes: 65_536, maxEvents: 4, omitReplacedMessages: true as const };
    const bounded = await SessionManager.openAsync(target, directory, limits);
    expect(bounded.getEntry(ids[1]!)).toBeUndefined();
    const restores = vi.spyOn(
      SessionManager.prototype as unknown as { addReplacedMessages: () => void },
      "addReplacedMessages",
    );
    try {
      expect((await rewrite(bounded, ids[1]!, makeUserMessage("rewritten", 1))).changed).toBe(true);
      expect(restores).toHaveBeenCalledOnce();
    } finally {
      restores.mockRestore();
    }
  });

  it.each(["rewrite", "older entry", "sibling", "later branch", "append", "turn"])(
    "restores replaced messages only on the branch it loaded: %s",
    async (change) => {
      const { directory, target } = await persistedTarget("changed-elsewhere");
      const full = await SessionManager.openAsync(target, directory);
      const add = async (text: string) =>
        (await full.appendMessageAsync(makeUserMessage(text, 1)))!;
      const beyond = await add("beyond");
      const replaced = await add("replaced");
      const kept = await add("kept");
      const summary = await full.appendCompactionAsync("Earlier work.", kept, 100);
      const later = await add("later");
      const move = async (targetId: string) => {
        await full.branchAsync(targetId);
        await full.appendLeafControlAsync({ targetId, appendParentId: targetId });
      };
      await move(summary);
      const limits = { maxBytes: 65_536, maxEvents: 3, omitReplacedMessages: true as const };
      const open = () => SessionManager.openAsync(target, directory, limits);
      const current = makeUserMessage("current", 2);
      const turn =
        change === "turn" ? await full.appendMessageWithTranscriptAnchorAsync(current) : undefined;
      const inTurn = <T>(run: () => Promise<T>) =>
        turn
          ? runWithSessionTranscriptReadFence(
              { ...turn.anchor!, logicalTurnId: "current", role: "user" },
              run,
            )
          : run();
      const bounded = await inTurn(open);
      expect(bounded.getEntry(replaced)).toBeUndefined();
      const loaded = [...bounded.getEntries()];
      if (change === "rewrite") {
        const events = [full.getHeader()!, ...full.getEntries()];
        replaceTranscriptEventsSync(target, events);
      } else if (change === "append") {
        await add("appended");
      } else if (!turn) {
        await move(change === "later branch" ? later : change === "sibling" ? kept : beyond);
        if (change === "sibling") {
          await add("sibling");
        }
      }
      await waitForSessionTranscriptProjection(target);
      if (change === "append" || turn) {
        await inTurn(() => bounded.branchAsync(kept));
        expect(getBranchMessages(bounded)).toMatchObject([
          { content: "replaced" },
          { content: "kept" },
        ]);
        return;
      }
      const keptEntry = bounded.getEntry(kept);
      if (keptEntry?.type !== "message") {
        throw new Error("missing kept message");
      }
      const stored = await loadTranscriptEvents(target);
      expect((await rewrite(bounded, kept, keptEntry.message)).changed).toBe(false);
      expect(await loadTranscriptEvents(target)).toEqual(stored);
      const refused =
        "The saved chat was rewritten or moved to another branch. Refresh the chat and try again.";
      expect(() => bounded.branch(kept)).toThrow(refused);
      await expect(bounded.branchAsync(kept)).rejects.toThrow(refused);
      expect(bounded.getEntries()).toEqual(loaded);
    },
  );

  it.each(["branchAsync", "branch", "rewrite", "label"])(
    "restores replaced messages when an unreadable record ends the branch: %s",
    async (kind) => {
      const { directory, target } = await persistedTarget("unreadable-end");
      const full = await SessionManager.openAsync(target, directory);
      const ids: string[] = [];
      for (const text of ["beyond", "replaced", "kept"]) {
        ids.push((await full.appendMessageAsync(makeUserMessage(text, 1)))!);
      }
      const [, replaced, kept] = ids as [string, string, string];
      const summary = await full.appendCompactionAsync("Earlier work.", kept, 100);
      const timestamp = new Date(1).toISOString();
      const end = "unreadable";
      replaceTranscriptEventsSync(target, [
        full.getHeader()!,
        ...full.getEntries(),
        { type: "future-metadata", id: end, parentId: summary, timestamp },
        { type: "leaf", id: "end", parentId: end, targetId: end, appendParentId: end, timestamp },
      ]);
      await waitForSessionTranscriptProjection(target);
      const limits = { maxBytes: 65_536, maxEvents: 4, omitReplacedMessages: true as const };
      const bounded = await SessionManager.openAsync(target, directory, limits);
      expect(bounded.getEntry(kept)).toBeDefined();
      expect(bounded.getEntry(replaced)).toBeUndefined();
      expect(bounded.getAppendParentId()).toBe(end);
      if (kind === "rewrite") {
        await rewrite(bounded, replaced, makeUserMessage("rewritten", 1));
      } else if (kind === "label") {
        await bounded.appendLabelChangeAsync(replaced, "noted");
      } else if (kind === "branch") {
        bounded.branch(kept);
      } else {
        await bounded.branchAsync(kept);
      }
      if (kind.startsWith("branch")) {
        expect(getBranchMessages(bounded)).toMatchObject([
          { content: "replaced" },
          { content: "kept" },
        ]);
        return;
      }
      const reopened = await SessionManager.openAsync(target, directory);
      expect(getBranchMessages(reopened)).toMatchObject([
        { content: "beyond" },
        { content: kind === "rewrite" ? "rewritten" : "replaced" },
        { content: "kept" },
      ]);
      expect(reopened.getLabel(replaced)).toBe(kind === "label" ? "noted" : undefined);
    },
  );

  it.each(["outside a turn", "in a turn"])(
    "saves a label on a replaced message before a later message: %s",
    async (where) => {
      const { directory, target } = await persistedTarget("label-order");
      const full = await SessionManager.openAsync(target, directory);
      const ids: string[] = [];
      for (const text of ["beyond", "replaced", "kept"]) {
        ids.push((await full.appendMessageAsync(makeUserMessage(text, 1)))!);
      }
      const summary = await full.appendCompactionAsync("Earlier work.", ids[2]!, 100);
      await waitForSessionTranscriptProjection(target);
      const limits = { maxBytes: 65_536, maxEvents: 3, omitReplacedMessages: true as const };
      const save = async () => {
        const bounded = await SessionManager.openAsync(target, directory, limits);
        expect(bounded.getEntry(ids[1]!)).toBeUndefined();
        return await Promise.all([
          bounded.appendLabelChangeAsync(ids[1]!, "noted"),
          bounded.appendMessageAsync(makeUserMessage("later", 2)),
        ]);
      };
      const [label, later] =
        where === "in a turn"
          ? await withSelectedTranscriptReader(target, save, true)
          : await save();
      const reopened = await SessionManager.openAsync(target, directory);
      expect(reopened.getEntry(label)?.parentId).toBe(summary);
      expect(reopened.getEntry(later!)?.parentId).toBe(label);
      expect(reopened.getLabel(ids[1]!)).toBe("noted");
    },
  );

  it.each(["branchAsync", "branch", "branch summary", "rewrite kept", "rewrite replaced", "label"])(
    "finds after later messages what it held: %s",
    async (kind) => {
      const { directory, target } = await persistedTarget("later-messages");
      const full = await SessionManager.openAsync(target, directory);
      const ids: string[] = [];
      for (const text of ["beyond", "replaced", "kept"]) {
        ids.push((await full.appendMessageAsync(makeUserMessage(text, 1)))!);
      }
      await full.appendCompactionAsync("Earlier work.", ids[2]!, 100);
      await full.appendMessageAsync(makeUserMessage("after", 2));
      await full.appendMessageAsync(makeUserMessage("after 2", 2));
      const limits = { maxBytes: 65_536, maxEvents: 5 };
      const open = (omitReplacedMessages?: true) => {
        const selection: SessionTranscriptContextSelection = { ...limits, omitReplacedMessages };
        return SessionManager.openAsync(target, directory, selection);
      };
      const bounded = await open(true);
      const whole = await open();
      expect(whole.getEntry(ids[1]!)).toBeDefined();
      expect(bounded.getEntry(ids[1]!)).toBeUndefined();
      const kept = bounded.getEntry(ids[2]!);
      for (let i = 0; i < 6; i++) {
        await bounded.appendMessageAsync(makeUserMessage("later " + i, 3));
      }
      const leaf = bounded.getLeafId();
      if (kind.startsWith("rewrite")) {
        const id = kind === "rewrite kept" ? ids[2]! : ids[1]!;
        const result = await rewrite(bounded, id, makeUserMessage("rewritten", 1));
        expect(result.changed).toBe(true);
        const reopened = await SessionManager.openAsync(target, directory);
        const texts = getBranchMessages(reopened).map((m) => "content" in m && m.content);
        expect(texts.slice(0, 3)).toEqual(
          kind === "rewrite kept"
            ? ["beyond", "replaced", "rewritten"]
            : ["beyond", "rewritten", "kept"],
        );
        expect(texts).toHaveLength(11);
        return;
      }
      if (kind === "label") {
        await bounded.appendLabelChangeAsync(ids[1]!, "noted");
        const reopened = await SessionManager.openAsync(target, directory);
        expect(reopened.getLabel(ids[1]!)).toBe("noted");
        return;
      }
      if (kind === "branchAsync") {
        await bounded.branchAsync(ids[2]!);
      } else if (kind === "branch") {
        bounded.branch(ids[2]!);
      } else {
        await bounded.branchWithSummaryAsync(ids[2]!, "summary");
      }
      expect(getBranchMessages(bounded).slice(0, 2)).toMatchObject([
        { content: "replaced" },
        { content: "kept" },
      ]);
      const now = bounded.getEntry(ids[2]!);
      expect(now?.type === "message" && kept?.type === "message" && now.message).toBe(
        kept?.type === "message" && kept.message,
      );
      expect(bounded.getEntry(leaf!)).toBeDefined();
      expect(
        bounded
          .getEntries()
          .map((e) => e.id)
          .slice(0, 5),
      ).toEqual(whole.getEntries().map((e) => e.id));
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
