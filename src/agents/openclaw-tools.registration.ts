import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveEffectiveToolPolicy } from "./agent-tools.policy.js";
import { wrapToolWorkspaceRootGuardWithOptions } from "./agent-tools.read.js";
import {
  isToolExplicitlyAllowedByFactoryPolicy,
  mergeFactoryPolicyList,
} from "./openclaw-tools.media-factory-plan.js";
import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import { resolveRequesterToolPolicies } from "./requester-tool-policy.js";
import { withPreparedSessionCapabilityRead } from "./subagents/spawn/subagent-session-store.js";
import type { ToolFsPolicy } from "./tool-fs-policy.js";
import {
  isRuntimeToolAllowed,
  isToolAllowedByPolicies,
  isToolAllowedByPolicyName,
} from "./tool-policy-match.js";
import {
  expandShippedCoreToolPolicyNames,
  mergeAlsoAllowPolicy,
  resolveToolProfilePolicy,
  type ToolPolicyLike,
} from "./tool-policy.js";
import type { AnyAgentTool } from "./tools/common.js";

function expandProgressCardPolicyNames(
  policy: ToolPolicyLike | undefined,
): ToolPolicyLike | undefined {
  return policy
    ? {
        allow: expandShippedCoreToolPolicyNames(policy.allow),
        deny: expandShippedCoreToolPolicyNames(policy.deny),
      }
    : undefined;
}

export function applyNodesToolWorkspaceGuard(
  nodesToolBase: AnyAgentTool,
  options: {
    fsPolicy?: ToolFsPolicy;
    sandboxContainerWorkdir?: string;
    sandboxRoot?: string;
    workspaceDir: string;
  },
): AnyAgentTool {
  if (options.fsPolicy?.workspaceOnly !== true) {
    return nodesToolBase;
  }
  return wrapToolWorkspaceRootGuardWithOptions(
    nodesToolBase,
    options.sandboxRoot ?? options.fsPolicy.root ?? options.workspaceDir,
    {
      containerWorkdir: options.sandboxContainerWorkdir,
      normalizeGuardedPathParams: true,
      pathParamKeys: ["outPath"],
    },
  );
}

type ProgressCardToolRegistrationParams = {
  agentId?: string;
  sandboxAgentId?: string;
  agentSessionKey?: string;
  config?: OpenClawConfig;
  modelId?: string;
  modelProvider?: string;
  pluginToolDenylist?: string[];
  runtimeToolAllowlist?: string[];
  fixedToolListing?: boolean;
};

export function prepareProgressCardToolForOpenClawTools(
  params: ProgressCardToolRegistrationParams,
) {
  return withPreparedSessionCapabilityRead(() =>
    shouldIncludeProgressCardToolForOpenClawTools(params),
  );
}

export function shouldIncludeProgressCardToolForOpenClawTools(
  params: ProgressCardToolRegistrationParams,
): boolean {
  if (params.config?.tools?.updatePlan === false) {
    return false;
  }
  if (
    !isToolAllowedByPolicyName("progress_card", {
      deny: expandShippedCoreToolPolicyNames(params.pluginToolDenylist),
    }) ||
    (!params.fixedToolListing &&
      !isRuntimeToolAllowed("progress_card", params.runtimeToolAllowlist))
  ) {
    return false;
  }
  const effective = resolveEffectiveToolPolicy({
    config: params.config,
    sessionKey: params.agentSessionKey,
    agentId: params.sandboxAgentId ?? params.agentId,
    modelProvider: params.modelProvider,
    modelId: params.modelId,
  });
  const profilePolicy = mergeAlsoAllowPolicy(
    resolveToolProfilePolicy(effective.profile),
    effective.profileAlsoAllow,
  );
  const providerProfilePolicy = mergeAlsoAllowPolicy(
    resolveToolProfilePolicy(effective.providerProfile),
    effective.providerProfileAlsoAllow,
  );
  return isToolAllowedByPolicies(
    "progress_card",
    [
      profilePolicy,
      providerProfilePolicy,
      effective.globalPolicy,
      effective.globalProviderPolicy,
      effective.agentPolicy,
      effective.agentProviderPolicy,
      resolveRequesterToolPolicies({
        config: params.config,
        agentId: params.agentId,
        sessionKey: params.agentSessionKey,
        senderPolicyMode: "never",
      }).subagentPolicy,
    ].map(expandProgressCardPolicyNames),
  );
}

export function resolveOptionalToolRegistrationPolicy(
  options: OpenClawToolsOptions | undefined,
  embedded: boolean,
): { includeMessageTool: boolean; scheduledWidgetExplicitlyAllowed: boolean } {
  const denylist = mergeFactoryPolicyList(
    options?.config?.tools?.deny,
    options?.pluginToolDenylist,
  );
  return {
    includeMessageTool:
      !embedded ||
      options?.sourceReplyDeliveryMode === "message_tool_only" ||
      isToolExplicitlyAllowedByFactoryPolicy({
        toolName: "message",
        allowlist: mergeFactoryPolicyList(
          options?.config?.tools?.allow,
          options?.config?.tools?.alsoAllow,
          options?.pluginToolAllowlist,
        ),
        denylist,
      }),
    scheduledWidgetExplicitlyAllowed: isToolExplicitlyAllowedByFactoryPolicy({
      toolName: "show_widget",
      allowlist: options?.runtimeToolAllowlist,
      denylist,
    }),
  };
}
