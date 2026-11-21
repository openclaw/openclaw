import { randomUUID } from "node:crypto";
import type { SessionCompanionExchange } from "../../packages/gateway-protocol/src/schema/sessions.js";
import { SESSION_COMPANION_MAX_MS } from "../../packages/gateway-protocol/src/session-companion-contract.js";
import {
  bindOperatorModelExecution,
  prepareSystemAgentRunAdmission,
  type AdmittedRunOperatorAuthority,
  type PreparedAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { buildBtwCliPrompt } from "../agents/btw-prompts.js";
import type { PreparedCliRunContext } from "../agents/cli-runner/types.js";
import { isFailoverError, isTimeoutError } from "../agents/failover/error.js";
import { withSessionManagerWrite } from "../agents/sessions/session-manager-write-admission.js";
import { resolveSessionStorePathCore } from "../config/sessions.js";
import type { SessionEntryCreateWithTranscriptOptions } from "../config/sessions/session-accessor.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { withSessionTranscriptHydrationCaller } from "../config/sessions/session-transcript-hydration-caller.js";
import { withSessionTranscriptWriteAssertion } from "../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ImageContent } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveChatAttachmentMaxBytes } from "./chat-attachment-policy.js";
import { parseMessageWithAttachments, type ChatAttachment } from "./chat-attachments.js";
import type { SessionCompanionContextReader } from "./session-companion-context.js";
import { SessionCompanionAskError } from "./session-companion-errors.js";
import {
  buildSessionCompanionSystemPrompt,
  resolveSessionCompanionModel,
  resolveSessionCompanionRoute,
  type SessionCompanionAskSelection,
  type SessionCompanionRunControls,
  resolveSessionCompanionCliRuntime,
  assertSessionCompanionImageInput,
  SESSION_COMPANION_TOOLS,
} from "./session-companion-policy.js";
import {
  buildReferenceContext,
  composePromptMessages,
  formatObserverDigest,
  sanitizeAnswer,
  selectDeltaNotes,
  toRunnerHistoryMessage,
  type SessionCompanionPromptMessage,
} from "./session-companion-prompt.js";
import {
  sessionCompanionThreadKey,
  trimSessionCompanionExchanges,
  type SessionCompanionThread,
} from "./session-companion-state.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";
import type { SessionObserverCompanionSnapshot } from "./session-observer-contract.js";

const companionLog = createSubsystemLogger("gateway/session-companion");

const ASK_PREPARATION_TIMEOUT_MS = 60_000;
const MAX_CONCURRENT_ASKS = 6;
const ASK_RATE_WINDOW_MS = 60_000;
const MAX_ASKS_PER_RATE_WINDOW = 12;
const MAX_ASKS_PER_CONNECTION_RATE_WINDOW = 4;

type SessionCompanionRunParams = {
  cfg: OpenClawConfig;
  agentId: string;
  modelRef: string;
  controls?: SessionCompanionRunControls;
  sessionKey: string;
  workspaceDir: string;
  systemPrompt: string;
  messages: SessionCompanionPromptMessage[];
  images?: ImageContent[];
  operatorAuthority?: AdmittedRunOperatorAuthority;
  assertSourceCurrent?: () => void;
  followRegistration?: SessionEntryCreateWithTranscriptOptions["followRegistration"];
  assertInputCurrent?: () => void;
  signal: AbortSignal;
  onExecutionStarted: () => void;
};

export type SessionCompanionAskDeps = {
  getConfig: () => OpenClawConfig;
  sessionObserver: {
    getCompanionSnapshotAsync: (
      sessionKey: string,
      agentId?: string,
    ) => Promise<SessionObserverCompanionSnapshot>;
  };
  contextReader: SessionCompanionContextReader;
};

type SessionCompanionAskRuntimeParams = SessionCompanionAskDeps & {
  threads: Map<string, SessionCompanionThread>;
  now: () => number;
  isDisposed: () => boolean;
};

type SessionCompanionCancellationKind =
  | "backing-session-revoked"
  | "disposed"
  | "explicit-reset"
  | "request-aborted"
  | "timeout";

type SessionCompanionActiveAsk = {
  cancellation?: SessionCompanionCancellationKind;
  controller: AbortController;
};

async function defaultRun(params: SessionCompanionRunParams): Promise<string> {
  params.assertSourceCurrent?.();
  params.assertInputCurrent?.();
  const selectedModel = resolveSessionCompanionModel(params);
  const current = params.messages.at(-1);
  if (!current || current.role !== "user") {
    throw new Error("Session companion has no current question.");
  }
  const cliRuntime = await resolveSessionCompanionCliRuntime({
    cfg: params.cfg,
    agentId: params.agentId,
    selection: selectedModel,
  });
  if (cliRuntime && params.images?.length) {
    throw new SessionCompanionAskError(
      "image-input-unsupported",
      "Side chat on a CLI runtime cannot read images. Choose an image-capable utility model and retry.",
    );
  }
  const runId = `session-companion-${randomUUID()}`;
  const storePath = resolveSessionStorePathCore(params.cfg.session?.store, {
    agentId: params.agentId,
  });
  const { prepareInternalSessionEffectsSession, removeInternalSessionEffectsSession } =
    await import("../agents/internal-session-effects.js");
  const target = await prepareInternalSessionEffectsSession({
    agentId: params.agentId,
    cwd: params.workspaceDir,
    runId,
    storePath,
    followRegistration: params.followRegistration,
  });
  const expectedSeedOwner = {
    lifecycleRevision: target.sessionEntry.lifecycleRevision,
    activeWriterRunId: target.sessionEntry.activeWriterRunId,
  };
  let executionStarted = false;
  let preparedRunAdmission: PreparedAgentRunAdmission | undefined;
  let modelExecution: ReturnType<typeof bindOperatorModelExecution>;
  try {
    modelExecution = bindOperatorModelExecution(params.operatorAuthority, {
      provider: selectedModel.provider,
      model: selectedModel.modelId,
    });
    const abortSignal = modelExecution
      ? AbortSignal.any([params.signal, modelExecution.signal])
      : params.signal;
    preparedRunAdmission = prepareSystemAgentRunAdmission(
      params.cfg,
      runId,
      params.agentId,
      "session-companion.ask",
      params.assertSourceCurrent,
      params.operatorAuthority,
    );
    if (cliRuntime) {
      executionStarted = true;
      // Subscription-backed CLI runtimes have no direct provider credential. Their
      // tool-free side question uses bounded context because the CLI bridge cannot
      // scope read-only session tools to the observed session.
      const [{ prepareCliRunContext }, { executePreparedCliRun }] = await Promise.all([
        import("../agents/cli-runner/prepare.runtime.js"),
        import("../agents/cli-runner/execute.runtime.js"),
      ]);
      let prepared: PreparedCliRunContext | undefined;
      let answer: string;
      try {
        params.assertSourceCurrent?.();
        prepared = await prepareCliRunContext({
          preparedRunAdmission,
          sessionId: target.sessionId,
          sessionKey: target.sessionKey,
          sessionEntry: target.sessionEntry,
          sessionFile: target.sessionFile,
          agentId: params.agentId,
          trigger: "manual",
          workspaceDir: params.workspaceDir,
          config: params.cfg,
          prompt: buildBtwCliPrompt({
            messages: params.messages.slice(0, -1).map((message) =>
              toRunnerHistoryMessage(message, {
                provider: cliRuntime,
                modelId: selectedModel.modelId,
              }),
            ),
            question: current.content,
            imageCount: 0,
          }),
          extraSystemPrompt: params.systemPrompt,
          executionMode: "side-question",
          provider: cliRuntime,
          model: selectedModel.modelId,
          ...(params.controls?.thinkLevel ? { thinkLevel: params.controls.thinkLevel } : {}),
          requesterModel: { provider: selectedModel.provider, model: selectedModel.modelId },
          disableTools: true,
          timeoutMs: SESSION_COMPANION_MAX_MS,
          runTimeoutOverrideMs: SESSION_COMPANION_MAX_MS,
          runId,
          authProfileId: selectedModel.profileId,
          abortSignal,
        });
        abortSignal.throwIfAborted();
        params.assertSourceCurrent?.();
        params.onExecutionStarted();
        answer = (await executePreparedCliRun(prepared)).text;
      } finally {
        try {
          await prepared?.preparedBackend.cleanup?.();
        } catch (error) {
          companionLog.warn("Side chat backend cleanup failed", { error });
        }
      }
      modelExecution?.assertCurrent();
      return answer;
    }
    const [{ SessionManager }, { runEmbeddedAgent }] = await Promise.all([
      import("../agents/sessions/index.js"),
      import("../agents/embedded-agent.js"),
    ]);
    const sessionManager = await withSessionTranscriptHydrationCaller("companion", () =>
      SessionManager.openAsync(target, undefined, undefined, params.signal),
    );
    params.signal.throwIfAborted();
    params.assertSourceCurrent?.();
    const assertSeedCurrent = () => {
      abortSignal.throwIfAborted();
      params.assertSourceCurrent?.();
    };
    await withSessionTranscriptWriteAssertion(
      { ...target, expectedOwner: expectedSeedOwner },
      assertSeedCurrent,
      () =>
        withSessionManagerWrite(sessionManager, async () => {
          assertSeedCurrent();
          for (const message of params.messages.slice(0, -1)) {
            assertSeedCurrent();
            await sessionManager.appendMessageAsync(toRunnerHistoryMessage(message, selectedModel));
          }
        }),
    );
    abortSignal.throwIfAborted();
    params.assertInputCurrent?.();
    executionStarted = true;
    const result = await runEmbeddedAgent({
      preparedRunAdmission,
      sessionId: target.sessionId,
      sessionKey: target.sessionKey,
      sessionTarget: target,
      sandboxSessionKey: params.sessionKey,
      agentId: params.agentId,
      trigger: "manual",
      workspaceDir: params.workspaceDir,
      cwd: params.workspaceDir,
      config: params.cfg,
      // Invocation restrictions survive configured-runtime admission and reload.
      // The internal execution session must not become the session-read target.
      disableToolSearch: true,
      requireWorkspaceOnly: true,
      sessionReadScopeKey: params.sessionKey,
      codeModeOverride: false,
      prompt: current.content,
      images: params.images,
      assertModelInput: params.images?.length ? assertSessionCompanionImageInput : undefined,
      provider: selectedModel.runtimeProvider ?? selectedModel.provider,
      model: selectedModel.modelId,
      ...params.controls,
      modelFallbacksOverride: [],
      requestedRouteResolution: "resolved",
      agentHarnessRuntimeOverride: "openclaw",
      authProfileId: selectedModel.profileId,
      authProfileIdSource: selectedModel.profileId ? "user" : undefined,
      onExecutionStarted: params.onExecutionStarted,
      timeoutMs: SESSION_COMPANION_MAX_MS,
      runTimeoutOverrideMs: SESSION_COMPANION_MAX_MS,
      runId,
      abortSignal,
      extraSystemPrompt: params.systemPrompt,
      promptMode: "minimal",
      bootstrapContextMode: "lightweight",
      toolsAllow: [...SESSION_COMPANION_TOOLS],
      disableMessageTool: true,
      disableTrajectory: true,
      suppressLiveStreamOutput: true,
      cleanupBundleMcpOnRunEnd: true,
      oneShotCliRun: true,
      inputProvenance: { kind: "internal_system", sourceTool: "session-companion" },
    });
    modelExecution?.assertCurrent();
    if (
      result.meta.timeoutPhase ||
      result.meta.modelFallbackStopReason === "idle_timeout_circuit_breaker" ||
      result.meta.modelFallbackStopReason === "agent_run_terminal_timeout"
    ) {
      throw new SessionCompanionAskError("timeout", "Side chat timed out. Try again.");
    }
    return (
      result.meta.finalAssistantVisibleText ??
      result.payloads
        ?.filter((payload) => payload.isReasoning !== true && typeof payload.text === "string")
        .map((payload) => payload.text)
        .join("") ??
      ""
    );
  } finally {
    try {
      preparedRunAdmission?.close();
      await removeInternalSessionEffectsSession(
        target,
        executionStarted ? undefined : expectedSeedOwner,
      ).catch((error: unknown) => {
        // Cleanup must not replace a completed answer or replay it through fallback.
        companionLog.warn("Side chat internal session cleanup failed", { error });
      });
    } finally {
      modelExecution?.release();
    }
  }
}

export function createSessionCompanionAskRuntime(params: SessionCompanionAskRuntimeParams) {
  const contextReader = params.contextReader;
  const activeAsks = new Map<string, SessionCompanionActiveAsk>();
  const admissions: Array<{ connId: string; admittedAt: number }> = [];

  const currentSessionId = (sessionKey: string, agentId: string) =>
    contextReader.currentSessionId({ agentId, sessionKey });

  const prepareThread = async (
    threadKey: string,
    { sessionKey, agentId }: { sessionKey: string; agentId: string },
    signal: AbortSignal,
    assertSourceCurrent?: () => void,
  ): Promise<SessionCompanionThread> => {
    const existing = params.threads.get(threadKey);
    const observerSnapshot = await params.sessionObserver.getCompanionSnapshotAsync(
      sessionKey,
      agentId,
    );
    const existingSessionId = existing ? await currentSessionId(sessionKey, agentId) : undefined;
    if (signal.aborted) {
      throw new Error("session companion preparation was cancelled");
    }
    assertSourceCurrent?.();
    if (existing && existingSessionId === existing.context.sessionId) {
      return existing;
    }
    if (existing) {
      params.threads.delete(threadKey);
    }
    const result = await contextReader.read({ agentId, sessionKey, signal });
    if (signal.aborted || params.isDisposed()) {
      throw new Error("session companion preparation was cancelled");
    }
    assertSourceCurrent?.();
    if (result.kind === "missing") {
      throw new SessionCompanionAskError(
        "session-missing",
        "The selected session is no longer available.",
      );
    }
    if (result.kind === "unavailable") {
      throw new SessionCompanionAskError(
        "context-unavailable",
        "The selected session history could not be loaded.",
      );
    }
    const thread: SessionCompanionThread = {
      context: result.context,
      digestText: formatObserverDigest(observerSnapshot),
      exchanges: [],
      lastNoteSequence: 0,
      busy: false,
      lastUsedAt: params.now(),
    };
    params.threads.set(threadKey, thread);
    return thread;
  };

  const ask = async (request: {
    agentId: string;
    sessionKey: string;
    question: string;
    selectionContext?: string;
    attachments?: ChatAttachment[];
    selection?: SessionCompanionAskSelection;
    connId: string;
    ownerId: string;
    operatorAuthority?: AdmittedRunOperatorAuthority;
    assertSourceCurrent?: () => void;
    followRegistration?: SessionEntryCreateWithTranscriptOptions["followRegistration"];
    assertInputCurrent?: () => void;
    signal?: AbortSignal;
  }): Promise<{ answer: string; ts: number }> => {
    const sessionKey = request.sessionKey.trim();
    const agentId = request.agentId.trim();
    const question = request.question.trim();
    if (!sessionKey || !agentId || !question || params.isDisposed() || request.signal?.aborted) {
      throw new SessionCompanionAskError("unavailable", "Side chat is unavailable.");
    }
    const assertSourceCurrent = request.operatorAuthority
      ? composeSessionSourceAssertion([
          request.assertSourceCurrent,
          request.operatorAuthority.assertCurrent,
        ])
      : request.assertSourceCurrent;
    assertSourceCurrent?.();
    const requestSignal = request.operatorAuthority?.signal
      ? request.signal
        ? AbortSignal.any([request.signal, request.operatorAuthority.signal])
        : request.operatorAuthority.signal
      : request.signal;
    const threadKey = sessionCompanionThreadKey(sessionKey, agentId, request.ownerId);
    const existing = params.threads.get(threadKey);
    if (existing?.busy || activeAsks.has(threadKey)) {
      throw new SessionCompanionAskError("busy", "Side chat is answering another question.");
    }
    const admittedAt = params.now();
    const cutoff = admittedAt - ASK_RATE_WINDOW_MS;
    while ((admissions[0]?.admittedAt ?? admittedAt) < cutoff) {
      admissions.shift();
    }
    const connectionAdmissions = admissions.filter(
      (admission) => admission.connId === request.connId,
    );
    const globalRetryAfterMs =
      admissions.length >= MAX_ASKS_PER_RATE_WINDOW
        ? Math.max(1, (admissions[0]?.admittedAt ?? admittedAt) + ASK_RATE_WINDOW_MS - admittedAt)
        : 0;
    const connectionRetryAfterMs =
      connectionAdmissions.length >= MAX_ASKS_PER_CONNECTION_RATE_WINDOW
        ? Math.max(
            1,
            (connectionAdmissions[0]?.admittedAt ?? admittedAt) + ASK_RATE_WINDOW_MS - admittedAt,
          )
        : 0;
    if (
      activeAsks.size >= MAX_CONCURRENT_ASKS ||
      globalRetryAfterMs > 0 ||
      connectionRetryAfterMs > 0
    ) {
      throw new SessionCompanionAskError(
        "rate-limited",
        "Side chat has reached its question limit. Try again shortly.",
        Math.max(
          activeAsks.size >= MAX_CONCURRENT_ASKS ? ASK_RATE_WINDOW_MS : 0,
          globalRetryAfterMs,
          connectionRetryAfterMs,
        ),
      );
    }

    admissions.push({ connId: request.connId, admittedAt });
    const controller = new AbortController();
    const activeAsk: SessionCompanionActiveAsk = { controller };
    activeAsks.set(threadKey, activeAsk);
    const abort = (cancellation: SessionCompanionCancellationKind) => {
      if (activeAsks.get(threadKey) !== activeAsk || activeAsk.cancellation) {
        return;
      }
      activeAsk.cancellation = cancellation;
      controller.abort();
    };
    const abortRequest = () => abort("request-aborted");
    if (requestSignal?.aborted) {
      abortRequest();
    } else {
      requestSignal?.addEventListener("abort", abortRequest, { once: true });
    }
    // Once the runner starts, its watchdog owns stalls. Keep a total cap across all attempts.
    const preparationTimeout = setTimeout(() => abort("timeout"), ASK_PREPARATION_TIMEOUT_MS);
    const timeout = setTimeout(() => abort("timeout"), SESSION_COMPANION_MAX_MS);
    const aborted = createDeferredCore<never>();
    const onAbort = () =>
      aborted.reject(new Error("session companion ask timed out or was cancelled"));
    controller.signal.addEventListener("abort", onAbort, { once: true });
    let ownedThread: SessionCompanionThread | undefined;
    let mustSettleExecution = isIncognitoSessionKey(sessionKey);
    const discardOwnedThread = () => {
      if (ownedThread && params.threads.get(threadKey) === ownedThread) {
        params.threads.delete(threadKey);
      }
    };
    // Preparation shares the model's cancellation race. Late completions must
    // still pass the ownership checks before dispatching or committing an answer.
    const execute = async () => {
      const thread = await prepareThread(
        threadKey,
        { sessionKey, agentId },
        controller.signal,
        assertSourceCurrent,
      );
      ownedThread = thread;
      if (controller.signal.aborted) {
        throw new Error("session companion preparation was cancelled");
      }
      thread.busy = true;
      thread.lastUsedAt = admittedAt;
      const currentSnapshot = await params.sessionObserver.getCompanionSnapshotAsync(
        sessionKey,
        agentId,
      );
      controller.signal.throwIfAborted();
      assertSourceCurrent?.();
      request.assertInputCurrent?.();
      const cfg = params.getConfig();
      const { modelRef, fallbacks } = resolveSessionCompanionRoute(cfg, agentId, request.selection);
      if (!modelRef) {
        throw new SessionCompanionAskError(
          "utility-model-unavailable",
          "No utility model is configured for this session.",
        );
      }
      const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
      thread.digestText = formatObserverDigest(currentSnapshot);
      const delta = selectDeltaNotes(currentSnapshot, thread.lastNoteSequence);
      const referenceContext = buildReferenceContext({
        thread,
        deltaNotes: delta.notes,
      });
      const messages = composePromptMessages({
        thread,
        question,
        selectionContext: request.selectionContext,
        referenceContext,
        now: admittedAt,
      });
      const input = await parseMessageWithAttachments(question, request.attachments, {
        maxBytes: resolveChatAttachmentMaxBytes(cfg),
        acceptNonImage: false,
        imageStorage: "inline",
        signal: controller.signal,
        assertCurrent: () => {
          assertSourceCurrent?.();
          request.assertInputCurrent?.();
        },
      });
      const executionSessionId = await currentSessionId(sessionKey, agentId);
      controller.signal.throwIfAborted();
      assertSourceCurrent?.();
      request.assertInputCurrent?.();
      if (executionSessionId !== thread.context.sessionId) {
        discardOwnedThread();
        throw new SessionCompanionAskError(
          "context-unavailable",
          "The selected session changed before Side chat could answer.",
        );
      }
      const runParams: SessionCompanionRunParams = {
        cfg,
        agentId,
        modelRef,
        ...(request.selection?.controls ? { controls: request.selection.controls } : {}),
        sessionKey,
        workspaceDir,
        systemPrompt: buildSessionCompanionSystemPrompt(sessionKey),
        messages,
        ...(input.images.length ? { images: input.images } : {}),
        ...(request.operatorAuthority ? { operatorAuthority: request.operatorAuthority } : {}),
        assertSourceCurrent,
        followRegistration: request.followRegistration,
        ...(request.assertInputCurrent ? { assertInputCurrent: request.assertInputCurrent } : {}),
        signal: controller.signal,
        onExecutionStarted: () => clearTimeout(preparationTimeout),
      };
      let rawAnswer: string;
      mustSettleExecution = true;
      if (fallbacks.length) {
        // The fallback owner filters the whole chain before choosing a permitted route.
        const selection = resolveSessionCompanionModel({
          ...runParams,
          operatorAuthority: undefined,
        });
        const [{ runWithModelFallback }, { resolveModelCandidateChain }] = await Promise.all([
          import("../agents/model-fallback-runner.js"),
          import("../agents/model-fallback-candidates.js"),
        ]);
        const candidateParams = {
          cfg,
          agentId,
          provider: selection.provider,
          model: selection.modelId,
          requestedRouteResolution: "resolved" as const,
          fallbacksOverride: fallbacks,
        };
        const modelPolicy = request.operatorAuthority?.modelPolicy;
        if (modelPolicy && !resolveModelCandidateChain(candidateParams).some(modelPolicy.allows)) {
          // Preserve Side chat's permitted-model recovery when the entire utility chain is denied.
          rawAnswer = await defaultRun(runParams);
        } else {
          const result = await runWithModelFallback({
            ...candidateParams,
            abortSignal: controller.signal,
            operatorAuthority: request.operatorAuthority,
            skipAuthProfileRuntime: true,
            resolveAgentHarnessRuntimeOverride: () => "openclaw",
            run: (provider, model, options) => {
              controller.signal.throwIfAborted();
              assertSourceCurrent?.();
              request.assertInputCurrent?.();
              return defaultRun({
                ...runParams,
                modelRef:
                  options?.modelRoutingProvenance.stage === "fallback"
                    ? `${provider}/${model}${
                        provider === selection.provider && selection.profileId
                          ? `@${selection.profileId}`
                          : ""
                      }`
                    : modelRef,
              });
            },
          });
          rawAnswer = result.result;
        }
      } else {
        rawAnswer = await defaultRun(runParams);
      }
      const replySessionId = await currentSessionId(sessionKey, agentId);
      if (activeAsk.cancellation || params.isDisposed()) {
        throw new Error("session companion ask was cancelled");
      }
      assertSourceCurrent?.();
      if (params.threads.get(threadKey) !== thread || replySessionId !== thread.context.sessionId) {
        discardOwnedThread();
        throw new SessionCompanionAskError(
          "context-unavailable",
          "The selected session changed before Side chat could answer.",
        );
      }
      const answer = sanitizeAnswer(rawAnswer);
      if (!answer) {
        throw new Error("session companion returned an empty answer");
      }
      const ts = params.now();
      const exchange: SessionCompanionExchange = { question, answer, ts };
      thread.exchanges.push(exchange);
      trimSessionCompanionExchanges(thread.exchanges);
      thread.lastNoteSequence = delta.lastSequence;
      thread.lastUsedAt = ts;
      return { answer, ts };
    };
    const execution = execute();
    try {
      return await Promise.race([execution, aborted.promise]);
    } catch (error) {
      if (
        error instanceof SessionCompanionAskError ||
        error instanceof SessionMutationAuthorizationChangedError
      ) {
        throw error;
      }
      if (activeAsk.cancellation === "backing-session-revoked") {
        discardOwnedThread();
        throw new SessionCompanionAskError(
          "context-unavailable",
          "The selected session changed before Side chat could answer.",
        );
      }
      const timedOut =
        activeAsk.cancellation === "timeout" ||
        (!activeAsk.cancellation &&
          (isTimeoutError(error) || (isFailoverError(error) && error.reason === "timeout")));
      companionLog.warn("session companion ask failed", { sessionKey, error });
      throw new SessionCompanionAskError(
        timedOut ? "timeout" : "unavailable",
        timedOut
          ? "Side chat timed out. Try again."
          : activeAsk.cancellation === "explicit-reset"
            ? "The Side chat request was cancelled."
            : "Side chat could not answer right now.",
      );
    } finally {
      // Keep RPC source facts and the busy slot until internal-session writes and cleanup
      // settle. Ordinary context reads still time out without waiting for a model run.
      if (mustSettleExecution) {
        await execution.catch(() => undefined);
      }
      clearTimeout(preparationTimeout);
      clearTimeout(timeout);
      controller.signal.removeEventListener("abort", onAbort);
      requestSignal?.removeEventListener("abort", abortRequest);
      if (activeAsks.get(threadKey) === activeAsk) {
        activeAsks.delete(threadKey);
      }
      if (ownedThread && params.threads.get(threadKey) === ownedThread) {
        ownedThread.busy = false;
      }
    }
  };

  return {
    ask,
    activeKeys: () => activeAsks.keys(),
    cancel(
      threadKey: string,
      cancellation: Extract<
        SessionCompanionCancellationKind,
        "backing-session-revoked" | "explicit-reset"
      >,
    ) {
      const activeAsk = activeAsks.get(threadKey);
      if (!activeAsk || activeAsk.cancellation) {
        return;
      }
      activeAsk.cancellation = cancellation;
      activeAsk.controller.abort();
    },
    dispose() {
      for (const activeAsk of activeAsks.values()) {
        activeAsk.cancellation ??= "disposed";
        activeAsk.controller.abort();
      }
      activeAsks.clear();
      admissions.length = 0;
    },
  };
}
