/**
 *
 * Keeps optional tool gating separate from tool construction so config and execution contracts decide exposure.
 */
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ToolGrant } from "../shared/tool-grant.js";
import { resolveEffectiveToolPolicy } from "./agent-tools.policy.js";
import { wrapToolWorkspaceRootGuardWithOptions } from "./agent-tools.read.js";
import { isPrimaryBootstrapRun } from "./bootstrap-routing.js";
import type { resolveConversationQuestionInputMode } from "./conversation-capability-profile.js";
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

/** Wraps the nodes tool with a workspace-only output-path guard when policy requires it. */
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
  runtimeToolAllowlist?: ToolGrant;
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
  // `tools.updatePlan` is the shipped kill switch for the replacement progress_card tool.
  if (params.config?.tools?.updatePlan === false) {
    return false;
  }
  if (
    !isToolAllowedByPolicyName("progress_card", {
      deny: expandShippedCoreToolPolicyNames(params.pluginToolDenylist),
    }) ||
    // A fixed listing builds it whatever the run allowlist names; the turn policy gates calls.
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

type PrimarySessionToolRegistrationParams = {
  config?: OpenClawConfig;
  agentSessionKey?: string;
  pluginToolDenylist?: string[];
};

/** ask_user is listed on every turn; a turn that cannot carry a question refuses the call. */
export function resolveAskUserTurnRefusal(params: {
  questionInputMode?: ReturnType<typeof resolveConversationQuestionInputMode>;
  clientCaps?: string[];
  listingClientCaps?: string[];
}): string | undefined {
  return (params.questionInputMode !== "native" && params.questionInputMode !== "buttons") ||
    (params.clientCaps ?? params.listingClientCaps)?.includes(GATEWAY_CLIENT_CAPS.NO_QUESTION_INPUT)
    ? "ask_user cannot ask on this turn: this channel or client has no question input. Ask the question in your reply instead."
    : undefined;
}

export function shouldIncludePrimarySessionToolForOpenClawTools(
  toolName: "ask_user" | "secrets",
  params: PrimarySessionToolRegistrationParams,
): boolean {
  const sessionKey = params.agentSessionKey?.trim();
  if (!sessionKey) {
    return false;
  }
  const deny = uniqueStrings([
    ...(params.config?.tools?.deny ?? []),
    ...(params.pluginToolDenylist ?? []),
  ]);
  return isPrimaryBootstrapRun(sessionKey) && isToolAllowedByPolicyName(toolName, { deny });
}
