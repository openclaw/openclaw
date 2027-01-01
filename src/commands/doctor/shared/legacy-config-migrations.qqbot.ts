import { globSync } from "node:fs";
import {
  normalizeUniqueStringEntries,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import { parseAccessGroupAllowFromEntry } from "../../../channels/allow-from.js";
import {
  getRecord,
  type LegacyConfigMigrationSpec,
  type LegacyConfigRule,
} from "../../../config/legacy.shared.js";
import { resolveOAuthDir } from "../../../config/paths.js";
import type { PluginInstallRecord } from "../../../config/types.plugins.js";
import { compareOpenClawVersions } from "../../../config/version.js";
import { ToolPolicySchema } from "../../../config/zod-schema.agent-runtime.js";
import { resolveAllowFromAccountId } from "../../../pairing/pairing-store-keys.js";
import { readChannelAllowEntries } from "../../../pairing/pairing-store-sqlite.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "../../../plugins/installed-plugin-index-record-reader.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "../../../state/openclaw-state-db-readonly.js";
import {
  listQQBotConfigEntries,
  migrateClientSecretFile,
  migrateDefaultAccount,
  shouldCreateEnvironmentOnlyQQBotConfig,
} from "./legacy-config-migrations.qqbot-account.js";

export const APPROVALS_DISABLED_SENTINEL = "openclaw:approval-disabled";

type QQBotConfigMigrationParams = ReturnType<typeof listQQBotConfigEntries>[number] & {
  changes: string[];
};

function hasQQBotEntryMatching(
  value: unknown,
  predicate: (entry: Record<string, unknown>, inheritedEntry?: Record<string, unknown>) => boolean,
): boolean {
  const qqbot = getRecord(value);
  return Boolean(
    qqbot &&
    listQQBotConfigEntries(qqbot).some(({ entry, inheritedEntry }) =>
      predicate(entry, inheritedEntry),
    ),
  );
}

function qqbotEntryRule(
  message: string,
  predicate: Parameters<typeof hasQQBotEntryMatching>[1],
): LegacyConfigRule {
  return {
    path: ["channels", "qqbot"],
    message,
    match: (value) => hasQQBotEntryMatching(value, predicate),
  };
}

function normalizeIds(value: unknown): string[] {
  return normalizeUniqueStringEntries(
    Array.isArray(value)
      ? value.filter((item) => typeof item === "string" || typeof item === "number")
      : [],
  );
}

export function normalizeLegacyAllowFrom(value: unknown): string[] {
  return uniqueStrings(
    normalizeIds(value).map((id) => {
      const unprefixed = id.replace(/^qqbot:/i, "");
      if (unprefixed === "*" || unprefixed === APPROVALS_DISABLED_SENTINEL) {
        return unprefixed;
      }
      return unprefixed.toUpperCase();
    }),
  );
}

function isUnusableAllowFrom(value: unknown): boolean {
  const isEmpty = Array.isArray(value) && value.length === 0;
  return value != null && !isEmpty && normalizeIds(value).length === 0;
}

export function resolveLegacyQQBotCommandsAllowFrom(
  raw: Record<string, unknown>,
): string[] | undefined {
  const commands = getRecord(raw.commands);
  const allowFrom = getRecord(commands?.allowFrom);
  if (!allowFrom) {
    return undefined;
  }
  if (Array.isArray(allowFrom.qqbot)) {
    return normalizeLegacyAllowFrom(allowFrom.qqbot);
  }
  return Array.isArray(allowFrom["*"]) ? normalizeLegacyAllowFrom(allowFrom["*"]) : undefined;
}

function isPreviousQQBotPackage(record: PluginInstallRecord): boolean {
  return [record.resolvedName, record.resolvedSpec, record.spec, record.clawhubPackage].some(
    (name) => name?.includes("@openclaw/qqbot"),
  );
}

function readInstalledQQBot(raw: unknown): { moved?: PluginInstallRecord; previous: boolean } {
  const version = getRecord(getRecord(raw)?.meta)?.lastTouchedVersion;
  const order =
    typeof version === "string" ? compareOpenClawVersions(version, "2026.8.1") : undefined;
  let records: ReturnType<typeof loadInstalledPluginIndexInstallRecordsSync>;
  try {
    records = loadInstalledPluginIndexInstallRecordsSync();
  } catch {
    return { previous: false };
  }
  const current = records["openclaw-qqbot"];
  const moved = current && !isPreviousQQBotPackage(current) ? current : undefined;
  const previous = Boolean(records.qqbot || (current && !moved));
  if (moved && previous) {
    return typeof order === "number" && order >= 0
      ? { moved, previous: false }
      : { previous: true };
  }
  return moved || previous ? { moved, previous } : { previous: order === -1 };
}

export function isQQBotMovedToTencent(raw: unknown): boolean {
  return readInstalledQQBot(raw).moved !== undefined;
}

export function installedQQBotTreatsEmptyListAsEveryone(raw: unknown): boolean {
  const { moved } = readInstalledQQBot(raw);
  return /^2\.0\.[0-4]$/.test(moved?.resolvedVersion ?? moved?.version ?? "");
}

function isEmptyList(value: unknown): boolean {
  return value == null || (Array.isArray(value) && value.length === 0);
}

function resolveLegacyGroupAccess(
  entry: Record<string, unknown>,
  raw?: Record<string, unknown>,
): "open" | "disabled" | string[] | undefined {
  const { groupPolicy, groupAllowFrom } = entry;
  const ownList = !isEmptyList(groupAllowFrom);
  if (isQQBotMovedToTencent(raw)) {
    return groupPolicy === "allowlist" && !ownList && installedQQBotTreatsEmptyListAsEveryone(raw)
      ? "open"
      : undefined;
  }
  if (
    Object.hasOwn(entry, "groupSenderAllowFrom") ||
    (groupPolicy !== undefined && groupPolicy !== "allowlist") ||
    ((ownList || getRecord(raw?.meta)?.lastTouchedVersion) && !readInstalledQQBot(raw).previous)
  ) {
    return undefined;
  }
  const ids = normalizeIds(ownList ? groupAllowFrom : entry.allowFrom);
  const list = ids.flatMap((id) =>
    id.startsWith("accessGroup:") ? id : normalizeLegacyAllowFrom([id]),
  );
  if (list.includes("*")) {
    return ownList ? undefined : "open";
  }
  const people = list.filter((id) => id !== APPROVALS_DISABLED_SENTINEL);
  if (people.length > 0) {
    return uniqueStrings(people);
  }
  if (ownList) {
    return undefined;
  }
  if (groupPolicy === undefined && isEmptyList(entry.allowFrom)) {
    return "open";
  }
  return groupPolicy === undefined && entry.dmPolicy === "open" ? undefined : "disabled";
}

function migrateGroupAccess(
  { entry, inheritedEntry, path, changes }: QQBotConfigMigrationParams,
  raw: Record<string, unknown>,
) {
  const access = resolveLegacyGroupAccess(entry, raw);
  if (!access || inheritedEntry) {
    return;
  }
  if (Array.isArray(access)) {
    entry.groupSenderAllowFrom = access;
    delete entry.groupPolicy;
    delete entry.groupAllowFrom;
    changes.push(
      `The same people as before can use the bot in groups. Their IDs are now in ${path}.groupSenderAllowFrom.`,
    );
    return;
  }
  entry.groupPolicy = access;
  changes.push(
    access === "open"
      ? `Everyone in a group can use this bot, as before the update. To limit that, list the people who may use it in ${path}.groupSenderAllowFrom.`
      : `The bot answers in no group, as before the update. To change that, set ${path}.groupPolicy to "open" and list the people who may use it in ${path}.groupSenderAllowFrom.`,
  );
}

function readPairedIds(accountId?: string): string[] | undefined {
  try {
    if (globSync("qqbot*-allowFrom.json", { cwd: resolveOAuthDir() }).length > 0) {
      return undefined;
    }
    const paired = withExistingOpenClawStateDatabaseReadOnly(({ db }) =>
      readChannelAllowEntries(db, "qqbot"),
    );
    return normalizeLegacyAllowFrom(paired?.[resolveAllowFromAccountId(accountId)]);
  } catch {
    return undefined;
  }
}

function listAccessGroupMembers(ids: string[], raw: Record<string, unknown>): string[] {
  const groups = getRecord(raw.accessGroups);
  return ids.flatMap((id) => {
    const name = parseAccessGroupAllowFromEntry(id);
    const group = name === null ? undefined : getRecord(groups?.[name]);
    const members = group?.type === "message.senders" ? getRecord(group.members) : undefined;
    return normalizeLegacyAllowFrom([
      ...normalizeIds(members?.["*"]),
      ...normalizeIds(members?.qqbot),
    ]);
  });
}

function migrateDirectSenders(
  { entry, inheritedEntry, path, aliasSuffix, changes }: QQBotConfigMigrationParams,
  allowFromBefore: unknown,
  raw: Record<string, unknown>,
) {
  const dmPolicy = entry.dmPolicy ?? "allowlist";
  if (inheritedEntry || (dmPolicy !== "allowlist" && dmPolicy !== "pairing")) {
    return;
  }
  const kept = normalizeLegacyAllowFrom(entry.allowFrom).filter(
    (id) => !id.startsWith("ACCESSGROUP:"),
  );
  const lost = normalizeIds(allowFromBefore)
    .flatMap((id) => (id.startsWith("accessGroup:") ? id : normalizeLegacyAllowFrom([id])))
    .filter((id) => !["*", APPROVALS_DISABLED_SENTINEL, ...kept].includes(id));
  if (lost.length === 0) {
    return;
  }
  entry.allowFrom = kept.length > 0 ? kept : [APPROVALS_DISABLED_SENTINEL];
  const listed = normalizeIds(entry.directSenderAllowFrom);
  entry.directSenderAllowFrom = uniqueStrings([...listed, ...lost]);
  const paired = readPairedIds(aliasSuffix);
  const allowed = new Set([...kept, ...lost, ...listAccessGroupMembers(lost, raw)]);
  const others = paired?.concat(listed).filter((id) => !allowed.has(id));
  if (dmPolicy !== "pairing" && others?.length !== 0) {
    changes.push(
      `These people can't message the bot directly any more: ${lost.join(", ")}. They're now in ${path}.directSenderAllowFrom, but that list needs ${path}.dmPolicy "pairing". Doctor didn't set that, because ${others ? `these people could then message the bot too: ${uniqueStrings(others).join(", ")}` : "there may be old pairings, and those people could then message the bot again"}. Run openclaw doctor to see how to check them first.`,
    );
    return;
  }
  entry.dmPolicy = "pairing";
  changes.push(
    `These people can still message the bot directly: ${lost.join(", ")}. They're now in ${path}.directSenderAllowFrom, which needs ${path}.dmPolicy "pairing". That list doesn't let them approve requests or run admin commands. Anyone else who writes to the bot now gets a pairing code instead of no answer, and can't use the bot until you approve it.`,
  );
}

function hasConfiguredFilter(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : value !== undefined;
}

function keepsNamedApprovers(entry: Record<string, unknown>, commandsAllowFrom: string[]) {
  return commandsAllowFrom.includes("*") && Object.hasOwn(entry, "directSenderAllowFrom");
}

function migrateExecApprovals(
  params: QQBotConfigMigrationParams & {
    commandsAllowFrom?: string[];
    converting?: boolean;
    moved?: boolean;
  },
): void {
  const hasOwnLegacyConfig = Object.hasOwn(params.entry, "execApprovals");
  const hasLegacyConfig = hasOwnLegacyConfig || params.inheritedEntry?.execApprovals !== undefined;
  const hasOwnPolicyOverride =
    hasOwnLegacyConfig ||
    Object.hasOwn(params.entry, "allowFrom") ||
    Object.hasOwn(params.entry, "dmPolicy");
  if (params.inheritedEntry && !hasOwnPolicyOverride) {
    return;
  }
  const legacy = getRecord(
    hasOwnLegacyConfig ? params.entry.execApprovals : params.inheritedEntry?.execApprovals,
  );
  const allowFromValue = Object.hasOwn(params.entry, "allowFrom")
    ? params.entry.allowFrom
    : params.inheritedEntry?.allowFrom;
  const dmPolicy = Object.hasOwn(params.entry, "dmPolicy")
    ? params.entry.dmPolicy
    : params.inheritedEntry?.dmPolicy;
  if (dmPolicy !== "open" && isUnusableAllowFrom(allowFromValue)) {
    params.entry.dmPolicy = dmPolicy ?? "allowlist";
    params.entry.allowFrom = [APPROVALS_DISABLED_SENTINEL];
    delete params.entry.execApprovals;
    params.changes.push(
      `${dmPolicy === "pairing" ? "Limited direct messages to paired users" : "Closed direct messages"} and locked native approvals for ${params.path} because ${params.path}.allowFrom is not a usable list. To allow someone, set it to a list of their QQ OpenIDs${dmPolicy === "disabled" ? ' and dmPolicy to "allowlist"' : ""}; anyone listed can also approve actions and run admin commands.`,
    );
    return;
  }
  const existingAllowFrom = normalizeLegacyAllowFrom(allowFromValue);
  const explicitApprovers = normalizeLegacyAllowFrom(legacy?.approvers);
  const allowFromWasOpen = existingAllowFrom.length === 0 || existingAllowFrom.includes("*");
  const preserveOpenDm =
    dmPolicy === "open" ||
    (dmPolicy === undefined && allowFromWasOpen) ||
    (dmPolicy === "allowlist" && existingAllowFrom.includes("*"));
  if (!hasLegacyConfig) {
    if (
      params.commandsAllowFrom !== undefined &&
      (params.converting || allowFromWasOpen || !params.moved) &&
      (allowFromWasOpen || !keepsNamedApprovers(params.entry, params.commandsAllowFrom))
    ) {
      const commandApprovers = params.commandsAllowFrom.filter((id) => id !== "*");
      const restrictiveChatAllowFrom = new Set(existingAllowFrom.filter((id) => id !== "*"));
      const safeApprovers =
        existingAllowFrom.length > 0 && !existingAllowFrom.includes("*")
          ? commandApprovers.filter((id) => restrictiveChatAllowFrom.has(id))
          : commandApprovers;
      const nextAllowFrom =
        safeApprovers.length > 0 ? safeApprovers : [APPROVALS_DISABLED_SENTINEL];
      const needsOpenDm = preserveOpenDm && dmPolicy !== "open";
      if (
        existingAllowFrom.length === nextAllowFrom.length &&
        existingAllowFrom.every((id, index) => id === nextAllowFrom[index]) &&
        !needsOpenDm
      ) {
        return;
      }
      params.entry.allowFrom = nextAllowFrom;
      if (needsOpenDm) {
        params.entry.dmPolicy = "open";
      }
      params.changes.push(
        `Secured ${params.path}.allowFrom for Tencent QQBot 2.0 native approvals using the previous commands.allowFrom operator list${safeApprovers.length > 0 ? " intersected with restrictive chat access" : "; no safely representable operator remained, so approvals were locked"}.`,
      );
      return;
    }
    if (!allowFromWasOpen) {
      return;
    }
    const explicitAllowFrom = existingAllowFrom.filter((id) => id !== "*");
    params.entry.allowFrom =
      explicitAllowFrom.length > 0 ? explicitAllowFrom : [APPROVALS_DISABLED_SENTINEL];
    if (preserveOpenDm) {
      params.entry.dmPolicy = "open";
    }
    params.changes.push(
      `Secured ${params.path}.allowFrom for Tencent QQBot 2.0 native approvals; wildcard/empty approval access was replaced with ${explicitAllowFrom.length > 0 ? "the existing explicit IDs" : "a non-matching marker"} while preserving open DM access separately.`,
    );
    return;
  }
  const hasUnsupportedPolicy =
    !legacy ||
    legacy.enabled === false ||
    hasConfiguredFilter(legacy.agentFilter) ||
    hasConfiguredFilter(legacy.sessionFilter) ||
    legacy.target !== undefined;
  let nextAllowFrom: string[];
  let reason: string;
  if (hasUnsupportedPolicy || explicitApprovers.includes("*")) {
    nextAllowFrom = [APPROVALS_DISABLED_SENTINEL];
    reason =
      "the Tencent 2.0 plugin cannot represent the previous approval policy, so native approval actions were locked";
  } else if (explicitApprovers.length > 0) {
    const restrictiveAllowFrom = new Set(existingAllowFrom.filter((id) => id !== "*"));
    nextAllowFrom =
      dmPolicy === "allowlist" && existingAllowFrom.length === 0
        ? []
        : existingAllowFrom.length > 0 && !existingAllowFrom.includes("*")
          ? explicitApprovers.filter((id) => restrictiveAllowFrom.has(id))
          : explicitApprovers;
    if (nextAllowFrom.length === 0) {
      nextAllowFrom = [APPROVALS_DISABLED_SENTINEL];
      reason =
        "the approval and chat allowlists did not overlap, so native approval actions were locked";
    } else {
      reason = "approval access was intersected with the existing chat allowlist";
    }
  } else if (existingAllowFrom.length > 0 && !existingAllowFrom.includes("*")) {
    nextAllowFrom = existingAllowFrom;
    reason = "the existing restrictive chat allowlist remains the approval allowlist";
  } else {
    nextAllowFrom = [APPROVALS_DISABLED_SENTINEL];
    reason =
      "the previous same-chat or wildcard policy has no safe Tencent 2.0 representation, so native approval actions were locked";
  }
  if (preserveOpenDm && !nextAllowFrom.includes("*")) {
    params.entry.dmPolicy = "open";
  }
  params.entry.allowFrom = nextAllowFrom;
  delete params.entry.execApprovals;
  params.changes.push(
    `Moved ${params.path}.execApprovals → ${params.path}.allowFrom; ${reason}. Review chat access before re-enabling broader approval access.`,
  );
  if (params.commandsAllowFrom !== undefined) {
    if (
      params.commandsAllowFrom.includes("*") &&
      explicitApprovers.length > 0 &&
      !nextAllowFrom.includes(APPROVALS_DISABLED_SENTINEL)
    ) {
      params.entry.directSenderAllowFrom ??= [];
    }
    migrateExecApprovals({ ...params, converting: true, inheritedEntry: undefined });
  }
}

function migrateAllowFrom(params: QQBotConfigMigrationParams): void {
  const current = normalizeIds(params.entry.allowFrom);
  const normalized = normalizeLegacyAllowFrom(params.entry.allowFrom);
  if (current.every((id, index) => id === normalized[index])) {
    return;
  }
  params.entry.allowFrom = normalized;
  params.changes.push(
    `Normalized ${params.path}.allowFrom QQBot-prefixed IDs for Tencent QQBot 2.0.`,
  );
}

function hasLegacyStreamingTransport(entry: Record<string, unknown>): boolean {
  const streaming = getRecord(entry.streaming);
  return Boolean(
    streaming &&
    (Object.hasOwn(streaming, "nativeTransport") || Object.hasOwn(streaming, "c2cStreamApi")),
  );
}

function migrateStreamingTransport(params: QQBotConfigMigrationParams): void {
  const streaming = getRecord(params.entry.streaming);
  if (!streaming || !hasLegacyStreamingTransport(params.entry)) {
    return;
  }
  const transport =
    typeof streaming.nativeTransport === "boolean"
      ? streaming.nativeTransport
      : typeof streaming.c2cStreamApi === "boolean"
        ? streaming.c2cStreamApi
        : undefined;
  delete streaming.nativeTransport;
  delete streaming.c2cStreamApi;
  if (transport !== undefined) {
    streaming.mode = transport ? "partial" : "off";
  }
  params.changes.push(
    `Removed unsupported ${params.path}.streaming native transport keys for Tencent QQBot 2.0${transport === undefined ? "" : ` and set mode=${String(streaming.mode)}`}.`,
  );
}

function isUnusableToolPolicy(value: unknown): boolean {
  return value !== null && !ToolPolicySchema.safeParse(value).success;
}

function mapTencentToolPolicy(value: unknown): "full" | "none" {
  if (isUnusableToolPolicy(value)) {
    return "none";
  }
  const policy = getRecord(value);
  const allow = Array.isArray(policy?.allow) ? policy.allow.map(String) : undefined;
  const deny = Array.isArray(policy?.deny) ? policy.deny.map(String) : undefined;
  const allowsAll = !allow || allow.length === 0 || allow.includes("*");
  if (allowsAll && (!deny || deny.length === 0)) {
    return "full";
  }
  return "none";
}

function mostRestrictiveTencentToolPolicy(
  first: unknown,
  second: "full" | "none",
): "full" | "restricted" | "none" {
  const rank = { none: 0, restricted: 1, full: 2 } as const;
  const normalizedFirst =
    first === "full" || first === "restricted" || first === "none" ? first : "none";
  return rank[normalizedFirst] <= rank[second] ? normalizedFirst : second;
}

function copyRootGroupTools(params: QQBotConfigMigrationParams, rootGroups: object): void {
  let hasRules = false;
  const groups = Object.entries(rootGroups).map(([groupId, value]) => {
    const group = getRecord(value) ?? {};
    const rules = Object.entries(group).filter(
      ([key, rule]) =>
        key === "tools" ||
        (key === "toolsBySender" &&
          Object.values(getRecord(rule) ?? [rule]).some((p) => mapTencentToolPolicy(p) === "none")),
    );
    hasRules ||= rules.length > 0 || Object.hasOwn(group, "toolsBySender");
    const off = group.toolPolicy === "none";
    return [groupId, off ? { tools: { deny: ["*"] } } : Object.fromEntries(rules)] as const;
  });
  if (hasRules) {
    const usable = params.entry.groups == null || getRecord(params.entry.groups) !== null;
    params.entry.groups = usable ? Object.fromEntries(groups) : params.entry.groups;
    params.changes.push(
      usable
        ? `Copied group tool rules from channels.qqbot.groups to ${params.path}.groups.`
        : `${params.path}.groups isn't a list of groups, so the tool rules from channels.qqbot.groups weren't copied. To limit tools for this account, set toolPolicy for each group there.`,
    );
  }
}

function migrateGroupTools(params: QQBotConfigMigrationParams): void {
  const groups = getRecord(params.entry.groups);
  if (!groups) {
    return;
  }
  const defaults = getRecord(groups["*"]);
  const turnsDefaultOff =
    defaults !== null &&
    defaults.toolPolicy !== "none" &&
    (Object.hasOwn(defaults, "toolsBySender") || mapTencentToolPolicy(defaults.tools) === "none");
  const migratedGroups: Array<{ groupId: string; notice?: string }> = [];
  for (const [groupId, groupValue] of Object.entries(groups)) {
    const group = getRecord(groupValue);
    if (!group || (!Object.hasOwn(group, "tools") && !Object.hasOwn(group, "toolsBySender"))) {
      continue;
    }
    const groupPath = `${params.path}.groups.${groupId}`;
    const migratedPolicy = Object.hasOwn(group, "toolsBySender")
      ? "none"
      : mapTencentToolPolicy(group.tools);
    const deny = getRecord(group.tools)?.deny;
    let notice: string | undefined;
    if (
      migratedPolicy === "none" &&
      group.toolPolicy !== "none" &&
      !(Array.isArray(deny) && deny.includes("*"))
    ) {
      const reason = isUnusableToolPolicy(group.tools)
        ? `${groupPath}.tools isn't a usable tool policy`
        : "Tencent QQBot 2.0 can't block single tools or senders";
      notice = `Tools are now off for messages in ${groupPath}, because ${reason}. toolPolicy "full" allows all tools.`;
    }
    group.toolPolicy =
      group.toolPolicy === undefined
        ? migratedPolicy
        : mostRestrictiveTencentToolPolicy(group.toolPolicy, migratedPolicy);
    params.changes.push(
      `Moved ${groupPath}.tools policy → ${groupPath}.toolPolicy=${String(group.toolPolicy)} for Tencent QQBot 2.0, preserving the most restrictive configured policy.`,
    );
    delete group.tools;
    if (Object.hasOwn(group, "toolsBySender")) {
      delete group.toolsBySender;
      params.changes.push(
        `Removed ${groupPath}.toolsBySender; Tencent QQBot 2.0 cannot represent sender-specific tool policy, so the group policy was not broadened.`,
      );
    }
    if (group.toolPolicy === "none" || (turnsDefaultOff && group.toolPolicy === "full")) {
      migratedGroups.push({ groupId, notice });
    }
  }
  for (const { groupId, notice } of migratedGroups) {
    const policy = getRecord(groups[groupId])?.toolPolicy;
    const state = policy === "full" ? "on" : "off";
    const lowercaseId = groupId.toLowerCase();
    const lowercasePath = `${params.path}.groups.${lowercaseId}`;
    const lowercaseGroup = getRecord(groups[lowercaseId]);
    if (
      !Object.hasOwn(groups, lowercaseId) ||
      (policy === "none" && lowercaseGroup && lowercaseGroup.toolPolicy == null)
    ) {
      groups[lowercaseId] = { ...lowercaseGroup, toolPolicy: policy };
      params.changes.push(
        `Added ${lowercasePath}.toolPolicy=${String(policy)} to keep all tools ${state} for ${params.path}.groups.${groupId}, because Tencent QQBot 2.0 looks up group tools by the lowercase ID. To change the tools later, change both entries.`,
      );
    } else if (lowercaseGroup?.toolPolicy !== policy) {
      params.changes.push(
        `${lowercasePath} already exists and decides which tools ${params.path}.groups.${groupId} can use. To turn them ${state}, change that entry to include toolPolicy "${String(policy)}".`,
      );
      continue;
    }
    if (policy === "none") {
      params.changes.push(
        ...(notice ? [notice] : []),
        `Automations created in a group that uses ${params.path}.groups.${groupId} fail while its tools are off, even ones that only send text. To keep them, recreate them in another chat, or allow all tools for that group only: set toolPolicy "full" under its own ID, and under the lowercase ID too if it has uppercase letters.`,
      );
    }
  }
}

function someQQBotGroup(
  entry: Record<string, unknown> | undefined,
  predicate: (group: Record<string, unknown>) => boolean,
): boolean {
  return Object.values(getRecord(entry?.groups) ?? {}).some((value) => {
    const group = getRecord(value);
    return Boolean(group && predicate(group));
  });
}

function limitsCommandsToNamedPeople(
  commandsAllowFrom: string[] | undefined,
  allowFrom: unknown,
  groupSenders?: unknown,
) {
  const ids = (commandsAllowFrom ?? normalizeLegacyAllowFrom(allowFrom))
    .map((id) => id.trim())
    .filter(Boolean);
  return (
    ids.length > 0 &&
    !ids.some(
      (id) => id === "*" || id === APPROVALS_DISABLED_SENTINEL || id.startsWith("ACCESSGROUP:"),
    ) &&
    (commandsAllowFrom !== undefined ||
      normalizeLegacyAllowFrom(groupSenders).every((id) => ids.includes(id)))
  );
}

function migrateGroupCommandLevels(
  params: QQBotConfigMigrationParams & { commandsAllowFrom?: string[] },
  allowFromBefore: unknown,
): void {
  const inheritedAllowFrom = params.inheritedEntry?.allowFrom;
  const namedOnly = limitsCommandsToNamedPeople(
    params.commandsAllowFrom,
    allowFromBefore ?? inheritedAllowFrom,
    params.entry.groupSenderAllowFrom ??
      params.inheritedEntry?.groupSenderAllowFrom ??
      params.inheritedEntry?.groupAllowFrom,
  );
  const groups = getRecord(params.entry.groups);
  if (!groups) {
    const inheritsRestrictiveCommandLevel = someQQBotGroup(
      params.inheritedEntry,
      (group) => Object.hasOwn(group, "commandLevel") && group.commandLevel !== "all",
    );
    if (
      inheritsRestrictiveCommandLevel &&
      !namedOnly &&
      (params.entry.groupPolicy !== undefined ||
        limitsCommandsToNamedPeople(params.commandsAllowFrom, inheritedAllowFrom)) &&
      params.entry.groupPolicy !== "disabled"
    ) {
      params.entry.groupPolicy = "disabled";
      params.changes.push(
        `Set ${params.path}.groupPolicy=disabled because this default account inherits a safety/strict group command policy that Tencent QQBot 2.0 cannot represent.`,
      );
    }
    return;
  }
  let requiresLock = false;
  for (const [groupId, groupValue] of Object.entries(groups)) {
    const group = getRecord(groupValue);
    if (!group || !Object.hasOwn(group, "commandLevel")) {
      continue;
    }
    const commandLevel = group.commandLevel;
    if (commandLevel !== "all") {
      requiresLock = true;
    }
    delete group.commandLevel;
    params.changes.push(
      `Removed unsupported ${params.path}.groups.${groupId}.commandLevel=${String(commandLevel)} for Tencent QQBot 2.0.`,
    );
  }
  if (!requiresLock || namedOnly) {
    return;
  }
  params.entry.groupPolicy = "disabled";
  params.changes.push(
    `Set ${params.path}.groupPolicy=disabled because Tencent QQBot 2.0 cannot represent a previous safety/strict group command policy. Review the account before re-enabling group access.`,
  );
}

function hasLegacyGroupTools(entry: Record<string, unknown>): boolean {
  return someQQBotGroup(
    entry,
    (group) => Object.hasOwn(group, "tools") || Object.hasOwn(group, "toolsBySender"),
  );
}

const PREVIOUS_ENTRY_RULES: Parameters<typeof qqbotEntryRule>[] = [
  [
    'QQBot allowFrom IDs must migrate to Tencent QQBot 2.0 uppercase OpenIDs. Run "openclaw doctor --fix".',
    (entry) => {
      const current = normalizeIds(entry.allowFrom);
      const normalized = normalizeLegacyAllowFrom(entry.allowFrom);
      return (
        current.length !== normalized.length ||
        current.some((id, index) => id !== normalized[index])
      );
    },
  ],
  [
    'QQBot clientSecretFile must migrate to a file-backed SecretRef for Tencent QQBot 2.0. Run "openclaw doctor --fix".',
    (entry) => Object.hasOwn(entry, "clientSecretFile"),
  ],
  [
    'QQBot groups.*.commandLevel must migrate before Tencent QQBot 2.0 can safely handle group commands. Run "openclaw doctor --fix".',
    (entry) => someQQBotGroup(entry, (group) => Object.hasOwn(group, "commandLevel")),
  ],
  [
    'QQBot streaming.nativeTransport/c2cStreamApi must migrate to Tencent QQBot 2.0 streaming.mode. Run "openclaw doctor --fix".',
    hasLegacyStreamingTransport,
  ],
  [
    'QQBot execApprovals must migrate to Tencent QQBot 2.0 allowFrom semantics. Run "openclaw doctor --fix".',
    (entry) => Object.hasOwn(entry, "execApprovals"),
  ],
  [
    'QQBot group tools policies must migrate to Tencent QQBot 2.0 toolPolicy. Run "openclaw doctor --fix".',
    hasLegacyGroupTools,
  ],
];

function hasDefaultAccountFields(value: unknown): boolean {
  const qqbot = getRecord(value) ?? {};
  const defaultAccount = getRecord(getRecord(qqbot.accounts)?.default);
  return Object.hasOwn(qqbot, "defaultAccount") || defaultAccount !== null;
}

export const LEGACY_CONFIG_MIGRATIONS_QQBOT: LegacyConfigMigrationSpec[] = [
  {
    id: "qqbot.tencent-2.0-compatibility",
    legacyRules: [
      {
        path: [],
        message:
          'Environment-only QQBot credentials need a safe Tencent QQBot 2.0 config shell. Run "openclaw doctor --fix".',
        match: (_value, root) => shouldCreateEnvironmentOnlyQQBotConfig(root),
      },
      {
        path: ["channels", "qqbot"],
        message:
          'QQBot defaultAccount/accounts.default must migrate to Tencent QQBot 2.0 account selection. Run "openclaw doctor --fix".',
        match: hasDefaultAccountFields,
      },
      qqbotEntryRule(
        'QQBot wildcard/empty allowFrom must be separated from Tencent QQBot 2.0 native approval access. Run "openclaw doctor --fix".',
        (entry, inheritedEntry) => {
          if (Object.hasOwn(entry, "execApprovals")) {
            return false;
          }
          const allowFrom = normalizeLegacyAllowFrom(
            Object.hasOwn(entry, "allowFrom") ? entry.allowFrom : inheritedEntry?.allowFrom,
          );
          return allowFrom.length === 0 || allowFrom.includes("*");
        },
      ),
      {
        path: ["channels", "qqbot"],
        message:
          'QQBot chat allowFrom must be reconciled with the previous commands.allowFrom approval operators for Tencent QQBot 2.0. Run "openclaw doctor --fix".',
        match: (value, root) => {
          const commandsAllowFrom = resolveLegacyQQBotCommandsAllowFrom(root);
          if (commandsAllowFrom === undefined) {
            return false;
          }
          const commandApprovers = new Set(commandsAllowFrom.filter((id) => id !== "*"));
          return hasQQBotEntryMatching(value, (entry, inheritedEntry) => {
            if (
              Object.hasOwn(entry, "execApprovals") ||
              keepsNamedApprovers(entry, commandsAllowFrom) ||
              (!Object.hasOwn(entry, "allowFrom") && inheritedEntry?.execApprovals !== undefined)
            ) {
              return false;
            }
            const allowFrom = normalizeLegacyAllowFrom(
              Object.hasOwn(entry, "allowFrom") ? entry.allowFrom : inheritedEntry?.allowFrom,
            ).filter((id) => id !== "*" && id !== APPROVALS_DISABLED_SENTINEL);
            return (
              allowFrom.some((id) => !commandApprovers.has(id)) && !isQQBotMovedToTencent(root)
            );
          });
        },
      },
      {
        path: ["channels", "qqbot"],
        message:
          'QQBot group access must be set for Tencent QQBot 2.0. Run "openclaw doctor --fix".',
        match: (value, root) =>
          hasQQBotEntryMatching(
            value,
            (entry, inheritedEntry) =>
              !inheritedEntry && resolveLegacyGroupAccess(entry, root) !== undefined,
          ),
      },
      ...PREVIOUS_ENTRY_RULES.map((rule) => qqbotEntryRule(...rule)),
    ],
    apply: (raw, changes) => {
      let channels = getRecord(raw.channels);
      let qqbot = getRecord(channels?.qqbot);
      if (!qqbot && shouldCreateEnvironmentOnlyQQBotConfig(raw)) {
        channels ??= {};
        raw.channels = channels;
        qqbot = {
          enabled: true,
          dmPolicy: "open",
          allowFrom: [APPROVALS_DISABLED_SENTINEL],
        };
        channels.qqbot = qqbot;
        changes.push(
          "Created channels.qqbot for environment-only Tencent QQBot 2.0 credentials with native approvals locked; no credential value was copied into config.",
        );
      }
      if (!qqbot) {
        return;
      }
      const rootGroups = structuredClone(getRecord(qqbot.groups)) ?? {};
      const singleAccount = Object.keys(getRecord(qqbot.accounts) ?? {}).length === 1;
      const selectedAccount =
        typeof qqbot.defaultAccount === "string" ? qqbot.defaultAccount.trim().toLowerCase() : "";
      const defaultAccountIds = new Set(
        hasDefaultAccountFields(qqbot) ? [undefined, "default", selectedAccount] : [],
      );
      let listed = normalizeLegacyAllowFrom(qqbot.allowFrom);
      migrateDefaultAccount(qqbot, changes);
      const commandsAllowFrom = resolveLegacyQQBotCommandsAllowFrom(raw);
      const moved = isQQBotMovedToTencent(raw);
      for (const item of listQQBotConfigEntries(qqbot)) {
        const own = getRecord(item.entry.groups);
        const usesRootGroups =
          item.aliasSuffix !== undefined &&
          (!own || (singleAccount && Object.keys(own).length === 0));
        const converting =
          PREVIOUS_ENTRY_RULES.some(([, matches]) => matches(item.entry)) ||
          defaultAccountIds.has(item.aliasSuffix) ||
          (usesRootGroups && hasLegacyGroupTools({ groups: rootGroups }));
        migrateClientSecretFile({ raw, changes, ...item });
        migrateGroupAccess({ changes, ...item }, raw);
        listed = uniqueStrings([...listed, ...normalizeLegacyAllowFrom(item.entry.allowFrom)]);
        const allowFromBefore = item.entry.allowFrom;
        migrateExecApprovals({ changes, commandsAllowFrom, converting, moved, ...item });
        if (!moved || converting) {
          migrateDirectSenders({ changes, ...item }, allowFromBefore, raw);
        }
        const kept = normalizeLegacyAllowFrom([
          ...normalizeIds(item.entry.allowFrom),
          ...normalizeIds(item.entry.directSenderAllowFrom),
        ]);
        const ignored = new Set(["*", APPROVALS_DISABLED_SENTINEL, ...kept]);
        const removed = listed.filter((id) => !ignored.has(id));
        listed = [];
        if (removed.length > 0) {
          changes.push(
            `Removed from ${item.path}.allowFrom: ${removed.join(", ")}. In QQBot 2, everyone listed there can also approve actions and run admin commands. To give them these rights, add them there again after the update.`,
          );
        }
        migrateAllowFrom({ changes, ...item });
        migrateStreamingTransport({ changes, ...item });
        migrateGroupCommandLevels({ changes, commandsAllowFrom, ...item }, allowFromBefore);
        if (usesRootGroups) {
          copyRootGroupTools({ changes, ...item }, rootGroups);
        }
        migrateGroupTools({ changes, ...item });
      }
    },
  },
];
