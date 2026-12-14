import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { readToolAllowlistIntersection, toolPolicyRestrictsTools } from "./tool-policy.js";

type ToolPolicyScopePolicy = Pick<
  ResolvedConversationCapabilityProfile["policy"],
  "delegatedToolPolicy" | "requesterPolicySource" | "inheritedToolPolicy" | "senderPolicy"
>;

export function resolveRequestedToolPolicy(params: {
  disableTools?: boolean;
  toolsAllow?: string[];
}): { allow?: string[]; deny?: string[] } | undefined {
  const runtimeRestrictions =
    params.toolsAllow && (readToolAllowlistIntersection(params.toolsAllow) ?? [params.toolsAllow]);
  return params.disableTools || runtimeRestrictions?.some((allow) => allow.length === 0)
    ? { deny: ["*"] }
    : params.toolsAllow
      ? { allow: params.toolsAllow }
      : undefined;
}

export function promptToolsAllowRestrictsTools(toolsAllow?: string[]): boolean {
  return toolPolicyRestrictsTools(resolveRequestedToolPolicy({ toolsAllow }));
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
}): "turn" | "conversation" {
  const { policy } = params;
  return params.disableTools ||
    (!params.exemptRequestedToolPolicy && toolPolicyRestrictsTools(params.requestedToolPolicy)) ||
    params.scheduledPolicyRestricts === true ||
    params.runtimePluginToolGrant !== undefined ||
    Boolean(policy.delegatedToolPolicy) ||
    (policy.requesterPolicySource === "completion-handoff" &&
      toolPolicyRestrictsTools(policy.inheritedToolPolicy)) ||
    params.swarmCollector === true ||
    toolPolicyRestrictsTools(policy.senderPolicy) ||
    toolPolicyRestrictsTools(params.senderScopedGroupPolicy)
    ? "turn"
    : "conversation";
}

export function isSessionEventSteerEligible(params: {
  disableTools?: boolean;
  toolsAllow?: string[];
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
