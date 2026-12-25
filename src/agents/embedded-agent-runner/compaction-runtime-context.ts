import {
  asFiniteNumber,
  floorPositiveFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { Model } from "../../llm/types.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { isDefaultAgentRuntimeId, normalizeOptionalAgentRuntimeId } from "../agent-runtime-id.js";
import {
  listActiveProcessSessionReferences,
  type ActiveProcessSessionReference,
} from "../bash-process-references.js";
import { resolveContextWindowInfo } from "../context-window-guard.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { readModelServingContextWindow } from "../model-serving-context.js";
import { projectRuntimeThinkingEntry } from "../model-thinking-compat.js";
import { agentRuntimeAuthPlanMatchesTarget } from "../runtime-plan/prepare-auth.js";
import type { AgentRuntimePlan } from "../runtime-plan/types.js";
import { prepareCandidateThinkingPolicy } from "../thinking-runtime.js";
import type { CompactEmbeddedAgentSessionParams } from "./compact.types.js";
import { prepareEmbeddedThinking } from "./utils.js";

type NullableCompactionContextKey =
  | "sessionKey"
  | "messageChannel"
  | "messageProvider"
  | "chatType"
  | "agentAccountId"
  | "currentChannelId"
  | "currentThreadTs"
  | "currentMessageId"
  | "authProfileId"
  | "cwd"
  | "senderId"
  | "provider";

type EmbeddedCompactionRuntimeContextParams = Omit<
  Partial<CompactEmbeddedAgentSessionParams>,
  | NullableCompactionContextKey
  | "workspaceDir"
  | "model"
  | "senderName"
  | "senderUsername"
  | "senderE164"
  | "trigger"
> & {
  [Key in NullableCompactionContextKey]?: CompactEmbeddedAgentSessionParams[Key] | null;
} & {
  workspaceDir: string;
  modelId?: string | null;
  harnessRuntime?: string | null;
  activeProcessSessions?: ActiveProcessSessionReference[];
};

export function prepareEmbeddedCompactionThinking(params: {
  config?: OpenClawConfig;
  model: Model & { compactionThinkingDefault?: ThinkLevel };
  agentId?: string;
  sessionKey?: string;
  agentRuntime?: string | null;
}) {
  const { model } = params;
  const policy = prepareCandidateThinkingPolicy({
    cfg: params.config,
    provider: model.provider,
    modelId: model.id,
    catalog: [projectRuntimeThinkingEntry(model)],
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    agentRuntime: params.agentRuntime,
  });
  const selection = policy.select(model.compactionThinkingDefault ?? "low");
  return {
    policy,
    selection,
    initial: prepareEmbeddedThinking(selection.level, policy.providerLevel),
  };
}

export function resolveEmbeddedCompactionTarget(params: {
  provider?: string | null;
  modelId?: string | null;
  authProfileId?: string | null;
  harnessRuntime?: string | null;
  defaultProvider?: string;
  defaultModel?: string;
}): {
  provider: string | undefined;
  nativeHarnessCompaction?: boolean;
  model: string | undefined;
  authProfileId: string | undefined;
} {
  const provider = params.provider?.trim() || params.defaultProvider;
  return {
    provider,
    ...resolveCompactionTargetRuntime(provider, params.harnessRuntime),
    model: params.modelId?.trim() || params.defaultModel,
    authProfileId: params.authProfileId ?? undefined,
  };
}

export function resolveCompactionTargetRuntime(
  provider: string | undefined,
  harnessRuntime?: string | null,
) {
  if (!provider) {
    return {};
  }
  const selectedHarnessRuntime = normalizeOptionalAgentRuntimeId(harnessRuntime);
  const useNativeHarnessRuntime =
    selectedHarnessRuntime !== "openclaw" && !isDefaultAgentRuntimeId(selectedHarnessRuntime);
  return useNativeHarnessRuntime ? { nativeHarnessCompaction: true } : {};
}

export function resolveCompactionHarnessRuntime(params: {
  boundHarnessRuntime?: string | null;
  preparedRuntimePlan?: AgentRuntimePlan;
  configuredHarnessRuntime?: string | null;
  provider: string;
  modelId: string;
}): string | undefined {
  const boundHarnessRuntime = normalizeOptionalAgentRuntimeId(params.boundHarnessRuntime);
  if (boundHarnessRuntime) {
    return boundHarnessRuntime;
  }
  const preparedRuntimePlan = params.preparedRuntimePlan;
  if (
    preparedRuntimePlan &&
    agentRuntimeAuthPlanMatchesTarget(preparedRuntimePlan.auth, {
      provider: params.provider,
      modelId: params.modelId,
    })
  ) {
    const preparedHarnessRuntime = normalizeOptionalAgentRuntimeId(
      preparedRuntimePlan.resolvedRef.harnessId,
    );
    if (preparedHarnessRuntime) {
      return preparedHarnessRuntime;
    }
  }
  return normalizeOptionalAgentRuntimeId(params.configuredHarnessRuntime);
}

export function resolveCompactionContextTokenBudget(params: {
  config?: OpenClawConfig;
  provider: string;
  modelId: string;
  model?: ProviderRuntimeModel;
  requestedTokenBudget?: number;
  fallbackTokenBudget?: number;
}) {
  const resolvedBudget =
    floorPositiveFiniteNumber(
      resolveContextWindowInfo({
        cfg: params.config,
        provider: params.provider,
        modelId: params.modelId,
        modelContextTokens: asFiniteNumber(params.model?.contextTokens),
        modelServingContextWindow: params.model
          ? readModelServingContextWindow(params.model)
          : undefined,
        modelContextWindow: params.model?.contextWindow,
        defaultTokens: DEFAULT_CONTEXT_TOKENS,
      }).tokens,
    ) ?? DEFAULT_CONTEXT_TOKENS;
  return Math.min(
    floorPositiveFiniteNumber(params.requestedTokenBudget) ??
      floorPositiveFiniteNumber(params.fallbackTokenBudget) ??
      resolvedBudget,
    resolvedBudget,
  );
}

export function buildEmbeddedCompactionRuntimeContext(
  params: EmbeddedCompactionRuntimeContextParams,
  profile: "full" | "after-turn" | "recovery" = "full",
) {
  const afterTurn = profile === "after-turn";
  const resolved = resolveEmbeddedCompactionTarget(params);
  const agentHarnessId = params.harnessRuntime?.trim() || undefined;
  const runtimeAuthPlan =
    params.runtimeAuthPlan &&
    resolved.provider &&
    resolved.model &&
    agentRuntimeAuthPlanMatchesTarget(params.runtimeAuthPlan, {
      provider: resolved.provider,
      modelId: resolved.model,
    })
      ? params.runtimeAuthPlan
      : undefined;
  const processScopeKey = params.sessionKey?.trim();
  const activeProcessSessions =
    params.activeProcessSessions ??
    listActiveProcessSessionReferences({
      scopeKey: processScopeKey,
    });
  return {
    sessionKey: params.sessionKey ?? undefined,
    sandboxSessionKey: params.sandboxSessionKey,
    sandboxAgentId: params.sandboxAgentId,
    messageChannel: params.messageChannel ?? undefined,
    messageProvider: params.messageProvider ?? undefined,
    clientCaps: afterTurn ? undefined : params.clientCaps,
    pinnedWidgetAuthoring: afterTurn ? undefined : params.pinnedWidgetAuthoring,
    chatType: afterTurn ? undefined : (params.chatType ?? undefined),
    agentAccountId: params.agentAccountId ?? undefined,
    conversationRoutePeerId: afterTurn ? undefined : params.conversationRoutePeerId,
    currentChannelId: params.currentChannelId ?? undefined,
    currentThreadTs: params.currentThreadTs ?? undefined,
    currentMessageId: params.currentMessageId ?? undefined,
    authProfileId: resolved.authProfileId,
    authProfileIdSource: params.authProfileIdSource,
    runtimeAuthPlan,
    agentHarnessId,
    modelSelectionLocked: params.modelSelectionLocked,
    workspaceDir: params.workspaceDir,
    bootstrapWorkspaceDir: afterTurn ? undefined : params.bootstrapWorkspaceDir,
    cwd: profile === "recovery" ? undefined : (params.cwd ?? undefined),
    permissionMode: afterTurn ? undefined : params.permissionMode,
    sessionRoot: afterTurn ? undefined : params.sessionRoot,
    requireWorkspaceOnly: afterTurn ? undefined : params.requireWorkspaceOnly,
    agentDir: params.agentDir,
    config: params.config,
    toolOverrides: afterTurn ? undefined : params.toolOverrides,
    // Recovery and after-turn builds must reapply the originating tool policy.
    // Scheduled work can have a different creator and delivery account.
    toolsAllow: params.toolsAllow,
    disableTools: params.disableTools,
    conversationToolPolicy: params.conversationToolPolicy,
    runtimePluginToolGrant: params.runtimePluginToolGrant,
    scheduledToolPolicy: params.scheduledToolPolicy,
    senderIsOwner: params.senderIsOwner,
    skillsSnapshot: params.skillsSnapshot,
    senderId: params.senderId ?? undefined,
    provider: resolved.provider,
    model: resolved.model,
    modelCallUrgency: params.modelCallUrgency,
    modelFallbacksOverride: afterTurn ? undefined : params.modelFallbacksOverride,
    thinkLevel: params.thinkLevel,
    reasoningLevel: params.reasoningLevel,
    execOverrides: afterTurn ? undefined : params.execOverrides,
    bashElevated: params.bashElevated,
    extraSystemPrompt: params.extraSystemPrompt,
    sourceReplyDeliveryMode: afterTurn ? undefined : params.sourceReplyDeliveryMode,
    ownerNumbers: params.ownerNumbers,
    ...(activeProcessSessions.length > 0 ? { activeProcessSessions } : {}),
  };
}
