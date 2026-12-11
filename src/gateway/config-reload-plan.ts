import { listBundledChannelIds } from "../channels/plugins/bundled-ids.js";
import { type ChannelId, listChannelPlugins } from "../channels/plugins/index.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../channels/plugins/types.plugin.js";
import { GATEWAY_CONFIG_SELECTION_ENV_KEYS } from "../config/gateway-env-selection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginLifecycleReason } from "../plugins/lifecycle.js";
import { listOfficialExternalChannelEnvVars } from "../plugins/official-external-plugin-catalog.js";
import { getActivePluginRegistry, getActivePluginRegistryVersion } from "../plugins/runtime.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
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
  /** Refresh the hook target-policy snapshot without invalidating transform modules. */
  refreshHooksPolicy?: boolean;
  restartGmailWatcher: boolean;
  restartCron: boolean;
  reloadPlugins: boolean;
  /** Canonical config/install deltas that require a plugin replacement. */
  reloadPluginPaths?: string[];
  /** Plugin owners whose undeclared channel settings require fresh registration. */
  reloadPluginIds?: Set<string>;
  pluginLifecycle?: {
    pluginIds: readonly string[];
    reason: PluginLifecycleReason;
    operationId: string;
    waitForDrain?: boolean;
    drainSignal?: AbortSignal;
    expectedSourceDigests?: Readonly<Record<string, string>>;
  };
  restartChannels: Set<ChannelKind>;
  restartServices?: Set<string>;
  disposeMcpRuntimes: boolean;
  /** Account targets; absent means no targeted restarts for hand-built plans. */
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
  /** Candidate config used to reject removed, unknown, or unresolvable account targets. */
  candidateConfig?: OpenClawConfig;
  previousConfig?: OpenClawConfig;
  /** Authored comparison snapshots retain intent that runtime overlays may hide. */
  previousCompareConfig?: OpenClawConfig;
  candidateCompareConfig?: OpenClawConfig;
};

const PLUGIN_INSTALL_TIMESTAMP_KEYS = ["installedAt", "resolvedAt"] as const;
const PLUGIN_CAPABILITY_APPROVAL_KEYS = [
  "acceptedSurface",
  "acceptedSurfaceHash",
  "acceptedSurfaceIntegrity",
] as const;
const AUTH_CREDENTIAL_PATHS = ["gateway.auth.token", "gateway.auth.password"];
const RESTART_REQUIRED_CONFIG_ENV_KEYS: ReadonlySet<string> = new Set(
  GATEWAY_CONFIG_SELECTION_ENV_KEYS,
);
const RESTART_REQUIRED_CONFIG_ENV_PREFIXES = [
  "OPENCLAW_",
  // Voice-call and OTel plugins capture these credentials/flags during registration.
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
  // A long record key must not outrank a deeper wildcard policy boundary.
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
  // Ordinary config env vars publish atomically during hot reload; startup-only
  // and process-selector keys are still routed to restart in matchRule.
  { prefixes: ["env", "env.vars.*"], kind: "hot" },
  // Gateway tools capture this deployment policy when they are assembled.
  { prefixes: ["tools.gatewayPolicy"], kind: "restart" },
  {
    // These policies use the published snapshot or an existing committed owner;
    // listener and service replacement requires an explicit action below.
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
      "gateway.controlUi.allowedOrigins",
      "gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback",
      "gateway.nodes.browser",
      "gateway.nodes.pairing",
      "gateway.nodes.commands",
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
      "mcp.apps.sandboxOrigin",
      "agents.defaults",
      "models",
      "desktop.host",
      "gateway.openclawId",
      "cloudWorkers",
    ],
    kind: "hot",
  },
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
  // Capability ownership changes replace the plugin generation that owns its routes.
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
    // Prospective operation policy; retained turns and resources keep their own
    // lifetime. Narrow plugin declarations may override these defaults.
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
  // Only process-root registry publication changes plugin/channel policy.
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
    // Shared policy belongs to every loaded channel. One owner's opt-out must
    // not suppress sibling refreshes; undeclared owners remain restart-bound.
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
    // Narrow service declarations retain existing owner actions, including
    // channel account targeting, while supplying their own hot classification.
    ...servicePolicies.flatMap(({ prefixes }) =>
      prefixes.map((prefix): ReloadRule => ({
        ...ownedRules.find((owner) => matchesReloadPrefix(prefix, owner.prefix)),
        kind: "hot",
        prefix,
      })),
    ),
  ];
  // Narrow config contracts must override broad owner fallbacks. Sort once per
  // registry snapshot so the hot path can retain first-match semantics.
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
          // Newly adding or editing an env credential for an unloaded channel still requires a restart.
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
  // Legacy compatibility only: new plugin install metadata lives in the
  // managed plugin index, but old config writes may still touch this path.
  return /^plugins\.installs\..+\.(installedAt|resolvedAt|acceptedSurfaceAt)$/.test(path);
}

function areJsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => areJsonValuesEqual(item, right[index]))
    );
  }
  if (!isPlainObject(left) || !isPlainObject(right)) {
    return false;
  }
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => rightKeys.includes(key) && areJsonValuesEqual(left[key], right[key]))
  );
}

function hasSameCapabilityApproval(
  prevRecord: Record<string, unknown>,
  nextRecord: Record<string, unknown>,
): boolean {
  return PLUGIN_CAPABILITY_APPROVAL_KEYS.every((key) =>
    areJsonValuesEqual(prevRecord[key], nextRecord[key]),
  );
}

function getPluginInstallRecords(config: unknown): Record<string, unknown> {
  if (!isPlainObject(config)) {
    return {};
  }
  const plugins = config.plugins;
  if (!isPlainObject(plugins)) {
    return {};
  }
  // Keep legacy config install records out of gateway restart decisions while
  // migration/doctor moves them into the managed plugin index install records.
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
      // A dotted install id can collide with a timestamp path; whole records must still reload.
      forceChangedPaths.push(`plugins.installs.${id}`);
      continue;
    }
    for (const key of PLUGIN_INSTALL_TIMESTAMP_KEYS) {
      if (prevRecord[key] !== nextRecord[key]) {
        noopPaths.push(`plugins.installs.${id}.${key}`);
      }
    }
    if (prevRecord.acceptedSurfaceAt !== nextRecord.acceptedSurfaceAt) {
      const surfaceAtPath = `plugins.installs.${id}.acceptedSurfaceAt`;
      if (hasSameCapabilityApproval(prevRecord, nextRecord)) {
        noopPaths.push(surfaceAtPath);
      } else {
        forceChangedPaths.push(surfaceAtPath);
      }
    }
  }

  return { noopPaths, forceChangedPaths };
}

function extractAccountIdFromPath(channel: ChannelId, path: string): string | null {
  const prefix = `channels.${channel}.accounts.`;
  const id = path.startsWith(prefix) ? path.slice(prefix.length).split(".", 1)[0] : undefined;
  // Default config is the inheritance base, so it can change every account.
  return id && id !== DEFAULT_ACCOUNT_ID ? id : null;
}

function isInspectableChannelAccount(params: {
  plugin: ChannelPlugin;
  accountId: string;
  config: OpenClawConfig;
}): boolean {
  try {
    if (!params.plugin.config.listAccountIds(params.config).includes(params.accountId)) {
      return false;
    }
    if (!params.plugin.config.inspectAccount && params.plugin.config.resolveAccountAsync) {
      return false;
    }
    const inspectAccount =
      params.plugin.config.inspectAccount ?? params.plugin.config.resolveAccount;
    inspectAccount(params.config, params.accountId);
    return true;
  } catch {
    return false;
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
    restartChannelAccounts,
    noopPaths: [],
  };

  for (const path of changedPaths) {
    if (
      roleLivePolicyOnly &&
      matchesReloadPrefix(path, "gateway.roles") &&
      !forceChangedPaths.has(path)
    ) {
      // The committed snapshot notifies model bindings without replacing permitted runtimes;
      // project grants are read live from it.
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
    const kind = rule?.kind ?? "restart";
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
      // Manifest channel IDs survive even when registration has no active channel.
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
      // Match the actual change, including a removed parent of an owned field.
      if (service.prefixes.some((prefix) => matchesReloadPrefix(path, prefix, true))) {
        plan.restartServices?.add(service.id);
      }
    }
    for (const plugin of rule?.channels ?? []) {
      const accountId = rule?.accountScoped ? extractAccountIdFromPath(plugin.id, path) : null;
      if (
        accountId === null ||
        (options.candidateConfig &&
          !isInspectableChannelAccount({ plugin, accountId, config: options.candidateConfig }))
      ) {
        plan.restartChannels.add(plugin.id);
        continue;
      }
      const accounts = restartChannelAccounts.get(plugin.id) ?? new Set<string>();
      accounts.add(accountId);
      restartChannelAccounts.set(plugin.id, accounts);
    }
  }

  // A wholesale restart covers its account targets and must run only once.
  for (const channel of plan.restartChannels) {
    restartChannelAccounts.delete(channel);
  }

  const { pluginLifecycle } = options;
  if (pluginLifecycle) {
    plan.pluginLifecycle = pluginLifecycle;
    plan.reloadPlugins = true;
    plan.reloadPluginPaths ??= [];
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
