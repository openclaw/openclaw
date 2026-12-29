import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { Value } from "typebox/value";
import { readMissingScopeErrorDetails } from "../../../packages/gateway-protocol/src/gateway-error-details.js";
import type { SessionsDispatchResult } from "../../../packages/gateway-protocol/src/schema/session-placement.js";
import { readChildSessionPublication } from "../../channels/message-access/child-session-publication.js";
import { DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH } from "../../config/agent-limits.js";
import { getRuntimeConfig } from "../../config/config.js";
import { resolveControlUiSessionUrl } from "../../config/control-ui-link-base.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { attributeDelegatedSessionCreator } from "../../config/sessions/session-entry-provenance.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { buildDashboardSessionTitleSource } from "../../gateway/dashboard-session-title.js";
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import { resolveWorkspacePathContainment } from "../../gateway/server-methods/workspace-path-containment.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../../gateway/session-utils-store-worker.js";
import {
  isPairedDeviceDestination,
  resolveWorkerPlacementDestination,
} from "../../gateway/worker-environments/placement-destination.js";
import { readExecRequestOwners, withExecRequestOwners } from "../../infra/exec-request-context.js";
import { isPathInside } from "../../infra/path-guards.js";
import { getCanonicalGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { isValidAgentId, normalizeAgentId } from "../../routing/session-key.js";
import { recordSessionParticipantBestEffort } from "../../sessions/session-participant-recording.js";
import { resolveUserPath } from "../../utils.js";
import { normalizeDeliveryContext } from "../../utils/delivery-context.shared.js";
import { listAgentIds, resolveSessionAgentId } from "../agent-scope.js";
import { runWithAgentToolSourceExecutionScope } from "../agent-tool-source-execution-guard.js";
import { deferTaskLaunchEffects, reserveChildAdmissionSlot } from "../child-admission.js";
import { prepareNativeDelegatedToolPolicy } from "../delegated-tool-policy.js";
import { resolveRunEntryCliRuntime } from "../embedded-agent-runner/run-entry-runtime.js";
import { resolveAgentIdentity } from "../identity.js";
import {
  resolveSandboxRuntimeStatus,
  resolveSandboxRuntimeStatusAsync,
} from "../sandbox/runtime-status.js";
import { resolveSpawnAdmission } from "../spawn-plan.js";
import { resolveRequesterDeliveryThreadId } from "../spawn-requester-origin.js";
import { resolveSpawnedWorkspaceInheritance } from "../spawned-context.js";
import { prepareSubagentSessionListReadCache } from "../subagents/registry/subagent-registry-state.js";
import { registerSubagentRun } from "../subagents/registry/subagent-registry.js";
import { getSubagentDepthFromSessionStoreInWorker } from "../subagents/spawn/subagent-depth.js";
import type { TaskLaunch } from "../subagents/spawn/subagent-launch-budget.js";
import { resolveSpawnBillingRoute } from "../subagents/spawn/subagent-spawn-billing-route.js";
import { terminateAcceptedCollectorRun } from "../subagents/spawn/subagent-spawn-cleanup.js";
import {
  callNativeSubagentGateway,
  confirmedSubagentNonStart,
  trackLaunchAttempt,
  captureSubagentSpawnGatewayContext,
  resolveSubagentAgentGatewayTimeoutMs,
} from "../subagents/spawn/subagent-spawn-gateway.js";
import { resolveSubagentSpawnOwnership } from "../subagents/spawn/subagent-spawn-ownership.js";
import {
  resolveConfiguredSubagentRunTimeoutSeconds,
  resolveSubagentModelAndThinkingPlan,
} from "../subagents/spawn/subagent-spawn-plan.js";
import {
  resolveRequesterPreferences,
  resolveSubagentCyberAccessProgram,
} from "../subagents/spawn/subagent-spawn-requester-prefs.js";
import { buildSubagentTaskMessage } from "../subagents/spawn/subagent-system-prompt.js";
import { resolveAgentTimeoutMs } from "../timeout.js";
import { validateName } from "../worktrees/name.js";
import { normalizeToolModelOverride, readToolStringParam, ToolInputError } from "./common.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  callInProcessGatewayTool,
  callInProcessGatewayToolWithCreation,
  hasInProcessGatewayToolContext,
  runWithGatewayToolCleanupContext,
  type InProcessGatewayCaller,
  VISIBLE_LAUNCH_REQUIRES_GATEWAY,
} from "./in-process-gateway.js";
import { startVisibleCloudSession } from "./sessions-spawn-cloud.js";
import type { VisibleSessionSpawnParams } from "./sessions-spawn-options.js";
import {
  cleanupVisibleSpawnSession,
  summarizeVisibleSessionSpawnError,
} from "./sessions-spawn-visible-cleanup.js";
import { resolveVisibleSessionOwner } from "./sessions-spawn-visible-owner.js";
import {
  correctedVisibleSpawnCall,
  SessionsSpawnPlacementSchema,
  validateVisibleSpawnOptions,
} from "./sessions-spawn-visible.schema.js";

export async function maybeSpawnVisibleSession(
  params: VisibleSessionSpawnParams,
): Promise<Record<string, unknown> | undefined> {
  const promptedAt = Date.now();
  const independent = params.options?.independent === true;
  const worktree = params.raw.worktree === true;
  const requestedPlacement = params.raw.placement;
  if (
    requestedPlacement !== undefined &&
    !Value.Check(SessionsSpawnPlacementSchema, requestedPlacement)
  ) {
    throw new ToolInputError(
      'Omit placement for local execution or use {kind: "local"} with no cloud selectors. ' +
        'For a configured cloud profile, use {kind: "profile", profileId, os?, machineClass?} with non-empty selectors; for a paired device, use {kind: "device", deviceId}. Both need visible=true and worktree=true.',
    );
  }
  const placement =
    requestedPlacement?.kind === "profile" || requestedPlacement?.kind === "device"
      ? requestedPlacement
      : undefined;
  const inheritedPlacement = placement ? undefined : params.inheritedPlacement;
  // Remote work: an explicit cloud or device target, or the placed parent's own profile.
  const remote = placement ?? inheritedPlacement;
  if (placement && (params.raw.visible !== true || !worktree)) {
    throw new ToolInputError(
      `Cloud and device placement require visible=true and worktree=true. Corrected call: ${correctedVisibleSpawnCall(params.raw)}`,
    );
  }
  const checkoutParams =
    worktree || params.raw.visible === true || params.runtime === "acp" ? params.raw : {};
  const worktreeName = readToolStringParam(checkoutParams, "worktreeName", {
    trim: false,
    allowEmpty: true,
  });
  if (worktreeName !== undefined) {
    try {
      validateName(worktreeName);
    } catch (error) {
      throw new ToolInputError(error instanceof Error ? error.message : String(error));
    }
  }
  const worktreeBaseRef = readToolStringParam(checkoutParams, "worktreeBaseRef");
  const group = readToolStringParam(params.raw, "group");
  const projectId = readToolStringParam(checkoutParams, "projectId");
  const projectGitUrl = readToolStringParam(params.raw, "projectGitUrl");
  const remoteRepository =
    remote && projectGitUrl
      ? { url: projectGitUrl, ...(worktreeBaseRef ? { ref: worktreeBaseRef } : {}) }
      : undefined;
  if (remoteRepository && worktreeName !== undefined) {
    throw new ToolInputError(
      "worktreeName is unavailable when placement checks out projectGitUrl on a remote worker. Omit worktreeName; use worktreeBaseRef to choose the branch, tag, or commit.",
    );
  }
  if (params.raw.visible !== true) {
    const visibleOnlyParams = [
      ["group", group],
      ["projectGitUrl", projectGitUrl],
    ] as const;
    const providedVisibleOnlyParams = visibleOnlyParams
      .filter(([, value]) => value !== undefined)
      .map(([name]) => name);
    if (providedVisibleOnlyParams.length > 0) {
      throw new ToolInputError(
        `Parameters require visible=true: ${providedVisibleOnlyParams.join(", ")}. ` +
          `Omit these options to keep the hidden runtime. Corrected visible call: ${correctedVisibleSpawnCall(params.raw)}`,
      );
    }
    if (params.runtime === "acp" && (projectId || worktree || worktreeName || worktreeBaseRef)) {
      throw new ToolInputError(
        'Managed worktree parameters are unavailable with runtime="acp". Use runtime="subagent" with worktree=true, or omit projectId, worktree, worktreeName, and worktreeBaseRef for ACP.',
      );
    }
    return undefined;
  }
  const modelOverride = normalizeToolModelOverride(readToolStringParam(params.raw, "model"));
  const requestedCwd = readToolStringParam(params.raw, "cwd");
  const spawnedCwd = requestedCwd ? resolveUserPath(requestedCwd) : undefined;
  validateVisibleSpawnOptions(params.raw, params.runtime);

  const {
    gatewayContextResolver: resolveGatewayContext,
    requester,
    creatorProfileId,
  } = captureSubagentSpawnGatewayContext();
  const cloudGateway = remote ? resolveGatewayContext?.() : undefined;
  if (remote && (!cloudGateway || cloudGateway.localEmbedded === true)) {
    return {
      status: "forbidden",
      error:
        "Cloud placement requires a live hosted Gateway session; standalone transport is unsupported.",
    };
  }
  const cfg = params.options?.config ?? getRuntimeConfig();
  if (placement) {
    const destination = resolveWorkerPlacementDestination({ cfg, ...placement });
    if (!destination.ok) {
      return { status: "error", error: destination.error };
    }
  }
  const ownership = resolveSubagentSpawnOwnership({
    cfg,
    agentSessionKey: params.options?.agentSessionKey,
    completionOwnerKey: params.options?.completionOwnerKey,
  });
  let assertDelegationCurrent: (() => void) | undefined = undefined;
  const assertActive = composeSessionSourceAssertion([params.options?.assertActive], (source) => {
    source();
    params.options?.signal?.throwIfAborted();
    assertDelegationCurrent?.();
  });
  const requesterTarget = await resolveGatewaySessionStoreTargetInWorker({
    cfg,
    key: ownership.completionRequesterSessionKey,
    agentId: params.options?.requesterAgentIdOverride,
    assertActive,
  });
  const completionEntry = requesterTarget.store[requesterTarget.canonicalKey];
  const completionRequesterSessionId = completionEntry?.sessionId;
  const completionRequesterLifecycleRevision = completionEntry?.lifecycleRevision;
  const requesterKey = ownership.controllerSessionKey;
  const controllerTarget =
    requesterKey === ownership.completionRequesterSessionKey
      ? requesterTarget
      : await resolveGatewaySessionStoreTargetInWorker({
          cfg,
          key: requesterKey,
          agentId: params.options?.requesterAgentIdOverride,
          assertActive,
        });
  assertActive();
  const requesterEntry = controllerTarget.store[controllerTarget.canonicalKey];
  // As main's worker tools: a placed parent in a device folder shares that folder.
  const inheritedDeviceFolder = inheritedPlacement ? requesterEntry?.deviceFolder : undefined;
  const callerDepth = await getSubagentDepthFromSessionStoreInWorker(requesterKey, {
    cfg,
    agentId: params.options?.requesterAgentIdOverride,
  });
  if (params.requestedAgentId && !isValidAgentId(params.requestedAgentId)) {
    return {
      status: "error",
      error: `Invalid agentId "${params.requestedAgentId}". Agent IDs must match [a-z0-9][a-z0-9_-]{0,63}.`,
    };
  }
  const requesterAgentId = resolveSessionAgentId({
    config: cfg,
    sessionKey: requesterKey,
    agentId: params.options?.requesterAgentIdOverride,
  });
  const targetAgentId = params.requestedAgentId
    ? normalizeAgentId(params.requestedAgentId)
    : requesterAgentId;
  if (params.raw.context === "fork" && targetAgentId !== requesterAgentId) {
    return {
      status: "error",
      error:
        'context="fork" currently requires the same target agent as the requester; use context="isolated" for cross-agent spawns.',
    };
  }
  if (!params.options?.countActiveRuns) {
    await prepareSubagentSessionListReadCache();
  }
  const resolveAdmission = (pendingChildren = 0) =>
    resolveSpawnAdmission({
      cfg,
      callerDepth,
      requesterSessionKey: requesterKey,
      requesterAgentId,
      targetAgentId,
      requestedAgentId: params.requestedAgentId,
      configuredAgentIds: listAgentIds(cfg),
      additionalActiveChildren: pendingChildren,
      countActiveRuns: params.options?.countActiveRuns,
    });
  const admission = resolveAdmission();
  if (!admission.ok) {
    return { status: "forbidden", error: admission.error };
  }
  const delegation = prepareNativeDelegatedToolPolicy({
    config: cfg,
    requesterAgentId,
    targetAgentId,
    requesterSessionKey: requesterKey,
    context: params.options,
  });
  assertDelegationCurrent = delegation.assertCurrent;
  assertActive();
  if (remote && delegation.policy) {
    return {
      status: "forbidden",
      error:
        "Delegated tool targets require Gateway-side native execution; cloud placement cannot enforce the live grant.",
    };
  }
  const runTimeoutSeconds = resolveConfiguredSubagentRunTimeoutSeconds({
    cfg,
    runTimeoutSeconds: params.runTimeoutSeconds,
  });
  const requesterRuntime = await resolveSandboxRuntimeStatusAsync({
    cfg,
    sessionKey: requesterKey,
    agentId: requesterAgentId,
    preparedSessionEntry: requesterEntry ?? null,
  });
  const childRuntimeSandboxed =
    !isPairedDeviceDestination(cfg, placement) &&
    (requesterRuntime.sandboxRequired ||
      resolveSandboxRuntimeStatus({
        cfg,
        sessionKey: `agent:${targetAgentId}:dashboard:pending`,
        preparedSessionEntry: null,
      }).sandboxed);
  // A placed parent's tool sandbox is its placement transport, and the inherited
  // child gets the same placement. Only a configured sandbox policy refuses it.
  const requesterSandboxed =
    requesterRuntime.sandboxed || (!inheritedPlacement && params.options?.sandboxed === true);
  if (!childRuntimeSandboxed && (requesterSandboxed || params.sandbox === "require")) {
    return {
      status: "forbidden",
      error: requesterSandboxed
        ? "Sandboxed sessions cannot spawn unsandboxed sessions."
        : 'sessions_spawn sandbox="require" needs sandboxed target.',
    };
  }
  const spawnedWorkspaceDir = resolveSpawnedWorkspaceInheritance({
    config: cfg,
    targetAgentId,
  });
  const spawnedWorkspaceCwd = spawnedWorkspaceDir
    ? resolveUserPath(spawnedWorkspaceDir)
    : undefined;
  if (
    childRuntimeSandboxed &&
    spawnedCwd &&
    (!spawnedWorkspaceCwd || !isPathInside(spawnedWorkspaceCwd, spawnedCwd))
  ) {
    return {
      status: "forbidden",
      error:
        "cwd override is not supported outside the target agent workspace for sandboxed visible session runs",
    };
  }

  const thinkingOverrideRaw = readToolStringParam(params.raw, "thinking");
  const modelPlan = await resolveSubagentModelAndThinkingPlan({
    cfg,
    targetAgentId,
    modelOverride,
    thinkingOverrideRaw,
    workspaceDir: spawnedWorkspaceDir,
    inheritedModel:
      targetAgentId === requesterAgentId
        ? (params.options?.requesterModel ??
          resolveRequesterPreferences({ cfg, requesterAgentId, requesterEntry }).model)
        : undefined,
  });
  if (modelPlan.status === "error") {
    return { status: "error", error: modelPlan.error };
  }
  const { resolvedModel, inheritedModel, initialSessionPatch } = modelPlan;
  const cyberAccessProgram = resolveSubagentCyberAccessProgram({
    cfg,
    requesterAgentId,
    requesterEntry,
    targetAgentId,
    requested: params.cyberAccessProgram,
    requesterModel: params.options?.requesterModel,
    childModel: resolvedModel,
  });
  const { authProfileOverride } = initialSessionPatch;
  if (childRuntimeSandboxed) {
    const { useCliExecution, cliExecutionProvider } = resolveRunEntryCliRuntime({
      config: cfg,
      provider: modelPlan.modelRef.provider,
      model: modelPlan.modelRef.model,
      agentId: targetAgentId,
      authProfileId: authProfileOverride,
    });
    if (useCliExecution) {
      return {
        status: "forbidden",
        error: `This spawn targets a sandboxed child, but model "${resolvedModel}" runs on host-executed CLI backend "${cliExecutionProvider}" and cannot honor the sandbox. Choose a sandbox-compatible (embedded/API) model for the child, or change the agent's sandbox policy explicitly.`,
      };
    }
  }
  const resolvedModelRef = authProfileOverride
    ? `${resolvedModel}@${authProfileOverride}`
    : resolvedModel;
  const billingRoute = placement
    ? undefined
    : await resolveSpawnBillingRoute({
        cfg,
        agentId: targetAgentId,
        workspaceDir: spawnedWorkspaceDir,
        provider: modelPlan.modelRef.provider,
        model: modelPlan.modelRef.model,
        authProfileId: authProfileOverride,
      });
  assertActive();
  const spawnModelAutoSelection =
    initialSessionPatch.modelOverrideSource === "auto"
      ? {
          model: resolvedModelRef,
          hasFallbackOrigin: initialSessionPatch.modelOverrideFallbackOriginModel !== undefined,
          ...(initialSessionPatch.authProfileOverrideSource === "auto"
            ? { authProfileOverrideSource: "auto" as const }
            : {}),
        }
      : undefined;
  const reservation = reserveChildAdmissionSlot({
    controllerSessionKey: requesterKey,
    resolveAdmission,
  });
  if (!reservation.ok) {
    return { status: "forbidden", error: reservation.error };
  }
  let taskLaunch: TaskLaunch | undefined;
  let confirmedNonStart = false;
  try {
    const limit = cfg.agents?.defaults?.subagents?.maxLaunchesPerTask;
    if (limit !== undefined && params.runtime === "subagent" && !independent) {
      if (!params.options?.callGateway && !hasInProcessGatewayToolContext()) {
        throw new Error(VISIBLE_LAUNCH_REQUIRES_GATEWAY);
      }
      using effects = deferTaskLaunchEffects(params.options?.onSpawnEffectsStart);
      const { reserveTaskLaunch } = await import("../subagents/spawn/subagent-launch-budget.js");
      const hold = await reserveTaskLaunch({
        limit,
        effects,
        agentId: requesterAgentId,
        sessionKey: requesterKey,
        entry: requesterEntry,
        storePath: controllerTarget.readSource?.path,
        turnId: params.options?.requesterTurnRunId ?? params.options?.requesterRunId,
        requestId: params.options?.launchRequestId ?? crypto.randomUUID(),
      });
      if ("error" in hold) {
        return { status: "forbidden", error: hold.error };
      }
      taskLaunch = hold;
      assertActive();
    } else {
      params.options?.onSpawnEffectsStart?.();
    }
    const caller = getGatewayToolCallerIdentity();
    const childSessionPublication = readChildSessionPublication(caller?.operationalRunInstance);
    if (childSessionPublication) {
      childSessionPublication.assertCurrent();
      if (
        caller?.sessionKey !== requesterKey ||
        childSessionPublication.requesterSessionKey !== requesterKey ||
        params.raw.context === "fork"
      ) {
        throw new ToolInputError("Public ingress work requires an immediate isolated child.");
      }
    }
    const gatewayCall = params.options?.callGateway ?? callInProcessGatewayTool;
    const createGatewayCall: InProcessGatewayCaller =
      params.options?.callGateway ??
      ((method, requestParams, requestOptions) =>
        callInProcessGatewayToolWithCreation(
          method,
          requestParams,
          {
            via: "spawn",
            ...(taskLaunch
              ? { bindSubagentLaunch: taskLaunch.bindTurn, onSubagentDispatch: taskLaunch.dispatch }
              : {}),
            actor: attributeDelegatedSessionCreator(
              { type: "agent", id: requesterAgentId },
              creatorProfileId,
            ),
            requesterSessionKey: requesterKey,
            ...(childSessionPublication ? { childSessionPublication } : {}),
            requesterSenderIsOwner: params.options?.senderIsOwner === true,
            gitContributorProfileId: params.options?.gitContributorProfileId,
            ...(independent
              ? { createdIndependently: true }
              : { completionOwnerSessionKey: ownership.completionRequesterSessionKey }),
            ...(params.options?.sessionPermissionPolicy
              ? { inheritedPermissionMode: params.options.sessionPermissionPolicy.mode }
              : {}),
            ...(spawnModelAutoSelection ? { spawnModelAutoSelection } : {}),
            inheritedToolPolicy: {
              version: 1,
              telegramPostingRestrictions: params.options?.telegramPostingRestrictions,
              allow: [...(params.options?.inheritedToolAllowlist ?? [])],
              deny: [...delegation.inheritedToolDenylist],
              ...(delegation.policy ? { delegatedToolPolicy: delegation.policy } : {}),
            },
            ...(inheritedModel ? { resolvedModel: inheritedModel } : {}),
          },
          requestOptions,
        ));
    let response: {
      key?: string;
      sessionId?: string;
      entry?: Pick<SessionEntry, "createdActor" | "lifecycleRevision" | "owner">;
      publicRead?: boolean;
      runStarted?: boolean;
      runId?: string;
      runError?: unknown;
      placement?: SessionsDispatchResult["placement"];
      initialTaskStatus?: "unknown" | "not-sent";
    };
    const taskMessage = independent
      ? params.task
      : buildSubagentTaskMessage({
          task: params.task,
          spawnMode: "session",
          childDepth: callerDepth + 1,
          maxSpawnDepth:
            cfg.agents?.defaults?.subagents?.maxSpawnDepth ?? DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH,
        });
    try {
      const titleSource = remote && buildDashboardSessionTitleSource({ message: params.task });
      const createParams = {
        agentId: targetAgentId,
        ...(params.label ? { label: params.label } : {}),
        ...(group ? { category: group } : {}),
        model: resolvedModelRef,
        ...(thinkingOverrideRaw ? { thinkingLevel: initialSessionPatch.thinkingLevel } : {}),
        ...(params.raw.fastMode !== undefined ? { fastMode: params.raw.fastMode } : {}),
        ...(cyberAccessProgram !== undefined ? { cyberAccessProgram } : {}),
        ...(remote ? { titleSource } : taskMessage ? { task: taskMessage } : {}),
        timeoutMs:
          runTimeoutSeconds === 0
            ? 0
            : resolveAgentTimeoutMs({ cfg, overrideSeconds: runTimeoutSeconds }),
        parentSessionKey: requesterKey,
        spawnDepth: callerDepth + 1,
        ...(params.raw.context === "fork" ? { fork: true } : {}),
        ...(spawnedCwd ? { cwd: spawnedCwd } : {}),
        ...(projectId ? { projectId } : {}),
        ...(remoteRepository
          ? { repository: remoteRepository }
          : inheritedDeviceFolder
            ? { deviceFolder: { ...inheritedDeviceFolder } }
            : {
                ...(projectGitUrl ? { projectGitUrl } : {}),
                ...(worktree ? { worktree: true } : {}),
                ...(worktreeName ? { worktreeName } : {}),
                ...(worktreeBaseRef ? { worktreeBaseRef } : {}),
              }),
      };
      const attempt = taskLaunch?.dispatch;
      response = await runWithAgentToolSourceExecutionScope(assertActive, () =>
        remote
          ? createGatewayCall("sessions.create", createParams, {
              signal: params.options?.signal,
              sessionMutationCommitGuard: assertActive,
              timeoutMs: null,
            })
          : independent
            ? createGatewayCall("sessions.create", createParams, {
                requesterCommitGuard: assertActive,
                timeoutMs: null,
              })
            : taskLaunch && attempt && params.options?.callGateway
              ? createGatewayCall("sessions.create", createParams, {
                  bindSubagentLaunch: taskLaunch.bindTurn,
                  trackSubagentLaunch: (send) => trackLaunchAttempt(attempt, send),
                })
              : createGatewayCall("sessions.create", createParams),
      );
    } catch (error) {
      if (
        taskLaunch &&
        !taskLaunch.wasDispatched() &&
        error instanceof Error &&
        confirmedSubagentNonStart(error.cause)
      ) {
        return {
          status: "error",
          initialTaskStatus: "not-sent",
          error: summarizeVisibleSessionSpawnError(error.cause),
        };
      }
      const missingScope = readMissingScopeErrorDetails(
        error && typeof error === "object" && "details" in error ? error.details : undefined,
      );
      if (
        spawnedCwd &&
        missingScope?.missingScope === ADMIN_SCOPE &&
        missingScope.requiredScopes.includes(ADMIN_SCOPE) &&
        !(await resolveWorkspacePathContainment(spawnedCwd, cfg))
      ) {
        return {
          status: "forbidden",
          error: `Visible session cwd "${spawnedCwd}" is outside configured agent workspaces and requires operator.admin. Omit cwd to use the target agent workspace, or select a registered project with projectId or a GitHub repository with projectGitUrl. Do not substitute the synchronous \`openclaw agent\` CLI for a persistent visible session.`,
        };
      }
      throw error;
    }
    const childSessionKey = response.key?.trim();
    const sessionId = response.sessionId?.trim();
    const cloudGatewayCall: InProcessGatewayCaller = (method, request, options) =>
      gatewayCall(method, request, { ...options, resolveGatewayContext });
    const cleanupGateway = resolveGatewayContext
      ? (getCanonicalGatewayContextResolver(resolveGatewayContext) ?? resolveGatewayContext)
      : undefined;
    const terminateCloudRun = (key: string, runId: string) =>
      runWithGatewayToolCleanupContext(
        () =>
          terminateAcceptedCollectorRun({
            childSessionKey: key,
            gatewayRunId: runId,
            sessionCleanup: "preserve",
            callGateway: ({ method, params: request, timeoutMs }) => {
              if (!isRecord(request)) {
                throw new Error("Invalid cloud cleanup request");
              }
              return gatewayCall(method, request, {
                timeoutMs,
                resolveGatewayContext: cleanupGateway,
              });
            },
          }),
        cleanupGateway,
      );
    if (remote && childSessionKey && sessionId) {
      response = {
        ...response,
        ...(await startVisibleCloudSession({
          cfg,
          key: childSessionKey,
          sessionId,
          target: !placement
            ? { inherit: inheritedPlacement!, agentId: targetAgentId }
            : placement.kind === "device"
              ? { deviceId: placement.deviceId }
              : {
                  profileId: placement.profileId,
                  ...(placement.os ? { os: placement.os } : {}),
                  ...(placement.machineClass ? { machineClass: placement.machineClass } : {}),
                },
          task: taskMessage,
          runTimeoutSeconds,
          callGateway: cloudGatewayCall,
          wasDispatched: taskLaunch?.wasDispatched,
          launchAgent: async (request, assertDispatchCurrent) => {
            if (taskLaunch) {
              const { bindLaunchTurn } =
                await import("../subagents/spawn/subagent-launch-budget.js");
              await bindLaunchTurn(taskLaunch.origin, {
                agentId: targetAgentId,
                sessionKey: childSessionKey,
                sessionId,
                runId: request.idempotencyKey,
              });
            }
            if (params.options?.callGateway) {
              assertDispatchCurrent();
              const send = () =>
                cloudGatewayCall("agent", request, {
                  sessionMutationCommitGuard: assertDispatchCurrent,
                  timeoutMs: null,
                });
              return await runWithAgentToolSourceExecutionScope(assertActive, () =>
                taskLaunch ? trackLaunchAttempt(taskLaunch.dispatch, send) : send(),
              );
            }
            return (
              await runWithAgentToolSourceExecutionScope(assertActive, () =>
                callNativeSubagentGateway(
                  {
                    method: "agent",
                    params: request,
                    assertDispatchCurrent,
                    timeoutMs: resolveSubagentAgentGatewayTimeoutMs(runTimeoutSeconds),
                  },
                  {
                    gatewayContextResolver: resolveGatewayContext,
                    requester,
                    onDispatch: taskLaunch?.dispatch,
                  },
                ),
              )
            ).response;
          },
          terminateRun: (runId) => terminateCloudRun(childSessionKey, runId),
          assertActive,
          signal: params.options?.signal,
        })),
      };
    }
    const runId = response.runId?.trim();
    confirmedNonStart = response.initialTaskStatus === "not-sent" && !response.runStarted;
    if (response.runStarted || response.initialTaskStatus === "unknown") {
      taskLaunch?.dispatch();
    }
    const lifecycleRevision = response.entry?.lifecycleRevision;
    const runError = response.runError
      ? summarizeVisibleSessionSpawnError(response.runError)
      : "Visible session run failed";
    if (!childSessionKey) {
      return { status: "error", error: runError };
    }
    if (independent) {
      const runStarted = response.runStarted === true;
      return {
        status: "created",
        childSessionKey,
        sessionId,
        runStarted,
        runId,
        ...(!runStarted && (response.runError || taskMessage) ? { runError } : {}),
      };
    }
    const cleanupCreatedSession = () =>
      cleanupVisibleSpawnSession({
        callGateway: gatewayCall,
        childSessionKey,
        expectedSessionId: sessionId,
        expectedLifecycleRevision: lifecycleRevision,
      });
    if (remote && (response.runStarted !== true || !runId)) {
      return {
        status: "error",
        childSessionKey,
        sessionId,
        ...(runId ? { runId } : {}),
        initialTaskStatus: response.initialTaskStatus ?? "not-sent",
        ...(response.placement ? { placement: response.placement } : {}),
        error: `${runError}. Child kept for placement recovery. Inspect this child before retrying; do not spawn a replacement.`,
      };
    }
    if (response.runStarted !== true || !runId) {
      return {
        status: "error",
        error: `${runError}. ${await cleanupCreatedSession()}`,
        childSessionKey,
      };
    }
    if (!sessionId) {
      return {
        status: "error",
        childSessionKey,
        runId,
        error:
          "Visible run cannot be registered because sessions.create did not return its sessionId. Child kept; inspect this child session and run before retrying. Do not spawn a replacement.",
      };
    }
    try {
      await (params.options?.registerRun ?? registerSubagentRun)(
        {
          runId,
          requesterTurnRunId: params.options?.requesterTurnRunId,
          ...(taskLaunch ? { launchOrigin: taskLaunch.origin } : {}),
          gatewayContextResolver: resolveGatewayContext,
          childSessionKey,
          childAgentId: targetAgentId,
          sessionEntry: { sessionId, lifecycleRevision },
          controllerSessionKey: ownership.controllerSessionKey,
          requesterSessionKey: ownership.completionRequesterSessionKey,
          completionRequesterSessionId,
          completionRequesterLifecycleRevision,
          requesterOrigin: normalizeDeliveryContext({
            channel: params.options?.agentChannel,
            accountId: params.options?.agentAccountId,
            to:
              params.options?.currentMessagingTarget ??
              params.options?.currentChannelId ??
              params.options?.agentTo,
            threadId: params.options ? resolveRequesterDeliveryThreadId(params.options) : undefined,
          }),
          requesterDisplayKey: ownership.completionRequesterDisplayKey,
          task: params.task,
          taskName: params.taskName,
          requesterAgentId,
          cleanup: "keep",
          label: params.label || undefined,
          runTimeoutSeconds,
          expectsCompletionMessage: params.expectsCompletionMessage,
          spawnMode: "run",
        },
        withExecRequestOwners(
          {
            assertCurrent: () => {
              params.options?.signal?.throwIfAborted();
              params.options?.assertActive?.();
            },
          },
          !remote && params.runtime === "subagent" && params.options
            ? readExecRequestOwners(params.options)
            : undefined,
        ),
      );
    } catch (error) {
      if (remote) {
        await terminateCloudRun(childSessionKey, runId);
      }
      return {
        status: "error",
        error: `Visible run registration failed: ${summarizeVisibleSessionSpawnError(error)}. ${remote ? "Cloud child kept; inspect its run before retrying." : await cleanupCreatedSession()}`,
        childSessionKey,
        runId,
      };
    }
    recordSessionParticipantBestEffort({
      promptedAt,
      identity: { type: "agent", id: requesterAgentId },
      agentId: targetAgentId,
      sessionKey: childSessionKey,
      storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: targetAgentId }),
    });
    const ownerLabel = normalizeOptionalString(resolveAgentIdentity(cfg, requesterAgentId)?.name);
    const sessionUrl = resolveControlUiSessionUrl(cfg, {
      sessionKey: childSessionKey,
      fallbackAgentId: targetAgentId,
    });
    return {
      status: "accepted",
      childSessionKey,
      runId,
      mode: "run",
      expectsCompletionMessage: params.expectsCompletionMessage,
      cleanup: "keep",
      ...(response.placement ? { placement: response.placement } : {}),
      ...(sessionUrl ? { sessionUrl } : {}),
      publicRead: response.publicRead === true,
      ...billingRoute,
      ...(cyberAccessProgram !== undefined ? { cyberAccessProgram } : {}),
      ...(params.label ? { label: params.label } : {}),
      owner: resolveVisibleSessionOwner(response.entry, requesterAgentId, ownerLabel, cfg),
    };
  } finally {
    reservation.release();
    if (taskLaunch) {
      await taskLaunch.releaseUnsent(confirmedNonStart);
    }
  }
}
