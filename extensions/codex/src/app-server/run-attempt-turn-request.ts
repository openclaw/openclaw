import {
  resolveCompatibleCyberAccessProgram,
  resolveTurnCyberAccessProgram,
  consumesCyberAccessPrograms,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  embeddedAgentLog,
  formatErrorMessage,
  runAgentHarnessLlmInputHook,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  CodexAccessProgramUnavailableError,
  readCodexAccessProgramCatalog,
  rememberCodexAccessProgramCatalog,
} from "./access-program.js";
import {
  interruptCodexTurnAndWaitBestEffort,
  retireUnsafeCodexTurnClientBestEffort,
} from "./attempt-client-cleanup.js";
import {
  createCodexModelCallDiagnosticEmitter,
  utf8JsonByteLength,
} from "./attempt-diagnostics.js";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import type { EmbeddedRunAttemptResult } from "./attempt-terminal.js";
import { codexPreparedInferenceApi } from "./auth-types.js";
import {
  assertCodexSessionRuntimeOwnership,
  requireCodexSupervisionModelSelection,
} from "./binding-connection.js";
import { recordCodexTurnForkSettings } from "./client-fork-settings.js";
import { prepareCodexWorkspaceReferences } from "./client-runtime.js";
import { isCodexAppServerIndeterminateRequestCancellationError } from "./client.js";
import { codexNetworkProxyFileSystemMode } from "./config-security.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import { resolveCodexExplicitSkillInputs } from "./explicit-skill-input.js";
import { CODEX_INFERENCE_GENERATION_KEY } from "./inference-context.js";
import { getCodexInferenceThread } from "./inference-routing.js";
import { readCodexRuntimeModelId } from "./model-runtime.js";
import { listAllCodexAppServerModels } from "./models.js";
import { assertCodexTurnStartResponse } from "./protocol-validators.js";
import type { CodexGetAccountResponse, CodexTurnStartResponse } from "./protocol.js";
import { prepareCodexProviderReviewContinuation } from "./provider-review-continuation.js";
import { readCodexRateLimitsRevision } from "./rate-limit-cache.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import {
  emitCodexAppServerEvent,
  withCodexAppServerFastModeServiceTier,
} from "./run-attempt-lifecycle.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";
import { prependCurrentInboundContext } from "./run-attempt-state.js";
import type { CodexAttemptTurnState } from "./run-attempt-turn-state.js";
import { requestCodexWithSpeedFallback, resolveCodexUltrafastServiceTier } from "./service-tier.js";
import { captureSharedCodexAppServerCatalogLifetime } from "./shared-client.js";
import {
  assertCodexNativeContextFallbackAllowed,
  renderCodexRelayRefreshableFallback,
} from "./thread-policy.js";
import {
  buildCodexConversationTurnInstructions,
  splitCodexExtraSystemPrompt,
} from "./thread-prompt.js";
import { recordCodexTrajectoryContext } from "./trajectory.js";
import { buildCodexParentLocalInstructions, buildTurnStartParams } from "./turn-params.js";
import type { CodexThreadRouteReservation } from "./turn-router.js";
import { buildCodexUserPromptMessage } from "./user-prompt-message.js";
import { createWorkspaceSandboxWarning } from "./workspace-sandbox-warning.js";

const accessProgramLabels = {
  standard: "Standard",
  daybreak_blue: "Daybreak Blue",
  daybreak_red: "Daybreak Red",
} as const;

export type CodexStartedTurn = {
  turn: CodexTurnStartResponse;
  upstreamUserText: string;
  speedFallback?: Parameters<NonNullable<CodexRunAttemptParams["onSpeedFallback"]>>[0];
};

export async function prepareCodexAttemptTurnRequest(
  resources: StartedCodexAttemptResources,
  turnRuntime: CodexAttemptTurnState,
  ensureCurrentThreadRoute: () => Promise<
    Pick<CodexThreadRouteReservation, "armTurn" | "cancelTurn">
  >,
  waitForActiveNativeTurnCompletion: () => Promise<boolean>,
) {
  const { prompt, state: resourceState, releaseCurrentRoute } = resources;
  const { context, turnState, buildRenderedCodexInstructions, nativeHistoryProvenancePrefix } =
    prompt;
  const { runtime, attemptTools, hookContextWindowFields, workspaceBootstrapContext } = context;
  const { connection, runtimeParams, effectiveRuntimeProviderId, effectiveRuntimeModelId } =
    runtime;
  const { tools, toolBridge } = attemptTools;
  const {
    params,
    sessionAgentId,
    usesSupervisionConnection,
    codexModelCallId,
    codexModelCallTrace,
    codexModelContentCapture,
    appServer,
    runAbortController,
  } = connection;
  const { state } = turnRuntime;
  const explicitSkillInputs = await resolveCodexExplicitSkillInputs({
    client: resourceState.client,
    cwd: resourceState.codexExecutionCwd,
    selections: runtimeParams.explicitSkillSelections,
    signal: runAbortController.signal,
  });
  const buildCodexModelInputMessages = () => [
    buildCodexUserPromptMessage({ ...runtimeParams, prompt: turnState.codexTurnPromptText }),
  ];
  const buildModelCallIdentity = () => ({
    runId: params.runId,
    sessionId: params.sessionId,
    provider: usesSupervisionConnection
      ? (resourceState.thread.modelProvider ?? effectiveRuntimeProviderId)
      : params.provider,
    model: usesSupervisionConnection
      ? (resourceState.thread.model ?? effectiveRuntimeModelId)
      : params.modelId,
  });
  const codexModelCallDiagnostics = createCodexModelCallDiagnosticEmitter({
    baseFields: {
      ...buildModelCallIdentity(),
      agentId: sessionAgentId,
      callId: codexModelCallId,
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      api: codexPreparedInferenceApi(
        connection.startupPreparedAuth,
        usesSupervisionConnection ? runtimeParams.model.api : params.model.api,
      ),
      transport: appServer.start.transport,
      observationUnit: "turn",
      ...hookContextWindowFields,
      trace: codexModelCallTrace,
    },
    capture: codexModelContentCapture,
    tools,
    buildInputMessages: buildCodexModelInputMessages,
    buildSystemPrompt: buildRenderedCodexInstructions,
    onErrorDiagnostic: (error) => {
      embeddedAgentLog.debug("codex app-server model call diagnostic ended with error", {
        error: formatErrorMessage(error),
      });
    },
  });
  const prepareWorkspaceReferences = () => {
    const references = prepareCodexWorkspaceReferences(
      resourceState.client,
      resourceState.thread.threadId,
      workspaceBootstrapContext.promptContext,
    );
    prompt.refreshWorkspaceReferences(references.include);
    return references;
  };
  let cyberAccessProgram: ReturnType<typeof resolveCompatibleCyberAccessProgram>;
  let cyberAccessProgramFallback: EmbeddedRunAttemptResult["cyberAccessProgramFallback"];
  const startCodexTurn = async (): Promise<CodexStartedTurn> => {
    const activeTurnRoute = await ensureCurrentThreadRoute();
    assertCodexSessionRuntimeOwnership(
      resourceState.thread,
      params.expectedSessionRuntimeOwnership,
    );
    const selectedThread = resourceState.thread;
    const { threadId, liveThreadOwnership, model, modelProvider } = selectedThread;
    const turnClient = resourceState.client;
    let accessProgramIsCurrent: (() => boolean) | undefined;
    const nativeModel = usesSupervisionConnection
      ? requireCodexSupervisionModelSelection(selectedThread)
      : undefined;
    const assertTurnCurrent = () => {
      connection.assertCurrent();
      if (accessProgramIsCurrent?.() === false) {
        throw new Error(
          "Codex account changed while preparing the access program. Retry the turn.",
        );
      }
      liveThreadOwnership?.assertCurrent();
      if (
        resourceState.client !== turnClient ||
        resourceState.thread !== selectedThread ||
        selectedThread.threadId !== threadId ||
        selectedThread.liveThreadOwnership !== liveThreadOwnership ||
        selectedThread.model !== model ||
        selectedThread.modelProvider !== modelProvider
      ) {
        throw new Error("Codex native model or thread ownership changed during turn start.");
      }
    };
    const fastMode =
      typeof runtimeParams.fastMode === "function"
        ? runtimeParams.fastMode()
        : runtimeParams.fastMode;
    const turnAppServer = withCodexAppServerFastModeServiceTier(
      connection.mutable.pluginAppServer,
      { fastMode },
      connection.appServer,
    );
    const references = prepareWorkspaceReferences();
    const inferenceRoute = getCodexInferenceThread(turnClient, threadId);
    const turnContext = splitCodexExtraSystemPrompt(runtimeParams).turn;
    if (!inferenceRoute) {
      assertCodexNativeContextFallbackAllowed(turnClient, threadId, turnContext);
    }
    const turnStartParams = await buildTurnStartParams(runtimeParams, {
      threadId: resourceState.thread.threadId,
      cwd: resourceState.codexExecutionCwd,
      appServer: turnAppServer,
      promptText: turnState.codexTurnPromptText,
      historyProvenancePrefix: nativeHistoryProvenancePrefix,
      contextImageGroups: prompt.contextImageGroups,
      explicitSkillInputs,
      sandboxPolicy: resourceState.codexSandboxPolicy,
      environmentSelection: resourceState.codexEnvironmentSelection,
      clearInheritedServiceTier: resourceState.thread.clearInheritedServiceTier,
      ...(usesSupervisionConnection
        ? {}
        : {
            model: resourceState.thread.model,
            modelProvider: resourceState.thread.modelProvider,
          }),
      preserveNativeTurnSettings: usesSupervisionConnection,
      parentLocalEgress: inferenceRoute !== undefined,
      messageToolAvailable: toolBridge.callableTools.some((tool) => tool.name === "message"),
      requireExplicitMessageTarget: attemptTools.requireExplicitMessageTarget,
      sessionStatusAvailable: toolBridge.callableTools.some(
        (tool) => tool.name === "session_status",
      ),
    });
    const selectedModel = turnStartParams.model ?? model;
    const selectedProvider = nativeModel?.modelProvider ?? params.provider;
    const requestedAccessProgram =
      turnStartParams.cyberAccessProgram === "daybreakBlue"
        ? "daybreak_blue"
        : turnStartParams.cyberAccessProgram === "daybreakRed"
          ? "daybreak_red"
          : turnStartParams.cyberAccessProgram === "standard"
            ? "standard"
            : undefined;
    cyberAccessProgram = resolveTurnCyberAccessProgram({
      program: requestedAccessProgram,
      provider: selectedProvider,
      model: selectedModel ?? params.modelId,
      noticeScope: `log:${params.sessionKey ?? params.sessionId}`,
      notify: (notice) => embeddedAgentLog.info(notice),
    });
    const publishedCatalog = readCodexAccessProgramCatalog(turnClient);
    if (
      consumesCyberAccessPrograms({ provider: selectedProvider, runtimeId: "codex" }) &&
      cyberAccessProgram !== undefined &&
      (cyberAccessProgram !== "standard" || publishedCatalog)
    ) {
      const selected = cyberAccessProgram;
      const account = await turnClient
        .request<CodexGetAccountResponse>(
          "account/read",
          { refreshToken: false },
          { assertCurrent: assertTurnCurrent },
        )
        .catch((error: unknown) => {
          assertTurnCurrent();
          if (selected !== "standard") {
            throw error;
          }
          return undefined;
        });
      assertTurnCurrent();
      const authenticated =
        account?.account?.type === "chatgpt" || account?.account?.type === "apiKey";
      if (!authenticated && selected !== "standard") {
        throw new CodexAccessProgramUnavailableError(
          "Explicit Daybreak access in the Codex runtime requires an authenticated OpenAI account. Sign in or select Standard Access.",
        );
      }
      const accountKey = JSON.stringify(account);
      const accountRevision = turnClient.getModelCatalogRevision();
      accessProgramIsCurrent = () => turnClient.getModelCatalogRevision() === accountRevision;
      let catalog =
        authenticated && publishedCatalog?.account === accountKey && publishedCatalog.isCurrent()
          ? publishedCatalog
          : undefined;
      if (!catalog && selected !== "standard") {
        const isCurrent = captureSharedCodexAppServerCatalogLifetime(turnClient);
        const listedAt = performance.now();
        const listed = await listAllCodexAppServerModels({
          request: <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
            turnClient.request<T>(method, requestParams, { assertCurrent: assertTurnCurrent }),
          includeHidden: true,
        });
        assertTurnCurrent();
        catalog = { account: accountKey, models: listed.models, listedAt, isCurrent };
        rememberCodexAccessProgramCatalog(turnClient, catalog);
      }
      const advertised = (
        catalog?.models.find((entry) => entry.model === selectedModel) ??
        catalog?.models.find((entry) => entry.id === selectedModel)
      )?.availableAccessPrograms?.cyber;
      cyberAccessProgram = resolveCompatibleCyberAccessProgram(
        advertised,
        selected,
        params.hostCapabilities.cyberAccessPrograms,
      );
      const program = cyberAccessProgram;
      if (
        program !== undefined &&
        (program !== "standard" || (advertised !== undefined && advertised.length > 0))
      ) {
        if (!advertised?.includes(program)) {
          const supported = advertised?.map((value) => accessProgramLabels[value]);
          const daybreak = advertised?.find((value) => value !== "standard");
          const guidance = !daybreak
            ? "Turn Daybreak off for this chat."
            : `Turn on Daybreak for this chat to use ${accessProgramLabels[daybreak]}.`;
          throw new CodexAccessProgramUnavailableError(
            supported?.length
              ? `${selectedModel} supports ${supported.join(" and ")}${supported.length === 1 ? " only" : ""}. This chat requested ${accessProgramLabels[program]}. ${guidance}`
              : "This Daybreak program is not advertised for the current account and model. Turn Daybreak off for this chat or refresh account capabilities.",
          );
        }
      }
    }
    if (cyberAccessProgram === undefined) {
      delete turnStartParams.cyberAccessProgram;
    } else {
      turnStartParams.cyberAccessProgram =
        cyberAccessProgram === "daybreak_blue"
          ? "daybreakBlue"
          : cyberAccessProgram === "daybreak_red"
            ? "daybreakRed"
            : "standard";
    }
    cyberAccessProgramFallback =
      requestedAccessProgram !== undefined &&
      cyberAccessProgram !== undefined &&
      requestedAccessProgram !== cyberAccessProgram
        ? { previous: requestedAccessProgram, program: cyberAccessProgram }
        : undefined;
    const sharedSpeed = fastMode === "ultrafast" || fastMode === true;
    let supportedServiceTiers = selectedThread.preparedServiceTiers;
    const preparedSpeed = selectedThread.preparedServiceTierRequest;
    const reusePreparedSpeed =
      preparedSpeed?.fastMode === fastMode &&
      preparedSpeed?.model === (turnStartParams.model ?? model) &&
      preparedSpeed?.provider === modelProvider &&
      preparedSpeed?.clientId === turnClient.getInstanceId() &&
      preparedSpeed?.catalogRevision === turnClient.getModelCatalogRevision();
    const serviceTier =
      sharedSpeed && typeof runtimeParams.fastMode === "function" && !reusePreparedSpeed
        ? await resolveCodexUltrafastServiceTier({
            enabled: true,
            requestedSpeed:
              fastMode === "ultrafast" && turnAppServer.enableUltrafast !== false
                ? "ultrafast"
                : "fast",
            onSupportedServiceTiers: (tiers) => {
              supportedServiceTiers = tiers;
            },
            serviceTier: turnStartParams.serviceTier,
            model: turnStartParams.model ?? model,
            modelProvider,
            client: turnClient,
            timeoutMs: Math.min(params.timeoutMs, 2500),
            signal: runAbortController.signal,
            assertCurrent: assertTurnCurrent,
            config: params.config,
          })
        : sharedSpeed
          ? selectedThread.preparedServiceTier
          : turnStartParams.serviceTier;
    assertTurnCurrent();
    turnStartParams.serviceTier = serviceTier;
    connection.mutable.pluginAppServer = { ...turnAppServer, serviceTier };
    const authorizedModel = nativeModel
      ? { provider: nativeModel.modelProvider, model: nativeModel.model }
      : effectiveRuntimeModelId === readCodexRuntimeModelId(params.model, params.modelId)
        ? { provider: params.provider, model: params.modelId }
        : turnStartParams.model
          ? {
              provider: modelProvider ?? params.provider,
              model: turnStartParams.model,
            }
          : undefined;
    connection.bindModelExecution(
      authorizedModel && {
        ...authorizedModel,
        cyberAccessProgram: cyberAccessProgram ?? "standard",
      },
    );
    const nativeRequestModel = turnStartParams.model ?? model;
    const modelMapping =
      authorizedModel && nativeRequestModel
        ? {
            nativeModel: {
              provider: modelProvider ?? params.provider,
              model: nativeRequestModel,
            },
            authorizedModel,
          }
        : undefined;
    if (inferenceRoute) {
      resourceState.releaseInferenceContext?.();
      const inferenceThread = resourceState.thread;
      const inferenceInstructions = joinPresentSections(
        usesSupervisionConnection
          ? undefined
          : renderCodexRelayRefreshableFallback(inferenceThread.liveThreadEphemeralPolicy),
        usesSupervisionConnection
          ? undefined
          : (buildCodexParentLocalInstructions(
              runtimeParams,
              workspaceBootstrapContext.personalPersonaInstructions,
            ) ?? undefined),
        turnState.promptBuild.turnDeveloperInstructions,
        buildCodexConversationTurnInstructions(
          runtimeParams,
          attemptTools.toolBridge.availableSpecs,
        ),
      );
      const registration = await inferenceRoute.context.register({
        threadId: resourceState.thread.threadId,
        text: inferenceInstructions,
        signal: runAbortController.signal,
        assertCurrent: () => {
          params.hostCapabilities.assertActive();
          connection.assertLegacyCurrent();
          if (
            resourceState.thread !== inferenceThread ||
            getCodexInferenceThread(resourceState.client, inferenceThread.threadId) !==
              inferenceRoute
          ) {
            throw new Error("Codex inference thread ownership changed");
          }
          inferenceThread.liveThreadOwnership?.assertCurrent();
        },
      });
      resourceState.releaseInferenceContext = registration.release;
      prompt.setInferenceInstructions(inferenceInstructions);
      turnStartParams.responsesapiClientMetadata = {
        ...turnStartParams.responsesapiClientMetadata,
        [CODEX_INFERENCE_GENERATION_KEY]: registration.generation,
      };
    } else if (workspaceBootstrapContext.personaFiles?.some((file) => file.personalUser)) {
      embeddedAgentLog.warn(
        "Personal USER.md was omitted: this Codex connection has no parent-only inference relay. Shared workspace persona is still delivered.",
      );
    }
    const continuation = await prepareCodexProviderReviewContinuation({
      acknowledgment: params.providerReviewAcknowledgment,
      client: resourceState.client,
      turnStartParams,
      provider: params.provider,
      model: params.modelId,
      api: runtimeParams.model.api,
      signal: runAbortController.signal,
      timeoutMs: params.timeoutMs,
      assertCurrent: assertTurnCurrent,
    });
    codexModelCallDiagnostics.setRequestPayloadBytes(utf8JsonByteLength(turnStartParams));
    runAgentHarnessLlmInputHook({
      event: buildLlmInputEvent(),
      ctx: context.hookContext,
      hookRunner: context.hookRunner,
    });
    recordCodexTrajectoryContext(resources.trajectoryRecorder, {
      attempt: params,
      developerInstructions: buildRenderedCodexInstructions(),
      prompt: turnState.codexTurnPromptText,
      tools: toolBridge.availableSpecs,
    });
    state.latestStartupErrorNotification = undefined;
    state.rateLimitsRevisionBeforeLastTurnStart = readCodexRateLimitsRevision(resourceState.client);
    activeTurnRoute.armTurn();
    void emitCodexAppServerEvent(params, {
      stream: "codex_app_server.lifecycle",
      data: {
        phase: "turn_starting",
        threadId: resourceState.thread.threadId,
        model: params.modelId,
        effort: turnStartParams.effort,
        collaborationEffort: turnStartParams.collaborationMode?.settings.reasoning_effort,
        serviceTier: turnStartParams.serviceTier,
      },
    });
    let acceptedTurnId: string | undefined;
    let speedFallback: CodexStartedTurn["speedFallback"];
    const upstreamUserText = turnStartParams.input
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    try {
      const recorder = params.userTurnTranscriptRecorder;
      if (
        !params.skipPreparedUserTurnMessage &&
        !recorder?.isBlocked() &&
        recorder?.captureModelPromptProjection &&
        recorder.getPersistedMessage?.()?.["__openclaw"]?.modelPromptProjection === undefined
      ) {
        const { prompt: builtPrompt, promptInputRange } = turnState.promptBuild;
        if (!promptInputRange) {
          throw new Error("Codex prompt input range is missing before provider dispatch");
        }
        const currentInput = prependCurrentInboundContext(
          params.prompt,
          params.currentInboundContext,
        );
        const text =
          builtPrompt.slice(0, promptInputRange.start) +
          currentInput +
          builtPrompt.slice(promptInputRange.end);
        await recorder.captureModelPromptProjection(text, assertTurnCurrent);
      }
      const deadline = performance.now() + params.timeoutMs;
      const requestTurn = (tier: typeof serviceTier) => {
        assertTurnCurrent();
        const timeoutMs = sharedSpeed ? deadline - performance.now() : params.timeoutMs;
        if (timeoutMs <= 0) {
          throw new Error("codex app-server turn/start timed out before speed fallback");
        }
        const requestParams =
          tier === serviceTier
            ? turnStartParams
            : { ...turnStartParams, serviceTierForTurn: tier ?? "default" };
        return turnClient.request("turn/start", requestParams, {
          timeoutMs,
          signal: runAbortController.signal,
          withCurrent: (write) =>
            runtime.nativeExecutionPolicy.admit(write, connection.withCurrent),
          assertCurrent: () => {
            assertTurnCurrent();
            runtime.nativeExecutionPolicy.source?.();
            if (
              turnContext &&
              (!inferenceRoute || getCodexInferenceThread(turnClient, threadId) !== inferenceRoute)
            ) {
              assertCodexNativeContextFallbackAllowed(turnClient, threadId, turnContext);
            }
            continuation?.dispatch();
            resourceState.turnStartAttempted = true;
          },
        });
      };
      const startedTurn = assertCodexTurnStartResponse(
        sharedSpeed && !params.providerReviewAcknowledgment
          ? await requestCodexWithSpeedFallback({
              requested: fastMode === "ultrafast" ? "ultrafast" : "fast",
              preparedTier: serviceTier,
              supportedServiceTiers,
              provider: modelProvider ?? params.provider,
              model: turnStartParams.model ?? params.modelId,
              signal: runAbortController.signal,
              onFallback: (notice) => {
                speedFallback = notice;
              },
              request: requestTurn,
            })
          : await requestTurn(serviceTier),
      );
      acceptedTurnId = startedTurn.turn.id;
      recordCodexTurnForkSettings(turnClient, turnStartParams);
      resources.nativeProcessAuthority?.bindTurn(turnClient, threadId, acceptedTurnId);
      assertTurnCurrent();
      resourceState.nativeSubagentMonitor?.bindTurn(acceptedTurnId, modelMapping);
      if (upstreamUserText.includes(workspaceBootstrapContext.promptContext ?? "")) {
        references.accepted();
      }
      if (runAbortController.signal.aborted) {
        const reason = runAbortController.signal.reason;
        if (reason instanceof Error) {
          throw reason;
        }
        const error = new Error(
          typeof reason === "string" && reason.length > 0
            ? reason
            : "codex app-server turn start aborted before acceptance",
        );
        error.name = "AbortError";
        throw error;
      }
      resourceState.nativeHookRelay?.bindForegroundTurn(threadId, acceptedTurnId);
      await continuation?.accept(acceptedTurnId);
      const sandboxPolicy = turnStartParams.sandboxPolicy;
      if (
        process.platform === "linux" &&
        !usesSupervisionConnection &&
        runtime.nativeToolSurfaceEnabled &&
        connection.ownsLocalExecution(turnAppServer) &&
        (sandboxPolicy?.type === "workspaceWrite" ||
          (!sandboxPolicy &&
            turnAppServer.networkProxy &&
            codexNetworkProxyFileSystemMode(
              connection.pluginConfig.appServer?.networkProxy?.baseProfile,
              turnAppServer.sandbox,
            ) === "write"))
      ) {
        state.workspaceSandboxWarning = createWorkspaceSandboxWarning({
          client: turnClient,
          cwd: turnStartParams.cwd,
          sandboxPolicy: sandboxPolicy ?? { type: "readOnly", networkAccess: false },
          signal: runAbortController.signal,
        });
      }
      return { turn: startedTurn, upstreamUserText, speedFallback };
    } catch (error) {
      if (acceptedTurnId || isCodexAppServerIndeterminateRequestCancellationError(error)) {
        try {
          resourceState.startupClientUnsafe = !(await interruptCodexTurnAndWaitBestEffort(
            turnClient,
            { threadId, turnId: acceptedTurnId ?? "" },
          ));
          if (resourceState.startupClientUnsafe) {
            await retireUnsafeCodexTurnClientBestEffort(turnClient, "startup interrupt");
          }
        } finally {
          await releaseCurrentRoute();
        }
      } else {
        await activeTurnRoute.cancelTurn();
      }
      if (speedFallback) {
        try {
          await params.onSpeedFallback?.(speedFallback);
        } catch {
          embeddedAgentLog.warn("Speed fallback notice delivery failed.");
        }
      }
      if (params.providerReviewAcknowledgment) {
        // oxlint-disable-next-line preserve-caught-error -- Native RPC errors can contain the submitted steer; continuation diagnostics must stay generic.
        throw new Error(
          "Could not continue this chat. Review its latest status before trying again.",
        );
      }
      throw error;
    } finally {
      continuation?.dispose();
    }
  };
  if (
    resourceState.thread.lifecycle.action === "resumed" &&
    (resourceState.thread.lifecycle.activeTurnIds?.length ?? 0) > 0
  ) {
    embeddedAgentLog.info(
      "codex app-server resumed thread has active native turn; waiting before turn/start",
      { threadId: resourceState.thread.threadId },
    );
    void emitCodexAppServerEvent(params, {
      stream: "codex_app_server.lifecycle",
      data: {
        phase: "turn_start_waiting_for_native_turn",
        threadId: resourceState.thread.threadId,
      },
    });
    const nativeTurnCompleted = await waitForActiveNativeTurnCompletion();
    if (nativeTurnCompleted) {
      await resourceState.turnRoute?.drain();
    } else if (!runAbortController.signal.aborted) {
      embeddedAgentLog.warn(
        "codex app-server active native turn did not complete before turn/start wait timed out",
        { threadId: resourceState.thread.threadId },
      );
    }
  }
  prepareWorkspaceReferences();
  const buildLlmInputEvent = () => ({
    ...buildModelCallIdentity(),
    systemPrompt: buildRenderedCodexInstructions(),
    prompt: turnState.codexTurnPromptText,
    historyMessages: [],
    imagesCount:
      prompt.contextImageGroups.reduce((count, group) => count + group.images.length, 0) +
      (params.images?.length ?? 0),
    tools,
  });
  const buildLlmOutputEvent = () => ({
    ...buildModelCallIdentity(),
    ...hookContextWindowFields,
    resolvedRef: usesSupervisionConnection
      ? `${resourceState.thread.modelProvider ?? effectiveRuntimeProviderId}/${resourceState.thread.model ?? effectiveRuntimeModelId}`
      : (params.runtimePlan?.observability.resolvedRef ?? `${params.provider}/${params.modelId}`),
    ...(!usesSupervisionConnection && params.runtimePlan?.observability.harnessId
      ? { harnessId: params.runtimePlan.observability.harnessId }
      : {}),
  });
  return {
    codexModelCallDiagnostics,
    startCodexTurn,
    buildLlmOutputEvent,
    get cyberAccessProgram() {
      return cyberAccessProgram;
    },
    get cyberAccessProgramFallback() {
      return cyberAccessProgramFallback;
    },
  };
}
