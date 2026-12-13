import { randomUUID } from "node:crypto";
import { SKILL_RESOURCE_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/skill-resources.js";
import { WORKER_LOCAL_MCP_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_MODEL_OBSERVATION_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/worker-model-observation.js";
import { WORKER_TURN_ADMISSION_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/worker-turn-admission.js";
import { readAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { isAgentToolExecutionAvailable } from "../../agents/agent-tool-availability.js";
import { createOpenClawCodingToolsInternalAsync } from "../../agents/agent-tools.async.js";
import { applyFinalEffectiveToolPolicy } from "../../agents/embedded-agent-runner/effective-tool-policy.js";
import { resolveEmbeddedAttemptMemoryAudience } from "../../agents/embedded-agent-runner/run/attempt-memory-audience.js";
import { applyEmbeddedAttemptToolsAllow } from "../../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { gateEmbeddedAttemptToolsAllow } from "../../agents/embedded-agent-runner/run/attempt-tools-allow-gate.js";
import { admitEmbeddedContextEngine } from "../../agents/embedded-agent-runner/run/context-engine-admission.js";
import { assertAgentHarnessRunAdmission } from "../../agents/embedded-agent-runner/run/session-bootstrap.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { acquireAgentRunPreparedModelRuntime } from "../../agents/prepared-model-runtime.js";
import { listsFixedToolSet } from "../../agents/tool-search-config.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import { createSkillLibraryTool } from "../../agents/tools/skill-library-tool.js";
import { registerAgentRunDelegatedAuthorityClosedHandler } from "../../infra/agent-run-registry.js";
import {
  captureExecRequestContext,
  currentExecRequestOwners,
  getExecRequestAccessLossLineage,
  type ExecRequestWorkerTarget,
} from "../../infra/exec-request-context.js";
import { logWarn } from "../../logger.js";
import { resolveLoadedMemoryProviderKind } from "../../plugins/memory-state.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { prepareSkillResourceDelivery } from "../../skills/runtime/resources.js";
import { parseWorkerLaunchPlan } from "../../worker/launch-descriptor.js";
import { WORKER_PROVIDER_REPLAY_LOCAL_RETRY_MESSAGE } from "../../worker/transcript-message.js";
import { createWorkerPlacementTools } from "../../worker/worker-placement-tools.js";
import { prepareAgentRuntimeIdentityTokenSigner } from "../agent-runtime-identity-token.js";
import { readGitHubPublicationFact } from "../github-publication-discovery.js";
import { requireCurrentWorkerTurnEnvironment, StaleWorkerBuildError } from "./admission.js";
import { workerInferencePlacement } from "./inference-placement.js";
import { sameWorkerSessionTurnClaim } from "./placement-record.js";
import { isWorkerEnvironmentAttachedTo } from "./placement-target.js";
import {
  bindWorkerTurnCapabilities,
  assertWorkerTurnInputAdmitted,
  getWorkerTurnToolSurface,
} from "./placement-turn-claim-events.js";
import { WorkerRunnerCapacityError } from "./tunnel-contract.js";
import {
  loadWorkerConfiguredMcpTools,
  selectWorkerMcpAppGrant,
  type WorkerConfiguredMcpTools,
} from "./worker-configured-mcp.js";
import { prepareWorkerDesktopLaunchPlan } from "./worker-desktop-launch-plan.js";
import { prepareWorkerExecApproval } from "./worker-exec-approval.js";
import type { WorkerGatewayToolRuntime } from "./worker-gateway-tool-contract.js";
import { createWorkerGatewayToolRuntime } from "./worker-gateway-tool-runtime.js";
import { bindWorkerGitHubTurn } from "./worker-github-binding.js";
import { createWorkerModelObserver } from "./worker-model-observer.js";
import { createWorkerReplyMedia } from "./worker-reply-media.js";
import { bindWorkerTurnPlacementToolAdmission } from "./worker-tool-admission.js";
import { resolveWorkerToolAuthority } from "./worker-tool-authority.js";
import { releaseClaimIfOwned, waitForTurnOperation } from "./worker-turn-admission.js";
import {
  WorkerTurnExecutionError,
  type WorkerTurnEnvironmentService,
} from "./worker-turn-failure.js";
import { prepareWorkerTurnMedia } from "./worker-turn-media.js";
import {
  assertWorkerLocalInference,
  prepareWorkerTurnModel,
  workerTurnRuntimeLeaseOptions,
} from "./worker-turn-model.js";
import {
  assertSupportedTurn,
  captureWorkerTurnInputAuthority,
  finalizeWorkerTurnResult,
  emitProviderReplayRejected,
  fitLaunchDescriptorWithRuntimeIdentity,
  prepareWorkerAgentRuntimeIdentity,
  prepareWorkerExecutionAssignment,
  windowInitialMessages,
} from "./worker-turn-payload.js";
import { prepareWorkerTurnPrompt, WORKER_CONTEXT_ENGINE_HOST } from "./worker-turn-prompt.js";
import {
  filterWorkerPlacementTools,
  prepareWorkerLaunchTools,
  retainWorkerTurnTools,
} from "./worker-turn-tool-surface.js";
import { resolveWorkerTurnTranscriptTarget } from "./worker-turn-transcript-target.js";
import {
  createWorkerTurnInputAdmission,
  gateWorkerTurnInput,
  persistWorkerTurnInput,
  readWorkerTurnInputContext,
} from "./worker-turn-user-message.js";
import {
  type executeRemoteExecTurn,
  recoverWorkspaceBeforeTurn,
} from "./workspace-result-finalize.js";

export async function executeWorkerTurn(
  params: Omit<Parameters<typeof executeRemoteExecTurn>[0], "environments" | "runLocal"> & {
    environments: WorkerTurnEnvironmentService;
    assertRunCurrent: () => void;
    onTerminal: () => void;
    onReply: (result: EmbeddedAgentRunResult) => void;
  },
) {
  const { placement, turn: input } = params;
  await using preparedRuntime = await acquireAgentRunPreparedModelRuntime(
    {
      config: input.config ?? {},
      agentId: placement.agentId,
      agentDir: input.agentDir ?? resolveAgentDir(input.config ?? {}, placement.agentId),
      workspaceDir: input.workspaceDir,
    },
    workerTurnRuntimeLeaseOptions(input),
  );
  return await preparedRuntime.run(async () => {
    const backend = "cloud-worker";
    const inRequest = captureExecRequestContext();
    const runPrepared = <T>(run: () => T): T =>
      inRequest(() =>
        preparedRuntime.run(() => withPluginRuntimeGenerationScope(preparedRuntime.snapshot, run)),
      );
    params.assertRunCurrent();
    input.abortSignal?.throwIfAborted();
    const turn = { ...input, config: preparedRuntime.snapshot.config };
    const modelRef = assertSupportedTurn(turn);
    const { environment, bootstrapReceipt } = requireCurrentWorkerTurnEnvironment({
      environments: params.environments,
      placement,
    });
    const inferencePlacement = workerInferencePlacement(environment);
    if (inferencePlacement === "worker") {
      assertWorkerLocalInference({
        config: turn.config,
        agentId: placement.agentId,
        modelRef,
        nodeDeviceId: environment.nodeDeviceId,
        protocolFeatures: bootstrapReceipt.protocolFeatures,
      });
    }
    params.assertRunCurrent();
    turn.abortSignal?.throwIfAborted();
    readGitHubPublicationFact(placement);

    const startedAt = Date.now();
    await turn.onExecutionStarted?.({ lifecycleGeneration: turn.lifecycleGeneration, backend });
    params.assertRunCurrent();
    turn.abortSignal?.throwIfAborted();
    turn.onExecutionPhase?.({ phase: "runner_entered", backend });
    const transcriptTarget = resolveWorkerTurnTranscriptTarget(turn);
    const recorder = turn.userTurnTranscriptRecorder;
    let blocked = false;
    const { assertTurnInputCurrent, assertSourceCurrent, assertContextCurrent } =
      captureWorkerTurnInputAuthority({
        transcriptTarget,
        recorder,
        signal: turn.abortSignal,
        assertRunCurrent: params.assertRunCurrent,
        isBlocked: () => blocked,
      });
    assertContextCurrent();
    if (recorder?.hasRuntimePersistencePending()) {
      await recorder.waitForRuntimePersistence();
      assertContextCurrent();
    }
    const inputContext = {
      turn,
      cwd: params.workspace.kind === "local" ? params.workspace.path : placement.remoteWorkspaceDir,
      transcriptTarget,
      identity: placement,
      modelRef,
      startedAt,
      assertCurrent: assertContextCurrent,
      assertSourceCurrent,
      onBlocked: () => {
        blocked = true;
      },
    };
    const { bundleHash, openclawVersion, protocolFeatures } = bootstrapReceipt;
    const workerAdmission = protocolFeatures.includes(WORKER_TURN_ADMISSION_PROTOCOL_FEATURE);
    let blockedResult: Awaited<ReturnType<typeof gateWorkerTurnInput>>;
    await using contextEngineAdmission = await runPrepared(() =>
      admitEmbeddedContextEngine(
        {
          runParams: turn,
          agentDir: preparedRuntime.snapshot.agentDir,
          workspaceDir: turn.workspaceDir,
        },
        {
          id: WORKER_CONTEXT_ENGINE_HOST.id,
          contextEngineHostCapabilities: WORKER_CONTEXT_ENGINE_HOST.capabilities,
        },
      ),
    );
    assertContextCurrent();
    const context = await readWorkerTurnInputContext(inputContext);
    const { manager, history, userMessageAlreadyPersisted } = context;
    let baseLeafId = context.baseLeafId;

    const { model, reasoning, transcriptPolicy, inference } = await prepareWorkerTurnModel({
      target: transcriptTarget,
      modelRef,
      runtimeSnapshot: preparedRuntime.snapshot,
      inferencePlacement,
      turn,
      assertCurrent: assertContextCurrent,
    });

    assertContextCurrent();
    const credential = await waitForTurnOperation({
      start: () => params.environments.acquireTurnCredential(params.turnClaim),
      ...(turn.abortSignal ? { signal: turn.abortSignal } : {}),
      timeoutMs: turn.timeoutMs,
    });
    const tunnel = await waitForTurnOperation({
      start: () =>
        params.environments.startTunnel({
          environmentId: placement.environmentId,
          ownerEpoch: placement.activeOwnerEpoch,
        }),
      ...(turn.abortSignal ? { signal: turn.abortSignal } : {}),
      timeoutMs: turn.timeoutMs,
    });
    if (!tunnel.launchTurn) {
      throw new Error("Worker tunnel does not support worker turns");
    }
    assertContextCurrent();
    await recoverWorkspaceBeforeTurn({ ...params, turn, tunnel, signal: turn.abortSignal });
    assertContextCurrent();
    const nodeSupervisor = Boolean(environment.nodeDeviceId) && environment.sshEndpoint === null;
    const portalAvailable =
      nodeSupervisor &&
      (await params.environments.supportsNodePortal?.(
        placement.environmentId,
        placement.activeOwnerEpoch,
      )) === true;
    const {
      requesterProcessStop: supervisorSupportsRequesterProcessStop,
      toolNames: launchToolNames,
      localMcp,
    } = await tunnel.readLaunchCapabilities();
    const localMcpNodeId =
      environment.nodeDeviceId &&
      bootstrapReceipt.protocolFeatures.includes(WORKER_LOCAL_MCP_PROTOCOL_FEATURE) &&
      localMcp
        ? environment.nodeDeviceId
        : undefined;
    const desktop = await prepareWorkerDesktopLaunchPlan({
      desktop: environment.desktop,
      protocolFeatures: bootstrapReceipt.protocolFeatures,
      prepareComputer: () => params.environments.prepareComputer?.(params.turnClaim),
      turn,
    });
    const { browser, computer, preparedComputer } = desktop;
    const {
      capabilityProfile,
      policy: toolPolicy,
      exec,
      execUnavailable,
      presentation,
      installedSkills,
    } = await resolveWorkerToolAuthority({
      modelRef,
      model,
      placement,
      turn,
      assertCurrent: assertSourceCurrent,
      computerAvailable: Boolean(computer),
    });
    const turnOwner = await prepareWorkerAgentRuntimeIdentity({
      ...params,
      agentId: placement.agentId,
      runtimeInstanceId: placement.environmentId,
      sessionKey: placement.sessionKey,
      sessionTarget: transcriptTarget,
      promptCacheContext: {
        promptCacheKey: turn.promptCacheKey,
        providerStateScope: turn.providerStateScope,
        fastMode: turn.fastMode,
        fastModeStartedAtMs: turn.fastModeStartedAtMs,
        fastModeAutoOnSeconds: turn.fastModeAutoOnSeconds,
      },
      assertSourceCurrent,
    });
    const {
      admittedRunContext,
      operationalRunInstance,
      runtimeIdentity,
      assertActive,
      takeFinishingOutcome,
    } = turnOwner;
    assertActive();
    const operator = readAdmittedRunOperatorAuthority(admittedRunContext);
    const remoteTarget: ExecRequestWorkerTarget = Object.freeze({
      runId: turn.runId,
      ...(operator
        ? {
            requester: Object.freeze({
              profileId: operator.profileId,
              ...(operator.gatewayAccessGrant
                ? { gatewayAccessGrant: operator.gatewayAccessGrant }
                : {}),
            }),
          }
        : {}),
      placement: Object.freeze({
        state: placement.state,
        generation: placement.generation,
        environmentId: placement.environmentId,
        activeOwnerEpoch: placement.activeOwnerEpoch,
        sessionId: placement.sessionId,
        agentId: placement.agentId,
        sessionKey: placement.sessionKey,
      }),
    });
    for (const owner of currentExecRequestOwners() ?? []) {
      getExecRequestAccessLossLineage(owner).remoteTargets.set(
        JSON.stringify([turn.runId, placement.environmentId, placement.generation]),
        remoteTarget,
      );
    }
    const authority = runtimeIdentity.approvalAuthority;
    const authorityAbort = new AbortController();
    const signal = turn.abortSignal
      ? AbortSignal.any([turn.abortSignal, authorityAbort.signal])
      : authorityAbort.signal;
    const cancel = () => authorityAbort.abort(new Error("Worker turn authority closed"));
    const stopWatchingRun = registerAgentRunDelegatedAuthorityClosedHandler((closed) => {
      if (closed === authority) {
        cancel();
      }
    });
    const stopWatchingClaim = params.placements.registerTurnClaimClosedHandler((closed) => {
      if (closed.owner.kind === "worker" && sameWorkerSessionTurnClaim(closed, params.turnClaim)) {
        cancel();
      }
    });
    let toolRuntime: WorkerGatewayToolRuntime | undefined;
    let activeConfiguredMcp: WorkerConfiguredMcpTools | undefined;
    const releaseConfiguredMcp = async () => {
      const current = activeConfiguredMcp;
      activeConfiguredMcp = undefined;
      await current?.dispose();
    };
    const toolIdentity = {
      sessionId: placement.sessionId,
      runId: turn.runId,
      environmentId: placement.environmentId,
      ownerEpoch: placement.activeOwnerEpoch,
      turnClaim: params.turnClaim,
    };
    const assertToolSurfaceCurrent = () => {
      if (!toolRuntime || getWorkerTurnToolSurface(toolIdentity) !== toolRuntime) {
        throw new Error("Worker tool surface owner changed");
      }
    };
    let githubGrant: Awaited<ReturnType<typeof bindWorkerGitHubTurn>>;
    let releaseMemoryAudience: (() => void) | undefined;
    try {
      const admittedTurn = { ...turn, admittedRunContext, sessionTarget: transcriptTarget };
      const needsMemoryAdmission =
        !turn.memoryAudience &&
        turn.sessionPersistence !== "detached" &&
        runPrepared(() => resolveLoadedMemoryProviderKind(turn.config)) === "native";
      const sessionAdmission = needsMemoryAdmission
        ? await runPrepared(() => assertAgentHarnessRunAdmission(admittedTurn))
        : undefined;
      if (needsMemoryAdmission && !sessionAdmission) {
        throw new Error("Cloud worker memory audience requires its admitted session entry");
      }
      const audience = await runPrepared(() =>
        resolveEmbeddedAttemptMemoryAudience({
          run: admittedTurn,
          agentId: transcriptTarget.agentId,
          sessionKey: transcriptTarget.sessionKey,
          sessionId: transcriptTarget.sessionId,
          admission: sessionAdmission,
          assertCallerCurrent: assertActive,
        }),
      );
      releaseMemoryAudience = audience.release;
      const isAuthorized = () => {
        try {
          assertActive();
          signal.throwIfAborted();
          const current = params.environments.get(placement.environmentId);
          return isWorkerEnvironmentAttachedTo(current, placement);
        } catch {
          return false;
        }
      };
      const identityTokenSigner = prepareAgentRuntimeIdentityTokenSigner();
      const skillResourcePreparation = prepareSkillResourceDelivery(
        turn.skillsSnapshot,
        () => {
          if (!isAuthorized()) {
            throw new Error("Worker turn lost authority before skill resource delivery.");
          }
        },
        turn.explicitSkillSelections,
        turn.workspaceDir,
      );
      void identityTokenSigner.catch(() => {});
      void skillResourcePreparation.catch(() => {});
      const skillLibraryAuthoring = turn.skillLibraryAuthoring && {
        ...turn.skillLibraryAuthoring,
        defaultTarget: "personal" as const,
      };
      const skillLibrary = skillLibraryAuthoring && createSkillLibraryTool(skillLibraryAuthoring);
      let callableToolNames: ReadonlySet<string> = new Set();
      toolRuntime = createWorkerGatewayToolRuntime({
        assertCurrent: assertToolSurfaceCurrent,
        signal,
        prepare: async (identity) => {
          const additionalInheritedToolNamesRef: string[] = [];
          const placementTools = createWorkerPlacementTools({
            ...turn,
            ...placement,
            policy: toolPolicy,
            cwd: placement.remoteWorkspaceDir,
            containmentRoot: placement.remoteWorkspaceDir,
            execAuthority: execUnavailable ? undefined : exec,
            sessionId: turn.sessionId,
          });
          placementTools.push(...desktop.tools);
          const tools = await runPrepared(() =>
            params.environments.createGatewayTools?.({
              identity,
              inheritedToolPolicySource: capabilityProfile.policy.inheritedToolPolicySource,
              inheritedToolDenylist: capabilityProfile.policy.inheritedToolPolicyForSpawn?.deny,
              delegatedToolPolicyActive: Boolean(capabilityProfile.policy.delegatedToolPolicy),
              skillLibrary,
              portalAvailable,
              prepareTools: async (adapters) => {
                const codingTools = await createOpenClawCodingToolsInternalAsync(
                  {
                    ...turn,
                    memoryAudience: audience.memoryAudience,
                    agentId: placement.agentId,
                    conversationCapabilityProfile: capabilityProfile,
                    preparedModelRuntime: preparedRuntime.snapshot,
                    installedSkills,
                    githubPublicationAvailable: true,
                    additionalInheritedToolNamesRef,
                    cronCreatorAuthorityUnavailableReason: undefined,
                    runSessionKey: placement.sessionKey,
                    sessionKey: turn.sandboxSessionKey ?? placement.sessionKey,
                    policyAgentId: turn.sandboxAgentId ?? turn.agentId,
                    operationalRunInstance,
                    sessionPermissionPolicy: turn.permissionMode
                      ? { mode: turn.permissionMode, root: turn.workspaceDir }
                      : undefined,
                    modelProvider: modelRef.provider,
                    modelId: modelRef.model,
                    modelContextWindowTokens: toolPolicy.modelContextWindowTokens,
                    runtimeToolAllowlist: turn.toolsAllow,
                    skillLibraryAuthoring,
                    computerTransport: null,
                    assertInvocationCurrent: assertToolSurfaceCurrent,
                  },
                  undefined,
                  undefined,
                  { tools: [...placementTools, ...adapters], policy: toolPolicy },
                  { assertCurrent: assertToolSurfaceCurrent, signal },
                );
                if (turn.disableTools || turn.modelRun || turn.promptMode === "none") {
                  additionalInheritedToolNamesRef.length = 0;
                  await releaseConfiguredMcp();
                  return [];
                }
                const sessionKey = turn.sandboxSessionKey ?? placement.sessionKey;
                const fixedListing = listsFixedToolSet(sessionKey);
                const listedCodingTools = fixedListing
                  ? gateEmbeddedAttemptToolsAllow(codingTools, turn.toolsAllow)
                  : applyEmbeddedAttemptToolsAllow(codingTools, turn.toolsAllow);
                const configuredMcp = await loadWorkerConfiguredMcpTools({
                  config: turn.config,
                  agentId: placement.agentId,
                  sessionId: turn.sessionId,
                  sessionKey,
                  workspaceDir: turn.workspaceDir,
                  agentDir: turn.agentDir,
                  toolsAllow: turn.toolsAllow,
                  fixedListing,
                  toolOverrides: turn.toolOverrides,
                  toolDenylist: fixedListing
                    ? capabilityProfile.policy.sessionToolDenylist
                    : capabilityProfile.policy.explicitToolDenylist,
                  explicitToolDenylist: capabilityProfile.policy.explicitToolDenylist,
                  requesterSenderId: turn.senderId,
                  agentAccountId: turn.agentAccountId,
                  messageChannel: turn.messageChannel ?? turn.messageProvider,
                  senderIsOwner: turn.senderIsOwner,
                  chatType: turn.chatType,
                  reservedToolNames: codingTools.map((tool) => tool.name),
                  signal,
                });
                const previousMcp = activeConfiguredMcp;
                activeConfiguredMcp = configuredMcp;
                await previousMcp?.dispose();
                let listedMcpTools: AnyAgentTool[] = [];
                if (configuredMcp) {
                  const listed = fixedListing
                    ? gateEmbeddedAttemptToolsAllow(configuredMcp.tools, turn.toolsAllow, {
                        toolMeta: getPluginToolMeta,
                      })
                    : applyEmbeddedAttemptToolsAllow(configuredMcp.tools, turn.toolsAllow, {
                        toolMeta: getPluginToolMeta,
                      });
                  listedMcpTools = applyFinalEffectiveToolPolicy({
                    bundledTools: listed,
                    config: turn.config,
                    workspaceDir: turn.workspaceDir,
                    conversationCapabilityProfile: capabilityProfile,
                    warn: (message) => logWarn(message),
                    fixedListing,
                  });
                  configuredMcp.restrictAppTools?.(
                    applyFinalEffectiveToolPolicy({
                      bundledTools: selectWorkerMcpAppGrant(
                        configuredMcp.appTools,
                        turn.toolsAllow,
                      ),
                      config: turn.config,
                      workspaceDir: turn.workspaceDir,
                      conversationCapabilityProfile: capabilityProfile,
                      warn: (message) => logWarn(message),
                    }),
                  );
                }
                return filterWorkerPlacementTools(
                  [...listedCodingTools, ...listedMcpTools],
                  new Set(placementTools.map((tool) => tool.name)),
                  launchToolNames,
                );
              },
            }),
          );
          if (!tools) {
            throw new Error("Gateway tool surface is unavailable");
          }
          assertToolSurfaceCurrent();
          const retained = retainWorkerTurnTools(tools, {
            localMcpNodeId:
              capabilityProfile.policy.requesterPolicySource === "completion-handoff"
                ? undefined
                : localMcpNodeId,
            config: turn.config,
            runPrepared,
          });
          callableToolNames = new Set(
            retained.filter(isAgentToolExecutionAvailable).map((tool) => tool.name),
          );
          return {
            policy: toolPolicy,
            presentation,
            additionalInheritedToolNames: applyEmbeddedAttemptToolsAllow(
              additionalInheritedToolNamesRef.map((name) => ({ name })),
              turn.toolsAllow,
            ).map((tool) => tool.name),
            tools: retained,
          };
        },
      });
      const prepareReplyMedia = createWorkerReplyMedia({
        turn,
        remoteWorkspaceDir: placement.remoteWorkspaceDir,
        tunnel,
        assertCurrent: assertActive,
        signal,
      });
      const observeModel =
        inferencePlacement === "worker" &&
        protocolFeatures.includes(WORKER_MODEL_OBSERVATION_PROTOCOL_FEATURE)
          ? createWorkerModelObserver({
              sessionId: placement.sessionId,
              runId: turn.runId,
              provider: modelRef.provider,
              model: modelRef.model,
            })
          : undefined;
      const assertInputAdmitted = bindWorkerTurnCapabilities(params.placements, params.turnClaim, {
        observeModel,
        execApproval: prepareWorkerExecApproval({ exec, turn, manager, signal, placement }),
        toolSurface: toolRuntime,
        prepareReplyMedia,
        inference: inference ? (...args) => runPrepared(() => inference(...args)) : undefined,
        admitTurn: workerAdmission
          ? (request, assertCurrent, recordApproval) =>
              admitTurn(request, assertCurrent, recordApproval)
          : undefined,
      });
      const connectionIdentity = {
        ...toolIdentity,
        credentialHash: credential.deliveryId,
        bundleHash: bootstrapReceipt.bundleHash,
        rpcSetVersion: credential.rpcSetVersion,
        protocolFeatures: bootstrapReceipt.protocolFeatures,
        credentialExpiresAtMs: credential.expiresAtMs,
      };
      const surface = await toolRuntime.getSurface(connectionIdentity);
      const promptPreparation = {
        turn: { ...turn, thinkLevel: turn.thinkLevel ?? reasoning ?? "off", admittedRunContext },
        agentId: placement.agentId,
        workspaceDir: placement.remoteWorkspaceDir,
        preparedModelRuntime: preparedRuntime.snapshot,
        model,
        surface,
        toolRuntime,
        identity: connectionIdentity,
        manager,
        transcriptPolicy,
        history,
        contextEngine: contextEngineAdmission.contextEngine,
        contextEnginePluginId:
          contextEngineAdmission.contextEngineLogicalTurnLease.effectiveEnginePluginId,
        assertCurrent: assertActive,
      };
      bindWorkerTurnPlacementToolAdmission(params, promptPreparation, runPrepared, signal);
      const promptContext = await runPrepared(() => prepareWorkerTurnPrompt(promptPreparation));
      using mcpQuestions = new DisposableStack();
      const launchCallableNames = toolRuntime.filterCallableToolNames(callableToolNames);
      const { allowedToolNames, issueAuthority, bindAuthority } = await prepareWorkerLaunchTools({
        ...turnOwner,
        surface,
        callableToolNames: launchCallableNames,
        localMcpNodeId,
        exec,
        memoryBoundary: params.environments.resolveExecMemoryBoundary?.(placement.environmentId),
        connectionIdentity,
        placements: params.placements,
        questionsEnabled: turn.config.mcp?.apps?.enabled === true,
        assertToolSurfaceCurrent,
        isAuthorized,
        assertTurnInputCurrent,
        preparedComputer,
        signal,
        mcpQuestions,
      });
      const media = await prepareWorkerTurnMedia({
        turn: { ...turn, prompt: promptContext.prompt },
        history: promptContext.history,
        workspace: params.workspace,
        remoteWorkspaceDir: placement.remoteWorkspaceDir,
        tunnel,
        isAuthorized,
        signal,
      });
      assertActive();
      blockedResult = workerAdmission
        ? undefined
        : await runPrepared(() =>
            gateWorkerTurnInput(inputContext, { ...media, prompt: turn.prompt, history }),
          );
      if (blockedResult) {
        await releaseClaimIfOwned(params.placements, params.turnClaim);
        return blockedResult;
      }
      const skillResources = await skillResourcePreparation;
      if (
        skillResources &&
        !bootstrapReceipt.protocolFeatures.includes(SKILL_RESOURCE_PROTOCOL_FEATURE)
      ) {
        throw new StaleWorkerBuildError();
      }
      const persistInput = async () => {
        assertWorkerTurnInputAdmitted(connectionIdentity);
        baseLeafId = await persistWorkerTurnInput({
          ...inputContext,
          manager,
          media,
          assertRunCurrent: assertActive,
          isAuthorized,
          userMessageAlreadyPersisted,
          baseLeafId,
          promptContext,
        });
        return baseLeafId;
      };
      const admitTurn = createWorkerTurnInputAdmission({
        ...inputContext,
        assertCurrent: assertActive,
        runtime: preparedRuntime.snapshot,
        preparedInput: media,
        persist: persistInput,
        onBlockedResult: (result) => {
          blockedResult = result;
        },
      });
      if (!workerAdmission) {
        await persistInput();
      }
      const promptMessages = promptContext.runtimeContext ? 2 : 1;
      const initialMessagePlan = windowInitialMessages(media.history, promptMessages);
      if (initialMessagePlan.kind === "provider-replay-unavailable") {
        const details = initialMessagePlan.details;
        emitProviderReplayRejected(
          turn.config,
          "bytes" in details ? details : { count: details.messageCount, reason: details.reason },
        );
        throw new WorkerTurnExecutionError(WORKER_PROVIDER_REPLAY_LOCAL_RETRY_MESSAGE);
      }
      const toolAuthority = issueAuthority();
      githubGrant = await bindWorkerGitHubTurn({
        operatorAuthority: readAdmittedRunOperatorAuthority(admittedRunContext),
        session: placement,
        fact: readGitHubPublicationFact(placement),
        sessionTarget: transcriptTarget,
        store: params.placements,
        claim: params.turnClaim,
        protocolFeatures: bootstrapReceipt.protocolFeatures,
        signal,
        assertCurrent: assertActive,
      });
      const lastLiveEventAck = placement.lastLiveEventAckCursor ?? 0;
      const launchPlan = await fitLaunchDescriptorWithRuntimeIdentity({
        runtimeIdentity,
        mintToken: async (identity) => (await identityTokenSigner)(identity),
        measure: (plan) => tunnel.measureLaunchTurn(plan, params.turnClaim),
        messages: initialMessagePlan.messages,
        build: (agentRuntimeIdentityToken, windowedMessages) =>
          parseWorkerLaunchPlan({
            version: 4,
            admission: {
              environmentId: placement.environmentId,
              credential: credential.credential,
              sessionId: placement.sessionId,
              ownerEpoch: placement.activeOwnerEpoch,
              rpcSetVersion: credential.rpcSetVersion,
              handshake: { bundleHash, openclawVersion, protocolFeatures },
            },
            assignment: {
              ...prepareWorkerExecutionAssignment({
                operator: readAdmittedRunOperatorAuthority(admittedRunContext),
                protocolFeatures,
                supervisorSupportsRequesterProcessStop,
                permissionMode: turn.permissionMode,
                workspaceDir: placement.remoteWorkspaceDir,
                session: placement,
              }),
              agentId: placement.agentId,
              operationalRunInstance,
              agentRuntimeIdentityToken,
              runId: turn.runId,
              turnId: randomUUID(),
              prompt: media.prompt,
              suppressPromptTranscript: true,
              ...(githubGrant ? { github: githubGrant.binding } : {}),
              ...(skillResources ? { skillResources } : {}),
              modelRef,
              ...(inferencePlacement === "worker" ? { inference: "runtime-local" } : {}),
              inferenceOptions: reasoning ? { reasoning } : {},
              systemPrompt: promptContext.systemPromptText,
              runtimeContext: promptContext.runtimeContext,
              initialMessages: windowedMessages,
              transcript: {
                baseLeafId,
                nextSeq: (placement.lastTranscriptAckCursor ?? 0) + 1,
              },
              liveEvents: { ackedSeq: lastLiveEventAck, nextSeq: lastLiveEventAck + 1 },
              toolAuthority,
              ...(browser && allowedToolNames.includes("browser") ? { browser } : {}),
              ...(computer && allowedToolNames.includes("computer") ? { computer } : {}),
            },
          }),
      });
      if (launchPlan.kind === "provider-replay-unavailable") {
        emitProviderReplayRejected(turn.config, {
          bytes: launchPlan.bytes,
          limitBytes: launchPlan.limitBytes,
          reason: launchPlan.reason,
        });
        throw new WorkerTurnExecutionError(
          skillResources
            ? "The selected skills and conversation exceed this worker transport limit. Detach some session skills or start a shorter session, then retry."
            : WORKER_PROVIDER_REPLAY_LOCAL_RETRY_MESSAGE,
        );
      }
      if (!isAuthorized()) {
        throw new Error("Worker turn ended while preparing its launch. Start a new turn.");
      }
      if (!workerAdmission) {
        recorder?.markSentToProvider?.();
      }
      turn.onExecutionPhase?.({ phase: "attempt_dispatch", backend });
      const handoffAbort = new AbortController();
      let handoffPending: Promise<void> | undefined;
      let dispatchReady = false;
      let processResult: Awaited<ReturnType<NonNullable<typeof tunnel.launchTurn>>>;
      try {
        processResult = await tunnel.launchTurn({
          assertCurrent: bindAuthority(githubGrant?.assertCurrent ?? assertActive),
          plan: launchPlan.plan,
          turnClaim: params.turnClaim,
          timeoutMs: turn.timeoutMs,
          credentialExpiresAtMs: credential.expiresAtMs,
          signal: AbortSignal.any([githubGrant?.signal ?? signal, handoffAbort.signal]),
          onDispatchReady: () => {
            if (dispatchReady) {
              return;
            }
            dispatchReady = true;
            params.onHandoff(nodeSupervisor ? { requiresTerminalReceipt: true } : undefined);
            turn.onExecutionPhase?.({ phase: "process_spawned", backend });
            handoffPending = (async () => {
              try {
                if (!(await params.environments.acknowledgeCredentialDelivery(credential))) {
                  handoffAbort.abort(
                    new Error("Cloud worker credential owner changed during process handoff"),
                  );
                }
              } catch (cause) {
                handoffAbort.abort(new Error("Cloud worker credential handoff failed", { cause }));
              }
            })();
          },
        });
      } catch (error) {
        // The supervisor can reject capacity after receiving the launch RPC but before starting work.
        if (error instanceof WorkerRunnerCapacityError) {
          turn.releaseUnstartedProbe?.();
        }
        throw error;
      } finally {
        mcpQuestions.dispose();
        await handoffPending;
      }
      if (nodeSupervisor) {
        params.onTerminal();
      }
      handoffAbort.signal.throwIfAborted();
      if (!dispatchReady) {
        throw new Error("Cloud worker launch completed before transport dispatch");
      }
      if (blockedResult) {
        await releaseClaimIfOwned(params.placements, params.turnClaim);
        return blockedResult;
      }
      return await finalizeWorkerTurnResult({
        ...params,
        turn,
        transcriptTarget,
        tunnel,
        processResult,
        assertInputAdmitted,
        modelRef,
        baseLeafId,
        promptContext,
        prepareReplyMedia,
        takeFinishingOutcome: () => takeFinishingOutcome(credential.deliveryId),
        signal,
        startedAt,
      });
    } finally {
      try {
        await githubGrant?.revoke();
      } finally {
        try {
          await releaseConfiguredMcp();
        } finally {
          try {
            await toolRuntime?.close();
          } finally {
            releaseMemoryAudience?.();
            stopWatchingClaim();
            stopWatchingRun();
          }
        }
      }
    }
  });
}
