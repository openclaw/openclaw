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
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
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
    await manager.appendMessageAsync(makeUserMessage("Recent request", 3));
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

      if (change !== "append") {
        expect(await loadTranscriptEvents(scope)).toEqual(before);
        expect(requests).toHaveLength(1);
        return;
      }

      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toContain("NEW ARRIVAL");
      const saved = await loadTranscriptEvents(scope);
      expect(saved.at(-2)).toEqual(appended);
      expect(saved.at(-1)).toMatchObject({ type: "compaction", parentId: appendedId });
      const fresh = await SessionManager.openAsync(scope, dir);
      const messages = fresh.buildSessionContext().messages;
      expect(messages[0]).toMatchObject({ role: "compactionSummary" });
      expect(messages.at(-1)).toMatchObject({ role: "user", content: newText });
      expect(onContextReplaced).toHaveBeenCalledOnce();
      expect(onContextReplaced.mock.calls[0]?.[0]).toBeGreaterThan(1_000);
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
