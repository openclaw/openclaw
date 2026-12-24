import { parseAccessGroupAllowFromEntry } from "openclaw/plugin-sdk/access-groups";
import { readChannelAllowFromStore } from "openclaw/plugin-sdk/conversation-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawConfig } from "../runtime-api.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { isNumericTelegramSenderUserId, normalizeTelegramAllowFromEntry } from "./allow-from.js";
import { resolveTelegramEffectiveGroupPolicy } from "./group-access.js";
import { resolveTelegramTopicConfig } from "./group-config-helpers.js";

function resolveTelegramSenderGroup(accessGroups: OpenClawConfig["accessGroups"], entry: unknown) {
  const name = typeof entry === "string" ? parseAccessGroupAllowFromEntry(entry) : null;
  const group =
    name && accessGroups && Object.hasOwn(accessGroups, name) ? accessGroups[name] : undefined;
  if (!name || group?.type !== "message.senders") {
    return null;
  }
  const members = (["*", "telegram"] as const).flatMap((key) => {
    const values = group.members?.[key];
    return Array.isArray(values)
      ? values
          .filter((value) => typeof value === "string")
          .map((value) => ({ key, value: value.trim() }))
      : [];
  });
  if (members.length === 0) {
    return null;
  }
  const limitsSenders =
    members.some(({ value }) => value !== "") && !members.some(({ value }) => value === "*");
  return { name, members, limitsSenders };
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
  const collectInvalidAllowFrom = (entries: unknown, resolveAccessGroups = true) => {
    if (!Array.isArray(entries)) {
      return false;
    }
    for (const entry of entries) {
      const group = resolveAccessGroups
        ? resolveTelegramSenderGroup(params.cfg.accessGroups, entry)
        : null;
      if (group?.limitsSenders) {
        for (const { key, value } of group.members) {
          if (value && !isNumericTelegramSenderUserId(value.replace(/^(telegram|tg):/i, ""))) {
            invalidTelegramAllowFromEntries.add(
              `accessGroups.${group.name}.members.${key}: ${value}`,
            );
          }
        }
        continue;
      }
      const normalized = normalizeTelegramAllowFromEntry(entry);
      if (normalized && normalized !== "*" && !isNumericTelegramSenderUserId(normalized)) {
        invalidTelegramAllowFromEntries.add(normalized);
      }
    }
    return entries.length > 0;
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
  collectInvalidAllowFrom(telegramCfg.allowFrom);
  if (params.cfg.commands?.text === false) {
    appendInvalidAllowFromFinding();
    return findings;
  }

  const defaultGroupPolicy = params.cfg.channels?.defaults?.groupPolicy;
  const groupPolicy = telegramCfg.groupPolicy ?? defaultGroupPolicy ?? "allowlist";
  const configuredGroups = Object.entries(telegramCfg.groups ?? {});
  if (groupPolicy === "disabled" || (groupPolicy !== "open" && configuredGroups.length === 0)) {
    appendInvalidAllowFromFinding();
    return findings;
  }

  const storeAllowFrom = await readChannelAllowFromStore("telegram", process.env, accountId).catch(
    () => [],
  );
  collectInvalidAllowFrom(storeAllowFrom, false);
  const matchesEverySender = (entry: unknown) =>
    String(entry).trim() === "*" ||
    resolveTelegramSenderGroup(params.cfg.accessGroups, entry)?.limitsSenders === false;
  const readGroupAllowFrom = (entries: unknown): unknown[] | undefined => {
    if (!Array.isArray(entries)) {
      return undefined;
    }
    collectInvalidAllowFrom(entries.filter((entry) => !matchesEverySender(entry)));
    return entries;
  };
  const groupAllowFrom = readGroupAllowFrom(telegramCfg.groupAllowFrom);
  const fallbackAllowFrom = Array.isArray(telegramCfg.allowFrom) ? telegramCfg.allowFrom : [];

  const openGroupRemediation =
    'When the effective groupPolicy is "open", account-level lists do not limit messages: give the group or topic its own allowFrom, or use groupPolicy "allowlist" together with a numeric sender list.';

  // Classify the sender list each reachable group and topic uses at runtime.
  let hasWildcard = false;
  let hasMissing = false;
  const groups: typeof configuredGroups = configuredGroups.length ? configuredGroups : [["*", {}]];
  for (const [groupId, groupConfig] of groups) {
    for (const topicId of [undefined, ...Object.keys(groupConfig?.topics ?? {})]) {
      const topicConfig = resolveTelegramTopicConfig(groupConfig, topicId);
      const ownAllowFrom = readGroupAllowFrom(topicConfig?.allowFrom ?? groupConfig?.allowFrom);
      const policy = resolveTelegramEffectiveGroupPolicy({
        cfg: params.cfg,
        telegramCfg: { ...telegramCfg, groupPolicy },
        groupConfig,
        topicConfig,
      });
      if (
        groupConfig?.enabled === false ||
        topicConfig?.enabled === false ||
        policy === "disabled"
      ) {
        continue;
      }
      const allowFrom = ownAllowFrom ?? groupAllowFrom ?? fallbackAllowFrom;
      if (allowFrom.some(matchesEverySender)) {
        // The DM allowFrom fallback needs a group list, not a narrower DM list.
        if (ownAllowFrom ?? groupAllowFrom) {
          hasWildcard = true;
        } else {
          hasMissing = true;
        }
      } else if (!ownAllowFrom) {
        const hasSenders = allowFrom.some((entry) => String(entry).trim() !== "");
        // "open" ignores inherited lists; an open account already gets the groups.open warning.
        // Under "allowlist" without senders, runtime admits everyone to listed groups but not via "*".
        hasMissing ||=
          policy === "open"
            ? !hasSenders || groupPolicy !== "open"
            : !hasSenders && groupId !== "*";
      }
    }
  }

  appendInvalidAllowFromFinding();

  if (hasWildcard) {
    findings.push({
      checkId: "channels.telegram.groups.allowFrom.wildcard",
      severity: "critical",
      title: "Telegram group allowlist contains wildcard",
      detail:
        'Telegram group sender allowlist contains "*" or an access group that matches every sender, which allows any group member to run /… commands and control directives.',
      remediation: `Remove "*" and access groups that match every sender from channels.telegram.groupAllowFrom and per-group or per-topic allowFrom; prefer explicit numeric Telegram user IDs. ${openGroupRemediation}`,
    });
  }

  if (hasMissing) {
    findings.push({
      checkId: "channels.telegram.groups.allowFrom.missing",
      severity: "critical",
      title: "Telegram group has no effective sender allowlist",
      detail:
        "At least one Telegram group or topic has no sender allowlist in effect; any member there can send messages to the agent.",
      remediation: `Set channels.telegram.groupAllowFrom or per-group groups.<id>.allowFrom to explicit numeric Telegram user IDs. ${openGroupRemediation} Pairing authorizes DM senders only.`,
    });
  }

  return findings;
}
