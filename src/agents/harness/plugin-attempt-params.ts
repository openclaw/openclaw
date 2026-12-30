import type { ProviderModelRef as ModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { createExactToolMatcher, type ToolGrantOptions } from "../../shared/tool-grant.js";
import { isHostScopedAgentToolActive } from "../agent-tools.ring-zero-context.js";
import { appendCurrentInboundContext } from "../embedded-agent-runner/run/runtime-context-prompt.js";
import { buildAgentInternalEventContext } from "../internal-events.js";
import { projectRuntimeContextFragments } from "../internal-runtime-context.js";
import {
  unwrapModelHeaderSentinelsForProviderEgress,
  unwrapSecretSentinelsForProviderEgress,
} from "../provider-secret-egress.js";
import { describeSpawnWorkspaceForTurn } from "../spawn-requester-policy.js";
import { isRuntimeToolAllowed, isToolAllowedByPolicies } from "../tool-policy-match.js";
import {
  isSystemAgentOnlyAllowlist,
  preparePluginHarnessToolPolicies,
  resolvePluginHarnessDenyAllToolPolicyPrompt,
  type ResolvedPluginHarnessToolPolicies,
} from "./execution-environment.js";
import { assertPluginHarnessConversationToolPolicySupport } from "./support.js";
import type { AgentHarnessImplementation } from "./types.js";

export async function preparePluginHarnessParams<
  T extends import("./types.js").AgentHarnessAttemptParamsV3 & ToolGrantOptions,
>(
  params: T,
  harness: AgentHarnessImplementation,
  nativePermissionsConsented: boolean,
  setInputAttachmentReadAllowed: (allowed: boolean) => void,
  hasRuntimePluginToolGrant: boolean,
  webSearchModel?: ModelRef | null,
  setToolPolicyScope?: (
    scope: "conversation" | "turn" | undefined,
    sessionEventSteerEligible?: boolean,
    childToolPolicyScope?: "conversation" | "restricted-conversation",
  ) => void,
  setToolPolicies?: (policies: ResolvedPluginHarnessToolPolicies) => void,
): Promise<T> {
  const boundary = "plugin harness handoff";
  const resolvedApiKey = params.resolvedApiKey
    ? unwrapSecretSentinelsForProviderEgress(params.resolvedApiKey, boundary)
    : params.resolvedApiKey;
  const model = unwrapModelHeaderSentinelsForProviderEgress(params.model, boundary);
  const currentInboundContext = foldRuntimeEventContext(params);
  const preparedParams =
    model === params.model &&
    resolvedApiKey === params.resolvedApiKey &&
    currentInboundContext === params.currentInboundContext
      ? params
      : { ...params, model, resolvedApiKey, currentInboundContext };
  const policies = await preparePluginHarnessToolPolicies(
    { ...preparedParams, agentHarnessId: harness.id },
    harness.conversationToolPolicySupport === "exact"
      ? harness.conversationToolPolicySafeDenyTools
      : undefined,
    harness.conversationToolPolicyNativeTools,
    webSearchModel === undefined
      ? {
          provider: preparedParams.model.provider,
          model: preparedParams.modelId,
        }
      : webSearchModel,
  );
  setToolPolicies?.(policies);
  if (policies.requiresLiveToolAuthority) {
    assertPluginHarnessConversationToolPolicySupport(harness, true);
  }
  const policyParams = {
    ...preparedParams,
    preparedWebSearchPolicy: policies.webSearchPolicy,
    pluginHarnessToolPolicySafeDeniedTools:
      policies.safeDeniedToolNames.length > 0 ? policies.safeDeniedToolNames : undefined,
    pluginHarnessToolPolicyRestricted: policies.toolPolicyRestricted,
    pluginHarnessToolPolicyScope: hasRuntimePluginToolGrant ? "turn" : policies.toolPolicyScope,
  };
  const effectiveParams = nativePermissionsConsented
    ? { ...policyParams, permissionMode: "full" as const }
    : applyPluginHarnessDenyAllToolPolicy(policyParams, policies);
  setToolPolicyScope?.(
    effectiveParams.pluginHarnessToolPolicyScope,
    effectiveParams.pluginHarnessToolPolicyScope === "conversation" &&
      effectiveParams.toolsAllow === policyParams.toolsAllow &&
      policies.sessionEventSteerEligible,
    harness.id !== "codex" ||
      effectiveParams.pluginHarnessToolPolicyScope !== "conversation" ||
      effectiveParams.requireWorkspaceOnly === true ||
      effectiveParams.delegationCapability === "host_only" ||
      effectiveParams.delegationCapability === "report_only" ||
      effectiveParams.trigger === "memory"
      ? undefined
      : policies.toolPolicyRestricted
        ? "restricted-conversation"
        : "conversation",
  );
  const allowsTool = (name: string) =>
    (effectiveParams.exactToolGrant
      ? createExactToolMatcher(effectiveParams.exactToolGrant)(name)
      : isRuntimeToolAllowed(name, effectiveParams.toolsAllow)) &&
    isRuntimeToolAllowed(name, effectiveParams.toolExecutionAllow) &&
    isToolAllowedByPolicies(name, [
      policies.senderPolicy,
      policies.groupPolicy,
      ...policies.runtimePolicies,
    ]);
  setInputAttachmentReadAllowed(allowsTool("read"));
  const workspaceContext = describeSpawnWorkspaceForTurn(
    policies.spawnWorkspacePolicy,
    !effectiveParams.disableTools &&
      effectiveParams.delegationCapability !== "report_only" &&
      allowsTool("sessions_spawn"),
  );
  return workspaceContext.length
    ? {
        ...effectiveParams,
        currentInboundContext: appendCurrentInboundContext(
          effectiveParams.currentInboundContext,
          workspaceContext,
          projectRuntimeContextFragments(workspaceContext),
        ),
      }
    : effectiveParams;
}

function foldRuntimeEventContext(
  params: import("./types.js").AgentHarnessAttemptParamsV3,
): import("./types.js").AgentHarnessAttemptParamsV2["currentInboundContext"] {
  const fragments = buildAgentInternalEventContext(
    params.internalEvents,
    params.runtimeContextFragments,
  ).filter((fragment) => fragment.text.trim());
  if (fragments.length === 0) {
    return params.currentInboundContext;
  }
  return appendCurrentInboundContext(
    params.currentInboundContext,
    fragments,
    projectRuntimeContextFragments(fragments),
  );
}

function applyPluginHarnessDenyAllToolPolicy<
  T extends import("./types.js").AgentHarnessAttemptParamsV3 & ToolGrantOptions,
>(params: T, policies: ResolvedPluginHarnessToolPolicies): T {
  if (isHostScopedAgentToolActive("openclaw") && isSystemAgentOnlyAllowlist(params.toolsAllow)) {
    return params;
  }
  const prompt = resolvePluginHarnessDenyAllToolPolicyPrompt(policies);
  if (!prompt) {
    return params;
  }
  return {
    ...params,
    toolsAllow: [],
    exactToolGrant: undefined,
    extraSystemPrompt: appendPluginHarnessToolPolicyPrompt(params.extraSystemPrompt, prompt),
  };
}

function appendPluginHarnessToolPolicyPrompt(existing: string | undefined, prompt: string): string {
  const trimmed = existing?.trim();
  if (!trimmed) {
    return prompt;
  }
  return trimmed.includes(prompt) ? trimmed : `${trimmed}\n\n${prompt}`;
}
