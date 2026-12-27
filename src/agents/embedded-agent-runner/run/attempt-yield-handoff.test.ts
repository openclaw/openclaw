import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import {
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

type YieldedExitRace = { bounded: boolean; retainedBytes: number };

/** Seeds a yielded turn whose background command exit commits behind the live session view. */
async function withYieldedExitRace(
  race: YieldedExitRace,
  run: (fixture: Awaited<ReturnType<typeof seedYieldedExitRace>>) => Promise<void>,
) {
  await withOpenClawTestState({ label: "yield-exit-race" }, async (state) => {
    const fixture = await seedYieldedExitRace(
      path.join(state.agentDir(), "openclaw-agent.sqlite"),
      state.workspaceDir,
      race,
    );
    try {
      await run(fixture);
    } finally {
      fixture.session.dispose();
    }
  });
}

async function seedYieldedExitRace(storePath: string, cwd: string, race: YieldedExitRace) {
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
  const reopen = (maxBytes = 8 * 1024 * 1024) =>
    SessionManager.openAsync(target, cwd, { maxBytes, maxEvents: 20 });
  const manager = race.bounded
    ? await reopen(race.retainedBytes > 0 ? 4096 : 64_000)
    : await SessionManager.openAsync(target, cwd);
  const { session } = await createTestSession({ sessionManager: manager });
  const user: AgentMessage = { role: "user", content: "Continue the task", timestamp: 1 };
  const toolResult = makeTextToolResult("yield-call", "sessions_yield", "yielded", false, 2);
  const aborted = createAssistant(testModel, "", "aborted");
  const asked = await manager.appendMessageWithTranscriptAnchorAsync(user);
  const yielded = await manager.appendMessageWithTranscriptAnchorAsync(toolResult);
  const receipt = await admitSessionShellCall({
    target,
    fallbackFence: target,
    runId,
    callId: exitNotice.details.toolCallId,
    captureNotice: async () => undefined,
  });
  const abortedId = (await manager.appendMessageWithTranscriptAnchorAsync(aborted)).entryId;
  const retained = { text: "x".repeat(race.retainedBytes) };
  const retainedId =
    race.retainedBytes > 0
      ? await manager.appendCustomEntryAsync("retained-plugin-state", retained)
      : undefined;
  session.agent.state.messages = [user, toolResult, aborted];
  await receipt.recordDeferredOutcome(
    { kind: "exited", exitCode: 0 },
    { requireAdmittingWriter: true },
  );
  const events = () => loadTranscriptEvents(target);
  // The recorder logs and swallows failures, so prove the row that the race depends on.
  const leafId = retainedId ?? abortedId;
  expect((await events()).at(-1)).toMatchObject({ parentId: leafId, message: exitNotice });
  expect(manager.getLeafId()).toBe(leafId);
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
  return {
    abortedId,
    asked,
    cleanup,
    events,
    manager,
    reopen,
    retained,
    retainedId,
    session,
    target,
    yielded,
  };
}

it.each([
  { bounded: false, retainedBytes: 0 },
  { bounded: true, retainedBytes: 0 },
  { bounded: false, retainedBytes: 3 * 1024 * 1024 },
  { bounded: true, retainedBytes: 3 * 1024 * 1024 },
])(
  "keeps a background command exit recorded before yield cleanup (bounded=$bounded, retainedBytes=$retainedBytes)",
  async (race) => {
    await withYieldedExitRace(race, async (fixture) => {
      const {
        abortedId,
        cleanup,
        events,
        manager,
        reopen,
        retained,
        retainedId,
        session,
        yielded,
      } = fixture;
      await expect(cleanup()).resolves.toEqual({});
      const stored = (await events()).filter(isRecord);
      expect(stored.map((event) => event.id)).not.toContain(abortedId);
      if (retainedId) {
        const metadata = stored.find((event) => event.id === retainedId);
        expect(metadata?.parentId).toBe(yielded.entryId);
        expect(JSON.stringify(metadata?.data) === JSON.stringify(retained)).toBe(true);
      }
      const notice = stored.find(
        (event) => isRecord(event.message) && event.message.customType === exitNotice.customType,
      );
      expect(notice).toMatchObject({
        parentId: retainedId ?? yielded.entryId,
        message: exitNotice,
      });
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

const suffixConflict = "SQLite transcript changed while preparing suffix removal";
const incremental = { bounded: true, retainedBytes: 0 };
// The old and new suffix together exceed the planning limit, so this view rewrites in full.
const fullRewrite = { bounded: false, retainedBytes: 3 * 1024 * 1024 };

it.each([
  { change: "user", race: incremental, refusal: suffixConflict },
  { change: "assistant", race: incremental, refusal: suffixConflict },
  { change: "compaction", race: incremental, refusal: suffixConflict },
  { change: "reset", race: incremental, refusal: suffixConflict },
  { change: "rewrite", race: incremental, refusal: suffixConflict },
  { change: "writer", race: incremental, refusal: "session writer claim changed" },
  { change: "user", race: fullRewrite, refusal: suffixConflict },
  { change: "metadata", race: fullRewrite, refusal: suffixConflict },
] as const)(
  "rejects yield cleanup when a $change change follows the background command exit (retainedBytes=$race.retainedBytes)",
  async ({ change, race, refusal }) => {
    await withYieldedExitRace(race, async (fixture) => {
      const { abortedId, asked, cleanup, events, reopen, session, target, yielded } = fixture;
      if (change === "writer") {
        await updateSessionEntry(target, () => ({ activeWriterRunId: "replacement" }));
      } else if (change === "rewrite") {
        const { anchor } = yielded;
        expect(
          anchor &&
            (await rewritePreparedTranscriptMessageAtAnchor(anchor, () => ({
              ...yielded.message,
              content: [{ type: "text", text: "rewritten" }],
            }))),
        ).toBeTruthy();
      } else if (change === "metadata") {
        // Keeps the generation, so only the full rewrite's comparison of every row can refuse it.
        const { anchor } = asked;
        const edited =
          anchor &&
          (await rewritePreparedTranscriptMessageAtAnchor(anchor, () => ({
            ...asked.message,
            __openclaw: { steerTargetRunId: "steered-run" },
          })));
        expect(edited?.generation).toEqual(expect.any(String));
        expect(edited?.generation).toBe(anchor?.generation);
      } else {
        const other = await reopen();
        if (change === "user") {
          await other.appendMessageAsync({ role: "user", content: "new request", timestamp: 3 });
        } else if (change === "assistant") {
          await other.appendMessageAsync(createAssistant(testModel, "another reply"));
        } else if (change === "compaction") {
          await other.appendCompactionAsync("summary", asked.entryId, 1);
        } else {
          await other.appendResetBoundaryAsync("reset");
        }
      }
      const before = await events();
      const messages = [...session.messages];
      await expect(cleanup()).rejects.toThrow(refusal);
      expect(await events()).toEqual(before);
      expect(before.filter(isRecord).map((event) => event.id)).toContain(abortedId);
      expect(session.messages).toEqual(messages);
    });
  },
);
