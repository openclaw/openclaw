import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { filterToolsByMessageProvider } from "./agent-tools.message-provider-policy.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { isConversationToolAllowed } from "./conversation-tool-policy-pipeline.js";
import { CORE_TOOL_DEFINITIONS } from "./core-tool-facts.js";
import type { DelegatedToolDenyFloor } from "./delegated-tool-policy.js";
import { applyGatewayToolPolicy } from "./gateway-tool-policy.js";
import { resolveNativeWebSearchRoute } from "./native-web-search.js";
import { filterToolsByPolicy } from "./tool-operation-policy.js";
import { createToolPolicyMatcher } from "./tool-policy-match.js";
import { createToolExecutionMatcher } from "./tool-policy-shared.js";
import {
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
  hasRestrictiveAllowPolicy,
  replaceWithEffectiveToolAllowlist,
} from "./tool-policy.js";
import { githubPublishToolDefinition } from "./tools/github-publish-parameters.js";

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
  const grant = params.delegatedToolDenyFloor;
  const capturesChildPolicy = captureAllowlist || Boolean(grant?.allow);
  const extraNames = options?.additionalInheritedToolNamesRef ?? [];
  extraNames.length = 0;
  if (params.includeOpenClawTools && !params.isMemoryFlushRun) {
    const unlisted: Array<{ name: string; parameters: unknown }> = [];
    if (
      (captureAllowlist || options?.additionalInheritedToolNamesRef) &&
      options?.githubPublicationAvailable === false
    ) {
      unlisted.push(githubPublishToolDefinition);
    }
    if (
      capturesChildPolicy &&
      !params.tools.some((tool) => tool.name === "web_search") &&
      resolveNativeWebSearchRoute({
        ...options,
        preparedRequesterPolicy: capabilityProfile.policy,
        modelSupportsTools: options?.modelCompat?.supportsTools,
        sandboxToolPolicy: capabilityProfile.policy.sandboxPolicy,
        pluginMetadataSnapshot: options?.preparedModelRuntime?.metadataSnapshot,
      }).kind === "native"
    ) {
      unlisted.push({ name: "web_search", parameters: {} });
    }
    const permitted = filterToolsByMessageProvider(
      unlisted,
      options?.toolPolicyMessageProvider ?? options?.messageProvider,
    ).filter(({ name }) => isConversationToolAllowed(capabilityProfile, name));
    extraNames.push(...applyGatewayToolPolicy(permitted, options?.config).map((tool) => tool.name));
  }
  if (!capturesChildPolicy) {
    return undefined;
  }
  const ordinary = params.inheritedToolAllowlist;
  const initial = [...params.tools, ...extraNames.map((name) => ({ name }))];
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
