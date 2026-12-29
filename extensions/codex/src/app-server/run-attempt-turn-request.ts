import { isDeepStrictEqual } from "node:util";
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
import { emitContextHandoff } from "openclaw/plugin-sdk/agent-harness-session-runtime";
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
import type { EmbeddedRunAttemptResult } from "./attempt-terminal.js";
import { codexPreparedInferenceApi } from "./auth-types.js";
import {
  assertCodexSessionRuntimeOwnership,
  requireCodexSupervisionModelSelection,
} from "./binding-connection.js";
import { recordCodexTurnForkSettings } from "./client-fork-settings.js";
import { prepareCodexWorkspaceReferences } from "./client-runtime.js";
import {
  isCodexAppServerIndeterminateRequestCancellationError,
  isCodexAppServerRequestTimeoutError,
} from "./client.js";
import { fingerprintCodexPolicy } from "./config-policy-json.js";
import { codexNetworkProxyFileSystemMode } from "./config-security.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import { resolveCodexExplicitSkillInputs } from "./explicit-skill-input.js";
import { CODEX_INFERENCE_GENERATION_KEY } from "./inference-context.js";
import { getCodexInferenceThread } from "./inference-routing.js";
import { ownsCodexAppServerProcess } from "./launch-args.js";
import { readCodexRuntimeModelId } from "./model-runtime.js";
import {
  codexModelExcludesAudio,
  resolveCodexRecordingModel,
  listAllCodexAppServerModels,
  startCodexModelListing,
} from "./models.js";
import { assertCodexTurnStartResponse } from "./protocol-validators.js";
import type { CodexGetAccountResponse, CodexTurnStartResponse } from "./protocol.js";
import { prepareCodexProviderReviewContinuation } from "./provider-review-continuation.js";
import { readCodexRateLimitsRevision } from "./rate-limit-cache.js";
import {
  assertCodexRecordingLogin,
  codexRecordingRefusal,
  recordingAccountChanged,
  resolveCodexRecordingIdentity,
  verifyCodexRecordingAccount,
} from "./recording-account.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import {
  emitCodexAppServerEvent,
  withCodexAppServerFastModeServiceTier,
} from "./run-attempt-lifecycle.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";
import { prependCurrentInboundContext } from "./run-attempt-state.js";
import type { CodexAttemptTurnState } from "./run-attempt-turn-state.js";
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
  let nativeRecordingIdentity: ReturnType<typeof resolveCodexRecordingIdentity>;
  const startCodexTurn = async (): Promise<CodexStartedTurn> => {
    const activeTurnRoute = await ensureCurrentThreadRoute();
    assertCodexSessionRuntimeOwnership(
      resourceState.thread,
      params.expectedSessionRuntimeOwnership,
    );
    const selectedThread = resourceState.thread;
    const { threadId, liveThreadOwnership, model, modelProvider } = selectedThread;
    const turnClient = resourceState.client;
    const admittedRevision = toolBridge.readAudio
      ? turnClient.getModelCatalogRevision()
      : undefined;
    let assertAccountCurrent: (() => void) | undefined;
    const nativeModel = usesSupervisionConnection
      ? requireCodexSupervisionModelSelection(selectedThread)
      : undefined;
    const assertTurnCurrent = () => {
      connection.assertCurrent();
      assertAccountCurrent?.();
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
    const recorder = params.userTurnTranscriptRecorder;
    const retained = params.skipPreparedUserTurnMessage
      ? (recorder?.getPersistedMessage?.() ??
        recorder?.getPendingInputMessage?.() ??
        recorder?.message)
      : undefined;
    const retainedRecording = Boolean(retained?.["__openclaw"]?.chatSendRuntime?.recordingRevision);
    const shared = !ownsCodexAppServerProcess(turnAppServer.start);
    const nativeLogin =
      shared &&
      turnAppServer.start.homeScope === "user" &&
      !connection.startupPreparedAuth &&
      !connection.startupClientAuthProfileId;
    const preparingAudio = Boolean(
      runtimeParams.hostCapabilities.prepareInputAudio || retainedRecording,
    );
    const recordingIdentity =
      preparingAudio || toolBridge.readAudio
        ? resolveCodexRecordingIdentity(turnClient, connection.startupPreparedAuth)
        : undefined;
    const readAccount = (signal = runAbortController.signal, requireProgram = false) =>
      turnClient
        .request<CodexGetAccountResponse>(
          "account/read",
          { refreshToken: false },
          {
            assertCurrent: assertTurnCurrent,
            signal,
            timeoutMs: params.timeoutMs,
          },
        )
        .catch((error: unknown) => {
          if (signal.aborted || isCodexAppServerRequestTimeoutError(error)) {
            throw error;
          }
          assertTurnCurrent();
          if (requireProgram) {
            throw error;
          }
          return undefined;
        });
    const verifyAccount = (signal = runAbortController.signal) =>
      verifyCodexRecordingAccount({
        client: turnClient,
        expected: nativeRecordingIdentity ?? recordingIdentity,
        nativeLogin,
        readAccount: () => readAccount(signal),
      });
    const nativeAdmission = nativeLogin && preparingAudio ? await verifyAccount() : undefined;
    if (nativeAdmission) {
      nativeAdmission.assertCurrent();
      nativeRecordingIdentity = nativeAdmission.identity;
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
      taskSuggestionTools: toolBridge,
      messageToolAvailable: toolBridge.callableTools.some((tool) => tool.name === "message"),
      requireExplicitMessageTarget: attemptTools.requireExplicitMessageTarget,
      sessionStatusAvailable: toolBridge.callableTools.some(
        (tool) => tool.name === "session_status",
      ),
    });
    const selectedModel = turnStartParams.model ?? model ?? params.modelId;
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
      model: selectedModel,
      noticeScope: `log:${params.sessionKey ?? params.sessionId}`,
      notify: (notice) => embeddedAgentLog.info(notice),
    });
    const publishedCatalog = readCodexAccessProgramCatalog(turnClient);
    const selected =
      consumesCyberAccessPrograms({ provider: selectedProvider, runtimeId: "codex" }) &&
      (cyberAccessProgram !== "standard" || publishedCatalog)
        ? cyberAccessProgram
        : undefined;
    const hasAudio =
      turnStartParams.input.some((part) => part.type === "audio") || retainedRecording;
    if (hasAudio && params.recordingAccount) {
      assertCodexRecordingLogin(turnClient, params.recordingAccount);
    }
    const verifyRecording = hasAudio && shared;
    let account: CodexGetAccountResponse | undefined;
    if (selected || verifyRecording || (hasAudio && publishedCatalog)) {
      if (verifyRecording) {
        const verified = nativeAdmission ?? (await verifyAccount());
        account = verified.account;
        if (!nativeAdmission) {
          assertAccountCurrent = verified.assertCurrent;
        }
      } else {
        account = await readAccount(
          runAbortController.signal,
          Boolean(selected && selected !== "standard"),
        );
        const revision = turnClient.getModelCatalogRevision();
        assertAccountCurrent = () => {
          if (turnClient.getModelCatalogRevision() !== revision) {
            throw new Error(
              "Codex account changed while preparing the access program. Retry the turn.",
            );
          }
        };
      }
      assertTurnCurrent();
    }
    const keyForAccount = (value: CodexGetAccountResponse | undefined) =>
      value?.account?.type === "chatgpt" || value?.account?.type === "apiKey"
        ? fingerprintCodexPolicy(value)
        : "";
    const accountKey = keyForAccount(account);
    const confirmRecordingAccount = async (
      previous: CodexGetAccountResponse | undefined,
      signal = runAbortController.signal,
    ) => {
      const verified = await verifyAccount(signal);
      assertTurnCurrent();
      if (!isDeepStrictEqual(verified.account, previous)) {
        throw recordingAccountChanged();
      }
    };
    const currentCatalog = (key: string) => {
      const catalog = readCodexAccessProgramCatalog(turnClient);
      return catalog?.account === key ? catalog : undefined;
    };
    let catalog = currentCatalog(accountKey);
    let turnCatalog: typeof catalog;
    if (selected) {
      if (!accountKey && selected !== "standard") {
        throw new CodexAccessProgramUnavailableError(
          "Explicit Daybreak access in the Codex runtime requires an authenticated OpenAI account. Sign in or select Standard Access.",
        );
      }
      if (!catalog && selected !== "standard") {
        const isCurrent = captureSharedCodexAppServerCatalogLifetime(turnClient);
        const listing = startCodexModelListing();
        const listed = await listAllCodexAppServerModels({
          request: <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
            turnClient.request<T>(method, requestParams, { assertCurrent: assertTurnCurrent }),
          includeHidden: true,
        });
        assertTurnCurrent();
        if (verifyRecording) {
          await confirmRecordingAccount(account);
        }
        catalog = {
          account: accountKey,
          unverifiedAudio: !verifyRecording && !ownsCodexAppServerProcess(turnAppServer.start),
          models: listed.models,
          ...listing,
          isCurrent,
        };
        turnCatalog = catalog;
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
    const recordingCatalogs = (key: string) => [
      turnCatalog?.account === key ? turnCatalog : undefined,
      key ? currentCatalog(key) : readCodexAccessProgramCatalog(turnClient),
    ];
    let confirmedOrder = turnCatalog?.unverifiedAudio ? undefined : turnCatalog?.order;
    const resolveRecordingModel = async (
      previous: CodexGetAccountResponse | undefined,
      signal = runAbortController.signal,
    ) => {
      const key = keyForAccount(previous);
      const selection = await resolveCodexRecordingModel({
        client: turnClient,
        model: selectedModel,
        account: key,
        confirmedOrder,
        accountChanged: Boolean(
          (nativeLogin && !accountKey) ||
          (accountKey && accountKey !== key) ||
          (publishedCatalog && publishedCatalog.account !== key),
        ),
        catalogs: recordingCatalogs(key),
        request: async <T>({
          method,
          requestParams,
        }: Parameters<CodexAppServerScopedRequest>[0]) => {
          const page = await turnClient.request<T>(method, requestParams, {
            assertCurrent: assertTurnCurrent,
            signal,
            timeoutMs: params.timeoutMs,
          });
          await confirmRecordingAccount(previous, signal);
          return page;
        },
      });
      confirmedOrder = selection.observed?.order;
      return selection;
    };
    assertTurnCurrent();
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
    const serviceTier =
      fastMode === "ultrafast" ? selectedThread.preparedServiceTier : turnStartParams.serviceTier;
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
        effort:
          turnStartParams.effort === undefined
            ? resourceState.thread.reasoningEffort
            : turnStartParams.effort,
        collaborationEffort: turnStartParams.collaborationMode?.settings.reasoning_effort,
        serviceTier: turnStartParams.serviceTier,
      },
    });
    let acceptedTurnId: string | undefined;
    let turnStartRequested = false;
    const upstreamUserText = turnStartParams.input
      .flatMap((item) => (item.type === "text" ? [item.text] : []))
      .join("\n");
    try {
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
      const recordingModel = verifyRecording ? await resolveRecordingModel(account) : selectedModel;
      if (hasAudio && nativeAdmission) {
        assertAccountCurrent = (await verifyAccount()).assertCurrent;
      }
      assertTurnCurrent();
      const checkDestination = (selection: typeof recordingModel, key: string) => {
        if (params.recordingAccount) {
          assertCodexRecordingLogin(turnClient, params.recordingAccount);
        }
        const excluded = codexModelExcludesAudio(turnClient, selection, ...recordingCatalogs(key));
        if (excluded === undefined) {
          throw codexRecordingRefusal(
            "Could not verify audio support because the Codex model list changed. Try sending the recording again.",
          );
        }
        if (excluded) {
          throw codexRecordingRefusal(
            "The selected Codex model does not support audio input. Choose a model that accepts audio and try again.",
          );
        }
      };
      const assertRecordingDestination = () => {
        if (hasAudio) {
          checkDestination(recordingModel, accountKey);
        }
      };
      toolBridge.readAudio?.start(turnStartParams.input, async (signal) => {
        assertTurnCurrent();
        const verified = shared || recordingIdentity ? await verifyAccount(signal) : undefined;
        const destination =
          verified?.account ??
          (account || readCodexAccessProgramCatalog(turnClient)
            ? await readAccount(signal)
            : undefined);
        const key = keyForAccount(destination);
        const selection = verified
          ? await resolveRecordingModel(destination, signal)
          : recordingModel;
        assertTurnCurrent();
        verified?.assertCurrent();
        if (
          (!verified || (nativeLogin && !nativeRecordingIdentity)) &&
          turnClient.getModelCatalogRevision() !== admittedRevision
        ) {
          throw recordingAccountChanged();
        }
        checkDestination(selection, key);
      });
      assertRecordingDestination();
      turnStartRequested = true;
      const startedTurn = assertCodexTurnStartResponse(
        await turnClient.request("turn/start", turnStartParams, {
          timeoutMs: params.timeoutMs,
          signal: runAbortController.signal,
          withCurrent: (write) =>
            runtime.nativeExecutionPolicy.admit(write, connection.withCurrent),
          assertCurrent: () => {
            assertTurnCurrent();
            assertRecordingDestination();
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
        }),
      );
      acceptedTurnId = startedTurn.turn.id;
      assertAccountCurrent = undefined;
      for (const input of turnStartParams.input) {
        if (input.type === "skill") {
          params.hostCapabilities.recordNativeSkillUse?.({
            path: input.path,
            activation: "command",
            toolName: "skill",
            toolCallId: acceptedTurnId,
          });
        }
      }
      if (prompt.contextHandoff) {
        emitContextHandoff({
          runId: params.runId,
          sessionKey: params.sessionKey,
          provider: params.provider,
          model: params.modelId,
          record: prompt.contextHandoff,
        });
      }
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
      return { turn: startedTurn, upstreamUserText };
    } catch (error) {
      if (
        acceptedTurnId ||
        (turnStartRequested && isCodexAppServerIndeterminateRequestCancellationError(error))
      ) {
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
