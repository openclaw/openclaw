import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { filterToolsByMessageProvider } from "./agent-tools.message-provider-policy.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { isConversationToolAllowed } from "./conversation-tool-policy-pipeline.js";
import { CORE_TOOL_DEFINITIONS } from "./core-tool-facts.js";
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
import { githubPublishToolDefinition } from "./tools/github-publish-tool.js";

/** Record parent restrictions for future children without adding callable parent tools. */
export function captureChildToolAllowlist(params: {
  options?: InternalCodingToolsOptions;
  capabilityProfile: ResolvedConversationCapabilityProfile;
  tools: AnyAgentTool[];
  inheritedToolAllowlist: string[];
  requesterToolAllowlist?: string[];
  inheritedToolDenylist?: string[];
  requesterToolDenylist?: readonly string[];
  includeOpenClawTools: boolean;
  isMemoryFlushRun: boolean;
}): void {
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
  captureEffectiveChildToolPolicy({
    ...params,
    tools: [...params.tools, ...extraNames.map((name) => ({ name }))],
  });
}

export function captureEffectiveChildToolPolicy(params: {
  capabilityProfile: ResolvedConversationCapabilityProfile;
  tools: Array<{ name: string }>;
  inheritedToolAllowlist: string[];
  requesterToolAllowlist?: string[];
  inheritedToolDenylist?: string[];
  requesterToolDenylist?: readonly string[];
}): void {
  const { capabilityProfile, tools, inheritedToolDenylist } = params;
  if (inheritedToolDenylist) {
    inheritedToolDenylist.splice(
      0,
      inheritedToolDenylist.length,
      ...(params.requesterToolDenylist ?? []),
      ...(capabilityProfile.policy.inheritedToolPolicyForSpawn?.deny ?? []),
    );
  }
  if (
    params.requesterToolAllowlist &&
    (capabilityProfile.policy.delegateToolsWithoutOwnAllowlist ||
      capabilityProfile.policy.delegatedToolPolicy?.allow !== undefined)
  ) {
    replaceWithEffectiveToolAllowlist(params.requesterToolAllowlist, tools);
  }
  if (
    params.inheritedToolAllowlist.length === 0 &&
    !capabilityProfile.policy.inheritancePolicies.some(hasRestrictiveAllowPolicy)
  ) {
    return;
  }
  const fallback = capabilityProfile.policy.delegatedToolPolicy?.allow
    ? capabilityProfile.policy.inheritedToolPolicyForSpawn
    : undefined;
  const groups = buildPluginToolGroups({ tools, toolMeta: getPluginToolMeta });
  replaceWithEffectiveToolAllowlist(
    params.inheritedToolAllowlist,
    filterToolsByPolicy(tools, expandPolicyWithPluginGroups(fallback, groups)),
  );
  if (params.inheritedToolAllowlist.length === 0) {
    inheritedToolDenylist?.push("*");
  } else if (inheritedToolDenylist) {
    const ordinary = createToolPolicyMatcher(
      expandPolicyWithPluginGroups(
        { allow: params.inheritedToolAllowlist, deny: inheritedToolDenylist },
        groups,
      ),
    );
    const exact = createToolExecutionMatcher(params.inheritedToolAllowlist);
    inheritedToolDenylist.push(
      ...CORE_TOOL_DEFINITIONS.flatMap(({ id }) => (ordinary(id) && !exact(id) ? [id] : [])),
    );
  }
}
