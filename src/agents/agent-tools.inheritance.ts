import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { filterToolsByMessageProvider } from "./agent-tools.message-provider-policy.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { resolveAutomationsRunScope } from "./automations-run-scope.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { isConversationToolAllowed } from "./conversation-tool-policy-pipeline.js";
import { CORE_TOOL_DEFINITIONS } from "./core-tool-facts.js";
import type { DelegatedToolDenyFloor } from "./delegated-tool-policy.js";
import { applyGatewayToolPolicy } from "./gateway-tool-policy.js";
import { filterToolsByPolicy } from "./tool-operation-policy.js";
import { createToolPolicyMatcher } from "./tool-policy-match.js";
import { createToolExecutionMatcher } from "./tool-policy-shared.js";
import {
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
  hasRestrictiveAllowPolicy,
  replaceWithEffectiveToolAllowlist,
} from "./tool-policy.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { githubPublishToolDefinition } from "./tools/github-publish-tool.js";

function hasSelfScopedAutomations(options?: InternalCodingToolsOptions): boolean {
  // Native controllers can retain the admitted caller before projecting its run into options.
  return Boolean(
    resolveAutomationsRunScope(options).selfJobId ??
    resolveAutomationsRunScope(getGatewayToolCallerIdentity()).selfJobId,
  );
}

/** A parent's self-only grant is not a grant to work it creates. */
export function childToolDenylist(
  options: InternalCodingToolsOptions | undefined,
  requesterToolDenylist: string[],
  capabilityProfile: ResolvedConversationCapabilityProfile,
): string[] {
  return requesterToolDenylist.concat(
    capabilityProfile.policy.inheritedToolPolicyForSpawn?.deny ?? [],
    hasSelfScopedAutomations(options) ? [AUTOMATIONS_TOOL_NAME] : [],
  );
}

/** Record parent restrictions for future children without adding callable parent tools. */
export function captureChildToolAllowlist(params: {
  options?: InternalCodingToolsOptions;
  capabilityProfile: ResolvedConversationCapabilityProfile;
  tools: AnyAgentTool[];
  inheritedToolAllowlist: string[];
  delegatedToolDenyFloor?: DelegatedToolDenyFloor;
  inheritedToolDenylist: readonly string[];
  includeOpenClawTools: boolean;
  isMemoryFlushRun: boolean;
}) {
  const { options, capabilityProfile } = params;
  const captureAllowlist =
    capabilityProfile.policy.inheritancePolicies.some(hasRestrictiveAllowPolicy);
  const extraNames = options?.additionalInheritedToolNamesRef ?? [];
  extraNames.length = 0;
  // A parent may have no repository while its child receives a worktree.
  // Preserve publication only when the parent's policy permits it; the
  // child's tool assembly checks its own repository.
  if (
    (captureAllowlist || options?.additionalInheritedToolNamesRef) &&
    params.includeOpenClawTools &&
    !params.isMemoryFlushRun &&
    options?.githubPublicationAvailable === false
  ) {
    const permitted = filterToolsByMessageProvider(
      [githubPublishToolDefinition],
      options?.toolPolicyMessageProvider ?? options?.messageProvider,
    ).filter(({ name }) => isConversationToolAllowed(capabilityProfile, name));
    extraNames.push(...applyGatewayToolPolicy(permitted, options?.config).map((tool) => tool.name));
  }
  const grant = params.delegatedToolDenyFloor;
  if (!captureAllowlist && !grant?.allow) {
    return undefined;
  }
  const ordinary = params.inheritedToolAllowlist;
  const childTools = hasSelfScopedAutomations(options)
    ? params.tools.filter((tool) => tool.name !== AUTOMATIONS_TOOL_NAME)
    : params.tools;
  const initial = [...childTools, ...extraNames.map((name) => ({ name }))];
  if (!grant?.allow) {
    replaceWithEffectiveToolAllowlist(ordinary, initial);
    return undefined;
  }
  const refresh = (tools: Array<{ name: string }>) => {
    if (grant.requesterAllow) {
      replaceWithEffectiveToolAllowlist(grant.requesterAllow, tools);
    }
    if (!captureAllowlist) {
      return;
    }
    grant.fallbackDeny = [];
    const groups = buildPluginToolGroups({ tools, toolMeta: getPluginToolMeta });
    const fallback = grant.continuation
      ? capabilityProfile.policy.inheritedToolPolicyForSpawn
      : undefined;
    replaceWithEffectiveToolAllowlist(
      ordinary,
      filterToolsByPolicy(tools, expandPolicyWithPluginGroups(fallback, groups)),
    );
    if (!ordinary.length) {
      grant.fallbackDeny.push("*");
      return;
    }
    const configured = createToolPolicyMatcher(
      expandPolicyWithPluginGroups(
        { allow: ordinary, deny: [...params.inheritedToolDenylist] },
        groups,
      ),
    );
    const exact = createToolExecutionMatcher(ordinary);
    for (const { id } of CORE_TOOL_DEFINITIONS) {
      if (configured(id) && !exact(id)) {
        grant.fallbackDeny.push(id);
      }
    }
  };
  refresh(initial);
  return refresh;
}
