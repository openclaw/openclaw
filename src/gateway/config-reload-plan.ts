import { isDeepStrictEqual } from "node:util";
import { listBundledChannelIds } from "../channels/plugins/bundled-ids.js";
import { type ChannelId, listChannelPlugins } from "../channels/plugins/index.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../channels/plugins/types.plugin.js";
import { GATEWAY_CONFIG_SELECTION_ENV_KEYS } from "../config/gateway-env-selection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { artifactKey, PLUGIN_INSTALL_TIMESTAMP_KEYS } from "../plugins/installs.js";
import type { PluginLifecycleReason } from "../plugins/lifecycle.js";
import { listOfficialExternalChannelEnvVars } from "../plugins/official-external-plugin-catalog.js";
import { getActivePluginRegistry, getActivePluginRegistryVersion } from "../plugins/runtime.js";
import { DEFAULT_ACCOUNT_ID, normalizeOptionalAccountId } from "../routing/account-id.js";
import { isPlainObject } from "../utils.js";
import { canHotReloadGatewayAuthCredentials } from "./auth-resolve.js";
import { haveSameOperatorRoleSourcePolicies } from "./operator-role-source-policy.js";

export type ChannelKind = ChannelId;

export type GatewayReloadPlan = {
  changedPaths: string[];
  restartGateway: boolean;
  restartReasons: string[];
  hotReasons: string[];
  reloadHooks: boolean;
  reloadInternalHooks?: boolean;
  refreshHooksPolicy?: boolean;
  restartGmailWatcher: boolean;
  restartCron: boolean;
  reloadPlugins: boolean;
  reloadPluginPaths?: string[];
  reloadPluginIds?: Set<string>;
  pluginLifecycle?: {
    pluginIds: readonly string[];
    reason: PluginLifecycleReason;
    operationId: string;
    waitForDrain?: boolean;
    drainSignal?: AbortSignal;
    expectedSourceDigests?: Readonly<Record<string, string>>;
    reloadGroups?: readonly (readonly string[])[];
  };
  restartChannels: Set<ChannelKind>;
  restartServices?: Set<string>;
  disposeMcpRuntimes: boolean;
  reconcileTailscaleSandbox: boolean;
  restartChannelAccounts?: Map<ChannelKind, Set<string>>;
  noopPaths: string[];
};

const RELOAD_ACTIONS = [
  "reloadHooks",
  "reloadInternalHooks",
  "refreshHooksPolicy",
  "restartGmailWatcher",
  "restartCron",
  "reloadPlugins",
  "disposeMcpRuntimes",
  "reconcileTailscaleSandbox",
] as const;
type ReloadAction = (typeof RELOAD_ACTIONS)[number];

export function isNoopGatewayReloadPlan(plan: GatewayReloadPlan): boolean {
  return (
    !plan.restartGateway &&
    plan.hotReasons.length === 0 &&
    RELOAD_ACTIONS.every((action) => !plan[action]) &&
    plan.restartChannels.size === 0 &&
    (plan.restartServices?.size ?? 0) === 0 &&
    (plan.restartChannelAccounts?.size ?? 0) === 0
  );
}

type ReloadPolicy = {
  prefixes: readonly string[];
  kind: "restart" | "hot" | "none";
  actions?: readonly ReloadAction[];
  channels?: readonly ChannelPlugin[];
  replaceChannelPlugins?: boolean;
  accountScoped?: boolean;
};
type ReloadRule = Omit<ReloadPolicy, "prefixes"> & { prefix: string };

type GatewayReloadPlanOptions = {
  pluginLifecycle?: GatewayReloadPlan["pluginLifecycle"];
  noopPaths?: Iterable<string>;
  forceChangedPaths?: Iterable<string>;
  candidateConfig?: OpenClawConfig;
  previousConfig?: OpenClawConfig;
  previousCompareConfig?: OpenClawConfig;
  candidateCompareConfig?: OpenClawConfig;
};

const PLUGIN_INSTALL_TIMESTAMP_PATH = new RegExp(
  `^plugins\\.installs\\..+\\.(?:${PLUGIN_INSTALL_TIMESTAMP_KEYS.join("|")})$`,
);
const AUTH_CREDENTIAL_PATHS = ["gateway.auth.token", "gateway.auth.password"];
const RESTART_REQUIRED_CONFIG_ENV_KEYS: ReadonlySet<string> = new Set(
  GATEWAY_CONFIG_SELECTION_ENV_KEYS,
);
const RESTART_REQUIRED_CONFIG_ENV_PREFIXES = [
  "OPENCLAW_",
  "TELNYX_",
  "PLIVO_",
  "NGROK_",
  "TWILIO_",
  "OTEL_",
] as const;
const CHANNEL_ENV_VAR_PREFIX_ALIASES: ReadonlyArray<readonly [prefix: string, channelId: string]> =
  [
    ["GOOGLE_CHAT_", "googlechat"],
    ["SYNOLOGY_", "synology-chat"],
  ];
const CHANNEL_ENV_VAR_ALIASES: ReadonlyMap<string, string> = new Map([["ZCA_PROFILE", "zalouser"]]);
const SHARED_CHANNEL_PREFIXES = [
  "agents.defaults.mediaMaxMb",
  "channels.defaults",
  "channels.modelByChannel",
  "messages.inbound",
  "messages.ackReactionScope",
  "commands",
  "accessGroups",
  "tts",
  "surfaces",
  "acp.stream",
  "diagnostics.flags",
];

function matchesReloadPrefix(path: string, prefix: string, includeAncestors = false): boolean {
  if (prefix.includes("*")) {
    const segments = path.split(".");
    return prefix
      .split(".")
      .every(
        (segment, index) =>
          (includeAncestors && index >= segments.length) ||
          (segment === "*" ? Boolean(segments[index]) : segment === segments[index]),
      );
  }
  return (
    path === prefix ||
    path.startsWith(`${prefix}.`) ||
    (includeAncestors && prefix.startsWith(`${path}.`))
  );
}

function compareReloadRules(left: ReloadRule, right: ReloadRule): number {
  const leftSegments = left.prefix.split(".");
  const rightSegments = right.prefix.split(".");
  return (
    rightSegments.length - leftSegments.length ||
    leftSegments.filter((segment) => segment === "*").length -
      rightSegments.filter((segment) => segment === "*").length
  );
}

function expandReloadPolicies(policies: ReloadPolicy[]): ReloadRule[] {
  return policies
    .flatMap(({ prefixes, ...policy }) => prefixes.map((prefix) => ({ ...policy, prefix })))
    .toSorted(compareReloadRules);
}

const AGENT_ROSTER_RELOAD_ACTIONS: readonly ReloadAction[] = [
  "refreshHooksPolicy",
  "reloadInternalHooks",
];

const CORE_RELOAD_POLICIES: ReloadPolicy[] = [
  { prefixes: ["gateway.remote", "gateway.reload"], kind: "none" },
  {
    prefixes: [
      ...AUTH_CREDENTIAL_PATHS,
      "env.shellEnv",
      "mcp.apps",
      "secrets.egressProxy",
      "gateway.portals",
    ],
    kind: "restart",
  },
  { prefixes: ["env", "env.vars.*"], kind: "hot" },
  { prefixes: ["tools.gatewayPolicy"], kind: "restart" },
  {
    prefixes: [
      "gateway.http.endpoints",
      "gateway.http.securityHeaders.strictTransportSecurity",
      "gateway.tools",
      "gateway.uploads",
      "gateway.cliAgents",
      "gateway.sessionControl",
      "gateway.controlUi.enabled",
      "gateway.controlUi.environment",
      "gateway.controlUi.communityInvite",
      "gateway.controlUi.newSessionModelDefaults",
      "gateway.controlUi.github",
      "gateway.controlUi.sessionObserver",
      "gateway.controlUi.embedSandbox",
      "gateway.controlUi.allowExternalEmbedUrls",
      "gateway.controlUi.automaticallyFetchFavicons",
      "gateway.controlUi.experimental.customPlugins",
      "gateway.controlUi.experimental.templates",
      "gateway.controlUi.experimental.chatBubbles",
      "gateway.controlUi.experimental.audioRecordings",
      "gateway.controlUi.experimental.composerPredictions",
      "gateway.controlUi.allowedOrigins",
      "gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback",
      "gateway.nodes.browser",
      "gateway.nodes.pairing",
      "gateway.nodes.commands",
      "gateway.nodes.ssh",
      "gateway.nodes.pluginTools.enabled",
      "gateway.nodes.allowSkills",
      "gateway.push.apns.relay",
      "gateway.terminal",
      "gateway.auth.rateLimit",
      "gateway.roles",
      "gateway.trustedProxies",
      "gateway.allowRealIpFallback",
      "gateway.auth.allowTailscale",
      "gateway.auth.identityScopes",
      "gateway.auth.trustedProxy",
      "diagnostics.enabled",
      "discovery.mdns.mode",
      "agents.defaults",
      "models",
      "desktop.host",
      "gateway.openclawId",
      "cloudWorkers",
    ],
    kind: "hot",
  },
  { prefixes: ["mcp.apps.sandboxOrigin"], kind: "hot", actions: ["reconcileTailscaleSandbox"] },
  { prefixes: ["hooks.gmail"], kind: "hot", actions: ["restartGmailWatcher", "reloadHooks"] },
  {
    prefixes: ["hooks.internal", "agents.defaults.workspace"],
    kind: "hot",
    actions: ["reloadInternalHooks"],
  },
  { prefixes: ["hooks"], kind: "hot", actions: ["reloadHooks"] },
  {
    prefixes: ["agents.entries"],
    kind: "hot",
    actions: AGENT_ROSTER_RELOAD_ACTIONS,
  },
  {
    prefixes: ["agents.entries.*.decisionModel"],
    kind: "hot",
    actions: [...AGENT_ROSTER_RELOAD_ACTIONS, "reloadPlugins"],
  },
  {
    prefixes: ["agents.defaults.sessionStore", "agents.ownership"],
    kind: "hot",
    actions: ["refreshHooksPolicy"],
  },
  {
    prefixes: ["agents.defaults.decisionModel"],
    kind: "hot",
    actions: ["reloadPlugins"],
  },
  { prefixes: ["plugins.load", "plugins.installs"], kind: "hot", actions: ["reloadPlugins"] },
  { prefixes: ["cron"], kind: "hot", actions: ["restartCron"] },
  { prefixes: ["transcripts", "cloudWorkers.profiles"], kind: "hot", actions: ["reloadPlugins"] },
  { prefixes: ["mcp", "gateway.publicOrigin"], kind: "hot", actions: ["disposeMcpRuntimes"] },
  {
    prefixes: ["talk.provider", "talk.realtime.provider"],
    kind: "hot",
    actions: ["reloadPlugins"],
  },
];

const DEFAULT_RELOAD_POLICIES: ReloadPolicy[] = [
  {
    prefixes: [
      "meta",
      "identity",
      "wizard",
      "logging",
      "agents",
      "bindings",
      "audio",
      "agent",
      "routing",
      "messages",
      "session",
      "talk",
      "skills",
      "secrets",
      "tui",
      "ui",
    ],
    kind: "none",
  },
  {
    prefixes: [
      "tools",
      "approvals.exec",
      "approvals.plugin",
      "auth.order",
      "auth.profiles",
      "broadcast",
      "memory.citations",
      "worktreeRoot",
      "worktreeMaxCount",
      "worktreeAcceleration",
      "security.audit.suppressions",
      "security.installPolicy",
      "diagnostics.cacheTrace.enabled",
      "acp",
      "attachments.ttlHours",
      "update.checkOnStart",
      "update.channel",
      "update.auto.enabled",
      "update.auto.schedule",
      "telemetry.enabled",
      "telemetry.consentedAt",
    ],
    kind: "hot",
  },
  { prefixes: ["plugins"], kind: "hot", actions: ["reloadPlugins", "disposeMcpRuntimes"] },
  {
    prefixes: ["channels"],
    kind: "hot",
    actions: ["reloadPlugins"],
    replaceChannelPlugins: true,
  },
  { prefixes: ["gateway", "discovery", "database"], kind: "restart" },
];

let cachedBundledChannelIds: readonly string[] | undefined;
function getBundledChannelIds(): readonly string[] {
  cachedBundledChannelIds ??= listBundledChannelIds();
  return cachedBundledChannelIds;
}

let cachedCatalog:
  | {
      registry: ReturnType<typeof getActivePluginRegistry>;
      version: number;
      rules: ReloadRule[];
      servicePolicies: { id: string; prefixes: readonly string[] }[];
      refinementPrefixes: string[];
      channelPluginsById: Map<string, ChannelPlugin>;
      channelEnvPrefixes: Array<[prefix: string, channelId: string]>;
      officialExternalChannelEnvVars: ReturnType<typeof listOfficialExternalChannelEnvVars>;
    }
  | undefined;

function getReloadPolicyCatalog() {
  const registry = getActivePluginRegistry();
  const version = getActivePluginRegistryVersion();
  if (cachedCatalog?.registry === registry && cachedCatalog.version === version) {
    return cachedCatalog;
  }
  const channelPlugins = listChannelPlugins();
  const servicePolicies = (registry?.services ?? []).map(({ id, service }) => ({
    id,
    prefixes: service.reload?.configPrefixes ?? [],
  }));
  const channelPolicies = channelPlugins.flatMap((plugin): ReloadPolicy[] => [
    {
      prefixes: plugin.reload?.configPrefixes ?? [],
      kind: "hot",
      channels: [plugin],
      accountScoped: plugin.reload?.accountScopedRestart,
    },
    { prefixes: plugin.reload?.noopPrefixes ?? [], kind: "none", channels: [plugin] },
  ]);
  const channelRules = expandReloadPolicies(channelPolicies);
  const sharedPrefixes = new Set([
    ...SHARED_CHANNEL_PREFIXES,
    ...channelRules
      .filter(({ prefix }) =>
        SHARED_CHANNEL_PREFIXES.some((root) => matchesReloadPrefix(prefix, root)),
      )
      .map(({ prefix }) => prefix),
  ]);
  const policies: ReloadPolicy[] = [
    ...CORE_RELOAD_POLICIES,
    ...(registry?.reloads ?? []).flatMap(({ registration }) =>
      (
        [
          ["restart", registration.restartPrefixes],
          ["hot", registration.hotPrefixes],
          ["none", registration.noopPrefixes],
        ] as const
      ).map(([kind, prefixes]) => ({ kind, prefixes: prefixes ?? [] })),
    ),
    ...Array.from(sharedPrefixes, (prefix): ReloadPolicy => {
      const channels = channelPlugins.filter(
        (plugin) =>
          channelRules.find(
            (rule) => rule.channels?.includes(plugin) && matchesReloadPrefix(prefix, rule.prefix),
          )?.kind !== "none",
      );
      const hasService = servicePolicies.some(({ prefixes }) =>
        prefixes.some((owner) => matchesReloadPrefix(prefix, owner)),
      );
      return { prefixes: [prefix], kind: channels.length || hasService ? "hot" : "none", channels };
    }),
    ...channelPolicies,
    ...channelPlugins.map((plugin): ReloadPolicy => ({
      prefixes: [`plugins.entries.${plugin.id}`],
      kind: "hot",
      actions: ["reloadPlugins", "disposeMcpRuntimes"],
      channels: [plugin],
    })),
    { prefixes: ["session.scope", "session.store"], kind: "hot", actions: ["refreshHooksPolicy"] },
    ...DEFAULT_RELOAD_POLICIES,
  ];
  const ownedRules = expandReloadPolicies(policies);
  const rules = [
    ...ownedRules,
    ...servicePolicies.flatMap(({ prefixes }) =>
      prefixes.map((prefix): ReloadRule => ({
        ...ownedRules.find((owner) => matchesReloadPrefix(prefix, owner.prefix)),
        kind: "hot",
        prefix,
      })),
    ),
  ];
  rules.sort(compareReloadRules);
  const channelPluginsById = new Map(channelPlugins.map((plugin) => [plugin.id, plugin]));
  const candidateChannelIds = new Set<string>([
    ...getBundledChannelIds(),
    ...channelPlugins.map((plugin) => plugin.id),
  ]);
  const channelEnvPrefixes: Array<[prefix: string, channelId: string]> = [
    ...[...candidateChannelIds].map((channelId): [string, string] => [
      `${channelId.replace(/[^a-z0-9]+/gi, "_").toUpperCase()}_`,
      channelId,
    ]),
    ...CHANNEL_ENV_VAR_PREFIX_ALIASES.map(([prefix, channelId]): [string, string] => [
      prefix,
      channelId,
    ]),
  ];
  cachedCatalog = {
    registry,
    version,
    rules,
    servicePolicies,
    refinementPrefixes: rules.map((rule) => rule.prefix),
    channelPluginsById,
    channelEnvPrefixes,
    officialExternalChannelEnvVars: listOfficialExternalChannelEnvVars(),
  };
  return cachedCatalog;
}

export function listConfigReloadRefinementPrefixes(): string[] {
  return getReloadPolicyCatalog().refinementPrefixes;
}

function extractConfigEnvKey(path: string): string | undefined {
  if (path.startsWith("env.vars.")) {
    const key = path.slice("env.vars.".length);
    return key && !key.includes(".") ? key : undefined;
  }
  if (path.startsWith("env.")) {
    const key = path.slice("env.".length);
    if (key === "vars" || key === "shellEnv" || key.includes(".")) {
      return undefined;
    }
    return key;
  }
  return undefined;
}

function isRestartRequiredConfigEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    RESTART_REQUIRED_CONFIG_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    RESTART_REQUIRED_CONFIG_ENV_KEYS.has(upper)
  );
}

function matchConfigEnvChannelIds(
  key: string,
  catalog: ReturnType<typeof getReloadPolicyCatalog>,
): string[] {
  const upper = key.toUpperCase();
  const matched = new Set<string>();
  const aliased = CHANNEL_ENV_VAR_ALIASES.get(upper);
  if (aliased) {
    matched.add(aliased);
  }
  for (const [prefix, channelId] of catalog.channelEnvPrefixes) {
    if (upper.startsWith(prefix)) {
      matched.add(channelId);
    }
  }
  for (const { channelId, envVars } of catalog.officialExternalChannelEnvVars) {
    if (envVars.some((envVar) => envVar.toUpperCase() === upper)) {
      matched.add(channelId);
    }
  }
  return [...matched];
}

function matchRule(path: string): ReloadRule | undefined {
  const catalog = getReloadPolicyCatalog();
  const envKey = extractConfigEnvKey(path);
  if (envKey) {
    if (isRestartRequiredConfigEnvKey(envKey)) {
      return { prefix: path, kind: "restart" };
    }
    const matchedChannelIds = matchConfigEnvChannelIds(envKey, catalog);
    if (matchedChannelIds.length > 0) {
      const matchedPlugins: ChannelPlugin[] = [];
      for (const channelId of matchedChannelIds) {
        const plugin = catalog.channelPluginsById.get(channelId);
        if (!plugin) {
          return { prefix: path, kind: "restart" };
        }
        matchedPlugins.push(plugin);
      }
      return { prefix: path, kind: "hot", channels: matchedPlugins };
    }
  }
  return catalog.rules.find(({ prefix }) => matchesReloadPrefix(path, prefix));
}

export function resolveConfigReloadMetadata(path: string): Pick<ReloadRule, "kind"> {
  if (isPluginInstallTimestampPath(path)) {
    return { kind: "none" };
  }
  return { kind: matchRule(path)?.kind ?? "restart" };
}

function isPluginInstallTimestampPath(path: string): boolean {
  return PLUGIN_INSTALL_TIMESTAMP_PATH.test(path);
}

function getPluginInstallRecords(config: unknown): Record<string, unknown> {
  if (!isPlainObject(config)) {
    return {};
  }
  const plugins = config.plugins;
  if (!isPlainObject(plugins)) {
    return {};
  }
  const installs = plugins.installs;
  return isPlainObject(installs) ? installs : {};
}

export function resolvePluginInstallReloadMetadata(prevConfig: unknown, nextConfig: unknown) {
  const prevInstalls = getPluginInstallRecords(prevConfig);
  const nextInstalls = getPluginInstallRecords(nextConfig);
  const ids = new Set([...Object.keys(prevInstalls), ...Object.keys(nextInstalls)]);
  const noopPaths: string[] = [];
  const forceChangedPaths: string[] = [];

  for (const id of ids) {
    const prevRecord = prevInstalls[id];
    const nextRecord = nextInstalls[id];
    if (!isPlainObject(prevRecord) || !isPlainObject(nextRecord)) {
      forceChangedPaths.push(`plugins.installs.${id}`);
      continue;
    }
    for (const key of PLUGIN_INSTALL_TIMESTAMP_KEYS) {
      if (prevRecord[key] !== nextRecord[key]) {
        noopPaths.push(`plugins.installs.${id}.${key}`);
      }
    }
    if (
      prevRecord.spec !== nextRecord.spec &&
      artifactKey(prevRecord) === artifactKey(nextRecord)
    ) {
      noopPaths.push(`plugins.installs.${id}.spec`);
    }
  }

  return { noopPaths, forceChangedPaths };
}

function resolveScopedChannelAccounts(
  plugin: ChannelPlugin,
  paths: Set<string>,
  options: GatewayReloadPlanOptions,
): Set<string> | undefined {
  const prefix = `channels.${plugin.id}.accounts.`;
  const keys = new Map<string, string>();
  for (const path of paths) {
    const key = path.startsWith(prefix) ? path.slice(prefix.length).split(".", 1)[0] : undefined;
    const normalized = normalizeOptionalAccountId(key);
    if (
      !key ||
      !normalized ||
      normalized === DEFAULT_ACCOUNT_ID ||
      (keys.has(normalized) && keys.get(normalized) !== key)
    ) {
      return undefined;
    }
    keys.set(normalized, key);
  }
  if (!options.candidateConfig) {
    return !options.previousConfig && [...keys].every(([id, key]) => id === key)
      ? new Set(keys.values())
      : undefined;
  }

  const readSnapshot = (runtime: OpenClawConfig, authored: OpenClawConfig) => {
    const accounts = authored.channels?.[plugin.id]?.accounts;
    if (accounts !== undefined && !isPlainObject(accounts)) {
      return undefined;
    }
    const authoredKeys = new Set<string>();
    for (const key of Object.keys(accounts ?? {})) {
      if (key.includes(".") && [...paths].some((path) => matchesReloadPrefix(path, prefix + key))) {
        return undefined;
      }
      const normalized = normalizeOptionalAccountId(key);
      if (normalized && keys.has(normalized)) {
        if (keys.get(normalized) !== key) {
          return undefined;
        }
        authoredKeys.add(normalized);
      }
    }
    const targets = new Map<string, string>();
    const otherIds = new Set<string>();
    for (const id of plugin.config.listAccountIds(runtime)) {
      const normalized = normalizeOptionalAccountId(id);
      if (!normalized || !keys.has(normalized)) {
        otherIds.add(id);
      } else if (
        !authoredKeys.has(normalized) ||
        (targets.has(normalized) && targets.get(normalized) !== id)
      ) {
        return undefined;
      } else {
        targets.set(normalized, id);
      }
    }
    return targets.size === authoredKeys.size ? { targets, otherIds } : undefined;
  };

  try {
    const next = readSnapshot(
      options.candidateConfig,
      options.candidateCompareConfig ?? options.candidateConfig,
    );
    const previous =
      options.previousConfig &&
      readSnapshot(options.previousConfig, options.previousCompareConfig ?? options.previousConfig);
    if (
      !next ||
      (options.previousConfig &&
        (!previous || !isDeepStrictEqual(previous.otherIds, next.otherIds)))
    ) {
      return undefined;
    }
    const accounts = new Set<string>();
    for (const normalized of keys.keys()) {
      const before = previous?.targets.get(normalized);
      const after = next.targets.get(normalized);
      if ((!before && !after) || (before && after && before !== after)) {
        return undefined;
      }
      if (after) {
        if (!plugin.config.inspectAccount && plugin.config.resolveAccountAsync) {
          return undefined;
        }
        const inspectAccount = plugin.config.inspectAccount ?? plugin.config.resolveAccount;
        inspectAccount(options.candidateConfig, after);
        accounts.add(after);
      } else if (before) {
        accounts.add(before);
      }
    }
    return accounts;
  } catch {
    return undefined;
  }
}

export function buildGatewayReloadPlan(
  changedPaths: string[],
  options: GatewayReloadPlanOptions = {},
): GatewayReloadPlan {
  const noopPaths = new Set(options.noopPaths);
  const forceChangedPaths = new Set(options.forceChangedPaths);
  const roleLivePolicyOnly =
    haveSameOperatorRoleSourcePolicies(
      options.previousConfig?.gateway?.roles,
      options.candidateConfig?.gateway?.roles,
    ) &&
    ((!options.previousCompareConfig && !options.candidateCompareConfig) ||
      haveSameOperatorRoleSourcePolicies(
        options.previousCompareConfig?.gateway?.roles,
        options.candidateCompareConfig?.gateway?.roles,
      ));
  const scopedPaths = new Map<ChannelPlugin, Set<string>>();
  const restartChannelAccounts = new Map<ChannelKind, Set<string>>();
  const plan: GatewayReloadPlan = {
    changedPaths,
    restartGateway: false,
    restartReasons: [],
    hotReasons: [],
    reloadHooks: false,
    reloadInternalHooks: false,
    restartGmailWatcher: false,
    restartCron: false,
    reloadPlugins: false,
    restartChannels: new Set(),
    restartServices: new Set(),
    disposeMcpRuntimes: false,
    reconcileTailscaleSandbox: false,
    restartChannelAccounts,
    noopPaths: [],
  };

  const { enabled: _previousEnabled, ...previousOpenClawId } =
    options.previousConfig?.gateway?.openclawId ?? {};
  const { enabled: _candidateEnabled, ...candidateOpenClawId } =
    options.candidateConfig?.gateway?.openclawId ?? {};
  const openClawIdSettingsChanged =
    !options.previousConfig ||
    !options.candidateConfig ||
    !isDeepStrictEqual(previousOpenClawId, candidateOpenClawId);

  for (const path of changedPaths) {
    if (
      roleLivePolicyOnly &&
      matchesReloadPrefix(path, "gateway.roles") &&
      !forceChangedPaths.has(path)
    ) {
      plan.noopPaths.push(path);
      continue;
    }
    const isTimestampNoop =
      !forceChangedPaths.has(path) &&
      (noopPaths.size > 0 ? noopPaths.has(path) : isPluginInstallTimestampPath(path));
    if (isTimestampNoop) {
      plan.noopPaths.push(path);
      continue;
    }
    const rule = matchRule(path);
    const restartOpenClawId =
      matchesReloadPrefix(path, "gateway.openclawId") &&
      (path === "gateway.openclawId.protocol" ||
        (path !== "gateway.openclawId.enabled" &&
          options.candidateConfig?.gateway?.openclawId?.enabled === true &&
          openClawIdSettingsChanged));
    const kind = restartOpenClawId ? "restart" : (rule?.kind ?? "restart");
    const isCredentialRotation =
      rule &&
      AUTH_CREDENTIAL_PATHS.includes(rule.prefix) &&
      canHotReloadGatewayAuthCredentials(options.previousConfig, options.candidateConfig);
    if (kind === "restart" && !isCredentialRotation) {
      plan.restartGateway = true;
      plan.restartReasons.push(path);
      continue;
    }
    if (kind === "none") {
      plan.noopPaths.push(path);
      continue;
    }
    plan.hotReasons.push(path);
    for (const action of rule?.actions ?? []) {
      plan[action] = true;
      if (action === "reloadPlugins") {
        (plan.reloadPluginPaths ??= []).push(path);
      }
    }
    if (rule?.replaceChannelPlugins) {
      for (const record of getReloadPolicyCatalog().registry?.plugins ?? []) {
        if (
          record.channelIds.some(
            (id) => path === "channels" || matchesReloadPrefix(path, `channels.${id}`),
          )
        ) {
          (plan.reloadPluginIds ??= new Set()).add(record.id);
        }
      }
    }
    for (const service of getReloadPolicyCatalog().servicePolicies) {
      if (service.prefixes.some((prefix) => matchesReloadPrefix(path, prefix, true))) {
        plan.restartServices?.add(service.id);
      }
    }
    for (const plugin of rule?.channels ?? []) {
      if (!rule?.accountScoped) {
        plan.restartChannels.add(plugin.id);
        continue;
      }
      const paths = scopedPaths.get(plugin) ?? new Set<string>();
      paths.add(path);
      scopedPaths.set(plugin, paths);
    }
  }

  for (const [plugin, paths] of scopedPaths) {
    if (plan.restartChannels.has(plugin.id)) {
      continue;
    }
    const accounts = resolveScopedChannelAccounts(plugin, paths, options);
    if (accounts) {
      restartChannelAccounts.set(plugin.id, accounts);
    } else {
      plan.restartChannels.add(plugin.id);
    }
  }

  const { pluginLifecycle } = options;
  if (pluginLifecycle) {
    plan.pluginLifecycle = pluginLifecycle;
    plan.reloadPlugins = true;
    const unrelatedRestart = plan.restartReasons.find(
      (path) => path !== "plugins" && !path.startsWith("plugins."),
    );
    if (unrelatedRestart) {
      throw new Error(
        `Cannot apply plugin change while ${unrelatedRestart} requires a Gateway restart.`,
      );
    }
    plan.restartGateway = false;
    plan.restartReasons = [];
  }

  return plan;
}
