import path from "node:path";
import { expect, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../../../config/sessions/session-accessor.sqlite-scope.js";
import { markSessionTranscriptIndexDirtyInTransaction } from "../../../config/sessions/session-transcript-index.js";
import {
  startSessionTranscriptIndexReconcile,
  waitForSessionTranscriptProjection,
} from "../../../config/sessions/session-transcript-reconcile.js";
import { createDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import { createDiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import type { SessionControllerWatchdogAttempt } from "../../../sessions/session-controller.watchdog.js";
import { createStageTimingTracker } from "../../../shared/stage-timing.js";
import { runOpenClawAgentWriteTransaction } from "../../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { runOpenClawAgentWorkerWrite } from "../../../state/openclaw-agent-write-admission.js";
import type { StreamFn } from "../../runtime/index.js";
import {
  createAssistant,
  createTestSession,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { convertToLlm } from "../../sessions/messages.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import type { EmbeddedAttemptExecutionPhaseInput } from "./attempt-execution-types.js";
import { installEmbeddedAttemptStreamGuards } from "./attempt-stream.js";
import { resolveEmbeddedSessionContextLimits } from "./session-context-limits.js";

export async function createStreamCustodyFixture(
  makeRoot: () => string,
  provider: StreamFn,
  options: {
    withSessionWriteSettlement?: NonNullable<
      Parameters<typeof createTestSession>[0]
    >["withSessionWriteSettlement"];
    toolNames?: string[];
    thinkingRecovery?: boolean | "rebuilding";
    onIdleTimeout?: (error: Error) => void;
    deferStreamGuards?: boolean;
    model?: typeof testModel;
  } = {},
) {
  const model = options.thinkingRecovery
    ? {
        ...testModel,
        api: "anthropic-messages",
        provider: "anthropic",
        id: "synthetic-anthropic",
      }
    : (options.model ?? testModel);
  const root = makeRoot();
  const target = {
    agentId: "main",
    sessionId: "stream-custody",
    sessionKey: "agent:main:stream-custody",
    storePath: path.join(root, "agents", "main", "sessions", "sessions.json"),
  };
  await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: Date.now() });
  const seed = SessionManager.open(target, root);
  seed.appendMessage({ role: "user", content: "Synthetic history", timestamp: 1 });
  const owner = createAssistant(model, [{ type: "text", text: "Synthetic history owner" }]);
  if (options.thinkingRecovery) {
    owner.content.unshift({
      type: "thinking",
      thinking: "Synthetic historical reasoning",
      thinkingSignature: "c3ludGhldGljLXNpZ25hdHVyZQ==",
    });
  }
  seed.appendMessage(owner);
  const database = toDatabaseOptions(resolveSqliteReadScope(target));
  const openRebuildingView = async () => {
    await seed.appendMessageAsync({
      role: "custom",
      customType: "openclaw.nested-tool.v1",
      content: "",
      display: true,
      details: {},
      timestamp: 2,
      excludeFromContext: true,
    });
    await waitForSessionTranscriptProjection(target);
    const view = await SessionManager.openAsync(
      target,
      root,
      resolveEmbeddedSessionContextLimits({}),
    );
    runOpenClawAgentWriteTransaction(
      (db) => markSessionTranscriptIndexDirtyInTransaction(db.db, target.sessionId),
      database,
    );
    return view;
  };
  const manager = options.thinkingRecovery === "rebuilding" ? await openRebuildingView() : seed;
  const assistants = () =>
    manager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
      );
  const thinkingPresent = () =>
    assistants().some((message) => message.content.some((block) => block.type === "thinking"));
  const controller = new AbortController();
  const sdkSession = options.withSessionWriteSettlement
    ? await createTestSession({
        sessionManager: manager,
        model,
        withSessionWriteSettlement: options.withSessionWriteSettlement,
      })
    : undefined;
  const activeSession = sdkSession?.session ?? {
    agent: { streamFn: provider },
    sessionId: target.sessionId,
    messages: manager.buildSessionContext().messages,
  };
  activeSession.agent.streamFn = provider;
  const repaired = vi.fn();
  const input = {
    attempt: {
      config: {},
      model,
      modelId: model.id,
      provider: model.provider,
      runId: "stream-custody-run",
      sessionId: target.sessionId,
      sessionKey: target.sessionKey,
      timeoutMs: 120_000,
    },
    runAbortController: controller,
    prepared: {
      providerRetry: SettingsManager.inMemory().getProviderRetrySettings(),
      sessionRuntime: {
        agentSession: { activeSession },
        sessionManager: manager,
        contextGuards: {
          observeRequestPressure: async () => ({
            estimatedPromptTokens: 0,
            source: "transcript_estimate",
          }),
          recordCacheTouch: () => {},
        },
        isOpenAIResponsesApi: !options.thinkingRecovery,
        state: { systemPromptText: "Synthetic system prompt" },
        transcriptPolicy: options.thinkingRecovery ? { preserveSignatures: true } : {},
        transport: { effectiveAgentTransport: "sse" },
      },
      toolCatalog: {
        toolSearchRunPlan: {
          liveAllowedToolNames: new Set(options.toolNames),
          replayAllowedToolNames: new Set(options.toolNames),
        },
      },
    },
    setup: {
      sessionAgentId: "main",
      prepStages: createStageTimingTracker(() => 0),
      emitPrepStageSummary: vi.fn(),
    },
    diagnostics: { runTrace: createDiagnosticTraceContext() },
    lifecycle: { readYieldState: () => ({ yieldDetected: false }) },
  } as unknown as EmbeddedAttemptExecutionPhaseInput;
  let diagnosticOwner: ReturnType<typeof createDiagnosticEmbeddedRunOwner>;
  let streamGuards: ReturnType<typeof installEmbeddedAttemptStreamGuards>;
  const prepareStreamGuards = (watchdogAttempt?: SessionControllerWatchdogAttempt) => {
    if (streamGuards) {
      throw new Error("Stream guards already installed");
    }
    diagnosticOwner = createDiagnosticEmbeddedRunOwner({ ...input.attempt, watchdogAttempt });
    streamGuards = installEmbeddedAttemptStreamGuards(input, {
      onRejectedProviderReplayRepaired: repaired,
      onIdleTimeout: options.onIdleTimeout ?? (() => {}),
      diagnosticOwner,
    });
  };
  if (!options.deferStreamGuards) {
    prepareStreamGuards();
  }
  if (options.thinkingRecovery) {
    expect(thinkingPresent(), "fixture preparation must retain replay").toBe(true);
  }
  const streamOptions = { signal: controller.signal };
  return {
    input,
    get diagnosticOwner() {
      return diagnosticOwner;
    },
    get streamGuards() {
      return streamGuards;
    },
    prepareStreamGuards,
    controller,
    manager,
    session: sdkSession?.session,
    attempt: input.attempt,
    repaired,
    open: () =>
      activeSession.agent.streamFn(
        model,
        { messages: convertToLlm(activeSession.messages) },
        streamOptions,
      ),
    thinkingPresent,
    async holdWriter() {
      const entered = createDeferred();
      const release = createDeferred();
      const managerTarget = manager.getSessionTarget();
      if (!managerTarget) {
        throw new Error("Fixture manager lost its durable target");
      }
      expect(resolveOpenClawAgentSqlitePath(database)).toBe(
        resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolveSqliteReadScope(managerTarget))),
      );
      const work = runOpenClawAgentWorkerWrite(database, async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      const startReconcile = () =>
        startSessionTranscriptIndexReconcile({ ...database, preferredSessionId: target.sessionId });
      return { release: release.resolve, work, startReconcile };
    },
  };
}
