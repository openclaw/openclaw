import {
  isAccessGroupAllowFromPrefix,
  isTelegramStaticAccessGroupMemberValid,
  projectStaticAccessGroupAllowFrom,
  type StaticAccessGroupProjection,
} from "openclaw/plugin-sdk/access-groups";
import { readChannelAllowFromStore } from "openclaw/plugin-sdk/conversation-runtime";
import { resolveNativeSkillsEnabled } from "openclaw/plugin-sdk/native-command-config-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawConfig } from "../runtime-api.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { isNumericTelegramSenderUserId, normalizeTelegramAllowFromEntry } from "./allow-from.js";

function sanitizeAuditText(value: string): string {
  return value.replace(/\p{Cc}+/gu, " ").trim();
}

function formatAuditList(entries: string[]): string {
  const more = entries.length > 5 ? ` (+${entries.length - 5} more)` : "";
  return `${entries.slice(0, 5).join(", ")}${more}`;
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
  const invalidAccessGroupBuckets: Array<{ path: string; count: number }> = [];
  const seenStaticGroups = new Set<string>();
  const missingGroupAccessGroups = new Map<string, string>();
  const dynamicGroupAccessGroups = new Map<string, { scopeLabel: string; type: string }>();
  const collectInvalidStoreAllowFrom = (entries: unknown) => {
    if (!Array.isArray(entries)) {
      return;
    }
    for (const entry of entries) {
      const normalized = normalizeTelegramAllowFromEntry(entry);
      if (normalized && normalized !== "*" && !isNumericTelegramSenderUserId(normalized)) {
        invalidTelegramAllowFromEntries.add(sanitizeAuditText(normalized));
      }
    }
  };
  const collectInvalidConfiguredAllowFrom = (
    entries: unknown,
    scope: "dm" | "group",
    scopeLabel: string,
    projected?: StaticAccessGroupProjection,
  ) => {
    if (!Array.isArray(entries)) {
      return false;
    }
    const projection =
      projected ??
      projectStaticAccessGroupAllowFrom({
        allowFrom: entries,
        accessGroups: params.cfg.accessGroups,
        channel: "telegram",
      });
    for (const entry of projection.directEntries) {
      const normalized = normalizeTelegramAllowFromEntry(entry);
      if (!normalized || normalized === "*" || isNumericTelegramSenderUserId(normalized)) {
        continue;
      }
      invalidTelegramAllowFromEntries.add(
        sanitizeAuditText(isAccessGroupAllowFromPrefix(normalized) ? entry : normalized),
      );
    }
    for (const group of projection.staticGroups) {
      if (seenStaticGroups.has(group.name)) {
        continue;
      }
      seenStaticGroups.add(group.name);
      const path = `accessGroups.${sanitizeAuditText(group.name)}.members`;
      for (const [suffix, members] of [
        ['["*"]', group.sharedMembers],
        [".telegram", group.channelMembers],
      ] as const) {
        const count = members.filter(
          (member) => !isTelegramStaticAccessGroupMemberValid(member),
        ).length;
        if (count > 0) {
          invalidAccessGroupBuckets.push({ path: `${path}${suffix}`, count });
        }
      }
    }
    if (scope === "group") {
      for (const name of projection.missingGroups) {
        if (!missingGroupAccessGroups.has(name)) {
          missingGroupAccessGroups.set(name, scopeLabel);
        }
      }
      for (const { name, type } of projection.dynamicGroups) {
        if (!dynamicGroupAccessGroups.has(name)) {
          dynamicGroupAccessGroups.set(name, { scopeLabel, type });
        }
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
  const appendAccessGroupInvalidMembersFinding = () => {
    if (invalidAccessGroupBuckets.length === 0) {
      return;
    }
    const buckets = invalidAccessGroupBuckets.map(
      ({ path, count }) => `${path} (${count} invalid ${count === 1 ? "entry" : "entries"})`,
    );
    findings.push({
      checkId: "channels.telegram.allowFrom.access_group_invalid_members",
      severity: "warn",
      title: "Telegram access groups contain invalid sender entries",
      detail: `Telegram sender authorization requires numeric Telegram user IDs. Invalid access group members: ${formatAuditList(buckets)}.`,
      remediation:
        'Replace invalid entries in members.telegram with positive numeric Telegram user IDs. Move entries in members["*"] intended for another channel to its channel key, or replace them with positive numeric Telegram user IDs.',
    });
  };
  const appendGroupAccessGroupFindings = () => {
    if (missingGroupAccessGroups.size > 0) {
      const references = Array.from(
        missingGroupAccessGroups,
        ([name, scopeLabel]) =>
          `${sanitizeAuditText(scopeLabel)} references accessGroup:${sanitizeAuditText(name)}`,
      );
      findings.push({
        checkId: "channels.telegram.groups.access_group_missing",
        severity: "warn",
        title: "Telegram group allowlist references missing access groups",
        detail: `${formatAuditList(references)}. Missing access groups fail closed and grant no group access.`,
        remediation:
          "Define the referenced access groups under accessGroups or remove the references.",
      });
    }
    if (dynamicGroupAccessGroups.size > 0) {
      const references = Array.from(
        dynamicGroupAccessGroups,
        ([name, { scopeLabel, type }]) =>
          `${sanitizeAuditText(scopeLabel)} references accessGroup:${sanitizeAuditText(name)} (type "${sanitizeAuditText(type)}")`,
      );
      findings.push({
        checkId: "channels.telegram.groups.access_group_dynamic",
        severity: "warn",
        title: "Telegram group allowlist uses unsupported dynamic access groups",
        detail: `${formatAuditList(references)}. Unsupported dynamic access groups fail closed and grant no group access.`,
        remediation: "Use static message.senders groups or remove the references.",
      });
    }
  };
  collectInvalidConfiguredAllowFrom(telegramCfg.allowFrom, "dm", "channels.telegram.allowFrom");
  if (params.cfg.commands?.text === false) {
    appendInvalidAllowFromFinding();
    appendAccessGroupInvalidMembersFinding();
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
    appendAccessGroupInvalidMembersFinding();
    return findings;
  }

  const storeAllowFrom = await readChannelAllowFromStore("telegram", process.env, accountId).catch(
    () => [],
  );
  const storeHasWildcard = storeAllowFrom.some(
    (value) => (normalizeOptionalString(value) ?? "") === "*",
  );
  collectInvalidStoreAllowFrom(storeAllowFrom);
  const groupAllowFrom = Array.isArray(telegramCfg.groupAllowFrom)
    ? telegramCfg.groupAllowFrom
    : [];
  const groupProjection = projectStaticAccessGroupAllowFrom({
    allowFrom: groupAllowFrom,
    accessGroups: params.cfg.accessGroups,
    channel: "telegram",
  });
  const groupAllowFromPath = "channels.telegram.groupAllowFrom";
  collectInvalidConfiguredAllowFrom(groupAllowFrom, "group", groupAllowFromPath, groupProjection);
  const directGroupAllowFromHasWildcard = groupProjection.directEntries.includes("*");
  const wildcardPaths = new Set<string>();
  for (const group of groupProjection.staticGroups) {
    const path = `accessGroups.${sanitizeAuditText(group.name)}.members`;
    if (group.sharedMembers.includes("*")) {
      wildcardPaths.add(`${path}["*"]`);
    }
    if (group.channelMembers.includes("*")) {
      wildcardPaths.add(`${path}.telegram`);
    }
  }
  const staticGroupWildcardSources = Array.from(wildcardPaths);
  const groupAllowFromHasWildcard =
    directGroupAllowFromHasWildcard || staticGroupWildcardSources.length > 0;
  let anyGroupOverride = false;
  for (const [groupId, value] of Object.entries(groups ?? {})) {
    if (!value || typeof value !== "object") {
      continue;
    }
    const group = value as Record<string, unknown>;
    const groupPath = `channels.telegram.groups.${groupId}`;
    anyGroupOverride =
      collectInvalidConfiguredAllowFrom(group.allowFrom, "group", `${groupPath}.allowFrom`) ||
      anyGroupOverride;
    if (!group.topics || typeof group.topics !== "object") {
      continue;
    }
    for (const [topicId, topic] of Object.entries(group.topics)) {
      if (!topic || typeof topic !== "object") {
        continue;
      }
      anyGroupOverride =
        collectInvalidConfiguredAllowFrom(
          (topic as Record<string, unknown>).allowFrom,
          "group",
          `${groupPath}.topics.${topicId}.allowFrom`,
        ) || anyGroupOverride;
    }
  }

  const hasAnySenderAllowlist =
    storeAllowFrom.length > 0 || groupAllowFrom.length > 0 || anyGroupOverride;

  appendInvalidAllowFromFinding();
  appendAccessGroupInvalidMembersFinding();
  appendGroupAccessGroupFindings();

  if (storeHasWildcard || groupAllowFromHasWildcard) {
    const sourcesList =
      staticGroupWildcardSources.length > 0
        ? [
            formatAuditList(staticGroupWildcardSources),
            ...(directGroupAllowFromHasWildcard ? [groupAllowFromPath] : []),
            ...(storeHasWildcard ? ["pairing store"] : []),
          ].join(", ")
        : "";
    findings.push({
      checkId: "channels.telegram.groups.allowFrom.wildcard",
      severity: "critical",
      title: "Telegram group allowlist contains wildcard",
      detail: sourcesList
        ? `Telegram group sender allowlist contains "*" in ${sourcesList}, which allows any group member to run /… commands and control directives.`
        : 'Telegram group sender allowlist contains "*", which allows any group member to run /… commands and control directives.',
      remediation: sourcesList
        ? `Remove "*" from ${sourcesList}; prefer explicit numeric Telegram user IDs.`
        : 'Remove "*" from channels.telegram.groupAllowFrom and pairing store; prefer explicit numeric Telegram user IDs.',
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
        "Approve yourself via pairing (recommended), or set channels.telegram.groupAllowFrom (or per-group groups.<id>.allowFrom).",
    });
  }

  return findings;
}
