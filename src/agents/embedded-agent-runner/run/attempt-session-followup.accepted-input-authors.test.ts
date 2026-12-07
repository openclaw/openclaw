import path from "node:path";
import { expect, it, vi } from "vitest";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import { withOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context.js";
import type { UserTurnInput } from "../../../sessions/user-turn-input.types.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import type { AgentMessage } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "../../sessions/agent-session-loop-resource-loader.test-support.js";
import { agentSessionSetPromptPreparation } from "../../sessions/agent-session-prompting.js";
import { AuthStorage } from "../../sessions/auth-storage.js";
import { ModelRegistry } from "../../sessions/model-registry.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import {
  clearEmbeddedSessionPromptStates,
  retainEmbeddedSessionPromptState,
} from "../session-prompt-state.js";
import { projectEmbeddedAgentEndInputAuthors } from "./agent-end-input-authors.js";
import { submitEmbeddedAttemptPrompt } from "./attempt-prompt-submit.js";
import {
  prepareEmbeddedAttemptSessionBoundary,
  prepareEmbeddedAttemptSessionManager,
} from "./attempt-session-prepare.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

registerAgentSessionLoopTestLifecycle();

const PROFILE = "profile-alice";
const ANDROID = [{ id: "openclaw-android", mode: "ui", displayName: "Pixel" }] as const;

/**
 * Follow-up-policy inputs are durable before the attempt opens and adopted by key.
 * Ordinary inputs stay fresh until the actual session prompt appends them.
 */
async function runAcceptedInput(sender: UserTurnInput["sender"], prePersisted = true) {
  let result:
    | {
        authors: ReturnType<typeof projectEmbeddedAgentEndInputAuthors>;
        user: AgentMessage | undefined;
      }
    | undefined;
  await withOpenClawTestState({ label: "followup-accepted-author" }, async (state) => {
    const runId = prePersisted ? "followup-run" : "ordinary-run";
    const prompt = prePersisted ? "Queued while the device event ran" : "Fresh ordinary input";
    const onUserMessagePersisted = vi.fn<(message: AgentMessage) => void>();
    const target = {
      agentId: "main",
      sessionId: "followup-session",
      sessionKey: "agent:main:main",
      storePath: path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
    };
    await upsertSessionEntryCore(target, {
      sessionId: target.sessionId,
      updatedAt: 1,
      lifecycleRevision: "current-generation",
      activeWriterRunId: runId,
    });
    const recorder = createUserTurnTranscriptRecorder({
      target: { ...target, sessionEntry: undefined },
      input: {
        text: prompt,
        timestamp: 1,
        idempotencyKey: `${runId}:user`,
        provenance: { kind: "external_user" },
        sender,
        transport: { clients: ANDROID },
      },
    });
    if (prePersisted) {
      // reply-input-admission.ts admitUserTurn: the queued input is durable first.
      await recorder.persistApproved();
    }
    expect(recorder.hasPersisted()).toBe(prePersisted);

    const authStorage = AuthStorage.inMemory();
    const attempt: EmbeddedRunAttemptParams = {
      admittedRunContext: createTestAdmittedRunContext(runId),
      authStorage,
      authProfileStore: { version: 1, profiles: {} },
      modelRegistry: ModelRegistry.inMemory(authStorage),
      thinkLevel: "off",
      config: {},
      contextTokenBudget: 8000,
      timeoutMs: 120_000,
      model: testModel,
      modelId: testModel.id,
      provider: testModel.provider,
      runId,
      sessionId: target.sessionId,
      sessionKey: target.sessionKey,
      sessionTarget: target,
      sessionFile: target.sessionKey,
      workspaceDir: state.workspaceDir,
      prompt,
      onUserMessagePersisted,
      userTurnTranscriptRecorder: recorder,
    };
    const lifecycle = createEmbeddedAttemptTranscriptLifecycle(attempt);
    const runAbortController = new AbortController();
    const withOwnedTranscriptWrite = <T>(operation: () => Promise<T> | T) =>
      withOwnedSessionTranscriptWrites(
        {
          sessionTarget: {
            ...target,
            expectedLifecycleRevision: "current-generation",
            expectedWriterRunId: runId,
          },
          assertCommitAllowed: () => runAbortController.signal.throwIfAborted(),
          withTranscriptWrite: (write) => lifecycle.withTranscriptWrite(write),
        },
        async () => await lifecycle.withTranscriptWrite(operation),
      );
    try {
      const prepared = await prepareEmbeddedAttemptSessionManager({
        attempt,
        assertCurrent: () => runAbortController.signal.throwIfAborted(),
        agentDir: state.agentDir("main"),
        effectiveCwd: state.workspaceDir,
        effectiveWorkspace: state.workspaceDir,
        onSessionManagerCreated: () => {},
        resolveActiveContextEnginePluginId: () => undefined,
        runAbortSignal: runAbortController.signal,
        sessionAgentId: target.agentId,
        sessionTarget: target,
        withOwnedTranscriptWrite,
      });
      if (!prePersisted) {
        expect(prepared.prepareInitialUserTurnReplay).toBeUndefined();
        expect(recorder.hasPersisted()).toBe(false);
        expect(recorder.getPersistedMessage?.()).toBeUndefined();
        expect(onUserMessagePersisted).not.toHaveBeenCalled();
      }
      const { session } = await createTestSession({
        sessionManager: prepared.sessionManager,
        resourceLoader: await createResourceLoader(() => {}),
        settingsManager: SettingsManager.inMemory({
          compaction: { enabled: false, reserveTokens: 0, keepRecentTokens: 1 },
          retry: { enabled: false, baseDelayMs: 1 },
        }),
      });
      session[agentSessionSetPromptPreparation](
        async () => await prepared.prepareInitialUserTurnReplay?.(),
      );
      try {
        const boundary = await prepareEmbeddedAttemptSessionBoundary({
          activeSession: session,
          attempt,
          ...prepared.userMessageBoundary,
          isRawModelRun: false,
          sessionManager: prepared.sessionManager,
          setActiveSessionSystemPrompt: () => {},
        });
        using promptStateLease = retainEmbeddedSessionPromptState(target.sessionId);
        streamMocks.streamSimple.mockImplementation((model) =>
          createAssistantResultStream(createAssistant(model, [{ type: "text", text: "done" }])),
        );
        await submitEmbeddedAttemptPrompt({
          attempt,
          activeSession: session,
          contextTokenBudget: 8000,
          images: [],
          modelPrompt: attempt.prompt,
          onFinalPromptText: () => {},
          persistToolResultProjections: async () => {},
          runtimeOnly: false,
          systemPrompt: "",
          toolResultAggregateMaxChars: 8000,
          toolResultMaxChars: 4000,
          toolResultPromptProjectionState: promptStateLease.state.toolResults,
          trajectoryRecorder: null,
          transcriptLeafId: prepared.sessionManager.getLeafId(),
          transcriptPrompt: attempt.prompt,
          promptActiveSession: (text, opts) =>
            session.prompt(text, { ...opts, expandPromptTemplates: false }),
        });
        // attempt-finalize.ts: the same agent_end projection over the settled snapshot.
        const messagesSnapshot = session.messages.slice();
        const users = messagesSnapshot.filter((message) => message.role === "user");
        expect(users).toHaveLength(1);
        if (!prePersisted) {
          // A fresh prompt must append through the manager's persisted callback,
          // not succeed through the pre-persisted replay/suppression path.
          expect(recorder.hasPersisted()).toBe(true);
          expect(recorder.getAdmissionReceipt()?.entryId).toEqual(expect.any(String));
          const persisted = recorder.getPersistedMessage?.();
          expect(persisted).toMatchObject({
            role: "user",
            idempotencyKey: `${runId}:user`,
            content: prompt,
          });
          expect(onUserMessagePersisted).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              role: "user",
              idempotencyKey: `${runId}:user`,
              content: prompt,
            }),
          );
          expect(streamMocks.streamSimple).toHaveBeenCalledTimes(1);
          expect(messagesSnapshot.at(-1)).toMatchObject({
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "done" }],
          });
        }
        result = {
          user: users[0],
          authors: projectEmbeddedAgentEndInputAuthors(
            messagesSnapshot,
            boundary.getUserTranscriptContexts,
          ),
        };
      } finally {
        session.dispose();
      }
    } finally {
      await lifecycle.dispose();
      clearEmbeddedSessionPromptStates([target.sessionId]);
    }
  });
  return result!;
}

it("projects accepted-profile-v1 for a follow-up-queued native app input", async () => {
  const { authors, user } = await runAcceptedInput({
    id: PROFILE,
    name: "Alice",
    identity: { type: "profile", id: PROFILE },
  });
  expect(authors.inputs).toHaveLength(1);
  // Exact reference: the consumer resolves it with event.messages.indexOf().
  expect(authors.inputs[0]?.message).toBe(user);
  expect(authors.inputs[0]?.author).toEqual({ type: "profile", id: PROFILE });
});

it("projects a null author for a forged follow-up native app input", async () => {
  // The client constant claims a profile identity it does not own.
  const forged = await runAcceptedInput({
    id: "openclaw-android",
    identity: { type: "profile", id: PROFILE },
  });
  expect(forged.authors.inputs).toHaveLength(1);
  expect(forged.authors.inputs[0]?.message).toBe(forged.user);
  expect(forged.authors.inputs[0]?.author).toBeNull();

  const anonymous = await runAcceptedInput({ id: "openclaw-android" });
  expect(anonymous.authors.inputs).toHaveLength(1);
  expect(anonymous.authors.inputs[0]?.author).toBeNull();
});

it("persists and projects a fresh ordinary native app input through the embedded prompt", async () => {
  const { authors, user } = await runAcceptedInput(
    { id: PROFILE, name: "Alice", identity: { type: "profile", id: PROFILE } },
    false,
  );
  expect(authors.inputs).toHaveLength(1);
  expect(authors.inputs[0]?.message).toBe(user);
  expect(authors.inputs[0]?.author).toEqual({ type: "profile", id: PROFILE });
});
