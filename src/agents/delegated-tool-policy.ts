import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { createRuntimeConfigReader } from "../config/runtime-snapshot.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { listAgentIds, resolveAgentConfig } from "./agent-scope.js";
import type { ResolvedConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { normalizeInheritedToolDenylist } from "./inherited-tool-deny.js";
import { resolveSubagentTargetPolicy } from "./subagents/spawn/subagent-target-policy.js";
import { toolPolicyNames } from "./tool-operation-identity.js";
import { createToolPolicyMatcher } from "./tool-policy-match.js";
import {
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
  attachToolAllowlistIntersection,
  attachToolExecutionAllowlist,
  hasRestrictiveAllowPolicy,
} from "./tool-policy.js";

export type DelegatedToolPolicy = NonNullable<SessionEntry["delegatedToolPolicy"]>;
export type DelegatedToolPolicyContext = {
  inheritedToolAllowlist?: string[];
  inheritedToolDenylist?: string[];
  /** Prepared by the host before policy flattening; never accepted from tool arguments. */
  delegatedToolDenyFloor?: DelegatedToolDenyFloor;
  /** Immediate requester execution snapshot; ordinary inherited denies retain revocation fallback. */
  requesterToolDenylist?: string[];
  /** Bound at tool construction so an awaited spawn cannot pin a superseded runtime config. */
  readDelegationConfig?: () => OpenClawConfig;
  /** A mediated producer cannot export its active native delegation exception. */
  delegatedToolPolicyUnavailable?: boolean;
  /** Restrictive requester policy originated at trusted sender/channel ingress. */
  inheritedToolPolicySource?: "sender";
};

export type DelegatedToolDenyFloor = null | {
  policyAgentId: string;
  requesterAllow?: string[];
  allow?: string[][];
  deny: string[];
  completionBlocksGrant?: boolean;
  continuation?: Pick<DelegatedToolPolicy, "requesterSessionKey" | "targetAgentId">;
};

function hasCurrentDelegationGrant(
  config: OpenClawConfig,
  requesterSessionKey: string,
  targetAgentId: string,
): boolean {
  const requesterAgentId = parseAgentSessionKey(requesterSessionKey)?.agentId;
  if (!requesterAgentId || requesterAgentId === targetAgentId) {
    return false;
  }
  const requester = resolveAgentConfig(config, requesterAgentId)?.subagents;
  if (!requester?.delegateToolsTo?.some((target) => target === "*" || target === targetAgentId)) {
    return false;
  }
  return resolveSubagentTargetPolicy({
    requesterAgentId,
    targetAgentId,
    requestedAgentId: targetAgentId,
    allowAgents: requester.allowAgents ?? config.agents?.defaults?.subagents?.allowAgents,
    configuredAgentIds: listAgentIds(config),
  }).ok;
}

/** The creation owner composes this with its existing synchronous pre-commit assertion. */
export function captureDelegatedToolPolicyAssertion(
  config: OpenClawConfig,
  policy: DelegatedToolPolicy | undefined,
  readConfig = createRuntimeConfigReader(config),
): (() => void) | undefined {
  if (!policy) {
    return undefined;
  }
  return () => {
    if (
      !hasCurrentDelegationGrant(readConfig(), policy.requesterSessionKey, policy.targetAgentId)
    ) {
      throw new Error("Delegated tool target authorization changed.");
    }
  };
}

export function createDelegatedToolExecutionAssertion(params: {
  config?: OpenClawConfig;
  capabilityProfile: ResolvedConversationCapabilityProfile;
}) {
  const delegatedPolicy = params.capabilityProfile.policy.delegatedToolPolicy;
  if (!delegatedPolicy) {
    return undefined;
  }
  if (!params.config) {
    throw new Error("Delegated execution requires its source configuration.");
  }
  const assertCurrent = captureDelegatedToolPolicyAssertion(params.config, delegatedPolicy);
  const fallback = params.capabilityProfile.policy.inheritedToolPolicyForSpawn;
  return (tool: Parameters<typeof getPluginToolMeta>[0]) => {
    const groups = buildPluginToolGroups({ tools: [tool], toolMeta: getPluginToolMeta });
    const allowed = createToolPolicyMatcher(expandPolicyWithPluginGroups(fallback, groups));
    return toolPolicyNames(tool).every(allowed) ? undefined : assertCurrent;
  };
}

/** Only trusted native spawn callers receive the separately prepared deny floor. */
export function selectDelegatedToolPolicy(params: {
  config: OpenClawConfig;
  requesterSessionKey: string;
  requesterAgentId: string;
  targetAgentId: string;
  floor?: DelegatedToolDenyFloor;
  requesterToolDenylist?: readonly string[];
  inheritedToolAllowlist?: readonly string[];
  inheritedToolPolicySource?: "sender";
}): DelegatedToolPolicy | undefined {
  const continuation = params.floor?.continuation;
  const requesterSessionKey = continuation?.requesterSessionKey ?? params.requesterSessionKey;
  if (
    params.floor === null ||
    params.inheritedToolPolicySource !== undefined ||
    (continuation &&
      (params.requesterAgentId !== continuation.targetAgentId ||
        params.targetAgentId !== continuation.targetAgentId)) ||
    !hasCurrentDelegationGrant(params.config, requesterSessionKey, params.targetAgentId)
  ) {
    return undefined;
  }
  if (
    !params.floor ||
    (!continuation &&
      params.floor.allow === undefined &&
      hasRestrictiveAllowPolicy({ allow: [...(params.inheritedToolAllowlist ?? [])] }))
  ) {
    throw new Error(
      "Delegated tool target requires a host-prepared deny-only policy or a native snapshot of the independent tool limits. To pass on the requester’s tools, narrow or remove its delegateToolsTo grant.",
    );
  }
  if (params.floor.policyAgentId !== params.requesterAgentId) {
    throw new Error(
      "Delegated tool policy owner differs from the executing requester; borrowed restrictions cannot be waived.",
    );
  }
  if (params.floor.completionBlocksGrant) {
    throw new Error(
      "The next agent couldn't start with the requested tools. Send a new message in this chat to continue.",
    );
  }
  return {
    requesterSessionKey,
    targetAgentId: params.targetAgentId,
    ...(params.floor.allow !== undefined
      ? {
          allow: params.floor.allow.map((allow) => allow.slice()),
          requesterAllow: [...(params.floor.requesterAllow ?? params.inheritedToolAllowlist ?? [])],
        }
      : {}),
    deny: [...params.floor.deny],
    requesterDeny: normalizeInheritedToolDenylist(params.requesterToolDenylist),
  };
}

/** Select and bind one native handoff before either spawn adapter awaits preparation. */
export function prepareNativeDelegatedToolPolicy(params: {
  config: OpenClawConfig;
  requesterSessionKey: string;
  requesterAgentId: string;
  targetAgentId: string;
  context?: DelegatedToolPolicyContext;
}) {
  const context = params.context;
  const policy = selectDelegatedToolPolicy({
    ...params,
    floor: context?.delegatedToolDenyFloor,
    requesterToolDenylist: context?.requesterToolDenylist ?? context?.inheritedToolDenylist,
    inheritedToolAllowlist: context?.inheritedToolAllowlist,
    inheritedToolPolicySource: context?.inheritedToolPolicySource,
  });
  return {
    policy,
    assertCurrent: captureDelegatedToolPolicyAssertion(
      params.config,
      policy,
      context?.readDelegationConfig,
    ),
  };
}

/** Malformed/legacy facts never manufacture an exception to the ordinary snapshot. */
export function readDelegatedToolPolicy(value: unknown): DelegatedToolPolicy | undefined {
  if (
    !isRecord(value) ||
    typeof value.requesterSessionKey !== "string" ||
    !parseAgentSessionKey(value.requesterSessionKey) ||
    typeof value.targetAgentId !== "string" ||
    !isStringArray(value.deny) ||
    !isStringArray(value.requesterDeny) ||
    (value.allow !== undefined &&
      (!Array.isArray(value.allow) ||
        !value.allow.every(isStringArray) ||
        !isStringArray(value.requesterAllow))) ||
    (value.allow === undefined && value.requesterAllow !== undefined) ||
    Object.keys(value).some(
      (key) =>
        ![
          "requesterSessionKey",
          "targetAgentId",
          "allow",
          "requesterAllow",
          "deny",
          "requesterDeny",
        ].includes(key),
    )
  ) {
    return undefined;
  }
  return {
    requesterSessionKey: value.requesterSessionKey,
    targetAgentId: value.targetAgentId,
    ...(Array.isArray(value.allow)
      ? {
          allow: value.allow.map(normalizeInheritedToolDenylist),
          requesterAllow: normalizeInheritedToolDenylist(value.requesterAllow),
        }
      : {}),
    deny: normalizeInheritedToolDenylist(value.deny),
    requesterDeny: normalizeInheritedToolDenylist(value.requesterDeny),
  };
}

/** Lineage is verified by the envelope owner; current config still owns the exception. */
export function resolveDelegatedExecutionToolPolicy(params: {
  config?: OpenClawConfig;
  sessionKey: string;
  spawnedBy: string;
  inheritedToolAllow: string[];
  inheritedToolPolicySource?: "sender";
  delegatedToolPolicy?: DelegatedToolPolicy;
}): { allow?: string[]; deny: string[] } | undefined {
  const floor = params.delegatedToolPolicy;
  const child = parseAgentSessionKey(params.sessionKey);
  if (
    !params.config ||
    !floor ||
    params.inheritedToolPolicySource !== undefined ||
    !child ||
    !(child.rest.startsWith("subagent:") || child.rest.startsWith("dashboard:")) ||
    child.agentId !== floor.targetAgentId ||
    !hasCurrentDelegationGrant(params.config, floor.requesterSessionKey, floor.targetAgentId)
  ) {
    return undefined;
  }
  const allow = floor.allow
    ? [
        ...floor.allow,
        ...(params.spawnedBy !== floor.requesterSessionKey
          ? [attachToolExecutionAllowlist([...(floor.requesterAllow ?? [])])]
          : []),
      ]
    : undefined;
  return {
    ...(allow !== undefined
      ? allow.length
        ? { allow: attachToolAllowlistIntersection(allow.flat(), allow) }
        : {}
      : params.inheritedToolAllow.length
        ? { allow: [...params.inheritedToolAllow] }
        : {}),
    deny: [...floor.deny],
  };
}
