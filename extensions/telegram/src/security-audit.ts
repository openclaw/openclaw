import { readChannelAllowFromStore } from "openclaw/plugin-sdk/conversation-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawConfig } from "../runtime-api.js";
import { resolveTelegramAccountConfig } from "./account-config.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { resolveTelegramSenders } from "./allow-from.js";

function isRuntimeIdKey(key: string, sign: 1 | -1): boolean {
  const id = Number(key);
  return key === "*" || (Number.isSafeInteger(id) && id * sign > 0 && String(id) === key);
}

export async function collectTelegramSecurityAuditFindings(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  account: ResolvedTelegramAccount;
}) {
  const findings: Array<{
    checkId: string;
    severity: "info" | "warn" | "critical";
    title: string;
    detail: string;
    remediation?: string;
  }> = [];

  const telegramCfg = params.account.config ?? {};
  const accountId =
    normalizeOptionalString(params.accountId) ?? params.account.accountId ?? "default";
  const invalidTelegramAllowFromEntries = new Set<string>();
  const readSenders = (
    allowFrom: Array<string | number> | undefined,
    accessGroups = params.cfg.accessGroups,
  ) => {
    const senders = resolveTelegramSenders(accessGroups, allowFrom);
    for (const entry of senders.invalidEntries) {
      invalidTelegramAllowFromEntries.add(entry);
    }
    return senders;
  };
  const appendInvalidAllowFromFinding = () => {
    if (invalidTelegramAllowFromEntries.size === 0) {
      return;
    }
    const examples = Array.from(invalidTelegramAllowFromEntries).slice(0, 5);
    const more =
      invalidTelegramAllowFromEntries.size > examples.length
        ? ` (+${invalidTelegramAllowFromEntries.size - examples.length} more)`
        : "";
    findings.push({
      checkId: "channels.telegram.allowFrom.invalid_entries",
      severity: "warn",
      title: "Telegram allowlist contains non-numeric entries",
      detail:
        "Telegram sender authorization requires numeric Telegram user IDs. " +
        `Found non-numeric allowFrom entries: ${examples.join(", ")}${more}.`,
      remediation:
        "Replace @username entries with numeric Telegram user IDs (use setup to resolve), then re-run the audit.",
    });
  };
  readSenders(telegramCfg.allowFrom);

  const defaultGroupPolicy = params.cfg.channels?.defaults?.groupPolicy;
  const groupPolicy = telegramCfg.groupPolicy ?? defaultGroupPolicy ?? "allowlist";
  const groups = Object.entries(telegramCfg.groups ?? {});
  if (groupPolicy === "disabled" || (groupPolicy !== "open" && groups.length === 0)) {
    appendInvalidAllowFromFinding();
    return findings;
  }

  const storeAllowFrom = await readChannelAllowFromStore("telegram", process.env, accountId).catch(
    () => [],
  );
  readSenders(storeAllowFrom, {});
  readSenders(telegramCfg.groupAllowFrom);

  if (groups.length === 0) {
    groups.push(["*", {}]);
  }
  let hasWildcard = false;
  let hasMissing = false;
  for (const [groupId, groupConfig] of groups) {
    if (!groupConfig || !isRuntimeIdKey(groupId, -1)) {
      continue;
    }
    const topics = groupConfig.topics ?? {};
    const topicIds = Object.keys(topics).filter((id) => isRuntimeIdKey(id, 1));
    for (const topicId of [undefined, ...topicIds]) {
      const topicConfig = topicId ? { ...topics["*"], ...topics[topicId] } : undefined;
      const ownAllowFrom = topicConfig?.allowFrom ?? groupConfig.allowFrom;
      const groupAllowFrom = ownAllowFrom ?? telegramCfg.groupAllowFrom;
      const senders = readSenders(groupAllowFrom ?? telegramCfg.allowFrom);
      const policy = topicConfig?.groupPolicy ?? groupConfig.groupPolicy ?? groupPolicy;
      const enabled = groupConfig.enabled !== false && topicConfig?.enabled !== false;
      if (!enabled || policy === "disabled") {
        continue;
      }
      const hasNoSenderLimit =
        !ownAllowFrom &&
        (policy === "open"
          ? groupPolicy !== "open" || !senders.hasEntries
          : groupId !== "*" && !senders.hasEntries);
      if (senders.hasWildcard && groupAllowFrom) {
        hasWildcard = true;
      } else if (senders.hasWildcard || hasNoSenderLimit) {
        hasMissing = true;
      }
    }
  }

  appendInvalidAllowFromFinding();

  const groupAllowFromPath = resolveTelegramAccountConfig(params.cfg, accountId)?.groupAllowFrom
    ? `channels.telegram.accounts.${accountId}.groupAllowFrom`
    : "channels.telegram.groupAllowFrom";
  const openGroupRemediation =
    'When the effective groupPolicy is "open", account-level lists do not limit messages: give the group or topic its own allowFrom, or use groupPolicy "allowlist" together with a numeric sender list.';

  if (hasWildcard) {
    findings.push({
      checkId: "channels.telegram.groups.allowFrom.wildcard",
      severity: "critical",
      title: "Telegram group allowlist contains wildcard",
      detail: `At least one group or topic of Telegram account "${accountId}" uses a sender allowlist with "*" or an access group that matches every sender; any member there can send messages to the agent.`,
      remediation: `Remove "*" and access groups that match every sender from ${groupAllowFromPath} and per-group or per-topic allowFrom; prefer explicit numeric Telegram user IDs. ${openGroupRemediation}`,
    });
  }

  if (hasMissing) {
    findings.push({
      checkId: "channels.telegram.groups.allowFrom.missing",
      severity: "critical",
      title: "Telegram group has no effective sender allowlist",
      detail: `At least one group or topic of Telegram account "${accountId}" has no sender allowlist in effect; any member there can send messages to the agent.`,
      remediation: `Set ${groupAllowFromPath} or per-group groups.<id>.allowFrom to explicit numeric Telegram user IDs. ${openGroupRemediation} Pairing authorizes DM senders only.`,
    });
  }

  return findings;
}
