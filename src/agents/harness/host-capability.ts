import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getRuntimeConfigCapture } from "../../config/runtime-config-capture-state.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { resolveSessionFullAccessConsent } from "../../config/sessions/permission-selection.js";
import { findTranscriptEvent } from "../../config/sessions/session-transcript-match.js";
import { bindHarnessHookHistory } from "../../gateway/agent-hook-history-reader.js";
import { buildActiveNodeContextText } from "../../infra/active-node-context.js";
import { emitAgentRunOutputTokens } from "../../infra/agent-events.js";
import { getActiveDiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import { captureExecRequestCustody } from "../../infra/exec-request-context.js";
import {
  getInstallationTarget,
  withInstallationTarget,
} from "../../infra/installation-target-context.js";
import { registerMcpToolApprovalBinding } from "../../infra/mcp-tool-approval-binding.js";
import { prepareSystemRunMutableFileApproval } from "../../infra/system-run-approval-binding.js";
import { registerTurnObject } from "../../infra/turn-object-census.js";
import { buildAgentHookContextChannelFields } from "../../plugins/hook-agent-context.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import { readCommittedSteeredInputs } from "../../sessions/reply-operation-steered-input.js";
import { bindUserTurnTranscriptAnnotation } from "../../sessions/user-turn-transcript-annotation.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { isDeeplyFrozenPlainData } from "../../shared/immutable-data.js";
import {
  exactToolGrant,
  isExactToolGrant,
  projectToolGrant,
  readToolGrant,
} from "../../shared/tool-grant.js";
import { loadSkillLibrarySelection } from "../../skills/library/selection.js";
import {
  prepareSkillReadIndex,
  prepareSkillReadResources,
} from "../../skills/runtime/skill-read-index.js";
import type { SkillEntry } from "../../skills/types.js";
import {
  getAdmittedRunDelegatedAuthority,
  prepareSystemAgentRunAdmission,
  readAdmittedRunOperatorAuthority,
  retainAdmittedRunBeforeToolCallRecovery,
} from "../admitted-run-context.js";
import { createOpenClawCodingToolsInternalAsync } from "../agent-tools.async.js";
import {
  findSkillReadMatch,
  recordSkillUsed,
} from "../agent-tools.before-tool-call.diagnostics.js";
import { runBeforeToolCallHook } from "../agent-tools.before-tool-call.js";
import { createOpenClawCodingToolsInternal } from "../agent-tools.js";
import { log } from "../embedded-agent-runner/logger.js";
import { applyEmbeddedToolGrant } from "../embedded-agent-runner/run/attempt-tool-grant.js";
import { runBestEffortCallback } from "../embedded-agent-subscribe.callback.js";
import { prepareAgentExecScratch } from "../exec-scratch.js";
import { createCronScheduledToolProjection } from "../exec-tool-target-pinning.js";
import {
  ConversationScribeWork,
  createConversationScribeToolBindings,
} from "../knowledge-conversation-scribe.js";
import { resolvePermittedOperatorCyberAccessPrograms } from "../operator-access-program.js";
import { throwAgentRunRestartAbortReason } from "../run-termination.js";
import { resolveEffectiveSessionReadOnly } from "../session-permission-exec-mode.js";
import { readToolExecutionRefusal } from "../tool-effect-receipt.js";
import { createRuntimeToolMatcher } from "../tool-policy-match.js";
import { promptToolsAllowRestrictsTools } from "../tool-policy-scope.js";
import { canReadInstalledSkills, copyToolGrant } from "../tool-policy-shared.js";
import { isToolResultError } from "../tool-result-error.js";
import type { AnyAgentTool } from "../tools/common.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../tools/gateway-caller-context.js";
import {
  getCoreTtsToolResultMediaUrls,
  transferCoreTtsToolResultProvenance,
} from "../tools/tts-tool-result-provenance.js";
import { createGatewayApprovalBroker } from "./gateway-approval-broker.js";
import { bindHostToolSurface } from "./host-bound-tool.js";
import type { AgentHarnessHostCapabilityParams } from "./host-capability-internal.types.js";
import type {
  AgentHarnessHostCapabilities,
  HostToolSurfaceOptions,
} from "./host-capability-types.js";
import {
  bindHostContinuationRetryCount,
  captureRequiredWorkspaceToolFloor,
  captureHostToolPolicyConfigReader,
  prepareHostWorkspaceReadiness,
} from "./host-capability-workspace.js";
import { normalizeNativeOperationCwd, prepareAgentHarnessEnvironment } from "./host-environment.js";
import { bindHarnessMedia } from "./host-media.js";
import {
  registerAgentHarnessBeforeToolCallRetention,
  registerAgentHarnessScheduledToolProjectionCapability,
  createHarnessRecordingReader,
  registerAgentHarnessTtsProvenanceTransferCapability,
  resolveAgentQuestionAnswerAuthority,
  withAgentQuestionAnswerAuthority,
} from "./host-private-capabilities.js";
import {
  buildHarnessHostRequester,
  captureHarnessToolConstructionFacts,
} from "./host-requester.js";
import { bindBoundedSeed } from "./host-seed.js";
import { bindHostSkillCatalog, prepareHostSkillLibraryResources } from "./host-skills.js";
import { cloneHostSnapshot as cloneSnapshot } from "./host-snapshot.js";
import {
  bindHarnessHostSourceAuthority,
  createHarnessHostLifetime,
  bindHarnessModelExecution,
  bindHarnessNativeSpawnAuthority,
  retainHarnessSource,
} from "./host-source-authority.js";
import { openHarnessToolLoopback } from "./host-tool-loopback.js";
import { bindHarnessTrajectory } from "./host-trajectory.js";
import { createSessionNodeAuthorities } from "./node-execution-authority.js";
import { runWithPromptToolNarrowingSettlement } from "./prompt-tool-narrowing.js";

export function createAgentHarnessHostCapabilities(params: AgentHarnessHostCapabilityParams) {
  const attempt = params.attempt;
  const readToolPolicyConfig = captureHostToolPolicyConfigReader(attempt);
  let toolPolicyScope: "conversation" | "turn" | undefined;
  let childToolPolicyScope: "conversation" | "restricted-conversation" | undefined;
  const sessionEventSteerEligibility = { eligible: false, narrowed: false };
  const prepareContinuationRetryCount = attempt.prepareContinuationRetryCount;
  const requestCustody = captureExecRequestCustody(attempt);
  const runtimePluginToolGrant = attempt.runtimePluginToolGrant
    ? Object.freeze({
        pluginId: attempt.runtimePluginToolGrant.pluginId,
        toolNames: Object.freeze([...attempt.runtimePluginToolGrant.toolNames]),
      })
    : undefined;
  const toolConstructionFacts = captureHarnessToolConstructionFacts(attempt);
  const { sessionId: attemptSessionId, fullAccessConsentSessionId } = attempt;
  const nativeTools = params.nativeTools && Object.freeze([...params.nativeTools]);
  const runGrant = copyToolGrant(readToolGrant(attempt));
  const loopbackAttempt = Object.freeze({ ...attempt, ...projectToolGrant(runGrant) });
  const workSignal = getAsyncWorkSignal();
  const computerInventory = { current: undefined };
  const attemptSignal = attempt.abortSignal;
  const installationTarget = getInstallationTarget();
  const { sessionKey, onAgentEvent } = attempt;
  const requiredNodeCommands = new Set(params.requiredNodeCommands);
  const nativeModelPolicySupported = params.nativeModelPolicySupport === "exact";
  const denyToolCalls = params.toolCalls === "deny";
  const operationalRunInstance = attempt.admittedRunContext.operationalRunInstance;
  const delegatedAuthority = getAdmittedRunDelegatedAuthority(attempt.admittedRunContext);
  const requesterProfileId = readAdmittedRunOperatorAuthority(
    attempt.admittedRunContext,
  )?.profileId;
  if (!delegatedAuthority) {
    throw new Error("agent harness host capability requires active admitted run authority");
  }
  const { lifecycleGeneration } = delegatedAuthority;
  const { runId } = delegatedAuthority.operationalRunInstance;
  const coreTtsToolResults = new WeakSet<object>();
  const lifetime = createHarnessHostLifetime(
    !attempt.sessionManager && attempt.sessionPersistence !== "detached"
      ? operationalRunInstance
      : undefined,
  );
  const inheritedCaller = getGatewayToolCallerIdentity();
  const sourceCaller =
    inheritedCaller?.operationalRunInstance === operationalRunInstance
      ? inheritedCaller
      : undefined;
  let personalToolParticipants = sourceCaller?.personalToolParticipants;
  const inactiveError = (message: string) => {
    throwAgentRunRestartAbortReason(
      attemptSignal?.aborted ? attemptSignal.reason : workSignal?.reason,
    );
    return new Error(message);
  };
  const boundGatewayContext = getGatewayContextResolver(attempt.admittedRunContext);
  const assertActive = bindHarnessHostSourceAuthority({
    attempt,
    sourceCaller,
    isActive: () => !lifetime.signal.aborted,
    isGatewayCurrent: () =>
      !boundGatewayContext || callerIdentity?.gatewayContextResolver?.() !== undefined,
    inactiveError,
  });
  const userTurnEntryId = () =>
    !loopbackAttempt.suppressNextUserMessagePersistence && loopbackAttempt.trigger !== "memory"
      ? loopbackAttempt.userTurnTranscriptRecorder?.getAdmissionReceipt()?.entryId
      : undefined;
  const getCurrentUserMessages = () => {
    if (loopbackAttempt.skipPreparedUserTurnMessage || loopbackAttempt.trigger === "memory") {
      return [];
    }
    const opener = loopbackAttempt.userTurnTranscriptRecorder?.getPersistedMessage?.();
    return [
      ...(opener ? [opener] : []),
      ...readCommittedSteeredInputs(loopbackAttempt.replyOperation),
    ];
  };
  const callerSource = {
    agentId: attempt.agentId,
    sessionKey: attempt.sessionKey,
    userTurnEntryId: userTurnEntryId(),
    runtimePolicySessionKey: attempt.sandboxSessionKey,
    turnSourceChannel: attempt.messageChannel ?? attempt.messageProvider,
    turnSourceTo: attempt.currentMessagingTarget ?? attempt.currentChannelId,
    turnSourceAccountId: attempt.agentAccountId,
    turnSourceThreadId: attempt.currentThreadTs,
  };
  const callerIdentity = createAdmittedGatewayToolCallerIdentity({
    ...callerSource,
    admittedRunContext: attempt.admittedRunContext,
    receiptAuthority: assertActive,
    approvalSignals: [lifetime.signal, ...(attemptSignal ? [attemptSignal] : [])],
  });
  const workspaceReadiness = prepareHostWorkspaceReadiness(sessionKey, assertActive);
  const observeCoreTtsToolResult = (result: unknown) => {
    if (typeof result === "object" && result !== null && getCoreTtsToolResultMediaUrls(result)) {
      coreTtsToolResults.add(result);
    }
  };
  const requester = buildHarnessHostRequester(attempt);
  const config =
    attempt.config &&
    !(getRuntimeConfigCapture(attempt.config) && isDeeplyFrozenPlainData(attempt.config))
      ? cloneSnapshot(attempt.config)
      : attempt.config;
  const conversationScribe =
    attempt.toolBindings?.knowledge_scribe === "conversations"
      ? (attempt.completionCheck?.conversationScribe ??
        (sessionKey && attempt.prompt
          ? ConversationScribeWork.fromPrompt(
              sessionKey,
              attempt.prompt,
              config?.agents?.defaults?.userTimezone,
              undefined,
              typeof attempt.toolBindings?.knowledge_scribe_started_at === "number"
                ? attempt.toolBindings.knowledge_scribe_started_at
                : undefined,
            )
          : undefined))
      : undefined;
  if (conversationScribe && attempt.completionCheck) {
    attempt.completionCheck.conversationScribe ??= conversationScribe;
  }
  const hostSandboxEnabled = attempt.sandbox?.enabled === true;
  const requiredWorkspace = captureRequiredWorkspaceToolFloor(attempt, params.pluginId, config);
  const capturedWorkspaceOptions = requiredWorkspace?.apply();
  const media = bindHarnessMedia({
    attempt,
    inputAudio: params.inputAudio,
    config,
    assertActive,
    signal: lifetime.signal,
  });
  const recorder = attempt.userTurnTranscriptRecorder;
  const sessionTarget = attempt.sessionTarget ? cloneSnapshot(attempt.sessionTarget) : undefined;
  const annotateCurrentUserTurn =
    attempt.userTurnTranscriptRecorder &&
    attempt.sessionTarget &&
    attempt.agentId &&
    attempt.sessionId &&
    attempt.sessionKey &&
    attempt.sessionTarget.storePath &&
    !attempt.suppressNextUserMessagePersistence &&
    attempt.trigger !== "memory"
      ? bindUserTurnTranscriptAnnotation({
          recorder: attempt.userTurnTranscriptRecorder,
          target: {
            ...attempt.sessionTarget,
            agentId: attempt.agentId,
            sessionId: attempt.sessionId,
            sessionKey: attempt.sessionKey,
            storePath: attempt.sessionTarget.storePath,
          },
          runId: attempt.runId,
          config,
          abortSignal: lifetime.bindAbortSignal(attempt.abortSignal),
          assertCurrent: () => {
            assertActive();
            if (
              attempt.userTurnTranscriptRecorder !== recorder ||
              !isDeepStrictEqual(attempt.sessionTarget, sessionTarget) ||
              (sessionTarget?.agentId !== undefined && sessionTarget.agentId !== attempt.agentId) ||
              (sessionTarget?.sessionId !== undefined &&
                sessionTarget.sessionId !== attempt.sessionId) ||
              (sessionTarget?.sessionKey !== undefined &&
                sessionTarget.sessionKey !== attempt.sessionKey)
            ) {
              throw new Error("native prompt annotation lost its source execution claim");
            }
          },
        })
      : undefined;
  const skillsSnapshot = attempt.skillsSnapshot ? cloneSnapshot(attempt.skillsSnapshot) : undefined;
  if (skillsSnapshot) {
    prepareSkillReadIndex(skillsSnapshot);
  }
  const getInstalledSkills = bindHostSkillCatalog({
    snapshot: skillsSnapshot,
    workspaceDir:
      capturedWorkspaceOptions?.workspaceDir ??
      attempt.bootstrapWorkspaceDir ??
      attempt.workspaceDir ??
      attempt.cwd ??
      process.cwd(),
    sandbox: requiredWorkspace ? capturedWorkspaceOptions?.sandbox : attempt.sandbox,
    requiredRoot: requiredWorkspace?.root,
    readable:
      attempt.operation !== "settled-tool-finalization" &&
      canReadInstalledSkills(attempt.toolExecutionAllow),
    assertCurrent: assertActive,
  });
  const preparedRunEnvironment = prepareAgentHarnessEnvironment({
    config,
    agentId: attempt.agentId,
    sessionKey: attempt.sessionKey,
    sandboxAgentId: attempt.sandboxAgentId,
    installationTarget,
  });
  const skillUsagePaths = attempt.sandbox?.skillUsagePaths
    ? cloneSnapshot(attempt.sandbox.skillUsagePaths)
    : undefined;
  const hookContext = Object.freeze({
    ...(attempt.agentId ? { agentId: attempt.agentId } : {}),
    ...(config ? { config } : {}),
    ...(attempt.cwd ? { cwd: attempt.cwd } : {}),
    ...(attempt.workspaceDir ? { workspaceDir: attempt.workspaceDir } : {}),
    ...(attempt.sessionKey ? { sessionKey: attempt.sessionKey } : {}),
    ...(attempt.sessionId ? { sessionId: attempt.sessionId } : {}),
    runId: attempt.runId,
    ...buildAgentHookContextChannelFields(attempt),
    ...(Object.keys(requester).length > 0 ? { requester: Object.freeze(requester) } : {}),
    ...(getActiveDiagnosticTraceContext() ? { trace: getActiveDiagnosticTraceContext() } : {}),
    ...(skillsSnapshot ? { skillsSnapshot } : {}),
    ...(skillUsagePaths ? { skillUsagePaths } : {}),
    ...(attempt.onToolOutcome ? { onToolOutcome: attempt.onToolOutcome } : {}),
    ...(attempt.allocateToolOutcomeOrdinal
      ? { allocateToolOutcomeOrdinal: attempt.allocateToolOutcomeOrdinal }
      : {}),
    ...(attempt.sandbox?.enabled &&
    attempt.sandbox.workspaceAccess === "rw" &&
    attempt.sandbox.fsBridge
      ? {
          sandbox: Object.freeze({
            root: attempt.sandbox.workspaceDir,
            bridge: attempt.sandbox.fsBridge,
          }),
        }
      : {}),
    trigger: attempt.trigger,
    approvalReviewerDeviceId: attempt.approvalReviewerDeviceId,
    turnSourceChannel: attempt.messageChannel ?? attempt.messageProvider,
    turnSourceTo: attempt.currentMessagingTarget ?? attempt.currentChannelId,
    turnSourceAccountId: attempt.agentAccountId,
    turnSourceThreadId: attempt.currentThreadTs,
  });
  const withCaller = async <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> =>
    await withGatewayToolCallerIdentity(
      callerIdentity && signal
        ? {
            ...callerIdentity,
            approvalSignals: [...(callerIdentity.approvalSignals ?? []), signal],
          }
        : callerIdentity,
      run,
    );
  const approvalBroker = createGatewayApprovalBroker({
    pluginId: params.pluginId,
    assertActive,
    withCaller,
  });
  const hookContextForOperation = (operation?: Readonly<{ cwd?: string }>) => {
    const cwd =
      operation?.cwd !== undefined
        ? normalizeNativeOperationCwd(operation.cwd, hookContext.cwd)
        : undefined;
    return cwd ? Object.freeze({ ...hookContext, cwd }) : hookContext;
  };
  const runBeforeToolCallWithAssertion = async (
    assertCurrent: () => void,
    {
      nativeOperation,
      approvalMode,
      ...request
    }: Parameters<AgentHarnessHostCapabilities["runBeforeToolCall"]>[0],
  ) => {
    assertCurrent();
    if (denyToolCalls) {
      return {
        blocked: true as const,
        kind: "veto" as const,
        reason: "Tool calls are denied for this side question.",
      };
    }
    if (workspaceReadiness.beforeToolCall) {
      await workspaceReadiness.beforeToolCall(request, assertCurrent);
    }
    const hostApprovalMode = approvalMode === "defer" ? "defer" : "request";
    const actionHookContext = hookContextForOperation(nativeOperation);
    const result = await runBeforeToolCallHook({
      ...request,
      approvalMode: hostApprovalMode,
      ctx: actionHookContext,
    });
    assertCurrent();
    return result;
  };
  const runBeforeToolCall: AgentHarnessHostCapabilities["runBeforeToolCall"] = async (request) =>
    await withCaller(
      async () => await runBeforeToolCallWithAssertion(assertActive, request),
      request.signal,
    );
  registerAgentHarnessBeforeToolCallRetention(runBeforeToolCall, () => {
    const recovery = retainAdmittedRunBeforeToolCallRecovery(attempt.admittedRunContext);
    if (!recovery) {
      return undefined;
    }
    const assertRecoveryActive = () => {
      if (
        attempt.abortSignal?.aborted ||
        attempt.admittedRunContext.operationalRunInstance !== operationalRunInstance ||
        (boundGatewayContext && callerIdentity?.gatewayContextResolver?.() === undefined)
      ) {
        throw inactiveError("agent harness retained host policy is no longer active");
      }
      recovery.assertActive();
    };
    return {
      assertActive: assertRecoveryActive,
      release: recovery.release,
      runBeforeToolCall: async (request) =>
        await runBeforeToolCallWithAssertion(assertRecoveryActive, request),
      withApproval: async (signal, run) => {
        if (!callerIdentity || sourceCaller?.workerTurnClaim || denyToolCalls) {
          return undefined;
        }
        const assertCurrent = () => {
          signal.throwIfAborted();
          assertRecoveryActive();
        };
        assertCurrent();
        const admission = prepareSystemAgentRunAdmission(
          config ?? {},
          `native-approval:${randomUUID()}`,
          callerIdentity.agentId,
          "native-child-approval",
          assertCurrent,
          callerIdentity.operatorAuthority,
        );
        try {
          const admittedRunContext = await admission.admit("plugin-harness");
          bindGatewayContextResolver(admittedRunContext, callerIdentity.gatewayContextResolver);
          const caller = createAdmittedGatewayToolCallerIdentity({
            ...callerSource,
            admittedRunContext,
            approvalSignals: [signal],
          });
          return await withGatewayToolCallerIdentity(caller, () =>
            run({
              ...createGatewayApprovalBroker({
                pluginId: params.pluginId,
                assertActive: admission.assertCurrent,
                withCaller: (operation) => operation(),
              }),
              assertActive: admission.assertCurrent,
              prepareMutableFileApproval: prepareSystemRunMutableFileApproval,
              runBeforeToolCall: (request) =>
                runBeforeToolCallWithAssertion(admission.assertCurrent, request),
            }),
          );
        } finally {
          admission.close();
        }
      },
    };
  });

  const scheduledToolSources = new WeakMap<
    AnyAgentTool,
    Readonly<{ targetTool: "exec" | "process"; execute: AnyAgentTool["execute"] }>
  >();
  const bindTools = (
    tools: AnyAgentTool[],
    options: Readonly<{ cwd?: string }> | undefined,
    observeResult: (result: unknown, toolName: string) => void,
  ) =>
    bindHostToolSurface(tools, {
      assertActive,
      observeResult,
      callerIdentity,
      hookContext: hookContextForOperation(options),
      toolMetadata: lifetime.toolMetadata,
      abortSignal: lifetime.bindAbortSignal(attempt.abortSignal),
      workspaceReadiness: workspaceReadiness.readiness,
    });
  const bindModelExecution: AgentHarnessHostCapabilities["bindModelExecution"] =
    nativeModelPolicySupported
      ? (model) => bindHarnessModelExecution(attempt.admittedRunContext, model, assertActive)
      : undefined;
  const skillResourceSnapshot = (options: HostToolSurfaceOptions) =>
    !requiredWorkspace &&
    !hostSandboxEnabled &&
    !options?.sandbox?.enabled &&
    options?.includeCoreTools !== false &&
    options?.toolConstructionPlan?.includeBaseCodingTools !== false
      ? skillsSnapshot
      : undefined;
  const recordingReader =
    params.readAudio && params.pluginId === "codex"
      ? createHarnessRecordingReader(assertActive)
      : undefined;
  const toolConstructionInputs = (
    options: HostToolSurfaceOptions,
    libraryEntries: readonly SkillEntry[],
    nativeLocalExecution?: true,
    assertCurrent: () => void = assertActive,
    readDelegationConfig = readToolPolicyConfig(options),
  ) => {
    assertCurrent();
    let history: AnyAgentTool | undefined;
    const conversationScribeToolBindings = conversationScribe
      ? createConversationScribeToolBindings(
          () => conversationScribe,
          () => history,
        )
      : undefined;
    const effectiveOptions = { ...options, ...requiredWorkspace?.apply(options) };
    const policy = effectiveOptions.sessionPermissionPolicy;
    const resourceSnapshot = skillResourceSnapshot(options);
    const exact = isExactToolGrant(runGrant)
      ? exactToolGrant(
          runGrant.allow.filter(createRuntimeToolMatcher(effectiveOptions.runtimeToolAllowlist)),
        )
      : undefined;
    return {
      capture: (tools: AnyAgentTool[]) => {
        if (conversationScribe) {
          history = tools.find((tool) => tool.name === "sessions_history");
        }
        return tools;
      },
      options: {
        ...effectiveOptions,
        onReadAudio: recordingReader?.capture,
        ...(exact && { runtimeToolAllowlist: exact.allow, exactToolGrant: exact }),
        readDelegationConfig,
        ...toolConstructionFacts,
        sessionSendPermissionPolicy: policy && {
          ...policy,
          fullAccessConsentSessionId: resolveSessionFullAccessConsent({
            sessionId: attemptSessionId,
            permissionMode: policy.mode,
            fullAccessConsentSessionId,
          }),
        },
        githubPublicationConfigurationAware: undefined,
        exec: { ...effectiveOptions.exec, preparedRunEnvironment },
        ...(conversationScribeToolBindings
          ? {
              toolBindings: {
                ...effectiveOptions.toolBindings,
                knowledge_scribe: "conversations",
                ...conversationScribeToolBindings,
              },
            }
          : {}),
        runtimePluginToolGrant,
        toolPolicyScope,
        childToolPolicyScope: () => childToolPolicyScope,
        sessionEventSteerEligible: sessionEventSteerEligibility.eligible
          ? () => sessionEventSteerEligibility.eligible
          : undefined,
        sessionEventSteerNarrowed: () => sessionEventSteerEligibility.narrowed,
        skillsSnapshot: options?.skillsSnapshot ?? skillsSnapshot,
        installedSkills: getInstalledSkills(
          effectiveOptions.sandbox,
          effectiveOptions.sessionPermissionPolicy?.root,
        ),
        skillUsagePaths: options?.skillUsagePaths ?? skillUsagePaths,
        operationalRunInstance,
        pluginExecutionAuthority: callerIdentity?.operatorAuthority,
        pluginExecutionSkillsSnapshot: skillsSnapshot,
        assertInvocationCurrent: assertCurrent,
        prepareHostFileMutation: assertActive.prepareSessionSourceStorageEffect,
        nativeHarnessExecution: !denyToolCalls ? nativeLocalExecution : undefined,
        unverifiedExecutionPolicy: true as const,
      },
      skillReadResources: prepareSkillReadResources(resourceSnapshot, libraryEntries),
    };
  };
  const bindCreatedTools = (
    sourceTools: AnyAgentTool[],
    bindingOptions: Readonly<{ cwd?: string }> | undefined,
    selection: ReturnType<typeof exactToolGrant> | undefined,
  ) => {
    const tools = bindTools(
      applyEmbeddedToolGrant(sourceTools, selection),
      bindingOptions,
      (result, toolName) => {
        observeCoreTtsToolResult(result);
        conversationScribe?.observe(
          toolName,
          result,
          readToolExecutionRefusal(result) !== undefined || isToolResultError(result),
        );
      },
    );
    for (const tool of tools) {
      if (tool.name === "exec" || tool.name === "process") {
        scheduledToolSources.set(tool, { targetTool: tool.name, execute: tool.execute });
      }
    }
    registerTurnObject("prepared_tools", tools);
    return tools;
  };
  const withToolConstructionScope = <T>(run: () => T): T =>
    withAgentQuestionAnswerAuthority(resolveAgentQuestionAnswerAuthority(capabilities), () =>
      withInstallationTarget(installationTarget, run),
    );
  const capabilities: AgentHarnessHostCapabilities = Object.freeze({
    kind: "agent-harness-host-capability" as const,
    version: 1 as const,
    readOnly: resolveEffectiveSessionReadOnly({
      sessionPermissionPolicy: attempt.permissionMode
        ? { mode: attempt.permissionMode }
        : undefined,
      participationCeiling: readAdmittedRunOperatorAuthority(attempt.admittedRunContext)
        ?.participationCeiling,
    }),
    assertActive,
    ...bindHostContinuationRetryCount(prepareContinuationRetryCount, assertActive),
    captureRequestCustody: () => {
      assertActive();
      return requestCustody;
    },
    ...(workspaceReadiness.capability ? { workspaceReadiness: workspaceReadiness.capability } : {}),
    get assertNativeSubagentSpawnAllowed() {
      return bindHarnessNativeSpawnAuthority(personalToolParticipants, assertActive);
    },
    ...(bindModelExecution ? { bindModelExecution } : {}),
    cyberAccessPrograms: Object.freeze(
      resolvePermittedOperatorCyberAccessPrograms(
        readAdmittedRunOperatorAuthority(attempt.admittedRunContext),
      ),
    ),
    retainSourceAuthority: () =>
      retainHarnessSource(attempt.admittedRunContext, assertActive, nativeModelPolicySupported),
    reportOutputTokens: (outputTokens, totalTokens) => {
      assertActive.assertScopeCurrent();
      const data = emitAgentRunOutputTokens({
        runId,
        lifecycleGeneration,
        sessionKey,
        outputTokens,
        totalTokens,
      });
      if (data && onAgentEvent) {
        runBestEffortCallback({
          label: "usage agent event",
          log,
          callback: () => onAgentEvent({ stream: "usage", data }),
        });
      }
    },
    ...(annotateCurrentUserTurn ? { annotateCurrentUserTurn } : {}),
    ...media.capabilities,
    ...bindBoundedSeed(attempt, assertActive, withCaller, lifetime.signal, media),
    findAcpRequest: async (requestId?: string, signal?: AbortSignal) => {
      assertActive();
      const { agentId, sessionId } = attempt;
      if (!sessionId) {
        throw new Error("ACP request lookup requires a session");
      }
      const storePath = resolveSessionStorePathCore(config?.session?.store, { agentId });
      const scope = { agentId, sessionId, sessionKey: attempt.sessionKey, storePath };
      const match = { kind: "acp-request", requestId } as const;
      return (await findTranscriptEvent(scope, match, signal))?.event;
    },
    ...bindHarnessTrajectory(attempt, assertActive.assertScopeCurrent),
    preparedEnvironment: () => {
      assertActive.assertScopeCurrent();
      return preparedRunEnvironment;
    },
    prepareLocalExecScratch: ({ cwd }) => {
      assertActive();
      return prepareAgentExecScratch(cwd);
    },
    activeComputerContext: () => {
      assertActive();
      return buildActiveNodeContextText(requesterProfileId);
    },
    bindToolSurface: (tools, options) => bindTools(tools, options, () => {}),
    /** @deprecated Await createToolSurfaceAsync for worker-backed tool construction. Removal is pending until published plugins have migrated. */
    createToolSurface: (options, bindingOptions) => {
      warnPluginSdkDeprecation({
        family: "agent-harness-host",
        method: "createToolSurface",
        replacement: "createToolSurfaceAsync",
        compatibility: "Synchronous tool construction retains its pinned skill resources.",
      });
      const inputs = toolConstructionInputs(
        options,
        loadSkillLibrarySelection(skillResourceSnapshot(options)?.librarySelections ?? []),
        bindingOptions?.nativeLocalExecution,
      );
      return inputs.capture(
        bindCreatedTools(
          withToolConstructionScope(() =>
            createOpenClawCodingToolsInternal(inputs.options, inputs.skillReadResources),
          ),
          bindingOptions,
          inputs.options.exactToolGrant,
        ),
      );
    },
    createToolSurfaceAsync: async (options, bindingOptions) => {
      const readDelegationConfig = readToolPolicyConfig(options);
      const librarySelections = skillResourceSnapshot(options)?.librarySelections ?? [];
      const library = librarySelections.length
        ? await prepareHostSkillLibraryResources(librarySelections, assertActive)
        : undefined;
      const inputs = toolConstructionInputs(
        options,
        library?.entries ?? [],
        bindingOptions?.nativeLocalExecution,
        library?.assertCurrent,
        readDelegationConfig,
      );
      const sourceTools = await withToolConstructionScope(() =>
        createOpenClawCodingToolsInternalAsync(
          inputs.options,
          inputs.skillReadResources,
          undefined,
          undefined,
          {
            computerInventory,
            assertCurrent: library?.assertCurrent ?? assertActive,
            signal: lifetime.bindAbortSignal(attemptSignal),
          },
        ),
      );
      return inputs.capture(
        bindCreatedTools(sourceTools, bindingOptions, inputs.options.exactToolGrant),
      );
    },
    openToolLoopback: async (requested) => {
      assertActive();
      const { hostOwnedTools, excludedTools, toolCallsAllowed } = requested ?? {};
      const options = {
        hostOwnedTools: hostOwnedTools && [...hostOwnedTools],
        excludedTools: excludedTools && [...excludedTools],
        ...(toolCallsAllowed ? { toolCallsAllowed } : {}),
      };
      if (denyToolCalls || requiredWorkspace) {
        return undefined;
      }
      await workspaceReadiness.capability?.waitUntilReady();
      const loopback = await withCaller(() =>
        openHarnessToolLoopback({
          attempt: loopbackAttempt,
          config,
          assertActive,
          signal: lifetime.bindAbortSignal(attemptSignal),
          questionAnswerAuthority: resolveAgentQuestionAnswerAuthority(capabilities),
          skillsSnapshot,
          userTurnEntryId: userTurnEntryId(),
          getCurrentUserMessages,
          nativeTools,
          options,
        }),
      );
      if (loopback && conversationScribe) {
        conversationScribe.explicitPages = true;
      }
      return loopback;
    },
    prepareMutableFileApproval: async (request) => {
      assertActive();
      const prepared = await prepareSystemRunMutableFileApproval(request);
      assertActive();
      if (!prepared.ok) {
        return prepared;
      }
      return Object.freeze({
        ok: true,
        requiresOneShot: prepared.requiresOneShot,
        revalidate: async () => {
          assertActive();
          const current = await prepared.revalidate();
          assertActive();
          return current;
        },
      });
    },
    runBeforeToolCall,
    recordNativeSkillUse: (use) => {
      if (lifetime.signal.aborted) {
        return;
      }
      const ctx = hookContextForOperation(use.cwd === undefined ? undefined : { cwd: use.cwd });
      const match = findSkillReadMatch(use.path, ctx);
      if (match) {
        recordSkillUsed({
          ctx,
          match: { ...match, activation: use.activation },
          toolName: use.toolName,
          toolCallId: use.toolCallId,
        });
      }
    },
    requestApproval: async (request) => {
      assertActive();
      request.signal?.throwIfAborted();
      const releaseMcpBinding =
        request.mcpTool && request.toolCallId && request.isMcpToolApprovalActive && attempt.agentId
          ? registerMcpToolApprovalBinding({
              authority: delegatedAuthority,
              agentId: attempt.agentId,
              toolCallId: request.toolCallId,
              ...request.mcpTool,
              isActive: () => {
                assertActive();
                return !request.signal?.aborted && request.isMcpToolApprovalActive!();
              },
            })
          : undefined;
      try {
        return await approvalBroker.requestApproval(request);
      } finally {
        releaseMcpBinding?.();
      }
    },
    waitForApproval: approvalBroker.waitForApproval,
  });
  const historyTarget = attempt.preparedSessionTarget?.target ?? attempt.sessionTarget;
  if (
    historyTarget &&
    attempt.sessionPersistence !== "detached" &&
    (!attempt.sessionManager || attempt.sessionManager.getSessionTarget())
  ) {
    bindHarnessHookHistory(assertActive, historyTarget, lifetime.signal, attemptSignal);
  }
  registerAgentHarnessScheduledToolProjectionCapability({
    hostCapabilities: capabilities,
    ownerPluginId: params.pluginId,
    create: (sourceTool, projection) => {
      assertActive();
      const source = scheduledToolSources.get(sourceTool);
      if (
        !source ||
        sourceTool.name !== source.targetTool ||
        sourceTool.execute !== source.execute
      ) {
        throw new Error("scheduled tool projection source was not created by this host capability");
      }
      return createCronScheduledToolProjection(
        sourceTool,
        assertActive,
        source.targetTool,
        projection,
      );
    },
  });
  recordingReader?.bind(capabilities);
  registerAgentHarnessTtsProvenanceTransferCapability({
    hostCapabilities: capabilities,
    ownerPluginId: params.pluginId,
    transfer: (toolResult, attemptResult, eligibleMediaUrls) => {
      assertActive();
      if (
        typeof toolResult !== "object" ||
        toolResult === null ||
        !coreTtsToolResults.has(toolResult)
      ) {
        return attemptResult;
      }
      return transferCoreTtsToolResultProvenance(
        toolResult,
        attemptResult,
        eligibleMediaUrls,
        operationalRunInstance,
      );
    },
  });
  return {
    capabilities,
    setInputAttachmentReadAllowed: media.setInputAttachmentReadAllowed,
    setToolPolicyScope: (
      scope: "conversation" | "turn" | undefined,
      steerEligible?: boolean,
      childScope?: "conversation" | "restricted-conversation",
    ) => {
      toolPolicyScope = scope;
      childToolPolicyScope = scope === "conversation" ? childScope : undefined;
      sessionEventSteerEligibility.eligible = scope === "conversation" && steerEligible === true;
      sessionEventSteerEligibility.narrowed = false;
    },
    runWithScope: async <T>(run: () => Promise<T>) => {
      const preparedCaller = getGatewayToolCallerIdentity();
      if (preparedCaller?.operationalRunInstance === operationalRunInstance) {
        personalToolParticipants ??= preparedCaller.personalToolParticipants;
        if (callerIdentity && personalToolParticipants) {
          callerIdentity.personalToolParticipants = personalToolParticipants;
        }
      }
      const { release, ...nodeAuthorities } = await createSessionNodeAuthorities(
        attempt,
        params.pluginId,
        requiredNodeCommands,
        assertActive,
        lifetime.bindAbortSignal(attempt.abortSignal),
      );
      try {
        return await withPluginRuntimeGatewayRequestScope(
          {
            isWebchatConnect: () => false,
            ...getPluginRuntimeGatewayRequestScope(),
            ...nodeAuthorities,
          },
          () =>
            runWithPromptToolNarrowingSettlement((promptToolsAllow) => {
              if (promptToolsAllowRestrictsTools(promptToolsAllow)) {
                sessionEventSteerEligibility.eligible = false;
                sessionEventSteerEligibility.narrowed = true;
                childToolPolicyScope = undefined;
              }
            }, run),
        );
      } finally {
        release?.();
      }
    },
    close: lifetime.bindCapabilities(capabilities),
  };
}
