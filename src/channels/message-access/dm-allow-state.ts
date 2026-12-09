/** Merges configured and persisted allowFrom entries for channel security audit. */
import type { AccessGroupConfig } from "../../config/types.access-groups.js";
import {
  isAccessGroupAllowFromPrefix,
  isDynamicAccessGroupSupportedForChannel,
  isStaticAccessGroupMemberEligibleForChannel,
  projectStaticAccessGroupAllowFrom,
} from "../allow-from.js";
import type { ChannelId } from "../plugins/types.public.js";
import { readChannelIngressStoreAllowFromForDmPolicy } from "./store-allow-from.js";

export async function resolveDmAllowAuditState(params: {
  provider: ChannelId;
  accountId: string;
  allowFrom?: Array<string | number> | null;
  accessGroups?: Record<string, AccessGroupConfig>;
  dmPolicy?: string | null;
  normalizeEntry?: (raw: string) => string;
}) {
  const projection = projectStaticAccessGroupAllowFrom({
    allowFrom: params.allowFrom,
    accessGroups: params.accessGroups,
    channel: params.provider,
  });
  const hasDirectWildcard = projection.directEntries.includes("*");
  const hasExpandedWildcard = projection.expandedMembers.includes("*");
  const hasWildcard = hasDirectWildcard || hasExpandedWildcard;
  const storeAllowFrom = await readChannelIngressStoreAllowFromForDmPolicy({
    provider: params.provider,
    accountId: params.accountId,
    dmPolicy: params.dmPolicy,
  });
  const normalizeEntry = params.normalizeEntry ?? ((value: string) => value);
  const normalizedCfg: string[] = [];
  for (const raw of projection.directEntries) {
    if (raw === "*" || isAccessGroupAllowFromPrefix(raw)) {
      continue;
    }
    const normalized = normalizeEntry(raw).trim();
    if (normalized && normalized !== "*" && !isAccessGroupAllowFromPrefix(normalized)) {
      normalizedCfg.push(normalized);
    }
  }
  const isTelegram = params.provider.trim().toLowerCase() === "telegram";
  for (const raw of projection.expandedMembers) {
    if (raw === "*" || isAccessGroupAllowFromPrefix(raw)) {
      continue;
    }
    if (isTelegram) {
      const stripped = params.normalizeEntry?.(raw) ?? raw.replace(/^(telegram|tg):/i, "");
      if (isStaticAccessGroupMemberEligibleForChannel(stripped, "telegram")) {
        normalizedCfg.push(stripped);
      }
      continue;
    }
    const normalized = normalizeEntry(raw).trim();
    if (
      normalized !== "*" &&
      !isAccessGroupAllowFromPrefix(normalized) &&
      isStaticAccessGroupMemberEligibleForChannel(normalized, params.provider)
    ) {
      normalizedCfg.push(normalized);
    }
  }
  const normalizedStore: string[] = [];
  for (const raw of storeAllowFrom) {
    if (isAccessGroupAllowFromPrefix(raw)) {
      continue;
    }
    const normalized = normalizeEntry(raw).trim();
    if (normalized && !isAccessGroupAllowFromPrefix(normalized)) {
      normalizedStore.push(normalized);
    }
  }
  const admittedPrincipals = Array.from(new Set([...normalizedCfg, ...normalizedStore]));
  const hasSupportedDynamicAccessGroup = projection.dynamicGroups.some((group) =>
    isDynamicAccessGroupSupportedForChannel(group.type, params.provider),
  );
  return {
    hasDirectWildcard,
    hasWildcard,
    admittedPrincipals,
    missingAccessGroups: projection.missingGroups,
    dynamicAccessGroups: projection.dynamicGroups,
    hasSupportedDynamicAccessGroup,
  };
}
