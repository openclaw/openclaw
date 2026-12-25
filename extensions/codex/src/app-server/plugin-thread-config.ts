import { codexAppIdentityKey } from "./app-identity.js";
import {
  defaultCodexAppInventoryCache,
  CodexAppInventoryCache,
  resolveCodexPluginThreadAppCacheKey,
} from "./app-inventory-cache.js";
import { readCodexAppRuntimeTools } from "./app-runtime-tools.js";
import { fingerprintCodexPolicy } from "./config-policy-json.js";
import {
  readCodexPluginConfig,
  resolveCodexPluginsPolicy,
  type CodexPluginDestructiveApprovalMode,
  type ResolvedCodexPluginPolicy,
  type ResolvedCodexPluginsPolicy,
} from "./config.js";
import {
  ensureCodexPluginActivation,
  type CodexPluginActivationResult,
} from "./plugin-activation.js";
import { buildCodexAppApprovalOverrides } from "./plugin-app-approval-overrides.js";
import { buildCodexAppReadOnlyTools, type CodexAppReadOnlyTools } from "./plugin-app-read-only.js";
import {
  findCodexMarketplacePluginSummary,
  readCodexPluginInventory,
  requestInstalledCodexPlugins,
  toCodexPluginOwnedAccountApp,
  type CodexPluginInventory,
  type CodexPluginInventoryDiagnostic,
  type CodexPluginOwnedApp,
  type CodexPluginRuntimeRequest,
} from "./plugin-inventory.js";
import type {
  CodexPluginMetadataCache,
  CodexPluginSearchSnapshot,
} from "./plugin-metadata-cache.js";
import {
  collectCodexPluginOwnedAppIds,
  collectCodexReservedPluginAppIds,
  readCodexConfigForAppAdmission,
  readCodexThreadAdmissibleAccountApps,
  refreshCodexPluginAppInventory,
  resolveCodexExplicitAppEnablement,
  isCodexPluginAppThreadAdmissible,
  shouldForceRefreshCodexNotReadyPluginApps,
  type CodexPluginThreadAppAdmissionConfig,
  type CodexPluginThreadAppAdmissionDiagnostic,
} from "./plugin-thread-app-admission.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import type {
  CodexAppPolicyContextEntry,
  PluginAppPolicyContext,
} from "./session-binding-record-codec.js";

type CodexPluginThreadConfigDiagnostic =
  | CodexPluginInventoryDiagnostic
  | CodexPluginThreadAppAdmissionDiagnostic
  | {
      code:
        | "account_app_ownership_unavailable"
        | "plugin_activation_failed"
        | "plugin_config_timeout"
        | "app_not_ready";
      plugin?: ResolvedCodexPluginPolicy;
      message: string;
    };

export type CodexPluginThreadConfig = {
  enabled: boolean;
  configPatch?: JsonObject;
  provisionalAppIds?: readonly string[];
  fingerprint: string;
  inputFingerprint: string;
  policyContext: PluginAppPolicyContext;
  diagnostics: CodexPluginThreadConfigDiagnostic[];
};

type BuildCodexPluginThreadConfigParams = {
  pluginConfig?: unknown;
  policy?: ResolvedCodexPluginsPolicy;
  hostedAppsEnabled?: boolean;
  parentPolicyContext?: PluginAppPolicyContext;
  request: CodexPluginRuntimeRequest;
  configCwd?: string;
  threadId?: string;
  appCache?: CodexAppInventoryCache;
  appCacheKey: string;
  metadataCache?: CodexPluginMetadataCache;
  searchDeadlineMs?: number;
  nowMs?: number;
};

const CODEX_PLUGIN_THREAD_CONFIG_INPUT_FINGERPRINT_VERSION = 17;
const CODEX_PLUGIN_THREAD_CONFIG_FINGERPRINT_VERSION = 2;

export function shouldBuildCodexPluginThreadConfig(pluginConfig?: unknown): boolean {
  return resolveCodexPluginsPolicy(readCodexPluginConfig(pluginConfig)).configured;
}

export function buildCodexPluginThreadConfigInputFingerprint(params: {
  policy: ResolvedCodexPluginsPolicy;
  appCacheKey?: string;
  hostedAppsEnabled?: boolean;
}): string {
  const { policy } = params;
  return fingerprintCodexPolicy({
    version: CODEX_PLUGIN_THREAD_CONFIG_INPUT_FINGERPRINT_VERSION,
    ...(params.hostedAppsEnabled === false ? { hostedAppsEnabled: false } : {}),
    ...(policy.enabled && policy.pluginPolicies.some((plugin) => plugin.enabled && plugin.readOnly)
      ? { readOnlyToolIdentity: "mcp-resource" }
      : {}),
    policy: {
      enabled: policy.enabled,
      ...(policy.configured && !policy.enabled ? { configured: true } : {}),
      allowAllPlugins: policy.allowAllPlugins,
      allowDestructiveActions: policy.allowDestructiveActions,
      destructiveApprovalMode: policy.destructiveApprovalMode,
      plugins: policy.pluginPolicies,
    },
    appCacheKey: params.appCacheKey ?? null,
  });
}

export function buildCodexPluginThreadConfigTimeoutFallback(params: {
  policy: ResolvedCodexPluginsPolicy;
  appCacheKey: string;
  hostedAppsEnabled?: boolean;
  message: string;
}): CodexPluginThreadConfig {
  const inputFingerprint = buildCodexPluginThreadConfigInputFingerprint(params);
  return finishPluginThreadConfig({
    enabled: true,
    inputFingerprint,
    configPatch: buildDisabledAppsConfigPatch(),
    policyContext: buildPluginAppPolicyContext({}, {}, { plugins: [] }),
    diagnostics: [{ code: "plugin_config_timeout", message: params.message }],
  });
}

export async function buildCodexPluginThreadConfig(
  params: BuildCodexPluginThreadConfigParams,
): Promise<CodexPluginThreadConfig> {
  const appCache = params.appCache ?? defaultCodexAppInventoryCache;
  const threadAppCacheKey = resolveCodexPluginThreadAppCacheKey(params);
  const policy =
    params.policy ?? resolveCodexPluginsPolicy(readCodexPluginConfig(params.pluginConfig));
  const inputFingerprint = buildCodexPluginThreadConfigInputFingerprint({
    policy,
    appCacheKey: params.appCacheKey,
    hostedAppsEnabled: params.hostedAppsEnabled,
  });
  if (!policy.enabled) {
    const configPatch = buildDisabledAppsConfigPatch(
      Object.keys(params.parentPolicyContext?.apps ?? {}),
    );
    return finishPluginThreadConfig({
      enabled: false,
      inputFingerprint,
      configPatch,
      policyContext: buildPluginAppPolicyContext(
        {},
        {},
        policy.configured ? { plugins: [] } : params.parentPolicyContext?.nativeMcp,
      ),
    });
  }

  const inventoryParams = {
    request: params.request,
    threadId: params.threadId,
    appCache,
    appCacheKey: params.appCacheKey,
    appInventoryCacheKey: threadAppCacheKey,
    configCwd: params.configCwd,
    metadataCache: params.metadataCache,
  };
  const startupSearches = new Map<ResolvedCodexPluginPolicy, CodexPluginSearchSnapshot>();
  const readInventory = (suppressAppInventoryRefresh?: true) =>
    readCodexPluginInventory({
      ...inventoryParams,
      startupSearches,
      searchDeadlineMs: params.searchDeadlineMs,
      policy,
      nowMs: params.nowMs,
      suppressAppInventoryRefresh,
    });
  let inventory: CodexPluginInventory =
    policy.pluginPolicies.length > 0
      ? await readInventory(true)
      : { policy, records: [], diagnostics: [] };
  const refreshInventory = async (options: {
    forceRefetch: boolean;
    reason: string;
    reuseRecentForcedRefresh?: boolean;
  }) => {
    await refreshCodexPluginAppInventory(params, appCache, {
      ...options,
      targetAppIds: collectCodexPluginOwnedAppIds(inventory),
    });
    inventory = await readInventory();
  };
  const activationRequired =
    !params.parentPolicyContext && inventory.records.some((record) => record.activationRequired);
  const appInventoryMissing =
    params.hostedAppsEnabled !== false &&
    shouldRefreshMissingAppInventory(params, policy, inventory);
  const appInventoryRefreshDeferredForActivation = activationRequired && appInventoryMissing;
  if (!activationRequired && appInventoryMissing) {
    await refreshInventory({
      forceRefetch: false,
      reason: "initial_missing",
    });
  }
  const activationDiagnostics: CodexPluginThreadConfigDiagnostic[] = [];
  const activationResults = new Map<string, CodexPluginActivationResult>();
  let postInstallRefreshRequired = false;
  for (const record of inventory.records) {
    if (params.parentPolicyContext || !record.activationRequired) {
      continue;
    }
    const activation = await ensureCodexPluginActivation({
      ...inventoryParams,
      identity: record.policy,
      inventoryPlugin: record,
      deferAppInventoryRefresh: true,
      targetAppIds: record.ownedAppIds,
    });
    activationResults.set(record.policy.configKey, activation);
    postInstallRefreshRequired ||= activation.ok && activation.installAttempted;
    if (!activation.ok) {
      activationDiagnostics.push({
        code: "plugin_activation_failed",
        plugin: record.policy,
        message: activation.diagnostics.map((item) => item.message).join(" ") || activation.reason,
      });
    }
  }
  const deferredMissingRefreshRequired =
    appInventoryRefreshDeferredForActivation &&
    !postInstallRefreshRequired &&
    shouldRefreshMissingAppInventory(params, policy, inventory);
  if (postInstallRefreshRequired && params.hostedAppsEnabled === false) {
    inventory = await readInventory(true);
  } else if (postInstallRefreshRequired || deferredMissingRefreshRequired) {
    await refreshInventory({
      forceRefetch: true,
      reason: postInstallRefreshRequired ? "post_install" : "deferred_missing",
    });
  }
  if (
    params.hostedAppsEnabled !== false &&
    shouldForceRefreshCodexNotReadyPluginApps(params, policy, inventory)
  ) {
    await refreshInventory({
      forceRefetch: true,
      reuseRecentForcedRefresh: true,
      reason: "not_ready_plugin_apps",
    });
  }

  const accountAppsResult: Awaited<ReturnType<typeof readCodexThreadAdmissibleAccountApps>> =
    policy.allowAllPlugins && params.hostedAppsEnabled !== false
      ? await readCodexThreadAdmissibleAccountApps(params, appCache)
      : { apps: [] };
  let appAdmissionConfig: Promise<CodexPluginThreadAppAdmissionConfig> | undefined;
  const getAdmissionConfig = () => (appAdmissionConfig ??= readCodexConfigForAppAdmission(params));

  const diagnostics: CodexPluginThreadConfigDiagnostic[] = [
    ...inventory.diagnostics,
    ...activationDiagnostics,
    ...(accountAppsResult.diagnostic ? [accountAppsResult.diagnostic] : []),
  ];
  let runtimeTools: ReturnType<typeof readCodexAppRuntimeTools> | undefined;
  const getRuntimeTools = () => (runtimeTools ??= readReadOnlyRuntimeTools(params, diagnostics));
  const provisionalApps = new Map<string, CodexPluginOwnedApp>();
  const { apps } = buildDisabledAppsConfigPatch();
  const policyApps: Record<string, CodexAppPolicyContextEntry> = {};
  const pluginAppIds: Record<string, string[]> = {};
  const nativeMcpPlugins: NonNullable<PluginAppPolicyContext["nativeMcp"]>["plugins"] = [];
  const pluginOwnedAppIds = collectCodexReservedPluginAppIds({
    policy: inventory.policy,
    inventory,
    accountApps: accountAppsResult.apps,
  });
  const unresolvedDisabledPluginOwnership = policy.allowAllPlugins
    ? inventory.policy.pluginPolicies.find((pluginPolicy) => {
        const record = inventory.records.find(
          (candidate) => candidate.policy.configKey === pluginPolicy.configKey,
        );
        const disabledByMarketplacePolicy =
          record?.summary.availability === "DISABLED_BY_ADMIN" ||
          record?.summary.installPolicy === "NOT_AVAILABLE";
        const unresolvedPluginIdentity =
          !record &&
          inventory.diagnostics.some(
            (diagnostic) =>
              diagnostic.plugin?.configKey === pluginPolicy.configKey &&
              (diagnostic.code === "plugin_disabled" ||
                diagnostic.code === "plugin_search_failed" ||
                diagnostic.code === "plugin_missing" ||
                diagnostic.code === "marketplace_missing"),
          );
        return (
          (!pluginPolicy.enabled || disabledByMarketplacePolicy || unresolvedPluginIdentity) &&
          !record?.detail
        );
      })
    : undefined;
  if (unresolvedDisabledPluginOwnership) {
    diagnostics.push({
      code: "account_app_ownership_unavailable",
      plugin: unresolvedDisabledPluginOwnership,
      message: `Could not verify disabled Codex plugin app ownership for ${unresolvedDisabledPluginOwnership.pluginName}; account apps were not exposed.`,
    });
  }
  for (const record of inventory.records) {
    if (!record.policy.enabled) {
      continue;
    }
    const activation = activationResults.get(record.policy.configKey);
    const active =
      activation?.ok !== false &&
      (!record.activationRequired || (activation !== undefined && !activation.installAttempted));
    if (!active && activation?.ok && activation.installAttempted) {
      diagnostics.push({
        code: "plugin_activation_failed",
        plugin: record.policy,
        message: `Codex did not confirm activation of ${record.policy.pluginName} in ${record.policy.marketplaceName}.`,
      });
    }
    if (active || (record.summary.installed && !record.searchMarketplace)) {
      nativeMcpPlugins.push({
        pluginId: record.summary.id,
        configKey: record.policy.configKey,
        marketplaceName: record.policy.marketplaceName,
        pluginName: record.policy.pluginName,
        allowDestructiveActions: active && record.policy.allowDestructiveActions,
        allowOpenWorld: true,
        destructiveApprovalMode: active ? record.policy.destructiveApprovalMode : "deny",
        mcpServerNames: Array.isArray(record.detail?.mcpServers)
          ? [...record.detail.mcpServers].toSorted()
          : [],
      });
    }
    if (!active || params.hostedAppsEnabled === false || record.appOwnership !== "proven") {
      continue;
    }
    pluginAppIds[record.policy.configKey] = [...record.ownedAppIds].toSorted();
    for (const app of inventory.appInventory?.state === "missing" ? [] : record.apps) {
      const admissionConfig = isCodexPluginAppThreadAdmissible(app, inventory)
        ? await getAdmissionConfig()
        : undefined;
      if (
        !admissionConfig ||
        resolveCodexExplicitAppEnablement(admissionConfig.layers, app.id) === false
      ) {
        diagnostics.push({
          code: "app_not_ready",
          plugin: record.policy,
          message: `${app.id} is not accessible for ${record.policy.pluginName}.`,
        });
        continue;
      }
      provisionalApps.set(app.id, app);
      const readOnlyPolicy =
        record.policy.readOnly || policyApps[app.id]?.readOnlyTools !== undefined
          ? {
              readOnlyTools: buildCodexAppReadOnlyTools(
                admissionConfig.config,
                app,
                (await getRuntimeTools()).get(app.id),
              ),
            }
          : {};
      apps[app.id] = buildEnabledAppConfig(
        { ...record.policy, ...readOnlyPolicy },
        record.policy.destructiveApprovalMode === "ask"
          ? buildCodexAppApprovalOverrides(admissionConfig.config, app)
          : undefined,
      );
      policyApps[app.id] = {
        ...readOnlyPolicy,
        configKey: record.policy.configKey,
        marketplaceName: record.policy.marketplaceName,
        pluginName: record.policy.pluginName,
        allowDestructiveActions: record.policy.allowDestructiveActions,
        allowOpenWorld: true,
        destructiveApprovalMode: record.policy.destructiveApprovalMode,
        mcpServerNames: [...(record.detail?.mcpServers ?? [])].toSorted(),
      };
    }
  }

  for (const app of unresolvedDisabledPluginOwnership ? [] : accountAppsResult.apps) {
    if (pluginOwnedAppIds.has(codexAppIdentityKey(app.id))) {
      continue;
    }
    const admissionConfig = await getAdmissionConfig();
    if (resolveCodexExplicitAppEnablement(admissionConfig.layers, app.id) === false) {
      continue;
    }
    const accountApp = toCodexPluginOwnedAccountApp(app);
    provisionalApps.set(app.id, accountApp);
    apps[app.id] = buildEnabledAppConfig(
      policy,
      policy.destructiveApprovalMode === "ask"
        ? buildCodexAppApprovalOverrides(admissionConfig.config, accountApp)
        : undefined,
    );
    policyApps[app.id] = {
      source: "account",
      appName: app.name,
      allowDestructiveActions: policy.allowDestructiveActions,
      allowOpenWorld: true,
      destructiveApprovalMode: policy.destructiveApprovalMode,
      mcpServerNames: [],
    };
  }

  const parent = params.parentPolicyContext;
  const nativeMcp = parent ? parent.nativeMcp : { plugins: nativeMcpPlugins };
  if (parent) {
    for (const [id, current] of Object.entries(policyApps)) {
      const bound = parent.apps[id];
      const app = provisionalApps.get(id);
      if (
        !bound ||
        !app ||
        (current.source === "account"
          ? bound.source !== "account"
          : bound.source === "account" ||
            bound.configKey !== current.configKey ||
            bound.marketplaceName !== current.marketplaceName ||
            bound.pluginName !== current.pluginName)
      ) {
        delete policyApps[id];
        provisionalApps.delete(id);
        apps[id] = { enabled: false };
        continue;
      }
      const admissionConfig = await getAdmissionConfig();
      const mode = stricterApprovalMode(
        bound.destructiveApprovalMode ?? (bound.allowDestructiveActions ? "allow" : "deny"),
        current.destructiveApprovalMode ?? (current.allowDestructiveActions ? "allow" : "deny"),
      );
      const effective = {
        ...current,
        allowDestructiveActions: current.allowDestructiveActions && bound.allowDestructiveActions,
        allowOpenWorld: current.allowOpenWorld !== false && bound.allowOpenWorld !== false,
        destructiveApprovalMode: mode,
        ...(current.readOnlyTools !== undefined || bound.readOnlyTools !== undefined
          ? {
              readOnlyTools: buildCodexAppReadOnlyTools(
                admissionConfig.config,
                app,
                (await getRuntimeTools()).get(id),
                bound.readOnlyTools,
              ),
            }
          : {}),
      };
      policyApps[id] = effective;
      apps[id] = buildEnabledAppConfig(
        effective,
        mode === "ask" ? buildCodexAppApprovalOverrides(admissionConfig.config, app) : undefined,
      );
    }
    for (const id of Object.keys(parent.apps)) {
      if (!Object.hasOwn(policyApps, id)) {
        apps[id] = { enabled: false };
      }
    }
    for (const [key, ids] of Object.entries(pluginAppIds)) {
      pluginAppIds[key] = ids.filter(
        (id) => parent.pluginAppIds[key]?.includes(id) && Object.hasOwn(policyApps, id),
      );
    }
  }
  if (params.hostedAppsEnabled === false) {
    return finishPluginThreadConfig({
      enabled: true,
      inputFingerprint,
      configPatch: buildDisabledAppsConfigPatch(),
      policyContext: buildPluginAppPolicyContext({}, {}, nativeMcp),
      diagnostics,
    });
  }
  const configPatch =
    Object.keys(policyApps).length === 0
      ? { ...buildDisabledAppsConfigPatch(), apps }
      : disableUnlistedCodexApps({ apps }, (await getAdmissionConfig()).config);
  const policyContext = buildPluginAppPolicyContext(policyApps, pluginAppIds, nativeMcp);
  return finishPluginThreadConfig({
    enabled: true,
    configPatch,
    ...(provisionalApps.size > 0
      ? { provisionalAppIds: Array.from(provisionalApps.keys()).toSorted() }
      : {}),
    inputFingerprint,
    policyContext,
    diagnostics,
  });
}

export function mergeCodexThreadConfigs(
  ...configs: Array<JsonObject | undefined>
): JsonObject | undefined {
  let merged: JsonObject | undefined;
  for (const config of configs) {
    if (!config) {
      continue;
    }
    merged = mergeJsonObjects(merged ?? {}, normalizeShellEnvironmentOverrides(config));
  }
  return merged && Object.keys(merged).length > 0 ? merged : undefined;
}

export function isCodexPluginThreadBindingStale(params: {
  codexPluginsEnabled: boolean;
  bindingFingerprint?: string;
  bindingInputFingerprint?: string;
  currentInputFingerprint?: string;
  hasBindingPolicyContext?: boolean;
}): boolean {
  if (!params.codexPluginsEnabled) {
    return Boolean(
      params.bindingFingerprint || params.bindingInputFingerprint || params.hasBindingPolicyContext,
    );
  }
  if (
    !params.bindingFingerprint ||
    !params.bindingInputFingerprint ||
    !params.hasBindingPolicyContext
  ) {
    return true;
  }
  return params.bindingInputFingerprint !== params.currentInputFingerprint;
}

function finishPluginThreadConfig(
  config: Omit<CodexPluginThreadConfig, "fingerprint" | "policyContext" | "diagnostics"> &
    Partial<Pick<CodexPluginThreadConfig, "policyContext" | "diagnostics">>,
): CodexPluginThreadConfig {
  const policyContext = config.policyContext ?? buildPluginAppPolicyContext({}, {});
  return {
    ...config,
    policyContext,
    diagnostics: config.diagnostics ?? [],
    fingerprint: fingerprintCodexPolicy({
      version: CODEX_PLUGIN_THREAD_CONFIG_FINGERPRINT_VERSION,
      inputFingerprint: config.inputFingerprint,
      configPatch: config.configPatch ?? null,
      policyContext,
    }),
  };
}

export function buildDisabledAppsConfigPatch(
  appIds: readonly string[] = [],
): JsonObject & { apps: JsonObject } {
  return {
    "features.apps": false,
    apps: {
      _default: {
        enabled: false,
        destructive_enabled: false,
        open_world_enabled: false,
      },
      ...Object.fromEntries(appIds.map((id) => [id, { enabled: false }])),
    },
  };
}

export function disableUnlistedCodexApps(
  configPatch: { apps: JsonObject },
  nativeConfig: Record<string, unknown>,
): JsonObject & { apps: JsonObject } {
  const apps = { ...configPatch.apps };
  for (const id of Object.keys(isJsonObject(nativeConfig.apps) ? nativeConfig.apps : {})) {
    if (id !== "_default" && !Object.hasOwn(apps, id)) {
      apps[id] = { enabled: false };
    }
  }
  return { ...configPatch, apps };
}

function buildEnabledAppConfig(
  policy: {
    allowDestructiveActions: boolean;
    allowOpenWorld?: boolean;
    readOnlyTools?: CodexAppReadOnlyTools;
    destructiveApprovalMode?: CodexPluginDestructiveApprovalMode;
  },
  approvalOverrides: JsonObject = {},
): JsonObject {
  return {
    ...approvalOverrides,
    enabled: true,
    destructive_enabled: policy.allowDestructiveActions,
    open_world_enabled: policy.allowOpenWorld !== false,
    ...(policy.readOnlyTools !== undefined
      ? {
          default_tools_enabled: false,
          tools: mergeCodexThreadConfigs(
            isJsonObject(approvalOverrides.tools) ? approvalOverrides.tools : {},
            policy.readOnlyTools,
          ),
        }
      : {}),
    ...(policy.destructiveApprovalMode === "ask"
      ? { default_tools_approval_mode: "auto", approvals_reviewer: "user" }
      : {}),
  };
}

export function buildCodexPluginAppsConfigPatchFromPolicyContext(
  policyContext: PluginAppPolicyContext,
): JsonObject & { apps: JsonObject } {
  const disabledConfigPatch = buildDisabledAppsConfigPatch();
  const { apps } = disabledConfigPatch;
  for (const [appId, policy] of Object.entries(policyContext.apps).toSorted(([left], [right]) =>
    left.localeCompare(right),
  )) {
    apps[appId] = buildEnabledAppConfig(policy);
  }
  return Object.keys(policyContext.apps).length > 0 ? { apps } : disabledConfigPatch;
}

async function readReadOnlyRuntimeTools(
  params: Parameters<typeof readCodexAppRuntimeTools>[0],
  diagnostics: CodexPluginThreadConfigDiagnostic[],
): ReturnType<typeof readCodexAppRuntimeTools> {
  try {
    return await readCodexAppRuntimeTools(params);
  } catch {
    diagnostics.push({
      code: "app_not_ready",
      message: "Could not verify hosted tool identities. Read-only apps have no enabled tools.",
    });
    return new Map();
  }
}

export async function refreshCodexPluginAppApprovalPolicy(params: {
  policyContext: PluginAppPolicyContext;
  policy: ResolvedCodexPluginsPolicy;
  request: CodexPluginRuntimeRequest;
  configCwd?: string;
}): Promise<
  Pick<CodexPluginThreadConfig, "policyContext" | "diagnostics"> & { configPatch: JsonObject }
> {
  if (Object.keys(params.policyContext.apps).length === 0) {
    return {
      policyContext: params.policyContext,
      configPatch: buildDisabledAppsConfigPatch(),
      diagnostics: [],
    };
  }
  try {
    const current = await buildCodexPluginThreadConfig({
      parentPolicyContext: params.policyContext,
      policy: params.policy,
      request: params.request,
      configCwd: params.configCwd,
      appCache: new CodexAppInventoryCache(),
      appCacheKey: "side-question",
    });
    return {
      policyContext: current.policyContext,
      configPatch: current.configPatch ?? buildDisabledAppsConfigPatch(),
      diagnostics: current.diagnostics,
    };
  } catch {
    return {
      policyContext: buildPluginAppPolicyContext({}, {}, params.policyContext.nativeMcp),
      configPatch: buildDisabledAppsConfigPatch(Object.keys(params.policyContext.apps)),
      diagnostics: [
        {
          code: "app_not_ready",
          message:
            "Could not verify current Codex app policy. Hosted apps were disabled for this side question.",
        },
      ],
    };
  }
}

const APPROVAL_RANK: Record<CodexPluginDestructiveApprovalMode, number> = {
  deny: 0,
  ask: 1,
  auto: 2,
  allow: 3,
};

export function stricterApprovalMode(
  left: CodexPluginDestructiveApprovalMode,
  right: CodexPluginDestructiveApprovalMode,
): CodexPluginDestructiveApprovalMode {
  return APPROVAL_RANK[left] <= APPROVAL_RANK[right] ? left : right;
}

export async function refreshCodexNativeMcpPolicyContext(params: {
  context?: PluginAppPolicyContext;
  policy: ResolvedCodexPluginsPolicy;
  request: CodexPluginRuntimeRequest;
  configCwd: string;
}): Promise<PluginAppPolicyContext | undefined> {
  const { context, policy } = params;
  const bound = context?.nativeMcp;
  if (!bound && !policy.configured && !Object.keys(context?.apps ?? {}).length) {
    return context;
  }
  const enabledPlugins = policy.enabled
    ? policy.pluginPolicies.filter((plugin) => plugin.enabled)
    : [];
  const boundPlugins =
    bound?.plugins ?? (await recoverLegacyNativeMcpGrants(params, enabledPlugins));
  const plugins = boundPlugins.flatMap((entry) => {
    const current = enabledPlugins.find(
      (plugin) =>
        plugin.configKey === entry.configKey &&
        plugin.pluginName === entry.pluginName &&
        plugin.marketplaceName === entry.marketplaceName,
    );
    return current
      ? [
          {
            ...entry,
            allowDestructiveActions:
              entry.allowDestructiveActions && current.allowDestructiveActions,
            destructiveApprovalMode: stricterApprovalMode(
              entry.destructiveApprovalMode ?? (entry.allowDestructiveActions ? "allow" : "deny"),
              current.destructiveApprovalMode,
            ),
          },
        ]
      : [];
  });
  return buildPluginAppPolicyContext(context?.apps ?? {}, context?.pluginAppIds ?? {}, { plugins });
}

async function recoverLegacyNativeMcpGrants(
  params: {
    context?: PluginAppPolicyContext;
    request: CodexPluginRuntimeRequest;
    configCwd: string;
  },
  enabledPlugins: ResolvedCodexPluginPolicy[],
): Promise<NonNullable<PluginAppPolicyContext["nativeMcp"]>["plugins"]> {
  const apps = Object.values(params.context?.apps ?? {});
  if (
    !enabledPlugins.length ||
    !apps.some((entry) => entry.source !== "account" && entry.mcpServerNames.length)
  ) {
    return [];
  }
  const installed = await requestInstalledCodexPlugins(params.request, {
    cwds: [params.configCwd],
  }).catch(() => undefined);
  if (!installed) {
    return [];
  }
  return enabledPlugins.flatMap((plugin) => {
    const summary = findCodexMarketplacePluginSummary(
      installed,
      plugin.marketplaceName,
      plugin.pluginName,
    )?.summary;
    if (!summary?.installed) {
      return [];
    }
    const saved = apps.filter(
      (entry) =>
        entry.source !== "account" &&
        entry.configKey === plugin.configKey &&
        entry.pluginName === plugin.pluginName &&
        entry.marketplaceName === plugin.marketplaceName,
    );
    const active =
      summary.enabled &&
      summary.availability !== "DISABLED_BY_ADMIN" &&
      summary.installPolicy !== "NOT_AVAILABLE";
    const mcpServerNames = active
      ? saved.flatMap((entry) =>
          entry.mcpServerNames.filter(
            (name) =>
              apps.filter((candidate) => candidate.mcpServerNames.includes(name)).length === 1,
          ),
        )
      : [];
    return [
      {
        pluginId: summary.id,
        configKey: plugin.configKey,
        marketplaceName: plugin.marketplaceName,
        pluginName: plugin.pluginName,
        allowDestructiveActions:
          saved.length > 0 && saved.every((entry) => entry.allowDestructiveActions),
        destructiveApprovalMode: saved.reduce<CodexPluginDestructiveApprovalMode>(
          (mode, entry) =>
            stricterApprovalMode(
              mode,
              entry.destructiveApprovalMode ?? (entry.allowDestructiveActions ? "allow" : "deny"),
            ),
          saved.length ? "allow" : "deny",
        ),
        mcpServerNames,
      },
    ];
  });
}

export function buildPluginAppPolicyContext(
  apps: Record<string, CodexAppPolicyContextEntry>,
  pluginAppIds: Record<string, string[]>,
  nativeMcp?: PluginAppPolicyContext["nativeMcp"],
): PluginAppPolicyContext {
  return {
    fingerprint: fingerprintCodexPolicy({ version: 2, apps, pluginAppIds, nativeMcp }),
    apps,
    pluginAppIds,
    ...(nativeMcp ? { nativeMcp } : {}),
  };
}

function shouldRefreshMissingAppInventory(
  params: BuildCodexPluginThreadConfigParams,
  policy: ResolvedCodexPluginsPolicy,
  inventory: CodexPluginInventory,
): boolean {
  return Boolean(
    params.appCacheKey &&
    policy.pluginPolicies.some((plugin) => plugin.enabled) &&
    inventory.appInventory?.state === "missing",
  );
}

function normalizeShellEnvironmentOverrides(config: JsonObject): JsonObject {
  let normalized = { ...config };
  for (const [key, value] of Object.entries(config)) {
    if (!key.startsWith("shell_environment_policy.")) {
      continue;
    }
    delete normalized[key];
    let patch: JsonValue = value;
    for (const segment of key.split(".").toReversed()) {
      patch = { [segment]: patch };
    }
    // SAFETY: the nonempty dotted key wraps the value in an object before merging.
    normalized = mergeJsonObjects(normalized, patch as JsonObject);
  }
  return normalized;
}

function mergeJsonObjects(left: JsonObject, right: JsonObject): JsonObject {
  const merged: JsonObject = { ...left, ...right };
  for (const [key, value] of Object.entries(right)) {
    const existing = left[key];
    if (Object.hasOwn(left, key) && isJsonObject(existing) && isJsonObject(value)) {
      merged[key] = mergeJsonObjects(existing, value);
    }
  }
  return merged;
}
