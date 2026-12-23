import type { TelegramGroupConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type {
  AuditTelegramGroupMembershipParams,
  TelegramGroupMembershipAudit,
} from "./audit.types.js";

// Merges topics as message delivery does: group, then the "*" topic, then the exact topic.
function groupAllowsUnmentioned(group: TelegramGroupConfig | undefined): boolean {
  if (!group || group.enabled === false) {
    return false;
  }
  const { topics = {}, ...base } = group;
  const topicPolicies = Object.values(topics).map((topic) => ({
    ...base,
    ...topics["*"],
    ...topic,
  }));
  return [base, ...topicPolicies].some(
    (policy) =>
      policy.enabled !== false &&
      policy.groupPolicy !== "disabled" &&
      (policy.requireMention === false || policy.requireMentionInBotThreads === false),
  );
}

export function collectTelegramUnmentionedGroupIds(
  groups: Record<string, TelegramGroupConfig> | undefined,
) {
  const configuredGroups = groups && typeof groups === "object" ? groups : undefined;
  const hasWildcardUnmentionedGroups = groupAllowsUnmentioned(configuredGroups?.["*"]);
  const groupIds: string[] = [];
  let unresolvedGroups = 0;
  for (const [key, value] of Object.entries(configuredGroups ?? {})) {
    if (key === "*" || !groupAllowsUnmentioned(value)) {
      continue;
    }
    const id = normalizeOptionalString(key) ?? "";
    if (!id) {
      continue;
    }
    if (/^-?\d+$/.test(id)) {
      groupIds.push(id);
    } else {
      unresolvedGroups += 1;
    }
  }
  groupIds.sort((a, b) => a.localeCompare(b));
  return { groupIds, unresolvedGroups, hasWildcardUnmentionedGroups };
}

export async function auditTelegramGroupMembership(
  params: AuditTelegramGroupMembershipParams,
): Promise<TelegramGroupMembershipAudit> {
  const started = Date.now();
  const token = normalizeOptionalString(params.token) ?? "";
  if (!token || params.groupIds.length === 0) {
    return {
      ok: true,
      checkedGroups: 0,
      unresolvedGroups: 0,
      hasWildcardUnmentionedGroups: false,
      groups: [],
      elapsedMs: Date.now() - started,
    };
  }

  const { auditTelegramGroupMembershipImpl } = await import("./audit-membership-runtime.js");
  const result = await auditTelegramGroupMembershipImpl({
    ...params,
    token,
  });
  return {
    ...result,
    elapsedMs: Date.now() - started,
  };
}
