import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { resolveEffectiveToolPolicy, resolveGroupToolPolicy } from "./agent-tools.policy.js";
import type { RequesterOrigin } from "./requester-origin.js";
import { resolveRequesterToolPolicies } from "./requester-tool-policy.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
import {
  resolveScheduledToolCallerContext,
  type ScheduledToolPolicyContext,
} from "./scheduled-tool-policy.js";
import { resolveSenderToolPolicy } from "./sender-tool-policy.js";
import type { TrustedSubagentCompletionHandoff } from "./subagents/announce/subagent-announce-handoff.js";
import { withPreparedSessionCapabilityRead } from "./subagents/spawn/subagent-session-store.js";
import { isRuntimeToolAllowed, isToolAllowedByPolicies } from "./tool-policy-match.js";
import { mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "./tool-policy.js";

export type WebSearchToolPolicyParams = {
  requesterOrigin?: RequesterOrigin;
  webSearchEnabled?: boolean;
  config?: OpenClawConfig;
  modelProvider?: string;
  modelId?: string;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  sandboxToolPolicy?: SandboxToolPolicy;
  messageProvider?: string;
  agentAccountId?: string | null;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  spawnedBy?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  inputProvenance?: InputProvenance;
  trustedInternalHandoff?: TrustedSubagentCompletionHandoff;
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  runtimeToolAllowlist?: string[];
  preparedRequesterPolicy?: Pick<
    ReturnType<typeof resolveRequesterToolPolicies>,
    | "delegated"
    | "groupPolicy"
    | "senderPolicy"
    | "subagentPolicy"
    | "inheritedToolPolicy"
    | "sourceRestrictionPolicies"
  >;
};

type WebSearchToolPolicyResolution = {
  allowed: boolean;
  persistentAllowed: boolean;
};

/** Prepares stored session capability facts, so callers need no warm Gateway projection. */
export function resolveWebSearchToolPolicyAsync(
  params: WebSearchToolPolicyParams,
): Promise<WebSearchToolPolicyResolution> {
  return withPreparedSessionCapabilityRead(() => resolveWebSearchToolPolicy(params));
}

/** Resolves current and sender-independent policy for the managed web_search tool. */
export function resolveWebSearchToolPolicy(
  params: WebSearchToolPolicyParams,
): WebSearchToolPolicyResolution {
  if (params.webSearchEnabled === false) {
    return { allowed: false, persistentAllowed: false };
  }
  const {
    agentId,
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    profile,
    providerProfile,
    profileAlsoAllow,
    providerProfileAlsoAllow,
  } = resolveEffectiveToolPolicy({
    config: params.config,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    modelProvider: params.modelProvider,
    modelId: params.modelId,
  });
  const profilePolicy = mergeAlsoAllowPolicy(resolveToolProfilePolicy(profile), profileAlsoAllow);
  const providerProfilePolicy = mergeAlsoAllowPolicy(
    resolveToolProfilePolicy(providerProfile),
    providerProfileAlsoAllow,
  );
  const callerContext = resolveScheduledToolCallerContext({
    scheduledToolPolicy: params.scheduledToolPolicy,
    channel: params.messageProvider,
  });
  const groupPolicyParams = {
    config: params.config,
    sessionKey: params.scheduledToolPolicy?.ownerSessionKey ?? params.sessionKey,
    spawnedBy: params.spawnedBy,
    messageProvider: callerContext.local
      ? params.messageProvider
      : (callerContext.channel ?? undefined),
    groupId: params.groupId,
    groupChannel: params.groupChannel,
    groupSpace: params.groupSpace,
    accountId: params.scheduledToolPolicy?.ownerAccountId ?? params.agentAccountId,
    requireConfiguredAccount: params.scheduledToolPolicy?.mode === "account",
    senderPolicyMode: params.scheduledToolPolicy ? ("never" as const) : ("always" as const),
  };
  const senderPolicyParams = {
    config: params.config,
    agentId,
    sessionKey: params.sessionKey,
    messageProvider: params.messageProvider,
  };
  const requesterPolicies =
    params.preparedRequesterPolicy ??
    resolveRequesterToolPolicies({
      ...groupPolicyParams,
      requesterOrigin: params.requesterOrigin,
      agentId,
      senderId: params.senderId,
      senderName: params.senderName,
      senderUsername: params.senderUsername,
      senderE164: params.senderE164,
      inputProvenance: params.inputProvenance,
      trustedInternalHandoff: params.trustedInternalHandoff,
      sessionId: params.sessionId,
      modelProvider: params.modelProvider,
      modelId: params.modelId,
      senderPolicyMode: params.scheduledToolPolicy ? "never" : "always",
      groupPolicySessionKey: params.scheduledToolPolicy?.ownerSessionKey,
      requireConfiguredGroupAccount: params.scheduledToolPolicy?.mode === "account",
    });
  const persistentGroupPolicy = requesterPolicies.delegated
    ? undefined
    : resolveGroupToolPolicy(groupPolicyParams);
  const persistentSenderPolicy =
    requesterPolicies.delegated || params.scheduledToolPolicy
      ? undefined
      : resolveSenderToolPolicy(senderPolicyParams);
  const fixedPolicies = [
    profilePolicy,
    providerProfilePolicy,
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
  ];
  const trailingPolicies = [
    params.sandboxToolPolicy,
    requesterPolicies.subagentPolicy,
    requesterPolicies.inheritedToolPolicy,
  ];
  return {
    // Runtime caps apply only to this turn; persistent policy keeps provider sessions reusable.
    allowed:
      isRuntimeToolAllowed("web_search", params.runtimeToolAllowlist) &&
      isToolAllowedByPolicies("web_search", [
        ...fixedPolicies,
        requesterPolicies.groupPolicy,
        requesterPolicies.senderPolicy,
        ...(requesterPolicies.sourceRestrictionPolicies ?? []),
        ...trailingPolicies,
      ]),
    persistentAllowed: isToolAllowedByPolicies("web_search", [
      ...fixedPolicies,
      persistentGroupPolicy,
      persistentSenderPolicy,
      ...trailingPolicies,
    ]),
  };
}
