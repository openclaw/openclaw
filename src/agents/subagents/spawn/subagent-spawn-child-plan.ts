import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  attributeDelegatedSessionCreator,
  inheritSessionCreationPolicy,
} from "../../../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveRunProjectRequester } from "../../../gateway/project-access.js";
import { isIncognitoSessionKey } from "../../../routing/session-key.js";
import { resolveUserPath } from "../../../utils.js";
import type { AdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import { resolveAgentDir } from "../../agent-scope-config.js";
import { resolveRunEntryCliRuntime } from "../../embedded-agent-runner/run-entry-runtime.js";
import { resolveSpawnSandboxError, mintSpawnSessionKey } from "../../spawn-plan.js";
import {
  resolveRequesterOriginForChild,
  resolveSpawnRequesterConversationTarget,
} from "../../spawn-requester-origin.js";
import {
  mapToolContextToSpawnedRunMetadata,
  resolveSpawnedWorkspaceInheritance,
} from "../../spawned-context.js";
import type { SubagentLaunchAuthorization } from "./subagent-launch-authorization.js";
import { resolveSpawnBillingRoute } from "./subagent-spawn-billing-route.js";
import {
  rejectSubagentSpawnRequest,
  type SpawnSubagentContext,
  type SpawnSubagentParams,
  type SpawnSubagentResult,
} from "./subagent-spawn-contract.js";
import { resolveSubagentModelAndThinkingPlan } from "./subagent-spawn-plan.js";
import {
  resolveRequesterFastMode,
  resolveRequesterPreferences,
  resolveSubagentCyberAccessProgram,
} from "./subagent-spawn-requester-prefs.js";
import {
  normalizeDeliveryContext,
  resolveAgentConfig,
  resolveSandboxRuntimeStatus,
  resolveSandboxRuntimeStatusAsync,
} from "./subagent-spawn.runtime.js";

export async function resolveSubagentChildPlan(params: {
  request: SpawnSubagentParams;
  ctx: SpawnSubagentContext;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  cfg: OpenClawConfig;
  requesterInternalKey: string;
  requesterAgentId: string;
  requesterEntry: SessionEntry | undefined;
  targetAgentId: string;
  sandboxMode: "require" | "inherit";
  swarmEnabled: boolean;
  requesterSandboxed?: boolean;
  spawnedBy?: Parameters<typeof resolveRunProjectRequester>[1];
}) {
  const requestedCwd = normalizeOptionalString(params.request.cwd);
  const senderRestricted = params.ctx.inheritedToolPolicySource === "sender";
  const participationRoot = params.operatorAuthority?.participationCeiling?.source?.root;
  const requesterRoot =
    participationRoot ?? params.ctx.sessionPermissionPolicy?.root ?? params.ctx.workspaceDir;
  if (
    senderRestricted &&
    (params.request.worktree ||
      params.request.projectId ||
      (requestedCwd &&
        (!requesterRoot || resolveUserPath(requestedCwd) !== resolveUserPath(requesterRoot))))
  ) {
    return rejectSubagentSpawnRequest(
      "forbidden",
      "This sender's helpers must keep the requester's workspace and session root. Omit cwd, projectId, and worktree.",
    );
  }
  const toolSpawnMetadata = mapToolContextToSpawnedRunMetadata(params.ctx);
  const inheritedWorkspaceDir =
    params.targetAgentId !== params.requesterAgentId ? undefined : toolSpawnMetadata.workspaceDir;
  const spawnedWorkspaceDir = resolveSpawnedWorkspaceInheritance({
    config: params.cfg,
    targetAgentId: params.targetAgentId,
    explicitWorkspaceDir: participationRoot ?? inheritedWorkspaceDir,
  });
  const requesterConversation = resolveSpawnRequesterConversationTarget(params.ctx);
  const requesterOrigin = normalizeDeliveryContext({
    channel: params.ctx.agentChannel,
    accountId: params.ctx.agentAccountId,
    ...requesterConversation,
  });
  const childSessionOrigin = resolveRequesterOriginForChild({
    cfg: params.cfg,
    targetAgentId: params.targetAgentId,
    requesterAgentId: params.requesterAgentId,
    requesterChannel: params.ctx.agentChannel,
    requesterAccountId: params.ctx.agentAccountId,
    requesterTo: requesterConversation.to,
    requesterThreadId: requesterConversation.threadId,
    requesterGroupSpace: params.ctx.agentGroupSpace,
    requesterMemberRoleIds: params.ctx.agentMemberRoleIds,
  });
  const incognito = isIncognitoSessionKey(params.requesterInternalKey);
  const mintedChildSessionKey = mintSpawnSessionKey({
    targetAgentId: params.targetAgentId,
    backend: "subagent",
  });
  const childSessionKey = incognito
    ? mintedChildSessionKey.replace(":subagent:", ":subagent:incognito-")
    : mintedChildSessionKey;
  const requesterRuntime = await resolveSandboxRuntimeStatusAsync({
    cfg: params.cfg,
    sessionKey: params.requesterInternalKey,
    agentId: params.requesterAgentId,
    preparedSessionEntry: params.requesterEntry ?? null,
  });
  const creationPolicy = inheritSessionCreationPolicy(
    {
      sandbox: requesterRuntime.sandboxRequired ? "required" : undefined,
      createdActor: requesterRuntime.createdActor,
    },
    { type: "agent", id: params.requesterAgentId },
  );
  creationPolicy.actor = attributeDelegatedSessionCreator(
    creationPolicy.actor,
    params.spawnedBy?.profileId,
    params.requesterAgentId,
  );
  const childRuntimeSandboxed =
    creationPolicy.sandbox === "required" ||
    resolveSandboxRuntimeStatus({
      cfg: params.cfg,
      sessionKey: childSessionKey,
      preparedSessionEntry: null,
    }).sandboxed;
  const childCwd =
    requestedCwd ??
    ((senderRestricted || participationRoot) && !childRuntimeSandboxed ? requesterRoot : undefined);
  const spawnedCwd = childCwd ? resolveUserPath(childCwd) : undefined;
  const sandboxError = resolveSpawnSandboxError({
    backend: "subagent",
    requesterSandboxed: params.requesterSandboxed === true || requesterRuntime.sandboxed,
    childSandboxed: childRuntimeSandboxed,
    sandbox: params.sandboxMode,
  });
  if (sandboxError) {
    return rejectSubagentSpawnRequest("forbidden", sandboxError);
  }
  const spawnedWorkspaceCwd = spawnedWorkspaceDir
    ? resolveUserPath(spawnedWorkspaceDir)
    : undefined;
  if (childRuntimeSandboxed && spawnedCwd && spawnedCwd !== spawnedWorkspaceCwd) {
    return rejectSubagentSpawnRequest(
      "forbidden",
      "cwd override is not supported for sandboxed subagent runs; omit cwd or use the target agent workspace as cwd",
    );
  }
  const targetAgentDir = resolveAgentDir(params.cfg, params.targetAgentId);
  const requesterAgentConfig = resolveAgentConfig(params.cfg, params.requesterAgentId);
  const targetAgentConfig = resolveAgentConfig(params.cfg, params.targetAgentId);
  const requesterThinkingExplicit =
    // SAFETY: Host tool construction adds this optional bit without changing the public context.
    (params.ctx as SpawnSubagentContext & { requesterThinkingExplicit?: boolean })
      .requesterThinkingExplicit;
  const requesterPreferences =
    params.ctx.requesterThinkingLevel === undefined ||
    (params.targetAgentId === params.requesterAgentId && !params.ctx.requesterModel)
      ? resolveRequesterPreferences(params)
      : undefined;
  params.ctx.assertActive?.();
  const callerThinkingRaw =
    params.ctx.requesterThinkingLevel ?? requesterPreferences?.thinkingLevel;
  const callerThinkingExplicit =
    params.ctx.requesterThinkingLevel !== undefined
      ? requesterThinkingExplicit
      : requesterPreferences?.thinkingExplicit;
  const modelPlan = await resolveSubagentModelAndThinkingPlan({
    cfg: params.cfg,
    targetAgentId: params.targetAgentId,
    requesterAgentConfig,
    targetAgentConfig,
    modelOverride: params.request.model,
    thinkingOverrideRaw: params.request.thinking,
    callerThinkingRaw,
    callerThinkingExplicit,
    inheritedModel:
      params.targetAgentId === params.requesterAgentId
        ? (params.ctx.requesterModel ?? requesterPreferences?.model)
        : undefined,
    fastMode: params.request.fastMode,
    cyberAccessProgram: params.request.cyberAccessProgram,
    workspaceDir: spawnedWorkspaceDir,
    requiresTools: params.request.outputSchema !== undefined,
    signal: params.ctx.signal,
    nativeLookupForbidden: params.operatorAuthority?.participationCeiling
      ? "Participating helpers require the OpenClaw runtime. Select an OpenClaw model for the child."
      : childRuntimeSandboxed
        ? "A sandboxed child cannot use this host-native runtime. Choose a sandbox-compatible model for the child."
        : undefined,
  });
  params.ctx.assertActive?.();
  params.ctx.signal?.throwIfAborted();
  if (modelPlan.status === "error") {
    if (modelPlan.forbidden) {
      return rejectSubagentSpawnRequest("forbidden", modelPlan.error);
    }
    return {
      ok: false as const,
      result: {
        status: "error",
        error: modelPlan.error,
        ...(params.request.outputSchema ? { childSessionKey } : {}),
      } satisfies SpawnSubagentResult,
    };
  }
  const { resolvedModel } = modelPlan;
  const { useCliExecution, cliExecutionProvider } = resolveRunEntryCliRuntime({
    config: params.cfg,
    provider: modelPlan.modelRef.provider,
    model: modelPlan.modelRef.model,
    agentId: params.targetAgentId,
    authProfileId: modelPlan.initialSessionPatch.authProfileOverride,
  });
  if (childRuntimeSandboxed || params.operatorAuthority?.participationCeiling) {
    if (useCliExecution) {
      return rejectSubagentSpawnRequest(
        "forbidden",
        params.operatorAuthority?.participationCeiling
          ? "Participating helpers require the OpenClaw runtime; host-executed CLI models are unavailable."
          : `This spawn targets a sandboxed child, but model "${resolvedModel}" runs on host-executed CLI backend "${cliExecutionProvider}" and cannot honor the sandbox. Choose a sandbox-compatible (embedded/API) model for the child, or change the agent's sandbox policy explicitly.`,
      );
    }
  }
  if (params.swarmEnabled && params.request.fastMode === undefined) {
    const fastMode = resolveRequesterFastMode({
      ...params,
      requesterModel: params.ctx.requesterModel,
      childModel: resolvedModel,
    });
    if (fastMode !== undefined) {
      modelPlan.initialSessionPatch.fastMode = fastMode;
    }
  }
  const cyberAccessProgram = resolveSubagentCyberAccessProgram({
    ...params,
    requested: params.request.cyberAccessProgram,
    requesterModel: params.ctx.requesterModel,
    childModel: resolvedModel,
  });
  if (cyberAccessProgram !== undefined) {
    modelPlan.initialSessionPatch.cyberAccessProgram = cyberAccessProgram;
  }
  const resolvedModelMetadata = { resolvedModel, resolvedProvider: modelPlan.modelRef.provider };
  const billingRoute = await resolveSpawnBillingRoute({
    cfg: params.cfg,
    agentId: params.targetAgentId,
    workspaceDir: spawnedWorkspaceDir,
    provider: modelPlan.modelRef.provider,
    model: modelPlan.modelRef.model,
    authProfileId: modelPlan.initialSessionPatch.authProfileOverride,
  });
  params.ctx.assertActive?.();
  if (
    params.operatorAuthority?.participationCeiling &&
    billingRoute.resolvedRuntime !== "openclaw"
  ) {
    return rejectSubagentSpawnRequest(
      "forbidden",
      "Participating helpers require the OpenClaw runtime. Select an OpenClaw model for the child.",
    );
  }
  const launchAuthorization: SubagentLaunchAuthorization | undefined = params.request.model?.trim()
    ? { modelOverride: modelPlan.modelRef }
    : undefined;
  if (launchAuthorization && !useCliExecution) {
    modelPlan.initialSessionPatch.modelOverrideFallbackOriginProvider = modelPlan.modelRef.provider;
    modelPlan.initialSessionPatch.modelOverrideFallbackOriginModel = modelPlan.modelRef.model;
  }
  return {
    ok: true as const,
    resolved: {
      spawnedCwd,
      toolSpawnMetadata,
      spawnedWorkspaceDir,
      requesterOrigin,
      childSessionOrigin,
      firstAdmission:
        params.request.context === "isolated" &&
        !incognito &&
        !params.request.collect &&
        !params.request.thread &&
        params.requesterAgentId === params.targetAgentId
          ? { delivery: childSessionOrigin, group: toolSpawnMetadata }
          : undefined,
      incognito,
      childSessionKey,
      childRuntimeSandboxed,
      creationPolicy,
      targetAgentDir,
      projectRequester: resolveRunProjectRequester(params.cfg, params.spawnedBy ?? {}),
      modelPlan,
      launchAuthorization,
      resolvedModelMetadata,
      acceptedModelFields: {
        ...resolvedModelMetadata,
        ...billingRoute,
        modelApplied: modelPlan.modelApplied || undefined,
        cyberAccessProgram,
      },
    },
  };
}
