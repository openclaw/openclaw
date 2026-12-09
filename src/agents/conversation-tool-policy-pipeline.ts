import { readPluginSessionWorkAuthority } from "../gateway/plugin-session-work-authority.js";
import { isFrozenTemplateToolAllowPolicy } from "../templates/tool-policy-runtime.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { participationToolPolicy } from "./participation-ceiling.js";
import {
  applyToolPolicyPipeline,
  buildDefaultToolPolicyPipelineSteps,
  type ToolPolicyPipelineStep,
} from "./tool-policy-pipeline.js";
import { mergeAlsoAllowPolicy, type ToolPolicyLike } from "./tool-policy.js";

function mergePolicyAllowlist<TPolicy extends ToolPolicyLike>(
  policy: TPolicy | undefined,
  alsoAllow: readonly string[] | undefined,
): TPolicy | undefined {
  if (isFrozenTemplateToolAllowPolicy(policy)) {
    return policy;
  }
  return mergeAlsoAllowPolicy(policy, alsoAllow ? [...alsoAllow] : undefined);
}

/**
 * Resolves the shared policy layers once so local and remote fixed tool surfaces cannot
 * diverge on profile `alsoAllow`, sender, sandbox, delegation, or runtime-cap semantics.
 */
export function resolveConversationToolPolicies(params: {
  capabilityProfile: Pick<ResolvedConversationCapabilityProfile, "policy">;
  additionalProfileAllow?: readonly string[];
  additionalPolicyAllow?: readonly string[];
  additionalInheritedAllow?: readonly string[];
}) {
  const policy = params.capabilityProfile.policy;
  const profileAllow = [
    ...(policy.profileAlsoAllow ?? []),
    ...(params.additionalProfileAllow ?? []),
  ];
  const providerProfileAllow = [
    ...(policy.providerProfileAlsoAllow ?? []),
    ...(params.additionalProfileAllow ?? []),
  ];
  return {
    profilePolicy: mergePolicyAllowlist(policy.profilePolicy, profileAllow),
    providerProfilePolicy: mergePolicyAllowlist(policy.providerProfilePolicy, providerProfileAllow),
    globalPolicy: mergePolicyAllowlist(policy.globalPolicy, params.additionalPolicyAllow),
    globalProviderPolicy: mergePolicyAllowlist(
      policy.globalProviderPolicy,
      params.additionalPolicyAllow,
    ),
    agentPolicy: mergePolicyAllowlist(policy.agentPolicy, params.additionalPolicyAllow),
    agentProviderPolicy: mergePolicyAllowlist(
      policy.agentProviderPolicy,
      params.additionalPolicyAllow,
    ),
    groupPolicy: mergePolicyAllowlist(policy.groupPolicy, params.additionalPolicyAllow),
    senderPolicy: mergePolicyAllowlist(policy.senderPolicy, params.additionalPolicyAllow),
    sandboxPolicy: mergePolicyAllowlist(policy.sandboxPolicy, params.additionalPolicyAllow),
    subagentPolicy: mergePolicyAllowlist(policy.subagentPolicy, params.additionalPolicyAllow),
    runtimeToolPolicy: policy.runtimeToolPolicyForInheritance,
    inheritedToolPolicy: mergePolicyAllowlist(
      policy.inheritedToolPolicy,
      params.additionalInheritedAllow,
    ),
  };
}

/** Builds the canonical ordered policy pipeline for a resolved conversation. */
export function buildConversationToolPolicyPipelineSteps(params: {
  capabilityProfile: ResolvedConversationCapabilityProfile;
  policies: ReturnType<typeof resolveConversationToolPolicies>;
  includeRuntimeToolPolicy: boolean;
  unavailableCoreToolReason?: string;
}): ToolPolicyPipelineStep[] {
  const profile = params.capabilityProfile.policy;
  const step = (
    policy: ToolPolicyLike | undefined,
    label: string,
    kind: "session" | "runtime" = "session",
  ): ToolPolicyPipelineStep => ({
    policy,
    source: { kind },
    label,
    unavailableCoreToolReason: params.unavailableCoreToolReason,
  });
  return [
    ...buildDefaultToolPolicyPipelineSteps({
      profilePolicy: params.policies.profilePolicy,
      profile: profile.profile,
      profileUnavailableCoreWarningAllowlist: profile.profilePolicy?.allow,
      providerProfilePolicy: params.policies.providerProfilePolicy,
      providerProfile: profile.providerProfile,
      providerProfileUnavailableCoreWarningAllowlist: profile.providerProfilePolicy?.allow,
      globalPolicy: params.policies.globalPolicy,
      globalProviderPolicy: params.policies.globalProviderPolicy,
      agentPolicy: params.policies.agentPolicy,
      agentProviderPolicy: params.policies.agentProviderPolicy,
      groupPolicy: params.policies.groupPolicy,
      senderPolicy: params.policies.senderPolicy,
      agentId: profile.agentId,
      sources: profile.sources,
      unavailableCoreToolReason: params.unavailableCoreToolReason,
    }),
    step(params.policies.sandboxPolicy, "sandbox tools.allow"),
    step(params.policies.subagentPolicy, "subagent tools.allow"),
    ...(params.includeRuntimeToolPolicy
      ? [step(params.policies.runtimeToolPolicy, "runtime tools.allow", "runtime")]
      : []),
    step(params.policies.inheritedToolPolicy, "inherited tools"),
    ...(params.includeRuntimeToolPolicy
      ? profile.sourceRestrictionPolicies.map((policy) =>
          step(policy, "source restrictions", "runtime"),
        )
      : []),
    ...(params.includeRuntimeToolPolicy
      ? (readPluginSessionWorkAuthority()?.toolConstraints ?? []).map((allow) =>
          step({ allow: [...allow] }, "accepted service work", "runtime"),
        )
      : []),
    ...(profile.operatorAuthority?.participationCeiling
      ? [
          step(
            participationToolPolicy(profile.operatorAuthority.participationCeiling),
            "participation ceiling",
            "runtime",
          ),
        ]
      : []),
  ];
}

/** Projects a fixed runtime catalog through the exact conversation policy pipeline. */
export function projectConversationToolNames<TName extends string>(params: {
  capabilityProfile: ResolvedConversationCapabilityProfile;
  toolNames: readonly TName[];
  toolMeta?: (tool: { name: TName }) => { pluginId: string; ownerUnverified?: boolean } | undefined;
  warn: (message: string) => void;
}): TName[] {
  const policies = resolveConversationToolPolicies({
    capabilityProfile: params.capabilityProfile,
  });
  const tools = params.toolNames.map((name) => ({ name }));
  return applyToolPolicyPipeline({
    tools,
    toolMeta: params.toolMeta ?? (() => undefined),
    warn: params.warn,
    steps: buildConversationToolPolicyPipelineSteps({
      capabilityProfile: params.capabilityProfile,
      policies,
      includeRuntimeToolPolicy: true,
    }),
  }).map((tool) => tool.name);
}

export function isConversationToolAllowed(
  capabilityProfile: ResolvedConversationCapabilityProfile,
  toolName: string,
  toolMeta?: { pluginId: string; ownerUnverified?: boolean },
): boolean {
  return (
    projectConversationToolNames({
      capabilityProfile,
      toolNames: [toolName],
      toolMeta: () => toolMeta,
      warn: () => undefined,
    }).length === 1
  );
}
