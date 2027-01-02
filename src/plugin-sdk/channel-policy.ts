import { asNullableRecord as asObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeStringEntries,
  uniqueStrings,
} from "../../packages/normalization-core/src/string-normalization.js";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { parseAccessGroupAllowFromEntry } from "../channels/allow-from.js";
import {
  createAllowlistProviderRestrictSendersWarningCollector,
  createConditionalWarningCollector,
} from "../channels/plugins/group-policy-warnings.js";
import type { ChannelSecurityAdapter } from "../channels/plugins/types.adapters.js";
import type { ChannelSecurityDmPolicy } from "../channels/plugins/types.core.js";
import { collectProviderDangerousNameMatchingScopes } from "../config/dangerous-name-matching.js";
import type { GroupPolicy } from "../config/types.base.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createScopedDmSecurityResolver } from "./channel-config-helpers.js";
export { intersectToolPolicies } from "../agents/tool-policy-shared.js";
export type {
  GroupToolPolicyBySenderConfig,
  GroupToolPolicyConfig,
} from "../config/types.tools.js";
export {
  composeAccountWarningCollectors,
  buildOpenGroupPolicyConfigureRouteAllowlistWarning,
  composeWarningCollectors,
  createAllowlistProviderGroupPolicyWarningCollector,
  createConditionalWarningCollector,
  createAllowlistProviderOpenWarningCollector,
  createAllowlistProviderRouteAllowlistWarningCollector,
  createOpenGroupPolicyRestrictSendersWarningCollector,
  createOpenProviderGroupPolicyWarningCollector,
  createOpenProviderConfiguredRouteWarningCollector,
  buildOpenGroupPolicyRestrictSendersWarning,
  buildOpenGroupPolicyWarning,
  collectAllowlistProviderGroupPolicyWarnings,
  collectAllowlistProviderRestrictSendersWarnings,
  collectOpenGroupPolicyConfiguredRouteWarnings,
  collectOpenGroupPolicyRestrictSendersWarnings,
  collectOpenGroupPolicyRouteAllowlistWarnings,
  collectOpenProviderGroupPolicyWarnings,
  projectAccountConfigWarningCollector,
  projectAccountWarningCollector,
  projectConfigAccountIdWarningCollector,
  projectConfigWarningCollector,
  projectWarningCollector,
} from "../channels/plugins/group-policy-warnings.js";
export { buildAccountScopedDmSecurityPolicy } from "../channels/plugins/helpers.js";
export {
  resolveChannelGroupPolicy,
  resolveChannelGroupRequireMention,
  resolveChannelGroupToolsPolicy,
  resolveChannelGroups,
  resolveChannelGroupsConfigPath,
  resolveToolsBySender,
  type ChannelGroupPolicy,
} from "../config/group-policy.js";
export {
  buildChannelGroupsScopeTree,
  encodeScopeSegment,
  resolveScopeIntroHint,
  resolveScopeKeyCaseInsensitive,
  resolveScopeRequireMention,
  resolveScopeToolsPolicy,
  scopeKey,
  type ScopeNode,
  type ScopePath,
  type ScopeTree,
} from "../config/group-scope-tree.js";
export {
  DM_GROUP_ACCESS_REASON,
  readStoreAllowFromForDmPolicy,
  resolveDmGroupAccessWithLists,
  resolveEffectiveAllowFromLists,
  resolveOpenDmAllowlistAccess,
} from "./channel-access-compat.js";
export { createAllowlistProviderRestrictSendersWarningCollector };

type GroupRouteAccessDecision = {
  allowed: boolean;
  groupPolicy: GroupPolicy;
  reason: "allowed" | "disabled" | "empty_allowlist" | "route_not_allowlisted" | "route_disabled";
};

type SenderGroupAccessDecision = {
  allowed: boolean;
  groupPolicy: GroupPolicy;
  providerMissingFallbackApplied: boolean;
  reason: "allowed" | "disabled" | "empty_allowlist" | "sender_not_allowlisted";
};

/** @deprecated Use `resolveChannelMessageIngress` from `openclaw/plugin-sdk/channel-ingress-runtime`. */
export function resolveSenderScopedGroupPolicy(params: {
  groupPolicy: GroupPolicy;
  groupAllowFrom: string[];
}): GroupPolicy {
  if (params.groupPolicy === "disabled") {
    return "disabled";
  }
  return params.groupAllowFrom.length > 0 ? "allowlist" : "open";
}

/** @deprecated Use route descriptors with `resolveChannelMessageIngress` from `openclaw/plugin-sdk/channel-ingress-runtime`. */
export function evaluateGroupRouteAccessForPolicy(params: {
  groupPolicy: GroupPolicy;
  routeAllowlistConfigured: boolean;
  routeMatched: boolean;
  routeEnabled?: boolean;
}): GroupRouteAccessDecision {
  if (params.groupPolicy === "disabled") {
    return { allowed: false, groupPolicy: params.groupPolicy, reason: "disabled" };
  }
  if (params.routeMatched && params.routeEnabled === false) {
    return { allowed: false, groupPolicy: params.groupPolicy, reason: "route_disabled" };
  }
  if (params.groupPolicy === "allowlist") {
    if (!params.routeAllowlistConfigured) {
      return { allowed: false, groupPolicy: params.groupPolicy, reason: "empty_allowlist" };
    }
    if (!params.routeMatched) {
      return { allowed: false, groupPolicy: params.groupPolicy, reason: "route_not_allowlisted" };
    }
  }
  return { allowed: true, groupPolicy: params.groupPolicy, reason: "allowed" };
}

/** @deprecated Use `resolveChannelMessageIngress` from `openclaw/plugin-sdk/channel-ingress-runtime`. */
export function evaluateSenderGroupAccessForPolicy(params: {
  groupPolicy: GroupPolicy;
  providerMissingFallbackApplied?: boolean;
  groupAllowFrom: string[];
  senderId: string;
  isSenderAllowed: (senderId: string, allowFrom: string[]) => boolean;
}): SenderGroupAccessDecision {
  const providerMissingFallbackApplied = Boolean(params.providerMissingFallbackApplied);
  let reason: SenderGroupAccessDecision["reason"] = "allowed";
  if (params.groupPolicy === "disabled") {
    reason = "disabled";
  } else if (params.groupPolicy === "allowlist") {
    if (params.groupAllowFrom.length === 0) {
      reason = "empty_allowlist";
    } else if (!params.isSenderAllowed(params.senderId, params.groupAllowFrom)) {
      reason = "sender_not_allowlisted";
    }
  }
  return {
    allowed: reason === "allowed",
    groupPolicy: params.groupPolicy,
    providerMissingFallbackApplied,
    reason,
  };
}

export function normalizeAllowFromList(list: Array<string | number> | undefined | null): string[] {
  if (!Array.isArray(list)) {
    return [];
  }
  return normalizeStringEntries(list);
}

export function coerceNativeSetting(value: unknown): boolean | "auto" | undefined {
  if (value === true || value === false || value === "auto") {
    return value;
  }
  return undefined;
}

export type ChannelMutableAllowlistCandidate = {
  pathLabel: string;
  list: unknown;
};

type StandardAllowlistScope = {
  prefix: string;
  account: Record<string, unknown>;
};

export function collectStandardAllowlistLists(
  scope: StandardAllowlistScope,
  options: {
    includeAllowFrom?: boolean;
    includeGroupAllowFrom?: boolean;
    includeDm?: boolean;
    includeGroups?: boolean;
    groupsKey?: string;
    groupField?: string;
  } = {},
): ChannelMutableAllowlistCandidate[] {
  const lists: ChannelMutableAllowlistCandidate[] = [];
  if (options.includeAllowFrom !== false) {
    lists.push({ pathLabel: `${scope.prefix}.allowFrom`, list: scope.account.allowFrom });
  }
  if (options.includeGroupAllowFrom !== false) {
    lists.push({
      pathLabel: `${scope.prefix}.groupAllowFrom`,
      list: scope.account.groupAllowFrom,
    });
  }
  if (options.includeDm) {
    const dm = asObjectRecord(scope.account.dm);
    if (dm) {
      lists.push({ pathLabel: `${scope.prefix}.dm.allowFrom`, list: dm.allowFrom });
    }
  }
  if (options.includeGroups) {
    const groupsKey = options.groupsKey ?? "groups";
    const groupField = options.groupField ?? "allowFrom";
    const groups = asObjectRecord(scope.account[groupsKey]);
    if (groups) {
      for (const [groupKey, groupRaw] of Object.entries(groups)) {
        const group = asObjectRecord(groupRaw);
        if (!group) {
          continue;
        }
        lists.push({
          pathLabel: `${scope.prefix}.${groupsKey}.${groupKey}.${groupField}`,
          list: group[groupField],
        });
      }
    }
  }
  return lists;
}

function stripMutableAllowEntryPrefixes(value: string, prefixes: readonly string[]): string {
  let current = value;
  for (;;) {
    const prefix = prefixes.find(
      (candidate) => current.slice(0, candidate.length).toLowerCase() === candidate.toLowerCase(),
    );
    if (prefix === undefined) {
      return current;
    }
    current = current.slice(prefix.length).trim();
  }
}

export function buildMutableAllowEntryDetector(params: {
  prefixes?: readonly string[];
  stableIdPattern: RegExp;
}): (entry: string) => boolean {
  const prefixes = (params.prefixes ?? []).filter((prefix) => prefix.length > 0);
  return (entry) => {
    const text = entry.trim();
    if (!text || text === "*" || parseAccessGroupAllowFromEntry(text) !== null) {
      return false;
    }
    const normalized = stripMutableAllowEntryPrefixes(text, prefixes);
    if (!normalized) {
      return false;
    }
    params.stableIdPattern.lastIndex = 0;
    return !params.stableIdPattern.test(normalized);
  };
}

type ChannelMutableAllowlistHit = {
  path: string;
  entry: string;
  dangerousFlagPath: string;
};

function collectMutableAllowlistWarningLines(
  hits: ChannelMutableAllowlistHit[],
  channel: string,
): string[] {
  if (hits.length === 0) {
    return [];
  }
  const exampleLines = hits
    .slice(0, 8)
    .map((hit) => `- ${sanitizeForLog(hit.path)}: ${sanitizeForLog(hit.entry)}`);
  const remaining =
    hits.length > 8 ? `- +${hits.length - 8} more mutable allowlist entries.` : null;
  const flagPaths = uniqueStrings(hits.map((hit) => hit.dangerousFlagPath));
  const flagHint =
    flagPaths.length === 1
      ? sanitizeForLog(flagPaths[0] ?? "")
      : `${sanitizeForLog(flagPaths[0] ?? "")} (and ${flagPaths.length - 1} other scope flags)`;
  return [
    `- Found ${hits.length} mutable allowlist ${hits.length === 1 ? "entry" : "entries"} across ${channel} while name matching is disabled by default.`,
    ...exampleLines,
    ...(remaining ? [remaining] : []),
    `- Option A (break-glass): enable ${flagHint}=true to keep name/email/nick matching.`,
    "- Option B (recommended): resolve names/emails/nicks to stable sender IDs and rewrite the allowlist entries.",
  ];
}

export function createDangerousNameMatchingMutableAllowlistWarningCollector(params: {
  channel: string;
  detector: (entry: string) => boolean;
  collectLists: (scope: {
    prefix: string;
    account: Record<string, unknown>;
    dangerousFlagPath: string;
  }) => ChannelMutableAllowlistCandidate[];
}) {
  return ({ cfg }: { cfg: OpenClawConfig }): string[] => {
    const hits: ChannelMutableAllowlistHit[] = [];
    for (const scope of collectProviderDangerousNameMatchingScopes(cfg, params.channel)) {
      if (scope.dangerousNameMatchingEnabled) {
        continue;
      }
      for (const candidate of params.collectLists(scope)) {
        if (!Array.isArray(candidate.list)) {
          continue;
        }
        for (const entry of candidate.list) {
          const text = String(entry).trim();
          if (!text || text === "*" || !params.detector(text)) {
            continue;
          }
          hits.push({
            path: candidate.pathLabel,
            entry: text,
            dangerousFlagPath: scope.dangerousFlagPath,
          });
        }
      }
    }
    return collectMutableAllowlistWarningLines(hits, params.channel);
  };
}

export function createRestrictSendersChannelSecurity<
  ResolvedAccount extends { accountId?: string | null },
>(params: {
  channelKey: string;
  resolveDmPolicy: (account: ResolvedAccount) => string | null | undefined;
  resolveDmAllowFrom: (account: ResolvedAccount) => Array<string | number> | null | undefined;
  resolveGroupPolicy: (account: ResolvedAccount) => GroupPolicy | null | undefined;
  surface: string;
  openScope: string;
  groupPolicyPath: string;
  groupAllowFromPath: string;
  mentionGated?: boolean;
  findingTitle?: string;
  providerConfigPresent?: (cfg: OpenClawConfig) => boolean;
  resolveFallbackAccountId?: (account: ResolvedAccount) => string | null | undefined;
  defaultDmPolicy?: string;
  allowFromPathSuffix?: string;
  policyPathSuffix?: string;
  approveChannelId?: string;
  approveHint?: string;
  normalizeDmEntry?: (raw: string) => string;
  classifyEntryAuthentication?: ChannelSecurityDmPolicy["classifyEntryAuthentication"];
  inheritSharedDefaultsFromDefaultAccount?: boolean;
  dmRouting?: ChannelSecurityAdapter<ResolvedAccount>["dmRouting"];
}): ChannelSecurityAdapter<ResolvedAccount> {
  const collectOpenGroupFindings = createConditionalWarningCollector.findings({
    collectWarnings: createAllowlistProviderRestrictSendersWarningCollector<ResolvedAccount>({
      providerConfigPresent:
        params.providerConfigPresent ?? ((cfg) => cfg.channels?.[params.channelKey] !== undefined),
      resolveGroupPolicy: params.resolveGroupPolicy,
      surface: params.surface,
      openScope: params.openScope,
      groupPolicyPath: params.groupPolicyPath,
      groupAllowFromPath: params.groupAllowFromPath,
      mentionGated: params.mentionGated,
    }),
    checkId: `channels.${params.channelKey}.groups.open`,
    severity: "warn",
    title: params.findingTitle ?? `${params.surface} security warning`,
  });
  return {
    resolveDmPolicy: createScopedDmSecurityResolver<ResolvedAccount>({
      channelKey: params.channelKey,
      resolvePolicy: params.resolveDmPolicy,
      resolveAllowFrom: params.resolveDmAllowFrom,
      resolveFallbackAccountId: params.resolveFallbackAccountId,
      defaultPolicy: params.defaultDmPolicy,
      allowFromPathSuffix: params.allowFromPathSuffix,
      policyPathSuffix: params.policyPathSuffix,
      approveChannelId: params.approveChannelId,
      approveHint: params.approveHint,
      normalizeEntry: params.normalizeDmEntry,
      classifyEntryAuthentication: params.classifyEntryAuthentication,
      inheritSharedDefaultsFromDefaultAccount: params.inheritSharedDefaultsFromDefaultAccount,
    }),
    ...(params.dmRouting ? { dmRouting: params.dmRouting } : {}),
    collectWarnings: collectOpenGroupFindings,
  };
}
