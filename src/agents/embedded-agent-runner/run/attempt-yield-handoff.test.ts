import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
  loadTranscriptEventsSync,
  updateSessionEntry,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "../../../config/sessions/session-accessor.sqlite-scope.js";
import { appendTranscriptEventsInTransaction } from "../../../config/sessions/session-accessor.sqlite-transcript-store.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../../config/sessions/session-message-rewrite.js";
import { admitSessionShellCall } from "../../../config/sessions/session-shell-call.js";
import { sessionTranscriptIndexNeedsReconcile } from "../../../config/sessions/session-transcript-index.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import type { AgentMessage } from "../../runtime/index.js";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { handleEmbeddedAttemptPromptError } from "./attempt-prompt-submit.js";
import { SESSIONS_YIELD_ABORT_REASON } from "./attempt-sessions-yield.js";

registerAgentSessionLoopTestLifecycle();

it.each([
  [null, 0, false],
  ["Continue after the child completes", 0, false],
  ["Continue after the child completes", 3 * 1024 * 1024, true],
  ["Continue after the child completes", 3 * 1024 * 1024, false],
])(
  "leaves yielded history ready (context=%s, retainedBytes=%s, bounded=%s)",
  async (yieldMessage, retainedBytes, bounded) => {
    await withOpenClawTestState({ label: "yield-projection-handoff" }, async (state) => {
      const target = {
        agentId: "main",
        sessionId: "yielded-session",
        sessionKey: "agent:main:yielded-session",
        storePath: state.statePath("sessions.json"),
      };
      await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
      const seed = SessionManager.fromEntries(
        SessionManager.open(target, state.workspaceDir).getPersistedEntries(),
        state.workspaceDir,
      );
      for (let index = 0; index < 4_001; index += 1) {
        seed.appendCustomEntry("fixture-history", { index });
      }
      const scope = resolveSqliteTranscriptScope(target);
      const history = seed.getPersistedEntries();
      const databaseOptions = toDatabaseOptions(scope);
      runOpenClawAgentWriteTransaction((database) => {
        expect(appendTranscriptEventsInTransaction(database, scope, history)).toBe(4_002);
      }, databaseOptions);
      expect(
        sessionTranscriptIndexNeedsReconcile(
          openOpenClawAgentDatabase(databaseOptions).db,
          target.sessionId,
        ),
      ).toBe(false);
      const limits = { maxBytes: 4096, maxEvents: 20 };
      const manager = bounded
        ? SessionManager.openBounded(target, { cwd: state.workspaceDir, ...limits })
        : SessionManager.open(target, state.workspaceDir);
      expect(manager.getLeafId()).toBe(seed.getLeafId());
      expect(manager.getAppendParentId()).toBe(seed.getAppendParentId());
      const { session } = await createTestSession({ sessionManager: manager });
      const user: AgentMessage = { role: "user", content: "Continue the task", timestamp: 1 };
      const toolResult = makeTextToolResult("yield-call", "sessions_yield", "yielded", false, 2);
      const aborted = createAssistant(testModel, [], "aborted");
      manager.appendMessage(user);
      manager.appendMessage(toolResult);
      manager.appendMessage(aborted);
      const metadata = { text: "x".repeat(retainedBytes) };
      const metadataId =
        retainedBytes > 0
          ? manager.appendCustomEntry("retained-plugin-state", metadata)
          : undefined;
      session.agent.state.messages = [user, toolResult, aborted];
      try {
        await handleEmbeddedAttemptPromptError({
          activeSession: session,
          attempt: { runId: "yielding-run", sessionId: target.sessionId },
          error: new Error("aborted", { cause: SESSIONS_YIELD_ABORT_REASON }),
          markYieldAborted: vi.fn(),
          withOwnedTranscriptWrite: async (operation) => await operation(),
          yieldAbortSettled: null,
          yieldDetected: true,
          yieldMessage,
        });
        const reopened = SessionManager.open(target, state.workspaceDir, {
          ...limits,
          maxBytes: retainedBytes > 0 ? 8 * 1024 * 1024 : 4096,
        });
        const messages = reopened.buildSessionContext().messages;
        expect(messages.map((message) => message.role)).toEqual(
          yieldMessage ? ["user", "toolResult", "custom"] : ["user", "toolResult"],
        );
        expect(messages[0]).toMatchObject({ content: "Continue the task" });
        if (metadataId) {
          const retained = loadTranscriptEventsSync(target).find(
            (entry) => isRecord(entry) && entry.id === metadataId,
          );
          expect(JSON.stringify(retained).includes(metadata.text)).toBe(true);
        }
      } finally {
        session.dispose();
      }
    });
  },
);

const exitNotice = {
  role: "custom",
  customType: "openclaw:shell-approval-outcome",
  details: { toolCallId: "background-call", kind: "exited", exitCode: 0 },
};

/** Seeds a yielded turn whose background command exit commits behind the live session view. */
async function withYieldedExitRace(
  bounded: boolean,
  run: (fixture: Awaited<ReturnType<typeof seedYieldedExitRace>>) => Promise<void>,
) {
  await withOpenClawTestState({ label: "yield-exit-race" }, async (state) => {
    const fixture = await seedYieldedExitRace(
      path.join(state.agentDir(), "openclaw-agent.sqlite"),
      state.workspaceDir,
      bounded,
    );
    try {
      await run(fixture);
    } finally {
      fixture.session.dispose();
    }
  });
}

async function seedYieldedExitRace(storePath: string, cwd: string, bounded: boolean) {
  const runId = "yielding-run";
  const target = {
    agentId: "main",
    sessionId: "yield-exit-race",
    sessionKey: "agent:main:yield-exit-race",
    storePath,
    expectedWriterRunId: runId,
    expectedLifecycleRevision: "revision",
  };
  await upsertSessionEntryCore(target, {
    sessionId: target.sessionId,
    updatedAt: 1,
    activeWriterRunId: runId,
    lifecycleRevision: target.expectedLifecycleRevision,
  });
  const limits = bounded ? { maxBytes: 64_000, maxEvents: 20 } : undefined;
  const reopen = () => SessionManager.openAsync(target, cwd, limits);
  const manager = await reopen();
  const { session } = await createTestSession({ sessionManager: manager });
  const user: AgentMessage = { role: "user", content: "Continue the task", timestamp: 1 };
  const toolResult = makeTextToolResult("yield-call", "sessions_yield", "yielded", false, 2);
  const aborted = createAssistant(testModel, "", "aborted");
  const userId = (await manager.appendMessageWithTranscriptAnchorAsync(user)).entryId;
  const yielded = await manager.appendMessageWithTranscriptAnchorAsync(toolResult);
  const receipt = await admitSessionShellCall({
    target,
    fallbackFence: target,
    runId,
    callId: exitNotice.details.toolCallId,
    captureNotice: async () => undefined,
  });
  const abortedId = (await manager.appendMessageWithTranscriptAnchorAsync(aborted)).entryId;
  session.agent.state.messages = [user, toolResult, aborted];
  await receipt.recordDeferredOutcome(
    { kind: "exited", exitCode: 0 },
    { requireAdmittingWriter: true },
  );
  const events = () => loadTranscriptEvents(target);
  // The recorder logs and swallows failures, so prove the row that the race depends on.
  expect((await events()).at(-1)).toMatchObject({ parentId: abortedId, message: exitNotice });
  expect(manager.getLeafId()).toBe(abortedId);
  const cleanup = () =>
    handleEmbeddedAttemptPromptError({
      activeSession: session,
      attempt: { runId, sessionId: target.sessionId },
      error: new Error("aborted", { cause: SESSIONS_YIELD_ABORT_REASON }),
      markYieldAborted: vi.fn(),
      withOwnedTranscriptWrite: async (operation) => await operation(),
      yieldAbortSettled: null,
      yieldDetected: true,
      yieldMessage: "Continue after the child completes",
    });
  return { abortedId, cleanup, events, manager, reopen, session, target, userId, yielded };
}

it.each([false, true])(
  "keeps a background command exit recorded before yield cleanup (bounded=%s)",
  async (bounded) => {
    await withYieldedExitRace(bounded, async (fixture) => {
      const { abortedId, cleanup, events, manager, reopen, session, yielded } = fixture;
      await expect(cleanup()).resolves.toEqual({});
      const stored = (await events()).filter(isRecord);
      expect(stored.map((event) => event.id)).not.toContain(abortedId);
      const notice = stored.find(
        (event) => isRecord(event.message) && event.message.customType === exitNotice.customType,
      );
      expect(notice).toMatchObject({ parentId: yielded.entryId, message: exitNotice });
      expect(stored.at(-1)).toMatchObject({
        type: "custom_message",
        customType: "openclaw.sessions_yield",
        parentId: notice?.id,
      });
      const context = (await reopen()).buildSessionContext();
      expect(context.messages.map((message) => message.role)).toEqual([
        "user",
        "toolResult",
        "custom",
        "custom",
      ]);
      expect(manager.buildSessionContext()).toEqual(context);
      expect(session.messages.some((message) => message.role === "assistant")).toBe(false);
    });
  },
);

it.each(["user", "assistant", "compaction", "reset", "rewrite", "writer"] as const)(
  "rejects yield cleanup when a %s change follows the background command exit",
  async (change) => {
    await withYieldedExitRace(true, async (fixture) => {
      const { abortedId, cleanup, events, reopen, session, target, userId, yielded } = fixture;
      if (change === "user" || change === "assistant") {
        await appendTranscriptMessage(target, {
          message:
            change === "user"
              ? { role: "user", content: "new request", timestamp: 3 }
              : createAssistant(testModel, "another reply"),
        });
      } else if (change === "compaction") {
        await (await reopen()).appendCompactionAsync("summary", userId, 1);
      } else if (change === "reset") {
        await (await reopen()).appendResetBoundaryAsync("reset");
      } else if (change === "rewrite") {
        const { anchor } = yielded;
        expect(
          anchor &&
            (await rewritePreparedTranscriptMessageAtAnchor(anchor, () => ({
              ...yielded.message,
              content: [{ type: "text", text: "rewritten" }],
            }))),
        ).toBeTruthy();
      } else {
        await updateSessionEntry(target, () => ({ activeWriterRunId: "replacement" }));
      }
      const before = await events();
      const messages = [...session.messages];
      await expect(cleanup()).rejects.toThrow();
      expect(await events()).toEqual(before);
      expect(before.filter(isRecord).map((event) => event.id)).toContain(abortedId);
      expect(session.messages).toEqual(messages);
    });
  },
);
