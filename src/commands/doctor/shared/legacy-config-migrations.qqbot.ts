import { globSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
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

type Entry = Record<string, unknown>;
type QQBotConfigMigrationParams = ReturnType<typeof listQQBotConfigEntries>[number] & {
  changes: string[];
};

function qqbotEntryRule(
  message: string,
  predicate: (entry: Record<string, unknown>, root: Record<string, unknown>) => boolean,
): LegacyConfigRule {
  return {
    path: ["channels", "qqbot"],
    message: `${message} Run "openclaw doctor --fix".`,
    match: (value, root) => {
      const qqbot = getRecord(value);
      return (
        qqbot !== null &&
        listQQBotConfigEntries(qqbot).some(
          ({ entry, aliasSuffix }) => aliasSuffix !== "default" && predicate(entry, root),
        )
      );
    },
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
      if (unprefixed.trim() === "*") {
        return "*";
      }
      if (unprefixed === APPROVALS_DISABLED_SENTINEL) {
        return unprefixed;
      }
      return unprefixed.toUpperCase();
    }),
  );
}

function isUnusableAllowFrom(value: unknown): boolean {
  return !isEmptyList(value) && normalizeIds(value).length === 0;
}

export function resolveLegacyQQBotCommandsAllowFrom(
  raw: Record<string, unknown>,
): string[] | undefined {
  const allowFrom = getRecord(getRecord(raw.commands)?.allowFrom);
  const list = [allowFrom?.qqbot, allowFrom?.["*"]].find(Array.isArray);
  return list && normalizeLegacyAllowFrom(list);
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

function isEveryone(ids: string[]): boolean {
  return ids.length === 0 || ids.includes("*");
}

function normalizePeople(value: unknown): string[] {
  return normalizeIds(value).flatMap((id) =>
    id.startsWith("accessGroup:") ? id : normalizeLegacyAllowFrom([id]),
  );
}

function resolveLegacyGroupAccess(
  { groupPolicy, groupAllowFrom, groupSenderAllowFrom, allowFrom, dmPolicy }: Entry,
  raw: Record<string, unknown>,
): "open" | "disabled" | string[] | undefined {
  const ownList = !isEmptyList(groupAllowFrom);
  if (isQQBotMovedToTencent(raw)) {
    return groupPolicy === "allowlist" && !ownList && installedQQBotTreatsEmptyListAsEveryone(raw)
      ? "open"
      : undefined;
  }
  if (
    groupSenderAllowFrom !== undefined ||
    (groupPolicy !== undefined && groupPolicy !== "allowlist") ||
    ((ownList || getRecord(raw.meta)?.lastTouchedVersion) && !readInstalledQQBot(raw).previous)
  ) {
    return undefined;
  }
  const list = normalizePeople(ownList ? groupAllowFrom : allowFrom);
  const people = list.filter((id) => id !== APPROVALS_DISABLED_SENTINEL);
  if (!isEveryone(people)) {
    return uniqueStrings(people);
  }
  if (ownList) {
    return undefined;
  }
  if (list.includes("*") || (groupPolicy === undefined && isEmptyList(allowFrom))) {
    return "open";
  }
  return groupPolicy === undefined && dmPolicy === "open" ? undefined : "disabled";
}

function migrateGroupAccess(
  { entry, path, changes }: QQBotConfigMigrationParams,
  raw: Record<string, unknown>,
) {
  const access = resolveLegacyGroupAccess(entry, raw);
  if (Array.isArray(access)) {
    entry.groupSenderAllowFrom = access;
    delete entry.groupPolicy;
    delete entry.groupAllowFrom;
    changes.push(
      `The same people as before can use the bot in groups. Their IDs are now in ${path}.groupSenderAllowFrom.`,
    );
  } else if (access) {
    entry.groupPolicy = access;
    changes.push(
      access === "open"
        ? `Everyone in a group can use this bot, as before the update. To limit that, list the people who may use it in ${path}.groupSenderAllowFrom.`
        : `The bot answers in no group, as before the update. To change that, set ${path}.groupPolicy to "open" and list the people who may use it in ${path}.groupSenderAllowFrom.`,
    );
  }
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
  { entry, path, aliasSuffix, changes }: QQBotConfigMigrationParams,
  allowFromBefore: unknown,
  raw: Record<string, unknown>,
) {
  const dmPolicy = entry.dmPolicy ?? "allowlist";
  if (dmPolicy !== "allowlist" && dmPolicy !== "pairing") {
    return;
  }
  const kept = normalizeLegacyAllowFrom(entry.allowFrom).filter(
    (id) => !id.startsWith("ACCESSGROUP:"),
  );
  const lost = normalizePeople(allowFromBefore).filter(
    (id) => !["*", APPROVALS_DISABLED_SENTINEL, ...kept].includes(id),
  );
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

function keepsNamedApprovers(entry: Entry, commandsAllowFrom: string[]) {
  return commandsAllowFrom.includes("*") && Object.hasOwn(entry, "directSenderAllowFrom");
}

function narrowTo(people: string[], allowed: string[]): string[] {
  return allowed.filter((id) => id !== "*" && (isEveryone(people) || people.includes(id)));
}

function resolveExecApprovers({ execApprovals, dmPolicy }: Entry, people: string[]): string[] {
  const legacy = getRecord(execApprovals);
  const approvers = normalizeLegacyAllowFrom(legacy?.approvers);
  const isLimited = [legacy?.agentFilter, legacy?.sessionFilter].some((filter) =>
    Array.isArray(filter) ? filter.length > 0 : filter !== undefined,
  );
  if (
    !legacy ||
    legacy.enabled === false ||
    isLimited ||
    legacy.target !== undefined ||
    approvers.includes("*") ||
    (dmPolicy === "allowlist" && people.length === 0)
  ) {
    return [];
  }
  return approvers.length > 0 ? narrowTo(people, approvers) : people.includes("*") ? [] : people;
}

function migrateApprovers(
  { entry, path, changes }: QQBotConfigMigrationParams,
  commands: string[] | undefined,
  limitToCommands: boolean,
): void {
  const { dmPolicy } = entry;
  const legacy = getRecord(entry.execApprovals);
  const agents = normalizeIds(legacy?.agentFilter).join(", ");
  const sessions = normalizeIds(legacy?.sessionFilter).join(", ");
  const limits = [agents && `agents: ${agents}`, sessions && `sessions: ${sessions}`]
    .filter(Boolean)
    .join("; ");
  const reason =
    limits && legacy?.enabled !== false
      ? `Approvals for ${path} were limited to ${limits}. QQBot 2.0 can't keep that limit, so they're off. Anyone you add can approve for all agents and sessions. `
      : "";
  if (dmPolicy !== "open" && isUnusableAllowFrom(entry.allowFrom)) {
    entry.dmPolicy = dmPolicy ?? "allowlist";
    entry.allowFrom = [APPROVALS_DISABLED_SENTINEL];
    delete entry.execApprovals;
    changes.push(
      `${reason}${dmPolicy === "pairing" ? "Limited direct messages to paired users" : "Closed direct messages"} and locked native approvals for ${path} because ${path}.allowFrom is not a usable list. To allow someone, set it to a list of their QQ OpenIDs${dmPolicy === "disabled" ? ' and dmPolicy to "allowlist"' : ""}; anyone listed can also approve actions and run admin commands.`,
    );
    return;
  }
  const people = normalizeLegacyAllowFrom(entry.allowFrom);
  const opensDm =
    (dmPolicy === undefined && isEveryone(people)) ||
    (dmPolicy === "allowlist" && people.includes("*"));
  const hasExec = Object.hasOwn(entry, "execApprovals");
  const before = hasExec ? resolveExecApprovers(entry, people).filter(Boolean) : people;
  const namesApprovers = normalizeIds(getRecord(entry.execApprovals)?.approvers).length > 0;
  const usable = before.length > 0 && !before.includes(APPROVALS_DISABLED_SENTINEL);
  if (namesApprovers && usable && commands?.includes("*")) {
    entry.directSenderAllowFrom ??= [];
  }
  const everyone = !hasExec && isEveryone(people);
  const limited =
    commands && (everyone || (limitToCommands && !keepsNamedApprovers(entry, commands)));
  const allowed = limited ? commands : before;
  const after = hasExec && before.length === 0 ? [] : narrowTo(before, allowed);
  const approvers = after.length > 0 ? after : [APPROVALS_DISABLED_SENTINEL];
  delete entry.execApprovals;
  if (opensDm) {
    entry.dmPolicy = "open";
  } else if (!people.some(Boolean)) {
    entry.dmPolicy ??= "allowlist";
  }
  if (!hasExec && !opensDm && isDeepStrictEqual(approvers, people)) {
    return;
  }
  entry.allowFrom = approvers;
  const names = approvers.filter((id) => !/^(openclaw|ACCESSGROUP):/.test(id)).join(", ");
  changes.push(
    `${reason}${path}.allowFrom now lets ${names || "no one"} approve actions and run admin commands. Owners in commands.ownerAllowFrom still can. To change who else can, edit ${path}.allowFrom${commands ? " and commands.allowFrom" : ""}.`,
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

function migrateGroupCommandLevels(
  params: QQBotConfigMigrationParams & { commandsAllowFrom?: string[] },
  allowFromBefore: unknown,
): void {
  const groups = getRecord(params.entry.groups);
  if (!groups) {
    return;
  }
  const operators = (params.commandsAllowFrom ?? normalizeLegacyAllowFrom(allowFromBefore))
    .map((id) => id.trim())
    .filter(Boolean);
  const namedOnly =
    !isEveryone(operators) &&
    !operators.some((id) => id === APPROVALS_DISABLED_SENTINEL || id.startsWith("ACCESSGROUP:")) &&
    (params.commandsAllowFrom !== undefined ||
      normalizeLegacyAllowFrom(params.entry.groupSenderAllowFrom).every((id) =>
        operators.includes(id),
      ));
  let requiresLock = false;
  for (const [groupId, groupValue] of Object.entries(groups)) {
    const group = getRecord(groupValue);
    if (!group || !Object.hasOwn(group, "commandLevel")) {
      continue;
    }
    const commandLevel = group.commandLevel;
    requiresLock ||= commandLevel !== "all";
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
    "QQBot allowFrom IDs must migrate to Tencent QQBot 2.0 uppercase OpenIDs.",
    ({ allowFrom }) =>
      !isDeepStrictEqual(normalizeLegacyAllowFrom(allowFrom), normalizeIds(allowFrom)),
  ],
  [
    "QQBot clientSecretFile must migrate to a file-backed SecretRef for Tencent QQBot 2.0.",
    (entry) => Object.hasOwn(entry, "clientSecretFile"),
  ],
  [
    "QQBot groups.*.commandLevel must migrate before Tencent QQBot 2.0 can safely handle group commands.",
    (entry) => someQQBotGroup(entry, (group) => Object.hasOwn(group, "commandLevel")),
  ],
  [
    "QQBot streaming.nativeTransport/c2cStreamApi must migrate to Tencent QQBot 2.0 streaming.mode.",
    hasLegacyStreamingTransport,
  ],
  [
    "QQBot execApprovals must migrate to Tencent QQBot 2.0 allowFrom semantics.",
    (entry) => Object.hasOwn(entry, "execApprovals"),
  ],
  ["QQBot group tools policies must migrate to Tencent QQBot 2.0 toolPolicy.", hasLegacyGroupTools],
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
        "QQBot allowFrom must be separated from Tencent QQBot 2.0 native approval access and reconciled with the previous commands.allowFrom approval operators.",
        (entry, root) => {
          const people = normalizeLegacyAllowFrom(entry.allowFrom);
          const commands = resolveLegacyQQBotCommandsAllowFrom(root);
          const allowed = new Set(["*", APPROVALS_DISABLED_SENTINEL, ...(commands ?? people)]);
          return (
            !Object.hasOwn(entry, "execApprovals") &&
            (isEveryone(people) ||
              (people.some((id) => !allowed.has(id)) &&
                !keepsNamedApprovers(entry, commands ?? []) &&
                !isQQBotMovedToTencent(root)))
          );
        },
      ),
      qqbotEntryRule(
        "QQBot group access must be set for Tencent QQBot 2.0.",
        (entry, root) => resolveLegacyGroupAccess(entry, root) !== undefined,
      ),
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
      const movedAccountId = migrateDefaultAccount(qqbot, changes);
      if (movedAccountId) {
        defaultAccountIds.add(movedAccountId);
      }
      const commandsAllowFrom = resolveLegacyQQBotCommandsAllowFrom(raw);
      const moved = isQQBotMovedToTencent(raw);
      for (const item of listQQBotConfigEntries(qqbot)) {
        const own = getRecord(item.entry.groups);
        const usesRootGroups =
          item.aliasSuffix !== undefined &&
          (!own || (singleAccount && Object.keys(own).length === 0));
        const converting =
          PREVIOUS_ENTRY_RULES.some(([, matches]) => matches(item.entry, raw)) ||
          defaultAccountIds.has(item.aliasSuffix) ||
          (usesRootGroups && hasLegacyGroupTools({ groups: rootGroups }));
        migrateClientSecretFile({ raw, changes, ...item });
        migrateGroupAccess({ changes, ...item }, raw);
        listed = uniqueStrings([...listed, ...normalizeLegacyAllowFrom(item.entry.allowFrom)]);
        const allowFromBefore = item.entry.allowFrom;
        migrateApprovers({ changes, ...item }, commandsAllowFrom, converting || !moved);
        if (!moved || converting) {
          migrateDirectSenders({ changes, ...item }, allowFromBefore, raw);
        }
        const kept = [item.entry.allowFrom, item.entry.directSenderAllowFrom].flatMap(
          normalizeLegacyAllowFrom,
        );
        const removed = listed.filter(
          (id) => !["*", APPROVALS_DISABLED_SENTINEL, ...kept].includes(id),
        );
        listed = [];
        if (removed.length > 0) {
          changes.push(
            `Removed from ${item.path}.allowFrom: ${removed.join(", ")}. In QQBot 2, everyone listed there can also approve actions and run admin commands. To give them these rights, add them there again after the update.`,
          );
        }
        const ids = normalizeLegacyAllowFrom(item.entry.allowFrom);
        if (!isDeepStrictEqual(ids, normalizeIds(item.entry.allowFrom))) {
          item.entry.allowFrom = ids;
          changes.push(`Normalized the IDs in ${item.path}.allowFrom for Tencent QQBot 2.0.`);
        }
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
