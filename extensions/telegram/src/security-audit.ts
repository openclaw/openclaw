import { parseAccessGroupAllowFromEntry } from "openclaw/plugin-sdk/access-groups";
import { readChannelAllowFromStore } from "openclaw/plugin-sdk/conversation-runtime";
import { resolveNativeSkillsEnabled } from "openclaw/plugin-sdk/native-command-config-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawConfig } from "../runtime-api.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { isNumericTelegramSenderUserId, normalizeTelegramAllowFromEntry } from "./allow-from.js";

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
  const groups = telegramCfg.groups as Record<string, unknown> | undefined;
  const groupsConfigured = Boolean(groups) && Object.keys(groups ?? {}).length > 0;
  const groupAccessPossible =
    groupPolicy === "open" || (groupPolicy === "allowlist" && groupsConfigured);
  if (!groupAccessPossible) {
    appendInvalidAllowFromFinding();
    return findings;
  }

  const storeAllowFrom = await readChannelAllowFromStore("telegram", process.env, accountId).catch(
    () => [],
  );
  const storeHasWildcard = storeAllowFrom.some(
    (value) => (normalizeOptionalString(value) ?? "") === "*",
  );
  collectInvalidAllowFrom(storeAllowFrom, false);
  const groupAllowFrom = Array.isArray(telegramCfg.groupAllowFrom)
    ? telegramCfg.groupAllowFrom
    : [];
  const usesParentAllowFrom = (scope?: { enabled?: boolean; allowFrom?: unknown }) =>
    scope?.enabled !== false && !Array.isArray(scope?.allowFrom);
  const groupAllowFromInherited =
    !groupsConfigured ||
    Object.values(telegramCfg.groups ?? {}).some((group) => {
      if (group?.groupPolicy !== "disabled" || !usesParentAllowFrom(group)) {
        return usesParentAllowFrom(group);
      }
      // Only a topic with its own policy can reopen a disabled group; merge topics as runtime does.
      return Object.values(group.topics ?? {}).some((topic) => {
        const merged = { ...group.topics?.["*"], ...topic };
        return (merged.groupPolicy ?? "disabled") !== "disabled" && usesParentAllowFrom(merged);
      });
    });
  const groupAllowFromHasWildcard = groupAllowFrom.some(
    (value) =>
      (normalizeOptionalString(String(value)) ?? "") === "*" ||
      (groupAllowFromInherited &&
        resolveTelegramSenderGroup(params.cfg.accessGroups, value)?.limitsSenders === false),
  );
  collectInvalidAllowFrom(
    groupAllowFrom.filter(
      (value) =>
        resolveTelegramSenderGroup(params.cfg.accessGroups, value)?.limitsSenders !== false,
    ),
  );

  const groupScopes = Object.values(groups ?? {}).flatMap((value) => {
    if (!value || typeof value !== "object") {
      return [];
    }
    const topics = (value as Record<string, unknown>).topics;
    const scopes: unknown[] = [value];
    return scopes.concat(topics && typeof topics === "object" ? Object.values(topics) : []);
  });
  let anyGroupOverride = false;
  for (const scope of groupScopes) {
    if (scope && typeof scope === "object") {
      anyGroupOverride =
        collectInvalidAllowFrom((scope as Record<string, unknown>).allowFrom) || anyGroupOverride;
    }
  }

  const fallbackAllowFrom =
    !Array.isArray(telegramCfg.groupAllowFrom) && Array.isArray(telegramCfg.allowFrom)
      ? telegramCfg.allowFrom
      : [];
  const fallbackLimitsSenders =
    fallbackAllowFrom.some((entry) => String(entry).trim() !== "") &&
    !fallbackAllowFrom.some(
      (entry) =>
        String(entry).trim() === "*" ||
        resolveTelegramSenderGroup(params.cfg.accessGroups, entry)?.limitsSenders === false,
    );
  const hasAnySenderAllowlist =
    groupAllowFrom.length > 0 || fallbackLimitsSenders || anyGroupOverride;

  appendInvalidAllowFromFinding();

  if (storeHasWildcard || groupAllowFromHasWildcard) {
    findings.push({
      checkId: "channels.telegram.groups.allowFrom.wildcard",
      severity: "critical",
      title: "Telegram group allowlist contains wildcard",
      detail:
        'Telegram group sender allowlist contains "*" or an access group that matches every sender, which allows any group member to run /… commands and control directives.',
      remediation:
        'Remove "*" and access groups that match every sender from channels.telegram.groupAllowFrom, and "*" from the pairing store; prefer explicit numeric Telegram user IDs.',
    });
    return findings;
  }

  if (!hasAnySenderAllowlist) {
    const skillsEnabled = resolveNativeSkillsEnabled({
      providerId: "telegram",
      providerSetting: telegramCfg.commands?.nativeSkills,
      globalSetting: params.cfg.commands?.nativeSkills,
    });
    findings.push({
      checkId: "channels.telegram.groups.allowFrom.missing",
      severity: "critical",
      title: "Telegram group commands have no sender allowlist",
      detail:
        `Telegram group access is enabled but no sender allowlist is configured; this allows any group member to invoke /… commands` +
        (skillsEnabled ? " (including skill commands)." : "."),
      remediation:
        "Set channels.telegram.groupAllowFrom or per-group groups.<id>.allowFrom to explicit numeric Telegram user IDs. Pairing authorizes DM senders only.",
    });
  }

  return findings;
}
