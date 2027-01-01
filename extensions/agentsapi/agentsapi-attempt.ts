import {
  buildCurrentInboundPrompt,
  createAgentHarnessAttemptCancellation,
  createAgentHarnessAttemptDeadlineController,
  createAgentHarnessAttemptLifecycle,
  emitAgentHarnessAttemptEvent,
  AgentHarnessProjectionSettlement,
  racePromiseWithAbortSignal,
  resolveAgentHarnessHistoryLimits,
  type AgentHarnessAttemptTimeout,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  agentHarnessAttemptTerminal,
  AgentHarnessPreflightError,
  clearActiveEmbeddedRun,
  embeddedAgentLog,
  formatErrorMessage,
  resolveAgentHarnessBeforePromptBuildResult,
  setActiveEmbeddedRun,
  type AgentHarnessAttemptParamsV2,
  type EmbeddedRunAttemptResult,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { createSessionTurnHistory } from "openclaw/plugin-sdk/session-transcript-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { createAgentsApiAttemptHooks } from "./agentsapi-attempt-hooks.js";
import type { AgentsApiBinding } from "./agentsapi-bindings.js";
import { AgentsApiClient } from "./agentsapi-client.js";
import {
  isAgentsApiRetryableError,
  resolveAgentsApiSessionAccessError,
} from "./agentsapi-errors.js";
import * as files from "./agentsapi-files.js";
import { buildAgentsApiHistoryContext } from "./agentsapi-history.js";
import { buildAgentsApiMcpTools } from "./agentsapi-mcp.js";
import { AgentsApiMessageProjection } from "./agentsapi-messages.js";
import {
  buildAgentsApiInstructions,
  buildAgentsApiTurnInput,
  HOSTED_ATTACHMENT_UPLOAD_UNAVAILABLE_FEEDBACK,
} from "./agentsapi-prompt.js";
import { resolveAgentsApiReasoningEffort } from "./agentsapi-reasoning.js";
import { createAgentsApiSession } from "./agentsapi-session.js";
import type { requireAgentsApiSessionTarget } from "./agentsapi-target.js";
import { buildAgentsApiToolSurface } from "./agentsapi-tools.js";
import {
  bindAgentsApiTranscriptAuthority,
  recordAgentsApiNativeHistory,
  countAgentsApiUndeliveredInputs,
} from "./agentsapi-transcript.js";
import {
  agentsApiConfigSchema,
  requireAgentsApiSessionFingerprint,
  resolveAgentsApiNativeToolPolicy,
  resolveAgentsApiEnvironment,
} from "./config.js";

export async function runAgentsApiAttempt(
  params: AgentHarnessAttemptParamsV2,
  binding: AgentsApiBinding | undefined,
  bind: (binding: AgentsApiBinding) => Promise<void>,
  assertOwnerCurrent: Parameters<typeof bindAgentsApiTranscriptAuthority>[0],
  assertHarnessCurrent: () => void,
  target: ReturnType<typeof requireAgentsApiSessionTarget>,
  readPluginConfig: () => unknown,
  promptHistories: AgentsApiPromptHistories,
  prepareNativeCleanup?: (binding: AgentsApiBinding, apiKey: string) => void,
): Promise<EmbeddedRunAttemptResult> {
  const startedAtMs = Date.now();
  const startedAtMonotonicMs = performance.now();
  const cancellationState = {
    explicitCancellationObserved: false,
    terminalOutcomeFrozen: false,
    sharedAbortAllowedAfterTerminalOutcome: false,
  };
  const cancellation = createAgentHarnessAttemptCancellation({
    upstreamSignal: params.abortSignal,
    onAttemptAbort: params.onAttemptAbort,
    state: cancellationState,
  });
  const { controller } = cancellation;
  const assertCurrent = bindAgentsApiTranscriptAuthority(assertOwnerCurrent, () =>
    controller.signal.throwIfAborted(),
  );
  let finalizingProjection = false;
  let finalizingProjectionSignal: AbortSignal | undefined;
  const assertProjectionCurrent = bindAgentsApiTranscriptAuthority(assertOwnerCurrent, () => {
    if (finalizingProjection) {
      finalizingProjectionSignal?.throwIfAborted();
    } else {
      controller.signal.throwIfAborted();
    }
  });
  let lastToolError: EmbeddedRunAttemptResult["lastToolError"];
  let toolTerminalObserved = false;
  const observeToolTerminal = params.observeToolTerminal;
  const runParams: AgentHarnessAttemptParamsV2 = observeToolTerminal
    ? {
        ...params,
        observeToolTerminal: (observation) => {
          assertProjectionCurrent();
          const resolution = observeToolTerminal(observation);
          assertProjectionCurrent();
          toolTerminalObserved = true;
          lastToolError = resolution.lastToolError;
          return resolution;
        },
      }
    : params;
  const historyTarget = {
    ...target,
    config: params.config,
    source: assertProjectionCurrent,
    signal: controller.signal,
  };
  const turnHistory = createSessionTurnHistory({ ...historyTarget, runId: params.runId });
  let timeout: AgentHarnessAttemptTimeout | undefined;
  let firstProgressTimer: ReturnType<typeof setTimeout> | undefined;
  let firstProgressError: Error | undefined;
  let settling = false;
  let settlementDeadlineAtMs: number | undefined;
  const settlementTimeoutMs = resolveTimeoutMs(
    "plugin.agentsapi.settlement",
    30_000,
    params.config,
  );
  const deadlines = createAgentHarnessAttemptDeadlineController({
    startedAtMs,
    startedAtMonotonicMs,
    timeoutMs: params.timeoutMs,
    settlementTimeoutMs,
    signal: controller.signal,
    onDeadlineChanged: (deadline) => {
      if (settling && deadline.kind === "bounded") {
        settlementDeadlineAtMs = deadline.deadlineAtMs;
      }
      params.onAttemptDeadlineChanged?.(deadline);
    },
    onTimeout: (expired) => {
      timeout = expired;
      const error = new Error(`Agents API ${expired.kind} timed out`);
      params.onAttemptTimeout?.(error);
      cancellation.abortExplicitly(error);
    },
  });
  const stopStartupTimer = () => {
    if (firstProgressTimer !== undefined) {
      clearTimeout(firstProgressTimer);
      firstProgressTimer = undefined;
      controller.signal.removeEventListener("abort", stopStartupTimer);
    }
  };
  const beginSettlement = () => {
    stopStartupTimer();
    settling = true;
    deadlines.beginSettlement(Date.now());
  };
  const emitEvent = (
    event: Parameters<NonNullable<AgentHarnessAttemptParamsV2["onAgentEvent"]>>[0],
  ) => emitAgentHarnessAttemptEvent(params, event, { label: "Agents API", log: embeddedAgentLog });
  const lifecycle = createAgentHarnessAttemptLifecycle({
    attempt: params,
    backend: "agentsapi",
    startedAtMs,
    state: { lifecycleStarted: false, lifecycleTerminalEmitted: false },
    emitEvent,
  });
  const hooks = createAgentsApiAttemptHooks(params, target.agentId, startedAtMs);
  let native: ReturnType<typeof createAgentsApiSession> | undefined;
  let remoteSessionId = binding?.sessionId;
  const logNativeSession = (message: string) =>
    embeddedAgentLog.info(message, {
      runId: params.runId,
      sessionId: params.sessionId,
      nativeSessionId: remoteSessionId?.slice(0, 128),
    });
  const logFailure = (message: string, error: unknown) =>
    embeddedAgentLog.warn(message, {
      error: formatErrorMessage(error),
      runId: params.runId,
      sessionId: params.sessionId,
      nativeSessionId: remoteSessionId,
    });
  const saveBinding = async (next: AgentsApiBinding) => {
    await bind(next);
    logNativeSession("Agents API native session bound");
    prepareNativeCleanup?.(next, params.resolvedApiKey!);
  };
  let terminal: ReturnType<typeof agentHarnessAttemptTerminal.normalize> = { kind: "ok" };
  let reply: AgentsApiMessageProjection["reply"] | undefined;
  let projection: AgentsApiMessageProjection | undefined;
  let attemptUsage: EmbeddedRunAttemptResult["attemptUsage"];
  const takeUsage = (from: AgentsApiMessageProjection) => {
    const recorder = params.userTurnTranscriptRecorder;
    return from.takeUsage(recorder && promptHistories.get(recorder)?.countedTurns);
  };
  const settleUsage = (
    from: AgentsApiMessageProjection,
    turns: Parameters<AgentsApiMessageProjection["recordUsage"]>[1],
  ) => {
    from.recordUsage(params.model, turns);
    attemptUsage = takeUsage(from);
    params.hostCapabilities.reportOutputTokens?.(attemptUsage.output ?? 0);
  };
  let projectionClosed = false;
  const projectionSettlement = new AgentHarnessProjectionSettlement(
    runParams,
    () => {
      if (projectionClosed || controller.signal.aborted) {
        return false;
      }
      try {
        assertOwnerCurrent();
        return true;
      } catch {
        return false;
      }
    },
    { label: "Agents API" },
  );
  let terminalTurnId: string | undefined;
  const toolCleanups: Array<(reason: string) => Promise<void>> = [];
  let toolSurface: Awaited<ReturnType<typeof buildAgentsApiToolSurface>> | undefined;
  let outputMedia: string[] | undefined;
  let startedToolCount = 0;
  let completedToolCount = 0;
  const handle = {
    kind: "embedded",
    toolAuthorityFingerprint: params.toolAuthorityFingerprint,
    sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
    taskSuggestionDeliveryMode: params.taskSuggestionDeliveryMode,
    supportsTranscriptCommitWait: true,
    runId: params.runId,
    startedAtMs,
    queueMessage: async (text, options) => {
      assertCurrent();
      if (!native?.isAvailable()) {
        throw new Error("Agents API turn is not ready for steering");
      }
      if (options?.images?.length || options?.media?.length) {
        throw new Error("Agents API attachments require a separate turn");
      }
      await native.queueMessage(
        buildCurrentInboundPrompt({ context: options?.currentInboundContext, prompt: text }),
        async () => {
          await turnHistory.user(async () =>
            options?.userTurnTranscriptRecorder?.persistApproved(),
          );
        },
      );
      options?.userTurnTranscriptRecorder?.markSentToProvider?.();
    },
    isStreaming: () => native?.isAvailable() ?? false,
    isStopped: () => controller.signal.aborted || (native?.isSettled() ?? false),
    isAborted: () => controller.signal.aborted,
    isCompacting: () => false,
    abort: () => cancellation.abortExplicitly(new Error("Agents API turn interrupted")),
    cancel: () => cancellation.abortExplicitly(new Error("Agents API turn interrupted")),
  } satisfies Parameters<typeof setActiveEmbeddedRun>[1];
  let activeAttachment: ReturnType<typeof setActiveEmbeddedRun> | undefined;
  try {
    activeAttachment = setActiveEmbeddedRun(
      params.sessionId,
      handle,
      params.sessionKey,
      params.sessionFile,
      params.agentId,
    );
    assertCurrent();
    logNativeSession("Agents API attempt started");
    if (binding) {
      prepareNativeCleanup?.(binding, params.resolvedApiKey!);
    }
    const pluginConfig = agentsApiConfigSchema.parse(readPluginConfig() ?? {});
    const { webSearchEnabled, nativeTools } = resolveAgentsApiNativeToolPolicy(
      params,
      pluginConfig,
    );
    const environment = resolveAgentsApiEnvironment(pluginConfig, params.workspaceDir);
    const surface = pluginConfig.forwarding.gatewayTools
      ? await buildAgentsApiToolSurface(
          runParams,
          turnHistory,
          controller.signal,
          assertCurrent,
          (cleanup) => toolCleanups.push(cleanup),
        )
      : undefined;
    toolSurface = surface;
    const declarations = surface?.declarations ?? [];
    const mcpTools = pluginConfig.forwarding.mcpServers ? await buildAgentsApiMcpTools(params) : [];
    assertCurrent();
    const fingerprint = requireAgentsApiSessionFingerprint({
      existingFingerprint: binding?.configFingerprint,
      model: params.model.id,
      environment,
      mcpTools,
      webSearchEnabled,
      forwarding: pluginConfig.forwarding,
    });
    const inputMedia =
      environment.type === "openai_hosted" && params.hostCapabilities.resolveInputAttachmentMedia
        ? await params.hostCapabilities.resolveInputAttachmentMedia()
        : params.media;
    assertCurrent();
    const inputs =
      environment.type === "openai_hosted"
        ? await files.prepareInputs(
            inputMedia,
            params.workspaceDir,
            assertCurrent,
            controller.signal,
          )
        : await files.prepareSelfHostedInputs(params, assertCurrent, controller.signal);
    const client = new AgentsApiClient(params.resolvedApiKey!, assertOwnerCurrent, params.config);
    const reasoningEffort = resolveAgentsApiReasoningEffort(params);
    const creatingSession = !remoteSessionId;
    const instructions = creatingSession
      ? await buildAgentsApiInstructions(params, declarations, environment)
      : "";
    assertCurrent();
    const recorder = params.userTurnTranscriptRecorder;
    const admittedMessage = recorder?.message ?? (await recorder?.resolveMessage());
    assertCurrent();
    const historyScope = JSON.stringify([
      params.runId,
      target.agentId,
      target.sessionId,
      target.sessionKey,
      target.storePath,
      params.workspaceDir,
    ]);
    let preparedHistory: AgentsApiPromptHistory["messages"] | undefined;
    const retained = recorder && promptHistories.get(recorder);
    const retainedMessages =
      retained?.scope === historyScope && retained.nativeSessionId === remoteSessionId
        ? retained.messages
        : undefined;
    const afterRestart =
      params.inputProvenance?.kind === "internal_system" &&
      params.inputProvenance.sourceTool === "restart";
    const resumesTurn = retainedMessages !== undefined || afterRestart;
    const readHistory = async () => {
      assertCurrent();
      if (preparedHistory) {
        return preparedHistory;
      }
      if (retainedMessages) {
        return (preparedHistory = retainedMessages);
      }
      if (recorder) {
        promptHistories.delete(recorder);
      }
      const history = await SessionManager.openModelContextAsync(target, {
        cwd: params.workspaceDir,
        admission: recorder?.getAdmissionReceipt(),
        signal: controller.signal,
        limits: resolveAgentHarnessHistoryLimits(),
      });
      assertCurrent();
      return (preparedHistory = history.buildSessionContext().messages);
    };
    const promptBuild = await resolveAgentHarnessBeforePromptBuildResult({
      prompt: params.prompt,
      currentInboundContext: params.currentInboundContext,
      currentUserMessage: admittedMessage ?? params.prompt,
      developerInstructions: instructions,
      messages: readHistory,
      ctx: hooks.hookContext,
      bootstrapContextRunKind: params.bootstrapContextRunKind,
      toolAuthority: {
        fingerprint: params.toolAuthorityFingerprint,
        activeToolNames: () => declarations.map((tool) => tool.name),
        assertActive: assertCurrent,
      },
    });
    const historyContext = buildAgentsApiHistoryContext(
      await readHistory(),
      remoteSessionId,
      params.contextWindowInfo?.tokens ??
        params.contextTokenBudget ??
        params.model.contextWindow ??
        128_000,
      admittedMessage,
      afterRestart,
    );
    assertCurrent();
    const startupTimeoutMs = resolveTimeoutMs("plugin.agentsapi.startup", 120_000, params.config);
    firstProgressTimer = setTimeout(() => {
      if (controller.signal.aborted) {
        return;
      }
      const message = `Agents API startup stalled for ${startupTimeoutMs / 1_000} seconds without a native event. Inspect the native session or use /reset to settle it before starting fresh; if reset fails, resolve the native service failure and retry reset. OpenClaw will not replace the native session automatically.`;
      firstProgressError = new AgentHarnessPreflightError(message, { userMessage: message });
      controller.abort(firstProgressError);
    }, startupTimeoutMs);
    firstProgressTimer.unref();
    controller.signal.addEventListener("abort", stopStartupTimer, { once: true });
    if (!remoteSessionId) {
      remoteSessionId = await client.create(
        controller.signal,
        [promptBuild.developerInstructions, historyContext].filter(Boolean).join("\n\n"),
        params.model.id,
        {
          nativeTools,
          functions: declarations,
          mcpTools,
          files: inputs.files,
          environment,
          reasoning: {
            effort: reasoningEffort,
            ...(params.reasoningLevel && params.reasoningLevel !== "off"
              ? { summary: "auto" }
              : {}),
          },
        },
      );
      assertCurrent();
      await saveBinding({
        sessionId: remoteSessionId,
        configFingerprint: fingerprint,
      });
    } else {
      await client.setReasoningEffort(remoteSessionId, reasoningEffort, controller.signal);
    }
    assertCurrent();
    if (recorder && preparedHistory && !retainedMessages) {
      promptHistories.set(recorder, {
        scope: historyScope,
        nativeSessionId: remoteSessionId,
        countedTurns: new Set(),
        messages: preparedHistory,
      });
    }
    if (!creatingSession && inputs.files.length) {
      const uploaded = await files.uploadInputs(
        client,
        remoteSessionId,
        inputs.files,
        assertCurrent,
        controller.signal,
      );
      if (uploaded.status === "unavailable") {
        inputs.mappingText = "";
        inputs.feedbackText = [inputs.feedbackText, HOSTED_ATTACHMENT_UPLOAD_UNAVAILABLE_FEEDBACK]
          .filter(Boolean)
          .join("\n");
      }
    }
    projection = new AgentsApiMessageProjection(
      projectionSettlement.params,
      turnHistory,
      remoteSessionId,
      async (event) => {
        assertCurrent();
        await emitEvent(event);
        assertCurrent();
      },
      assertProjectionCurrent,
    );
    reply = projection.reply;
    native = createAgentsApiSession({
      config: params.config,
      client,
      cleanupClient: new AgentsApiClient(
        params.resolvedApiKey!,
        assertHarnessCurrent,
        params.config,
      ),
      sessionId: remoteSessionId,
      signal: controller.signal,
      assertCurrent,
      onFirstEvent: stopStartupTimer,
      onSettled: beginSettlement,
      countUndeliveredInputs: async (turn) =>
        resumesTurn
          ? countAgentsApiUndeliveredInputs(
              (await SessionManager.openAsync(target, params.workspaceDir)).getBranch(),
              remoteSessionId!,
              turn,
              afterRestart,
            )
          : 0,
      onReconcile: (turn, items) =>
        projection!.reconcile(turn, items, { presentation: !finalizingProjection }),
      onUsageError: (error) => logFailure("Agents API token accounting unavailable", error),
      onPriorHistoryError: (error) =>
        logFailure("Agents API earlier work was not read back", error),
      onReconcileHistory: (entries) =>
        recordAgentsApiNativeHistory(
          runParams,
          createSessionTurnHistory(historyTarget),
          remoteSessionId!,
          entries,
          assertProjectionCurrent,
        ),
      executeFunction: async (call) => {
        assertCurrent();
        if (!surface) {
          throw new Error(
            `Agents API Gateway tool forwarding is disabled; refusing remote function call: ${call.name}`,
          );
        }
        startedToolCount++;
        await emitEvent({
          stream: "tool",
          data: {
            phase: "start",
            name: call.name,
            toolCallId: call.call_id,
            args: asOptionalRecord(call.arguments),
          },
        });
        assertCurrent();
        const result = await surface.execute(call);
        assertCurrent();
        projection!.recordGatewayTranscriptReceipt(call.turn_id, call.call_id);
        return result;
      },
      onFunctionResult: async (call, result) => {
        completedToolCount++;
        await emitEvent({
          stream: "tool",
          data: {
            phase: "result",
            name: call.name,
            toolCallId: call.call_id,
            isError: !result.success,
            result: {
              content: [{ type: "text", text: result.success ? result.output : result.error }],
            },
          },
        });
        assertCurrent();
      },
      onEvent: async (event) => {
        await projection!.observe(event);
        assertCurrent();
        params.onRunProgress?.({
          reason: event.type,
          provider: "openai",
          model: params.model.id,
          backend: "agentsapi",
        });
      },
    });
    lifecycle.emitLifecycleStart({ provider: "openai", model: params.model.id });
    const turnInput = await buildAgentsApiTurnInput(
      params,
      declarations,
      !creatingSession && historyContext
        ? [historyContext, "Current user request:", promptBuild.prompt].join("\n\n")
        : promptBuild.prompt,
      inputs.mappingText,
      environment.type,
      assertCurrent,
      inputs.feedbackText,
    );
    assertCurrent();
    const result = await native.run(
      turnInput,
      async () => {
        await params.userTurnTranscriptRecorder?.persistApproved();
      },
      () => params.userTurnTranscriptRecorder?.markSentToProvider?.(),
    );
    terminalTurnId = result.turn.id;
    assertCurrent();
    beginSettlement();
    const settlementReads = createSettlementReadSignal(settlementDeadlineAtMs);
    const collecting = AbortSignal.any([controller.signal, settlementReads]);
    const collectOutput = async (sessionId: string) => {
      let items: Awaited<ReturnType<typeof client.items>> = [];
      if (result.cancelled || result.terminatedByTool) {
        return { items };
      }
      try {
        items = await client.items(sessionId, result.turn.id, collecting);
        assertCurrent();
        if (environment.type === "openai_hosted") {
          outputMedia = await files.collectOutputs(
            client,
            sessionId,
            result.turn.id,
            assertCurrent,
            collecting,
            params.hostCapabilities.prepareReplyMedia,
          );
        }
        return { items };
      } catch (error) {
        return { items, outputFailure: { error, timedOut: collecting.aborted } };
      }
    };
    const [turns, { items, outputFailure }] = await Promise.all([
      native.readUsageTurns(settlementReads),
      collectOutput(remoteSessionId),
    ]);
    assertCurrent();
    settleUsage(projection, turns);
    if (result.cancelled) {
      terminal = { kind: "aborted", source: "runtime" };
    } else if (result.terminatedByTool) {
      await projection.commitUsage(result.turn);
      assertCurrent();
    } else if (outputFailure) {
      const { error, timedOut } = outputFailure;
      const retryable = timedOut || isAgentsApiRetryableError(error);
      if (items.length) {
        await projection.commit(result.turn, items, { close: !retryable });
      }
      throw timedOut ? new Error("Request timed out.", { cause: error }) : error;
    } else {
      await projection.commit(result.turn, items);
      assertCurrent();
    }
  } catch (error) {
    terminal = firstProgressError
      ? { kind: "failed", source: "prompt", error: firstProgressError }
      : timeout
        ? { kind: "timeout", phase: "prompt", source: "runtime", aborted: true }
        : params.abortSignal?.aborted
          ? { kind: "aborted", source: "external" }
          : cancellationState.explicitCancellationObserved
            ? { kind: "aborted", source: "runtime" }
            : { kind: "failed", source: "prompt", error };
    if (terminal.kind === "failed") {
      logFailure("Agents API session failed", error);
    }
  } finally {
    beginSettlement();
    const cleanupStartedAtMs = Date.now();
    const cleanupMs = Math.max(
      0,
      Math.min(
        settlementTimeoutMs,
        (settlementDeadlineAtMs ?? cleanupStartedAtMs + settlementTimeoutMs) - cleanupStartedAtMs,
      ),
    );
    const cleanupSignal =
      cleanupMs > 0
        ? AbortSignal.timeout(cleanupMs)
        : AbortSignal.abort(new Error("Agents API settlement timed out"));
    try {
      await native?.close();
    } catch (error) {
      logFailure("Agents API native cleanup failed", error);
      terminal = { kind: "failed", source: "prompt", error };
    }
    try {
      if (native && projection && !attemptUsage) {
        const turns = await native.readUsageTurns(
          createSettlementReadSignal(cleanupStartedAtMs + cleanupMs),
        );
        assertHarnessCurrent();
        settleUsage(projection, turns);
      }
    } catch (error) {
      logFailure("Agents API usage recording failed", error);
      terminal = { kind: "failed", source: "prompt", error };
    }
    if ((controller.signal.aborted || terminal.kind !== "ok") && native && projection) {
      let ownerCurrent = false;
      try {
        assertOwnerCurrent();
        ownerCurrent = true;
      } catch {}
      if (ownerCurrent) {
        finalizingProjection = true;
        finalizingProjectionSignal = cleanupSignal;
        try {
          await native.reconcileAfterClose(cleanupSignal);
        } catch (error) {
          logFailure("Agents API terminal history reconciliation failed", error);
        } finally {
          finalizingProjection = false;
          finalizingProjectionSignal = undefined;
        }
      }
    }
    try {
      await racePromiseWithAbortSignal(projectionSettlement.drain(), cleanupSignal);
    } catch (error) {
      logFailure("Agents API projection settlement failed", error);
      if (!controller.signal.aborted) {
        terminal = { kind: "failed", source: "prompt", error };
      }
    }
    projectionClosed = true;
    if (firstProgressError) {
      terminal = { kind: "failed", source: "prompt", error: firstProgressError };
    } else if (timeout) {
      terminal = { kind: "timeout", phase: "prompt", source: "runtime", aborted: true };
    } else if (terminal.kind === "ok" && controller.signal.aborted) {
      terminal = { kind: "aborted", source: params.abortSignal?.aborted ? "external" : "runtime" };
    }
    cancellation.freezeTerminalOutcome();
    deadlines.dispose();
    cancellation.dispose();
    controller.abort();
    for (const cleanup of toolCleanups.toReversed()) {
      try {
        await cleanup("Agents API attempt settled");
      } catch (error) {
        logFailure("Agents API tool cleanup failed", error);
      }
    }
    clearActiveEmbeddedRun(
      params.sessionId,
      handle,
      params.sessionKey,
      params.sessionFile,
      undefined,
      activeAttachment,
    );
    lifecycle.emitLifecycleTerminal({ phase: terminal.kind === "failed" ? "error" : "end" });
  }
  if (terminal.kind === "failed") {
    terminal = {
      ...terminal,
      error: resolveAgentsApiSessionAccessError(terminal.error, remoteSessionId),
    };
  }
  const result: EmbeddedRunAttemptResult = {
    terminal,
    sessionIdUsed: params.sessionId,
    sessionFileUsed: params.sessionFile,
    agentHarnessId: "agentsapi",
    messagesSnapshot: (
      await SessionManager.openAsync(target, params.workspaceDir)
    ).buildSessionContext().messages,
    assistantTexts:
      reply?.lastAssistant?.content
        .filter((part) => part.type === "text")
        .map((part) => part.text) ?? [],
    lastAssistant: reply?.lastAssistant,
    currentAttemptAssistant: reply?.lastAssistant,
    currentAttemptCompletedAssistant: reply?.lastAssistant,
    assistantTranscriptOwned: Boolean(reply?.lastAssistant),
    assistantTranscriptIdempotencyKey:
      reply?.lastAssistant && terminalTurnId
        ? `agentsapi:${remoteSessionId}:${terminalTurnId}`
        : undefined,
    toolMetas: [...(projection?.toolMetas ?? []), ...(toolSurface?.toolMetas ?? [])],
    lastToolError: toolTerminalObserved
      ? lastToolError
      : (toolSurface?.lastToolError ?? projection?.lastToolError),
    ...toolSurface?.runtimeFacts,
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    messagingToolSentTargets: [],
    ...toolSurface?.delivery,
    ...(outputMedia && {
      hostOwnedToolMediaUrls: [...outputMedia],
      toolMediaUrls: [...new Set([...(toolSurface?.delivery.toolMediaUrls ?? []), ...outputMedia])],
      toolTrustedLocalMedia:
        outputMedia.length && !toolSurface?.delivery.toolMediaUrls?.length
          ? true
          : toolSurface?.delivery.toolTrustedLocalMedia,
    }),
    cloudCodeAssistFormatError: false,
    attemptUsage: attemptUsage ?? (projection && takeUsage(projection)),
    agentHarnessResultClassification: projection?.resultClassification,
    replayMetadata: {
      hadPotentialSideEffects: native?.wasSubmitted() ?? false,
      replaySafe: !native?.wasSubmitted(),
    },
    itemLifecycle: {
      startedCount: startedToolCount + (projection?.itemLifecycle.startedCount ?? 0),
      completedCount: completedToolCount + (projection?.itemLifecycle.completedCount ?? 0),
      activeCount:
        Math.max(0, startedToolCount - completedToolCount) +
        (projection?.itemLifecycle.activeCount ?? 0),
    },
  };
  assertHarnessCurrent();
  await hooks.complete(result, toolSurface?.callableToolNames ?? []);
  return result;
}

function createSettlementReadSignal(deadlineAtMs: number | undefined) {
  const remainingMs = Math.max(0, (deadlineAtMs ?? 0) - Date.now());
  if (!remainingMs) {
    return AbortSignal.abort(new Error("Agents API settlement timed out"));
  }
  const projectionReserveMs = Math.min(2_000, Math.floor(remainingMs / 2));
  return AbortSignal.timeout(remainingMs - projectionReserveMs);
}

type AgentsApiPromptHistory = {
  scope: string;
  nativeSessionId: string;
  countedTurns: Set<string>;
  messages: ReturnType<SessionManager["buildSessionContext"]>["messages"];
};

export type AgentsApiPromptHistories = WeakMap<
  NonNullable<AgentHarnessAttemptParamsV2["userTurnTranscriptRecorder"]>,
  AgentsApiPromptHistory
>;
