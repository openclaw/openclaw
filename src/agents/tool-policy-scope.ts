import {
  type ToolGrant,
  isExactToolGrant,
  toolGrantNames,
  toolGrantPolicy,
} from "../shared/tool-grant.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import {
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
  toolPolicyRestrictsTools,
} from "./tool-policy.js";

type ToolPolicyScopePolicy = Pick<
  ResolvedConversationCapabilityProfile["policy"],
  "delegatedToolPolicy" | "requesterPolicySource" | "inheritedToolPolicy" | "senderPolicy"
>;

export function resolveRequestedToolPolicy(params: {
  disableTools?: boolean;
  toolsAllow?: ToolGrant;
}): { allow?: string[]; deny?: string[] } | undefined {
  const runtimeRestrictions =
    params.toolsAllow &&
    (isExactToolGrant(params.toolsAllow)
      ? [params.toolsAllow]
      : (readToolAllowlistIntersection(params.toolsAllow) ?? [params.toolsAllow]));
  return params.disableTools ||
    runtimeRestrictions?.some((allow) => toolGrantNames(allow).length === 0)
    ? { deny: ["*"] }
    : toolGrantPolicy(params.toolsAllow);
}

export function promptToolsAllowRestrictsTools(toolsAllow?: string[]): boolean {
  return toolPolicyRestrictsTools(resolveRequestedToolPolicy({ toolsAllow }));
}

function withoutDeniedNames(
  policy: { allow?: string[]; deny?: string[] } | undefined,
  names: readonly string[] | undefined,
): { allow?: string[]; deny?: string[] } | undefined {
  if (!policy?.deny || !names?.length) {
    return policy;
  }
  const denied = new Set(names);
  return {
    allow: policy.allow,
    deny: policy.deny.filter((name) => !denied.has(normalizeToolPolicyName(name))),
  };
}

export function classifyToolPolicyScope(params: {
  disableTools?: boolean;
  requestedToolPolicy?: { allow?: string[]; deny?: string[] };
  exemptRequestedToolPolicy?: boolean;
  scheduledPolicyRestricts?: boolean;
  runtimePluginToolGrant?: unknown;
  swarmCollector?: boolean;
  policy: ToolPolicyScopePolicy;
  senderScopedGroupPolicy?: { deny?: string[] };
  senderRoleDeny?: readonly string[];
}): "turn" | "conversation" {
  const { policy } = params;
  return params.disableTools ||
    (!params.exemptRequestedToolPolicy && toolPolicyRestrictsTools(params.requestedToolPolicy)) ||
    params.scheduledPolicyRestricts === true ||
    params.runtimePluginToolGrant !== undefined ||
    Boolean(policy.delegatedToolPolicy) ||
    (policy.requesterPolicySource === "completion-handoff" &&
      toolPolicyRestrictsTools(
        withoutDeniedNames(policy.inheritedToolPolicy, params.senderRoleDeny),
      )) ||
    params.swarmCollector === true ||
    toolPolicyRestrictsTools(policy.senderPolicy) ||
    toolPolicyRestrictsTools(params.senderScopedGroupPolicy)
    ? "turn"
    : "conversation";
}

export function isSessionEventSteerEligible(params: {
  disableTools?: boolean;
  toolsAllow?: ToolGrant;
  scheduled: boolean;
  runtimePluginToolGrant?: unknown;
  swarmCollector?: boolean;
  policy: ToolPolicyScopePolicy &
    Pick<
      ResolvedConversationCapabilityProfile["policy"],
      "groupPolicy" | "runtimeToolPolicyForInheritance"
    >;
}): boolean {
  return (
    !params.scheduled &&
    params.policy.requesterPolicySource === "current-request" &&
    !toolPolicyRestrictsTools(params.policy.groupPolicy) &&
    !toolPolicyRestrictsTools(params.policy.runtimeToolPolicyForInheritance) &&
    classifyToolPolicyScope({
      disableTools: params.disableTools,
      requestedToolPolicy: resolveRequestedToolPolicy(params),
      runtimePluginToolGrant: params.runtimePluginToolGrant,
      swarmCollector: params.swarmCollector,
      policy: params.policy,
    }) === "conversation"
  );
}
