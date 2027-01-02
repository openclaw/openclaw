import path from "node:path";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { resolvePrimaryStringValue } from "@openclaw/normalization-core/string-coerce";
import { note } from "../../packages/terminal-core/src/note.js";
import {
  listAgentEntries,
  listAgentEntriesWithSource,
  readAgentRosterProperty,
  tryResolveLegacyCompatibilityAgentId,
} from "../agents/agent-scope-config.js";
import { isChannelAccountExplicitlyDisabled } from "../channels/account-config-enabled.js";
import { formatCliCommand } from "../cli/command-format.js";
import { CONFIG_PATH } from "../config/config.js";
import { INCLUDE_KEY } from "../config/includes.js";
import { logConfigWarningsOnce } from "../config/io.warnings.js";
import { formatConfigIssueLines } from "../config/issue-format.js";
import { getRecord } from "../config/legacy.shared.js";
import { getAuthoredConfigSecretRef, hasUnresolvedConfigPath } from "../config/resolution-facts.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { compareOpenClawVersions } from "../config/version.js";
import { OpenClawSchema } from "../config/zod-schema.js";
import { isPathInside } from "../infra/path-guards.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveCliModelEntry } from "../media-understanding/resolve.js";
import { planEffectiveModelCatalogRows } from "../model-catalog/index.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "../plugins/installed-plugin-index-records.js";
import { loadManifestMetadataSnapshot } from "../plugins/manifest-contract-eligibility.js";
import { isRecord } from "../utils.js";
import { sanitizeDoctorNote } from "./doctor/emit-notes.js";
import {
  listQQBotConfigEntries,
  listUnnamedQQBotCronDefaults,
} from "./doctor/shared/legacy-config-migrations.qqbot-account.js";
import {
  APPROVALS_DISABLED_SENTINEL,
  normalizeLegacyAllowFrom,
  installedQQBotTreatsEmptyListAsEveryone,
  isQQBotMovedToTencent,
  resolveLegacyQQBotCommandsAllowFrom,
} from "./doctor/shared/legacy-config-migrations.qqbot.js";
import { createDoctorModelRefResolver } from "./doctor/shared/model-reference-resolver.js";

const configLog = createSubsystemLogger("config");

function noteMediaCliModelWarnings(cfg: OpenClawConfig): void {
  const models = cfg.tools?.media?.models;
  if (!Array.isArray(models)) {
    return;
  }
  const warnings: string[] = [];
  models.forEach((entry, index) => {
    if (!entry || (entry.type ?? (entry.command ? "cli" : "provider")) !== "cli") {
      return;
    }
    const resolved = resolveCliModelEntry(entry);
    if (!resolved.ok) {
      const field = resolved.error.reason === "cli-missing-command" ? "command" : "args";
      warnings.push(
        `- tools.media.models[${index}].${field}: Invalid CLI media model. ${resolved.error.message} Doctor cannot choose a command or attachment arguments; edit this entry.`,
      );
    }
  });
  if (warnings.length > 0) {
    note(warnings.join("\n"), "Doctor warnings");
  }
}

export function noteDoctorConfigPreflightIssues(
  snapshot: ConfigFileSnapshot,
  options: { invalidConfigNote?: string | false; activeRepair: boolean },
): void {
  const invalidConfigNote =
    options.invalidConfigNote ?? "Config invalid; doctor will run with best-effort config.";
  if (
    invalidConfigNote &&
    snapshot.exists &&
    !snapshot.valid &&
    !options.activeRepair &&
    snapshot.legacyIssues.length === 0
  ) {
    note(invalidConfigNote, "Config");
    noteIncludeConfinementWarning(snapshot);
  }
  const warnings = snapshot.warnings ?? [];
  if (warnings.length > 0) {
    if (process.stdout.isTTY) {
      note(formatConfigIssueLines(warnings, "-").join("\n"), "Config warnings");
    } else {
      logConfigWarningsOnce({ configPath: snapshot.path, warnings, logger: configLog });
    }
  }
}

function collectInvalidHookTransformsDirWarnings(
  cfg: OpenClawConfig,
  configPath: string,
): string[] {
  const transformsDir = cfg.hooks?.transformsDir?.trim();
  if (!transformsDir) {
    return [];
  }
  const configDir = path.dirname(configPath);
  const transformsRoot = path.join(configDir, "hooks", "transforms");
  const resolved = path.isAbsolute(transformsDir)
    ? path.resolve(transformsDir)
    : path.resolve(transformsRoot, transformsDir);
  if (isPathInside(transformsRoot, resolved)) {
    return [];
  }
  return [
    `- hooks.transformsDir: ${transformsDir} is outside ${transformsRoot}. Hook transform modules must live under ${transformsRoot}; move custom transforms there or remove hooks.transformsDir.`,
  ];
}

function collectUnsupportedInternalHookEntryWarnings(cfg: OpenClawConfig): string[] {
  return Object.entries(cfg.hooks?.internal?.entries ?? {}).flatMap(([hookKey, entry]) => {
    if (!isRecord(entry)) {
      return [];
    }
    const keys = ["handler", "module", "extraDirs", "installs"].filter((key) =>
      Object.hasOwn(entry, key),
    );
    return keys.length > 0
      ? [
          `- hooks.internal.entries.${hookKey}: unsupported loader key${keys.length === 1 ? "" : "s"} ${keys.join(", ")} will not load hook modules. Use bootstrap-extra-files for session bootstrap content, or create a managed/workspace hook directory with HOOK.md + handler.js. Doctor cannot rewrite this automatically because per-hook entry keys are open-ended hook configuration.`,
        ]
      : [];
  });
}

export function noteDoctorHookConfigWarnings(cfg: OpenClawConfig, configPath: string): void {
  if (
    cfg.hooks?.enabled === true &&
    (hasUnresolvedConfigPath(cfg, "hooks.token") || getAuthoredConfigSecretRef(cfg, "hooks.token"))
  ) {
    note(
      [
        "hooks.token has an unresolved environment reference in the current Doctor environment.",
        "External HTTP hooks are disabled on Gateway startup if its environment cannot resolve the secret; an invalid hot reload keeps the previous valid hooks configuration.",
        "Supply the configured secret to the Gateway service environment, then reload or restart. The CLI and service environments may differ.",
        `To leave hooks disabled explicitly, run ${formatCliCommand("openclaw config set hooks.enabled false")}.`,
        "Doctor does not generate a replacement secret or overwrite the configured reference.",
      ].join("\n"),
      "Doctor warnings",
    );
  }
  for (const warnings of [
    collectInvalidHookTransformsDirWarnings(cfg, configPath),
    collectUnsupportedInternalHookEntryWarnings(cfg),
  ]) {
    if (warnings.length > 0) {
      note(sanitizeDoctorNote(warnings.join("\n")), "Doctor warnings");
    }
  }
}

function noteMissingDefaultAgentOwner(cfg: OpenClawConfig): void {
  if (
    cfg.agents?.ownership === "explicit" &&
    listAgentEntries(cfg).length > 1 &&
    !tryResolveLegacyCompatibilityAgentId(cfg)
  ) {
    note(
      `No default agent is designated. Set a configured agent with "${formatCliCommand("openclaw config set agents.defaults.systemAgent.agentId <id>")}".`,
      "Agent ownership",
    );
  }
}

function formatConfigKeyPath(parts: Array<string | number>): string {
  let out = "";
  for (const part of parts) {
    if (typeof part === "number") {
      out += `[${part}]`;
      continue;
    }
    out = out ? `${out}.${part}` : part;
  }
  return out || "<root>";
}

function resolveConfigPathTarget(root: unknown, pathLocal: Array<string | number>): unknown {
  let current: unknown = root;
  for (const part of pathLocal) {
    if (typeof part === "number") {
      if (!Array.isArray(current) || part < 0 || part >= current.length) {
        return null;
      }
      current = current[part];
      continue;
    }
    if (!isRecord(current) || !(part in current)) {
      return null;
    }
    current = current[part];
  }
  return current;
}

export function stripUnknownConfigKeys(
  config: OpenClawConfig,
  preservedPaths: readonly (readonly string[])[] = [],
): {
  config: OpenClawConfig;
  removed: string[];
} {
  const parsed = OpenClawSchema.safeParse(config);
  if (parsed.success) {
    return { config, removed: [] };
  }

  const next = structuredClone(config);
  const removed: string[] = [];
  for (const issue of parsed.error.issues) {
    if (issue.code !== "unrecognized_keys") {
      continue;
    }
    const issuePath = issue.path.filter((part) => typeof part !== "symbol");
    const target = resolveConfigPathTarget(next, issuePath);
    if (!isRecord(target)) {
      continue;
    }
    for (const key of issue.keys) {
      if (!(key in target)) {
        continue;
      }
      if (key === INCLUDE_KEY) {
        continue;
      }
      const keyPath = [...issuePath, key].map(String);
      if (
        (key === "heartbeat" && issuePath[0] === "agents") ||
        (key === "heartbeatVisibility" && issuePath[0] === "channels") ||
        preservedPaths.some((retained) =>
          retained.slice(0, keyPath.length).every((part, index) => keyPath[index] === part),
        )
      ) {
        continue;
      }
      delete target[key];
      removed.push(formatConfigKeyPath([...issuePath, key]));
    }
  }

  return { config: next, removed };
}

export async function noteConfigAdvisories(
  cfg: OpenClawConfig,
  runWithCurrentPluginMetadata: <T>(config: OpenClawConfig, run: () => T) => T,
  configBeforeRepair = cfg,
): Promise<void> {
  const configuredOpencodePluginIds = [
    cfg.models?.providers?.opencode || cfg.models?.providers?.["opencode-zen"]
      ? "opencode"
      : undefined,
    cfg.models?.providers?.["opencode-go"] ? "opencode-go" : undefined,
  ].filter((pluginId): pluginId is string => pluginId !== undefined);
  let activeOpencodePluginIds: string[] = [];
  if (configuredOpencodePluginIds.length > 0) {
    const { resolveEnabledProviderPluginIds } = await import("../plugins/providers.js");
    activeOpencodePluginIds = runWithCurrentPluginMetadata(cfg, () =>
      resolveEnabledProviderPluginIds({ config: cfg, onlyPluginIds: configuredOpencodePluginIds }),
    );
  }
  noteOpencodeProviderOverrides(cfg, {
    opencodePluginActive: activeOpencodePluginIds.includes("opencode"),
    opencodeGoPluginActive: activeOpencodePluginIds.includes("opencode-go"),
  });
  noteImplicitFallbackClobberWarnings(cfg);
  noteSandboxOriginProxyWarning(cfg);
  noteMcpOriginWarning(cfg);
  noteMediaCliModelWarnings(cfg);
  noteMissingDefaultAgentOwner(cfg);
  noteQQBotRestrictedTools(cfg);
  noteQQBotSilentAccounts(cfg, configBeforeRepair);
  noteDeprecatedConfiguredModels(cfg, runWithCurrentPluginMetadata);
}

function noteQQBotRestrictedTools(cfg: OpenClawConfig): void {
  const paths = listQQBotConfigEntries(getRecord(cfg.channels?.qqbot) ?? {}).flatMap((item) => {
    const accountId = item.aliasSuffix ?? "default";
    const disabled = isChannelAccountExplicitlyDisabled({ cfg, channel: "qqbot", accountId });
    const appId = item.entry.appId || (!item.aliasSuffix && process.env.QQBOT_APP_ID?.trim());
    const active = !disabled && appId && item.aliasSuffix !== "default";
    const groups = (active ? getRecord(item.entry.groups) : undefined) ?? {};
    const policy = (id: string) => getRecord(groups[id])?.toolPolicy;
    const effective = (id: string) => policy(id.toLowerCase()) ?? policy("*") ?? "restricted";
    return Object.keys(groups)
      .filter((id) => policy(id) === "restricted" && effective(id) === "restricted")
      .map((id) => `${item.path}.groups.${id}`);
  });
  const plugin = paths[0] && loadInstalledPluginIndexInstallRecordsSync()["openclaw-qqbot"];
  const version = (plugin && (plugin.resolvedVersion ?? plugin.version)) ?? "";
  if (["2.0.1", "2.0.2", "2.0.3", "2.0.4", "2.0.5"].includes(version)) {
    const wildcard = paths.some((entry) => entry.endsWith(".*"))
      ? ' Under "*", "none" applies to every group without its own toolPolicy; to change one group only, set it under that group\'s ID.'
      : "";
    const text = `- toolPolicy "restricted" doesn't block any tools with the installed QQBot plugin ${version}: ${paths.join(", ")}. To turn tools off for messages in a group, use "none". If the group ID has uppercase letters, set it under the lowercase ID too.${wildcard} Automations created in a group with "none" stop working; recreate them in another chat.`;
    note(sanitizeDoctorNote(text), "Doctor warnings");
  }
}

function noteQQBotSilentAccounts(cfg: OpenClawConfig, configBeforeRepair: OpenClawConfig): void {
  const qqbot = getRecord(cfg.channels?.qqbot) ?? {};
  const accounts = listQQBotConfigEntries(qqbot).filter(
    ({ entry, aliasSuffix }) =>
      aliasSuffix !== "default" &&
      entry.enabled !== false &&
      (entry.appId || (!aliasSuffix && process.env.QQBOT_APP_ID?.trim())),
  );
  const off = qqbot.enabled === false;
  const ids = off ? accounts.flatMap(({ aliasSuffix }) => aliasSuffix ?? []) : [];
  if (ids.length > 0) {
    const many = ids.length > 1;
    const text = `QQBot is off, so its other ${many ? "accounts" : "account"} (${ids.join(", ")}) ${many ? "are" : "is"} off too. To run ${many ? "them" : "it"} without the main account: 1. If channels.qqbot.appId or channels.qqbot.clientSecret is set, save it somewhere safe, then remove it from the config. 2. If QQBOT_APP_ID is set for the Gateway, remove it, or the main account may start again. 3. Set channels.qqbot.enabled to true and restart the Gateway.`;
    note(sanitizeDoctorNote(text), "QQBot");
    return;
  }
  const unnamed = accounts.length > 1 ? listUnnamedQQBotCronDefaults(cfg) : [];
  if (unnamed.length > 0) {
    const text = `These settings send automation messages to QQ without naming a bot: ${unnamed.join(", ")}. An automation that isn't tied to one bot uses the default one, which may not reach that person. To choose the bot, set accountId there to one of: ${accounts.map(({ aliasSuffix }) => aliasSuffix ?? "default").join(", ")}.`;
    note(sanitizeDoctorNote(text), "QQBot");
  }
  const operators = resolveLegacyQQBotCommandsAllowFrom(getRecord(cfg) ?? {});
  const moved = operators !== undefined && isQQBotMovedToTencent(cfg);
  const olderConfig =
    compareOpenClawVersions(configBeforeRepair.meta?.lastTouchedVersion, "2026.8.1") === -1 &&
    isQQBotMovedToTencent(cfg);
  const entriesBefore = listQQBotConfigEntries(getRecord(configBeforeRepair.channels?.qqbot) ?? {});
  for (const { entry, path: entryPath, aliasSuffix } of accounts) {
    const listed = normalizeLegacyAllowFrom(entry.allowFrom);
    const accessGroups = listed.filter((id) => /^accessgroup:/iu.test(id));
    const people = listed.filter((id) => !accessGroups.includes(id));
    const [first, second] = people;
    if (accessGroups.length > 0 && entry.dmPolicy !== "open" && entry.dmPolicy !== "disabled") {
      const text = `The bot doesn't answer direct messages from people who are only in an access group, because QQBot 2 doesn't read access groups in ${entryPath}.allowFrom. Move the groups to ${entryPath}.directSenderAllowFrom, written like "accessGroup:name"${entry.dmPolicy === "pairing" ? "." : `, then run openclaw doctor again. It shows what to check before you set ${entryPath}.dmPolicy to "pairing".`}`;
      note(sanitizeDoctorNote(text), "QQBot");
    }
    const extra = people.filter(
      (id) => id !== "*" && id !== APPROVALS_DISABLED_SENTINEL && !operators?.includes(id),
    );
    if (moved && !operators.includes("*") && extra.length > 0) {
      const text = `These people can use the QQBot admin commands, including approvals, although commands.allowFrom doesn't name them: ${extra.join(", ")}. To stop that, remove them from ${entryPath}.allowFrom and, if they're listed there, commands.ownerAllowFrom. If that leaves no one in allowFrom, put "openclaw:approval-disabled" there instead. They can still chat where dmPolicy or groupPolicy is "open".`;
      note(sanitizeDoctorNote(text), "QQBot");
    }
    const groups = normalizeLegacyAllowFrom(entry.groupAllowFrom);
    const before = entriesBefore.find((item) => item.path === entryPath)?.entry ?? entry;
    const named = groups.length > 0 ? groups : normalizeLegacyAllowFrom(before.allowFrom);
    const groupPolicy = entry.groupPolicy ?? (groups.length > 0 ? "allowlist" : "open");
    if (
      olderConfig &&
      groupPolicy === "open" &&
      !Object.hasOwn(entry, "groupSenderAllowFrom") &&
      !named.includes("*") &&
      named.some((id) => id !== APPROVALS_DISABLED_SENTINEL)
    ) {
      const text = `Everyone in a group can use this bot. If you restored this config from before QQBot 2, list the people who may use it in ${entryPath}.groupSenderAllowFrom, and keep only people in ${entryPath}.allowFrom who may also approve requests.`;
      note(sanitizeDoctorNote(text), "QQBot");
    }
    if (
      groupPolicy === "allowlist" &&
      groups.length > 0 &&
      !groups.includes("*") &&
      (olderConfig || groups.every((id) => people.includes(id)))
    ) {
      const text = `QQBot 2 reads the IDs in ${entryPath}.groupAllowFrom as groups, not people. If they are people, for example in a config from before QQBot 2, move them to ${entryPath}.groupSenderAllowFrom, then remove groupAllowFrom and groupPolicy there. Otherwise the bot doesn't answer these people in groups.`;
      note(sanitizeDoctorNote(text), "QQBot");
    }
    if (
      groupPolicy === "allowlist" &&
      groups.length === 0 &&
      !installedQQBotTreatsEmptyListAsEveryone(cfg)
    ) {
      const text = `The bot answers in no group, because ${entryPath}.groupAllowFrom doesn't name one. To let only certain people use it in groups, list them in ${entryPath}.groupSenderAllowFrom and remove ${entryPath}.groupPolicy. To let everyone in one group use it, add that group's OpenID to groupAllowFrom instead and leave out groupSenderAllowFrom. To keep groups off, set ${entryPath}.groupPolicy to "disabled".`;
      note(sanitizeDoctorNote(text), "QQBot");
    }
    if (groupPolicy === "disabled" && Object.keys(getRecord(entry.groups) ?? {}).length > 0) {
      const remove =
        groups.length > 0
          ? `Remove people from ${entryPath}.groupAllowFrom, because QQBot 2 reads that list as group IDs. Then remove`
          : "Remove";
      const text = `The bot answers in no group, because ${entryPath}.groupPolicy is "disabled". If you didn't set that, an update may have, because QQBot 2 can't apply some older limits, such as commandLevel. To turn groups on again: 1. List the people who may use the bot in groups in ${entryPath}.groupSenderAllowFrom. Without that list, everyone in a group can use it. 2. ${remove} ${entryPath}.groupPolicy. Everyone in the group can then read the bot's answers, including answers to commands.`;
      note(sanitizeDoctorNote(text), "QQBot");
    }
    const locked = first === APPROVALS_DISABLED_SENTINEL && !second;
    const waiting = [entry.directSenderAllowFrom ?? []].flat().map(String).join(", ");
    if (waiting && (entry.dmPolicy ?? "allowlist") === "allowlist") {
      const text = `These people can't message the bot directly: ${waiting}. They're in ${entryPath}.directSenderAllowFrom, which only works with ${entryPath}.dmPolicy "pairing". People paired earlier could then message the bot too, so check them first: 1. In any chat where you are an owner, send "/allowlist list dm channel=qqbot account=${aliasSuffix ?? "default"}". 2. To remove someone listed there as paired, set commands.config to true and send "/allowlist remove dm store <ID> channel=qqbot account=${aliasSuffix ?? "default"}". 3. Take anyone who shouldn't have access off directSenderAllowFrom, then set dmPolicy to "pairing".`;
      note(sanitizeDoctorNote(text), "QQBot");
    } else if (locked && (entry.dmPolicy ?? "allowlist") === "allowlist") {
      const text = `${entryPath}.allowFrom names no one. Add the QQ user IDs that should get answers. ${operators && !moved ? "Doctor moves anyone commands.allowFrom doesn't name for QQBot to directSenderAllowFrom, so they can't approve requests. They can chat once dmPolicy is \"pairing\". Anyone left in allowFrom can also approve requests and run admin commands." : "They can then also use the admin commands, including changing approvals."}`;
      note(sanitizeDoctorNote(text), "QQBot");
    }
  }
}

function noteDeprecatedConfiguredModels(
  cfg: OpenClawConfig,
  runWithCurrentPluginMetadata: <T>(config: OpenClawConfig, run: () => T) => T,
): void {
  const resolve = createDoctorModelRefResolver(cfg);
  const pathsByRef = new Map<string, string[]>();
  for (const ref of collectConfiguredModelRefs(cfg)) {
    const agentId = /^agents\.entries\.([^.]+)\./u.exec(ref.path)?.[1];
    const modelRef = resolve(ref.value, agentId);
    if (modelRef) {
      pathsByRef.set(modelRef, [...(pathsByRef.get(modelRef) ?? []), ref.path]);
    }
  }
  if (pathsByRef.size === 0) {
    return;
  }
  const { rows } = runWithCurrentPluginMetadata(cfg, () =>
    planEffectiveModelCatalogRows({
      registry: loadManifestMetadataSnapshot({ config: cfg, env: process.env }).manifestRegistry,
      config: cfg,
      providerFilters: [
        ...new Set([...pathsByRef.keys()].map((ref) => ref.slice(0, ref.indexOf("/")))),
      ],
    }),
  );
  const warnings: string[] = [];
  for (const row of rows) {
    const paths = pathsByRef.get(`${row.provider}/${row.id}`);
    if (paths && row.status === "deprecated") {
      const reason =
        row.statusReason ??
        (row.replacedBy
          ? `This model is deprecated. Consider ${row.provider}/${row.replacedBy}.`
          : "This model is deprecated. Choose a replacement model.");
      warnings.push(`- ${row.provider}/${row.id} (${paths.join(", ")}): ${reason}`);
    }
  }
  if (warnings.length > 0) {
    note(sanitizeDoctorNote(warnings.join("\n")), "Doctor warnings");
  }
}

function noteOpencodeProviderOverrides(
  cfg: OpenClawConfig,
  options: { opencodePluginActive?: boolean; opencodeGoPluginActive?: boolean } = {},
): void {
  const providers = cfg.models?.providers;
  if (!providers) {
    return;
  }

  const overrides = [
    ...(options.opencodePluginActive === true ? ["opencode", "opencode-zen"] : []),
    ...(options.opencodeGoPluginActive === true ? ["opencode-go"] : []),
  ].filter((id) => providers[id]);
  if (overrides.length === 0) {
    return;
  }

  const lines = overrides.flatMap((id) => {
    const providerLabel = id === "opencode-go" ? "OpenCode Go" : "OpenCode Zen";
    const providerEntry = providers[id];
    const api =
      isRecord(providerEntry) && typeof providerEntry.api === "string"
        ? providerEntry.api
        : undefined;
    return [
      `- models.providers.${id} is set; this overrides the plugin-provided ${providerLabel} catalog.`,
      api ? `- models.providers.${id}.api=${api}` : null,
    ].filter((line): line is string => Boolean(line));
  });

  lines.push(
    "- Remove these entries to restore per-model API routing + costs (then re-run setup if needed).",
  );
  note(lines.join("\n"), "OpenCode");
}

function isImplicitFallbackClobber(model: unknown): boolean {
  const primary = resolvePrimaryStringValue(model);
  if (typeof model === "string") {
    return primary !== undefined;
  }
  if (isRecord(model)) {
    return (
      Object.hasOwn(model, "primary") && !Object.hasOwn(model, "fallbacks") && primary !== undefined
    );
  }
  return false;
}

function noteImplicitFallbackClobberWarnings(cfg: unknown): void {
  const agents = isRecord(cfg) && isRecord(cfg.agents) ? cfg.agents : undefined;
  const defaults = isRecord(agents?.defaults) ? agents.defaults : undefined;
  const model = defaults?.model;
  const defaultFallbacks = isRecord(model) && Array.isArray(model.fallbacks) ? model.fallbacks : [];
  if (defaultFallbacks.length === 0) {
    return;
  }
  const roster = readAgentRosterProperty(cfg);
  const rosterConfig =
    roster?.kind === "entries" && isRecord(roster.value)
      ? { agents: { entries: roster.value } }
      : roster?.kind === "list" && Array.isArray(roster.value)
        ? { agents: { list: roster.value } }
        : undefined;
  if (!rosterConfig) {
    return;
  }
  const warnings: string[] = [];
  for (const { entry: agent, source } of listAgentEntriesWithSource(rosterConfig)) {
    if (!agent || !isImplicitFallbackClobber(agent.model)) {
      continue;
    }
    const id = agent.id?.trim() || (source.kind === "list" ? String(source.index) : source.key);
    const primary = resolvePrimaryStringValue(agent.model);
    const location =
      source.kind === "entries"
        ? `agents.entries.${source.key}.model`
        : `agents.list[${source.index}].model (id=${id})`;
    const modelStr =
      typeof agent.model === "string" ? `"${agent.model}"` : `{ primary: "${primary}" }`;
    const shape =
      typeof agent.model === "string"
        ? "bare string with no fallbacks"
        : 'object with no explicit "fallbacks" key';
    warnings.push(
      [
        `- ${location} is ${modelStr}, a ${shape}. At runtime this clobbers agents.defaults.model.fallbacks (${defaultFallbacks.join(", ")}), leaving the agent with no fallbacks.`,
        `  Fix: add "fallbacks": [...] to inherit or override, or "fallbacks": [] to explicitly disable.`,
      ].join("\n"),
    );
  }
  if (warnings.length > 0) {
    note(warnings.join("\n"), "Doctor warnings");
  }
}

function noteIncludeConfinementWarning(snapshot: {
  path?: string | null;
  issues?: Array<{ message: string }>;
}): void {
  const issues = snapshot.issues ?? [];
  const includeIssue = issues.find(
    (issue) =>
      issue.message.includes("Include path escapes config directory") ||
      issue.message.includes("Include path resolves outside config directory"),
  );
  if (!includeIssue) {
    return;
  }
  const configRoot = path.dirname(snapshot.path ?? CONFIG_PATH);
  note(
    [
      `- $include paths must stay under: ${configRoot}`,
      '- Move shared include files under that directory and update to relative paths like "./shared/common.json".',
      `- Error: ${includeIssue.message}`,
    ].join("\n"),
    "Doctor warnings",
  );
}

function noteSandboxOriginProxyWarning(cfg: OpenClawConfig): void {
  if (cfg.gateway?.auth?.mode !== "trusted-proxy" || cfg.mcp?.apps?.sandboxOrigin) {
    return;
  }
  note(
    [
      '- gateway.auth.mode is "trusted-proxy" but mcp.apps.sandboxOrigin is not set.',
      "  Dashboard widgets and MCP apps render from a separate sandbox listener (gateway port + 1). If your proxy or tunnel does not also route that port, widget frames cannot load.",
      "  Check: either route the sandbox port through your proxy, or set mcp.apps.sandboxOrigin to a dedicated public origin routed to the sandbox listener (see docs/cli/mcp/apps.md).",
    ].join("\n"),
    "Doctor warnings",
  );
}

function noteMcpOriginWarning(cfg: OpenClawConfig): void {
  const hasPerRequesterOAuth = Object.values(cfg.mcp?.servers ?? {}).some(
    (server) => server.oauth?.identity === "per-requester",
  );
  if (!hasPerRequesterOAuth || cfg.gateway?.publicOrigin) {
    return;
  }
  note(
    [
      '- An MCP server uses oauth.identity "per-requester", but gateway.publicOrigin is not set.',
      "  Set gateway.publicOrigin to the externally reachable Gateway origin so senders can complete MCP sign-in.",
    ].join("\n"),
    "Doctor warnings",
  );
}
