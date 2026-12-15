import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { persistCompactionBoundaryWithSessionEntryAsync } from "../../config/sessions/session-accessor.sqlite-compaction-runtime.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../config/sessions/session-message-rewrite.js";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { captureSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import { prepareModelPromptProjection } from "../../sessions/user-turn-transcript.message.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createRequestBoundaryCompaction } from "../embedded-agent-runner/run/request-boundary-compaction.js";
import { SYSTEM_PROMPT_UPDATE_HEADER } from "../embedded-agent-runner/session-prompt-update.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
} from "../prompt-cache-keep-warm-candidates.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../usage.js";
import { agentSessionSetContextReplacementHook } from "./agent-session-compaction.js";
import {
  createAssistant,
  createAutoCompactionSettings,
  createTestSession,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { checkpointText } from "./compaction/checkpoint.test-support.js";
import { withSessionCompactionPersistenceAsync } from "./session-compaction-persistence.js";
import { sessionScope } from "./session-manager-fixtures.test-support.js";
import { sessionManagerReadMessageAnchor } from "./session-manager-message-anchor.js";
import { SessionEntryCommittedError } from "./session-manager-persistence-error.js";
import { SessionManager } from "./session-manager.js";

registerAgentSessionLoopTestLifecycle();
const dirs = useSessionStoreTempDirs(afterAll, "openclaw-concurrent-compaction-");

it.each([
  { change: "append", incognito: false },
  { change: "rewrite", incognito: false },
  { change: "branch", incognito: false },
  { change: "reset", incognito: false },
  { change: "side", incognito: false },
  { change: "append", incognito: true },
  { change: "rewrite", incognito: true },
  { change: "side", incognito: true },
] as const)(
  "settles manual compaction across $change (incognito=$incognito)",
  async ({ change, incognito }) => {
    const dir = dirs.make();
    const scope = sessionScope(path.join(dir, "sessions.json"), "dashboard:concurrent-compaction");
    if (incognito) {
      onTestFinished(() =>
        memorySessionActorOwners.closeDatabase({
          agentId: scope.agentId,
          path: resolveIncognitoOpenClawAgentSqlitePath(scope),
        }),
      );
    }
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      updatedAt: 1,
      ...(incognito ? { incognito: true } : {}),
    });
    const manager = await SessionManager.openAsync(scope, dir);
    const firstId = expectDefined(
      await manager.appendMessageAsync(makeUserMessage("Earlier request", 1)),
      "Expected first message",
    );
    const firstAnchor = expectDefined(
      manager[sessionManagerReadMessageAnchor](firstId),
      "Expected anchor",
    );
    await manager.appendMessageAsync(createAssistant(testModel, "Earlier answer"));
    const recent = expectDefined(
      prepareModelPromptProjection(
        makeUserMessage("Recent request", 3),
        `Recent request\nDocument fact Q7\n\n${SYSTEM_PROMPT_UPDATE_HEADER}\n${"superseded rule".repeat(4000)}`,
      ),
      "Expected a document projection",
    );
    await manager.appendMessageAsync(recent);
    await manager.appendCustomEntryAsync("openclaw.system-prompt", { restart: true });
    await manager.appendMessageAsync(createAssistant(testModel, "Retained answer"));
    const writer = await SessionManager.openAsync(scope, dir);
    const entered = createDeferred();
    const held = holdAssistantResponse(checkpointText({ Goal: "Continue the work." }));
    const requests: string[] = [];
    streamMocks.streamSimple.mockImplementation((_model, context) => {
      requests.push(JSON.stringify(context.messages));
      entered.resolve();
      return held.response;
    });
    const { session } = await createTestSession({
      sessionManager: manager,
      settingsManager: createAutoCompactionSettings(),
    });
    if (change === "side") {
      await manager.appendLeafControlAsync({
        targetId: manager.getLeafId(),
        appendParentId: manager.getLeafId(),
        appendMode: "side",
      });
    }
    const onContextReplaced = vi.fn();
    session[agentSessionSetContextReplacementHook](onContextReplaced);
    const pending = withSessionCompactionPersistenceAsync(
      manager,
      (prepared) =>
        persistCompactionBoundaryWithSessionEntryAsync(scope, {
          prepared,
          transcriptByteCompactionLatch: null,
        }),
      async () => (await session.compact()).summary,
    );
    try {
      await awaitGateBeforeSettlement(entered.promise, pending, "Summary did not wait");
      if (change === "rewrite") {
        await rewritePreparedTranscriptMessageAtAnchor(firstAnchor, () =>
          makeUserMessage("Edited request", 1),
        );
      } else if (change === "branch") {
        await writer.branchAsync(firstId);
      } else if (change === "reset") {
        await writer.resetLeafAsync();
      }
      const newText = `NEW ARRIVAL ${"unseen tail ".repeat(800)}`;
      const appendedId = await writer.appendMessageAsync(makeUserMessage(newText, 5));
      const before = await loadTranscriptEvents(scope);
      const appended = before.at(-1);
      const settled =
        change === "append"
          ? pending
          : expect(pending).rejects.toBeInstanceOf(SqliteTranscriptMutationConflictError);
      held.release();
      await settled;
      const receipt = expect.objectContaining({
        type: "custom",
        customType: COMPACTION_ATTEMPT_CUSTOM_TYPE,
        data: expect.objectContaining({ provider: testModel.provider, model: testModel.id }),
      });

      if (change !== "append") {
        expect(await loadTranscriptEvents(scope)).toEqual([...before, receipt]);
        expect(requests).toHaveLength(1);
        return;
      }

      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toContain("NEW ARRIVAL");
      const saved = await loadTranscriptEvents(scope);
      expect(saved.at(-3)).toEqual(appended);
      expect(saved.at(-2)).toMatchObject({ type: "compaction", parentId: appendedId });
      expect(saved.at(-1)).toEqual(receipt);
      const fresh = await SessionManager.openAsync(scope, dir);
      const messages = fresh.buildSessionContext().messages;
      expect(messages[0]).toMatchObject({ role: "compactionSummary" });
      expect(messages.at(-1)).toMatchObject({ role: "user", content: newText });
      expect(onContextReplaced).toHaveBeenCalledOnce();
      expect(onContextReplaced.mock.calls[0]?.[0]).toBeGreaterThan(1_000);
      expect(onContextReplaced.mock.calls[0]?.[0]).toBeLessThan(10_000);
      expect(
        session.messages.map(({ role, ...message }) => ({
          role,
          content: "content" in message ? message.content : undefined,
        })),
      ).toEqual(
        messages.map(({ role, ...message }) => ({
          role,
          content: "content" in message ? message.content : undefined,
        })),
      );
    } finally {
      held.release();
      await pending.catch(() => {});
    }
  },
);

it.each([
  { failure: "before", incognito: false, rewrite: false },
  { failure: "after", incognito: false, rewrite: false },
  { failure: "before", incognito: true, rewrite: false },
  { failure: "after", incognito: true, rewrite: false },
  { failure: "invalidated", incognito: false, rewrite: false },
  { failure: "invalidated", incognito: true, rewrite: false },
  { failure: "before", incognito: false, rewrite: true },
  { failure: "before", incognito: true, rewrite: true },
] as const)(
  "revalidates held summaries after $failure-commit failure (incognito=$incognito, rewrite=$rewrite)",
  async ({ failure, incognito, rewrite }) => {
    const dir = dirs.make();
    const scope = sessionScope(path.join(dir, "sessions.json"), "idle-recovery");
    const key = promptCacheKeepWarmCandidateKey(scope.agentId, scope.sessionKey);
    onTestFinished(() => {
      promptCacheKeepWarmState.held.discard(key, held);
    });
    if (incognito) {
      onTestFinished(() =>
        memorySessionActorOwners.closeDatabase({
          agentId: scope.agentId,
          path: resolveIncognitoOpenClawAgentSqlitePath(scope),
        }),
      );
    }
    await upsertSessionEntryCore(scope, {
      sessionId: scope.sessionId,
      updatedAt: 1,
      ...(incognito ? { incognito: true } : {}),
    });
    const manager = await SessionManager.openAsync(scope, dir);
    const firstId = expectDefined(
      await manager.appendMessageAsync(makeUserMessage("Earlier request", 1)),
      "Expected earlier request",
    );
    const firstAnchor = expectDefined(
      manager[sessionManagerReadMessageAnchor](firstId),
      "Expected earlier request anchor",
    );
    await manager.appendMessageAsync(createAssistant(testModel, "Earlier detail. ".repeat(300)));
    await manager.appendMessageAsync(makeUserMessage("Recent request", 3));
    const anchorEntryId = expectDefined(
      await manager.appendMessageAsync(createAssistant(testModel, "Retained answer")),
      "Expected summarized anchor",
    );
    const held = {
      source: expectDefined(
        await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: anchorEntryId }),
        "Expected prepared summary source",
      ),
      route: { provider: testModel.provider, model: testModel.id },
      expiresAt: Date.now() - 60_000,
      endedAt: Date.now() - 360_000,
      result: {
        summary: "Prepared once; keep this exact summary.",
        firstKeptEntryId: anchorEntryId,
        tokensBefore: 2_000,
      },
    };
    promptCacheKeepWarmState.held
      .prepare(key, manager.getSessionTarget()!, held.source.storePath)
      .hold(held);
    let attempts = 0;
    const runBoundary = async (current: SessionManager) => {
      const { session } = await createTestSession({
        sessionManager: current,
        settingsManager: createAutoCompactionSettings(),
      });
      const boundary = createRequestBoundaryCompaction({
        session,
        contextTokenBudget: testModel.contextWindow!,
        reserveTokens: 0,
        isToolBoundarySafe: () => true,
        timeoutMs: 30_000,
        assertActive: () => {},
        withTranscriptWrite: async (write) => write(),
        onCompacted: () => {},
        postCompaction: {
          sessionKey: scope.sessionKey,
          agentId: scope.agentId,
          sessionFile: "recovery.sqlite",
          config: { agents: { defaults: { compaction: { idle: true } } } },
        },
      });
      return withSessionCompactionPersistenceAsync(
        current,
        async (prepared) => {
          attempts += 1;
          if (failure === "before" && attempts === 1) {
            throw new Error("checkpoint acknowledgement failed");
          }
          const receipt = await persistCompactionBoundaryWithSessionEntryAsync(scope, {
            prepared,
            transcriptByteCompactionLatch: null,
          });
          if (failure === "invalidated" && attempts === 1) {
            throw new SessionEntryCommittedError(
              receipt.result.id,
              captureSessionTranscriptTargetBinding(prepared.scope),
              receipt.after,
              new Error("checkpoint publication failed"),
            );
          }
          if (failure === "after" && attempts === 1) {
            throw new Error("checkpoint acknowledgement failed");
          }
          return receipt;
        },
        async () => {
          await boundary(
            session.agent.streamFn!,
            testModel,
            {
              systemPrompt: session.agent.state.systemPrompt,
              messages: await session.agent.convertToLlm(session.messages),
              tools: session.agent.state.tools,
            },
            {},
          );
          return "";
        },
      );
    };

    if (failure !== "before") {
      await expect(runBoundary(manager)).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
    } else {
      await runBoundary(manager);
    }
    expect(promptCacheKeepWarmState.held.get(key, manager.getSessionTarget())).toBe(
      failure !== "before" ? undefined : held,
    );
    const checkpoints = async () =>
      (await loadTranscriptEvents(scope)).filter(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          "type" in entry &&
          entry.type === "compaction",
      );
    expect(await checkpoints()).toHaveLength(failure === "before" ? 0 : 1);

    if (failure !== "before") {
      await runBoundary(manager);
      expect(await checkpoints()).toHaveLength(1);
    }
    if (rewrite) {
      await rewritePreparedTranscriptMessageAtAnchor(firstAnchor, () =>
        makeUserMessage("Changed earlier request", 1),
      );
      await expect(runBoundary(manager)).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
    }
    const reopened = await SessionManager.openAsync(scope, dir);
    if (failure === "before" && !rewrite) {
      await expect(runBoundary(reopened)).rejects.toMatchObject({
        name: "RequestBoundaryCompactedSignal",
      });
    } else {
      await runBoundary(reopened);
    }

    expect(attempts).toBe(failure === "before" && !rewrite ? 2 : 1);
    expect(promptCacheKeepWarmState.held.get(key, manager.getSessionTarget())).toBeUndefined();
    expect(await checkpoints()).toEqual(
      rewrite ? [] : [expect.objectContaining({ summary: held.result.summary })],
    );
    expect(streamMocks.streamSimple).not.toHaveBeenCalled();
  },
);
