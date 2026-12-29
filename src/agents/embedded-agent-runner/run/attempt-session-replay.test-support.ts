import path from "node:path";
import {
  createFailureMessage,
  appendInterruptedTurnMessage,
} from "../../../../packages/agent-core/src/turn-interruption.js";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import { loadSessionEntryForAdmission } from "../../../config/sessions/session-accessor.sqlite-entry-admission.js";
import { withOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context.js";
import { persistInternalSourceReply } from "../../../gateway/internal-source-reply-persistence.js";
import { rotateAgentEventLifecycleGeneration } from "../../../infra/agent-events.js";
import type { ImageContent } from "../../../llm/types.js";
import { createNestedToolActivity } from "../../../sessions/nested-tool-activity.js";
import type { UserTurnInput } from "../../../sessions/user-turn-input.types.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createAgentRunRestartAbortError } from "../../run-termination.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import {
  createAssistant,
  createTestSession,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { createResourceLoader } from "../../sessions/agent-session-loop-resource-loader.test-support.js";
import { agentSessionSetPromptPreparation } from "../../sessions/agent-session-prompting.js";
import type { AgentSession } from "../../sessions/agent-session.js";
import type { ExtensionFactory } from "../../sessions/extensions/types.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import {
  clearEmbeddedSessionPromptStates,
  createToolResultPromptProjectionState,
  retainEmbeddedSessionPromptState,
  persistToolResultProjections,
} from "../session-prompt-state.js";
import { submitEmbeddedAttemptPrompt } from "./attempt-prompt-submit.js";
import {
  prepareEmbeddedAttemptSessionBoundary,
  prepareEmbeddedAttemptSessionManager,
} from "./attempt-session-prepare.js";
import { createEmbeddedAttemptSessionResources } from "./attempt-session-settle.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle.js";
import { resolveAttemptTranscriptPolicy } from "./attempt-transcript-policy.js";
import { buildRuntimeContextCustomMessage } from "./runtime-context-prompt.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

async function appendCompletedToolWork(
  manager: SessionManager,
  runId: string,
  beforeNested?: () => void | Promise<void>,
  suffix = "",
) {
  const original = guardSessionManager(manager, { runId });
  await original.appendMessageAsync(
    createAssistant(
      testModel,
      [{ type: "toolCall", id: "completed-read" + suffix, name: "read", arguments: {} }],
      "toolUse",
    ),
  );
  await beforeNested?.();
  await original.appendMessageAsync(
    createNestedToolActivity({
      runId,
      scopeId: "nested-scope" + suffix,
      afterEntryId: original.getAppendParentId(),
      startOrder: 0,
      parentToolCallId: "completed-read" + suffix,
      toolCallId: "nested-read" + suffix,
      toolName: "read",
      input: {},
      result: { content: [{ type: "text", text: "Nested read completed" }] },
      isError: false,
      startedAt: 2,
      timestamp: 3,
    }),
  );
  await original.appendMessageAsync({
    role: "toolResult",
    toolCallId: "completed-read" + suffix,
    toolName: "read",
    content: [{ type: "text", text: "Already read: use this completed result" }],
    isError: false,
    timestamp: 4,
  });
  await original.appendCustomEntryAsync("openclaw.cache-ttl", { timestamp: 4 });
}

async function appendOversizedCacheSnapshot(manager: SessionManager) {
  const state = createToolResultPromptProjectionState();
  state.frozen.add("prior-result");
  state.sourceHashByKey.set("prior-result", "synthetic-source");
  state.replacements.set("prior-result", {
    texts: ["x".repeat(64_000)],
  });
  await persistToolResultProjections(state, (type, data) =>
    manager.appendCustomEntryAsync(type, data),
  );
}

export async function withInterruptedTurn(
  persistedRuntimeContext: boolean,
  run: (fixture: {
    attempt: EmbeddedRunAttemptParams;
    prepare: (
      onCreated?: (manager: SessionManager) => void,
      extra?: Partial<Parameters<typeof prepareEmbeddedAttemptSessionManager>[0]>,
    ) => ReturnType<typeof prepareEmbeddedAttemptSessionManager>;
    target: NonNullable<ReturnType<SessionManager["getSessionTarget"]>>;
    revoke: () => void;
  }) => Promise<void>,
  options: {
    runId?: string;
    interruptedTurn?: boolean;
    partialText?: string;
    toolProgress?: boolean;
    settledPrefix?: boolean;
    longPrefix?: boolean;
    oversizedMetadata?: boolean;
    compactedInput?: boolean;
    selectedOwner?: boolean;
    sharedStore?: boolean;
    admittedReceipt?: boolean;
    voiceNote?: boolean;
    sourceReply?: { final?: boolean; runId?: string };
    retryInput?: Partial<UserTurnInput>;
    provenance?: UserTurnInput["provenance"];
  } = {},
) {
  await withOpenClawTestState({ label: "interrupted-keyed-replay" }, async (state) => {
    const sessionId = "interrupted-keyed-replay";
    const runId = options.runId ?? sessionId;
    const agentId = options.sharedStore ? "ops" : "main";
    const target = {
      agentId,
      sessionId,
      sessionKey: `agent:${agentId}:${sessionId}`,
      storePath: options.sharedStore
        ? state.statePath("shared.sqlite")
        : path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
    };
    if (options.sharedStore) {
      openOpenClawAgentDatabase({ agentId: "main", path: target.storePath, env: state.env });
    }
    await upsertSessionEntryCore(target, {
      sessionId: target.sessionId,
      updatedAt: 1,
      lifecycleRevision: "current-generation",
      // The admitted writer fence normalizes its pin; the request run ID remains opaque.
      activeWriterRunId: runId.trim(),
    });
    const makeRecorder = (retry = false) =>
      createUserTurnTranscriptRecorder({
        target: { ...target, sessionEntry: undefined },
        input: {
          text: "Finish this exact turn",
          timestamp: 1,
          idempotencyKey: `${runId}:user`,
          provenance: options.provenance,
          ...(options.voiceNote
            ? {
                media: [
                  {
                    url: "media://inbound/replay.ogg",
                    contentType: "audio/ogg",
                    kind: "audio" as const,
                  },
                ],
              }
            : {}),
          ...(retry ? options.retryInput : {}),
        },
      });
    if (options.settledPrefix) {
      const seed = await SessionManager.openAsync(target, state.workspaceDir);
      await seed.appendMessageAsync({
        role: "user",
        content: options.longPrefix
          ? "Earlier settled question. ".repeat(8192)
          : "Earlier settled question",
        timestamp: 1,
        idempotencyKey: `${runId}:earlier`,
      } as never);
      await seed.appendMessageAsync(
        createAssistant(testModel, [{ type: "text", text: "Earlier settled answer" }]),
      );
    }
    const previous = makeRecorder();
    await previous.stageApproved!({ runId, assertCurrent: () => {} });
    const original = guardSessionManager(
      await SessionManager.openAsync(target, state.workspaceDir),
      {
        runId,
        preparedUserTurnMessage: await previous.resolveMessage(),
        preparedUserTurnTranscriptRecorder: previous,
      },
    );
    await previous.withPendingInput!(() =>
      original.appendMessageAsync({
        role: "user",
        content: "Finish this exact turn",
        timestamp: 1,
      }),
    );
    if (persistedRuntimeContext) {
      const carrier = buildRuntimeContextCustomMessage("Original runtime context")!;
      await original.appendCustomMessageEntryAsync(
        carrier.customType,
        carrier.content,
        carrier.display,
        carrier.details,
      );
    }
    if (options.oversizedMetadata) {
      await appendCompletedToolWork(original, runId, undefined, "-before-window");
      await appendOversizedCacheSnapshot(original);
    }
    if (options.compactedInput) {
      const firstKeptEntryId = await original.appendCustomEntryAsync("openclaw.cache-ttl", {
        timestamp: 2,
      });
      await original.appendCompactionAsync(
        "Continue the unfinished request",
        firstKeptEntryId,
        9_000,
      );
    }
    if (options.sourceReply) {
      await persistInternalSourceReply({
        cfg: { session: { store: target.storePath } },
        agentId,
        sessionKey: target.sessionKey,
        expectedSessionId: target.sessionId,
        runId: options.sourceReply.runId ?? runId,
        sourceReplyFinal: options.sourceReply.final,
        payload: { text: "Still working after restart." },
        idempotencyKey: `${runId}:progress`,
      });
      await original.reloadPersistedTranscriptAsync();
    }
    if (options.toolProgress) {
      await appendCompletedToolWork(original, runId);
    }
    if (options.interruptedTurn !== false) {
      await original.appendMessageAsync({
        ...createFailureMessage(testModel, createAgentRunRestartAbortError(), true),
        ...(options.partialText
          ? {
              content: [{ type: "text" as const, text: options.partialText }],
              errorCode: "OPENCLAW_RESTART_ABORT",
            }
          : {}),
      });
      await appendInterruptedTurnMessage([], async (event) => {
        if (event.type !== "message_end") {
          return;
        }
        const interrupted = event.message;
        if (interrupted.role !== "custom") {
          throw new Error("expected interruption context");
        }
        await original.appendCustomMessageEntryAsync(
          interrupted.customType,
          interrupted.content,
          interrupted.display,
        );
      });
    }
    previous.releasePendingInput!();
    rotateAgentEventLifecycleGeneration();
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    const recorder = makeRecorder(true);
    await recorder.stageApproved!({ runId, assertCurrent: () => {} });
    if (options.admittedReceipt) {
      recorder.markRuntimePersisted(
        previous.getPersistedMessage?.(),
        previous.getAdmissionReceipt(),
        {
          appended: false,
        },
      );
      await recorder.waitForRuntimePersistence();
    }
    const attempt = {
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
      prompt: "Finish this exact turn",
      userTurnTranscriptRecorder: recorder,
    } as EmbeddedRunAttemptParams;
    const lifecycle = createEmbeddedAttemptTranscriptLifecycle(attempt);
    const selected = options.selectedOwner ? await loadSessionEntryForAdmission(target) : undefined;
    const sessionReader =
      selected && "kind" in selected.databaseClaim && selected.databaseClaim.kind === "worker"
        ? selected.databaseClaim.reader
        : undefined;
    if (selected && !sessionReader) {
      throw new Error("Replay fixture requires a selected worker reader");
    }
    let active = true;
    const runAbortController = new AbortController();
    const assertCurrent = () => {
      runAbortController.signal.throwIfAborted();
      if (!active) {
        throw new Error("original writer closed");
      }
    };
    const withOwnedTranscriptWrite = <T>(operation: () => Promise<T> | T) =>
      withOwnedSessionTranscriptWrites(
        {
          sessionTarget: {
            ...target,
            expectedLifecycleRevision: "current-generation",
            expectedWriterRunId: runId,
          },
          sessionReader,
          assertCommitAllowed: () => {
            assertCurrent();
          },
          withTranscriptWrite: (write) => lifecycle.withTranscriptWrite(write),
        },
        async () => await lifecycle.withTranscriptWrite(operation),
      );
    try {
      await run({
        attempt,
        target,
        revoke: () => {
          active = false;
        },
        prepare: (onCreated, extra) =>
          prepareEmbeddedAttemptSessionManager({
            transcriptPolicy: resolveAttemptTranscriptPolicy({
              runtimePlan: attempt.runtimePlan,
              runtimePlanModelContext: {
                workspaceDir: state.workspaceDir,
                modelApi: attempt.model.api,
                model: attempt.model,
              },
              provider: attempt.provider,
              modelId: attempt.modelId,
              config: attempt.config,
            }),
            ...extra,
            attempt,
            assertCurrent: extra?.assertCurrent ?? assertCurrent,
            agentDir: state.agentDir("main"),
            effectiveCwd: state.workspaceDir,
            effectiveWorkspace: state.workspaceDir,
            onSessionManagerCreated: onCreated ?? (() => {}),
            resolveActiveContextEnginePluginId: () => undefined,
            runAbortSignal: extra?.runAbortSignal ?? runAbortController.signal,
            sessionAgentId: target.agentId,
            sessionTarget: target,
            withOwnedTranscriptWrite,
          }),
      });
    } finally {
      recorder.finishPendingInput!("interrupted", "failed");
      await lifecycle.dispose();
      await selected?.databaseClaim.release();
      clearEmbeddedSessionPromptStates([target.sessionId]);
    }
  });
}

export async function withReplaySession(
  fixture: Parameters<Parameters<typeof withInterruptedTurn>[1]>[0],
  run: (
    session: AgentSession,
    submit: () => Promise<void>,
    manager: SessionManager,
    currentInput: ReturnType<
      typeof createEmbeddedAttemptSessionResources
    >["getCurrentUserMessages"],
  ) => Promise<void>,
  options: {
    beforeStart?: () => Promise<unknown>;
    afterReplayPreparation?: () => Promise<unknown>;
    recovery?: "retry" | "compaction";
    compactionReserveTokens?: number;
    images?: ImageContent[];
    withoutPendingInput?: boolean;
    customTools?: NonNullable<Parameters<typeof createTestSession>[0]>["customTools"];
  } = {},
) {
  const { attempt, target, prepare } = fixture;
  const prepared = await prepare();
  const handlers: ExtensionFactory = (api) => {
    if (options.beforeStart) {
      api.on("before_agent_start", async () => {
        await options.beforeStart?.();
      });
    }
    if (options.recovery === "compaction") {
      api.on("session_before_compact", async (event) => {
        const { preparation } = event as {
          preparation: { firstKeptEntryId: string; tokensBefore: number };
        };
        return {
          compaction: {
            summary: "Continue the current request",
            firstKeptEntryId: preparation.firstKeptEntryId,
            tokensBefore: preparation.tokensBefore,
          },
        };
      });
    }
  };
  const { session } = await createTestSession({
    sessionManager: prepared.sessionManager,
    customTools: options.customTools,
    resourceLoader: await createResourceLoader(handlers),
    settingsManager: SettingsManager.inMemory({
      compaction: {
        enabled: options.recovery === "compaction",
        reserveTokens: options.compactionReserveTokens ?? 0,
        keepRecentTokens: 1,
      },
      retry: { enabled: options.recovery === "retry", baseDelayMs: 1 },
    }),
  });
  session[agentSessionSetPromptPreparation](async () => {
    const admit = await prepared.prepareInitialUserTurnReplay?.();
    await options.afterReplayPreparation?.();
    return admit;
  });
  try {
    await prepareEmbeddedAttemptSessionBoundary({
      activeSession: session,
      attempt,
      ...prepared.userMessageBoundary,
      isRawModelRun: false,
      sessionManager: prepared.sessionManager,
      setActiveSessionSystemPrompt: () => {},
    });
    using promptStateLease = retainEmbeddedSessionPromptState(target.sessionId);
    const promptState = promptStateLease.state;
    const submit = () =>
      submitEmbeddedAttemptPrompt({
        attempt,
        activeSession: session,
        contextTokenBudget: 8000,
        images: options.images ?? [],
        modelPrompt: attempt.prompt,
        onFinalPromptText: () => {},
        persistToolResultProjections: async () => {},
        runtimeOnly: false,
        systemPrompt: "",
        toolResultAggregateMaxChars: 8000,
        toolResultMaxChars: 4000,
        toolResultPromptProjectionState: promptState.toolResults,
        trajectoryRecorder: null,
        transcriptPrompt: attempt.prompt,
        runtimeContextMessage: buildRuntimeContextCustomMessage("Current runtime context"),
        promptActiveSession: (text, opts) =>
          options.withoutPendingInput
            ? session.prompt(text, { ...opts, expandPromptTemplates: false })
            : attempt.userTurnTranscriptRecorder!.withPendingInput!(() =>
                session.prompt(text, { ...opts, expandPromptTemplates: false }),
              ),
      });
    const resources = createEmbeddedAttemptSessionResources(new AbortController().signal);
    resources.resources.session = session;
    resources.resources.getUserTranscriptContexts =
      prepared.userMessageBoundary.getUserTranscriptContexts;
    await run(session, submit, prepared.sessionManager, resources.getCurrentUserMessages);
  } finally {
    session.dispose();
  }
}
