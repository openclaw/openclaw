import { codexAppIdentityKey } from "./app-identity.js";
import { defaultCodexAppInventoryCache, CodexAppInventoryCache } from "./app-inventory-cache.js";
import { readCodexAppRuntimeTools } from "./app-runtime-tools.js";
import { fingerprintCodexPolicy } from "./config-policy-json.js";
import {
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
  readCodexPluginInventory,
  toCodexPluginOwnedAccountApp,
  type CodexPluginInventory,
  type CodexPluginInventoryDiagnostic,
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
  resolveCodexPluginThreadAppCacheKey,
  resolveCodexExplicitAppEnablement,
  isCodexPluginAppThreadAdmissible,
  shouldForceRefreshCodexNotReadyPluginApps,
  type CodexPluginThreadAppAdmissionConfig,
  type CodexPluginThreadAppAdmissionDiagnostic,
} from "./plugin-thread-app-admission.js";
import { buildCodexPluginThreadConfigInputFingerprint } from "./plugin-thread-config-input.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./protocol.js";
import { CodexAppServerRpcError } from "./rpc-error.js";

export type PluginAppPolicyContextEntry = {
  source?: "plugin";
  configKey: string;
  marketplaceName: ResolvedCodexPluginPolicy["marketplaceName"];
  pluginName: string;
  allowDestructiveActions: boolean;
  allowOpenWorld?: boolean;
  readOnlyTools?: CodexAppReadOnlyTools;
  destructiveApprovalMode?: CodexPluginDestructiveApprovalMode;
  mcpServerNames: string[];
};

type AccountAppPolicyContextEntry = {
  source: "account";
  appName: string;
  allowDestructiveActions: boolean;
  allowOpenWorld?: boolean;
  readOnlyTools?: CodexAppReadOnlyTools;
  destructiveApprovalMode?: CodexPluginDestructiveApprovalMode;
  mcpServerNames: string[];
};

export type CodexAppPolicyContextEntry = PluginAppPolicyContextEntry | AccountAppPolicyContextEntry;

/** Stable app-to-plugin ownership context persisted with Codex thread bindings. */
export type PluginAppPolicyContext = {
  fingerprint: string;
  apps: Record<string, CodexAppPolicyContextEntry>;
  pluginAppIds: Record<string, string[]>;
};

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
  /** Modern app IDs that must be attested against the effective Codex thread. */
  provisionalAppIds?: readonly string[];
  fingerprint: string;
  inputFingerprint: string;
  policyContext: PluginAppPolicyContext;
  inventory?: CodexPluginInventory;
  diagnostics: CodexPluginThreadConfigDiagnostic[];
};

type BuildCodexPluginThreadConfigParams = {
  pluginConfig?: unknown;
  request: CodexPluginRuntimeRequest;
  configCwd?: string;
  threadId?: string;
  appCache?: CodexAppInventoryCache;
  appCacheKey: string;
  metadataCache?: CodexPluginMetadataCache;
  searchDeadlineMs?: number;
  /** Successful unscoped manifests owned by one startup attempt. */
  pluginDetailCache?: Map<string, unknown>;
  nowMs?: number;
};

// Admission changes must rebuild existing bindings too, or older bindings can
// bypass updated app approval checks after the gateway has been upgraded.
export { buildCodexPluginThreadConfigInputFingerprint };
export { shouldBuildCodexPluginThreadConfig } from "./plugin-thread-config-input.js";

/** Persist the complete effective app policy together with its admission inputs. */
export function fingerprintCodexPluginThreadConfig(
  config: Pick<CodexPluginThreadConfig, "inputFingerprint" | "configPatch" | "policyContext">,
): string {
  return fingerprintCodexPolicy({
    version: 2,
    inputFingerprint: config.inputFingerprint,
    configPatch: config.configPatch ?? null,
    policyContext: config.policyContext,
  });
}

/** Builds the deny-all app patch used when plugin discovery exceeds its turn budget. */
export function buildCodexPluginThreadConfigTimeoutFallback(params: {
  pluginConfig?: unknown;
  appCacheKey: string;
  message: string;
}): CodexPluginThreadConfig {
  const inputFingerprint = buildCodexPluginThreadConfigInputFingerprint(params);
  const fallback = emptyPluginThreadConfig({
    enabled: true,
    inputFingerprint,
    configPatch: buildDisabledAppsConfigPatch(),
  });
  return {
    ...fallback,
    diagnostics: [{ code: "plugin_config_timeout", message: params.message }],
  };
}

export async function buildCodexPluginThreadConfig(
  params: BuildCodexPluginThreadConfigParams,
): Promise<CodexPluginThreadConfig> {
  const appCache = params.appCache ?? defaultCodexAppInventoryCache;
  const threadAppCacheKey = resolveCodexPluginThreadAppCacheKey(params);
  const threadRequest: CodexPluginRuntimeRequest = (method, requestParams) =>
    params.request(
      method,
      (method === "app/installed" || method === "app/read") &&
        params.threadId &&
        isJsonObject(requestParams)
        ? { ...requestParams, threadId: params.threadId }
        : requestParams,
    );
  // Keep in-flight reads and failures local to this build and its deadline.
  // The startup owner may reuse settled manifests across scoped policy checks.
  const pluginDetailReads = new Map<string, Promise<unknown>>();
  const inventoryRequest: CodexPluginRuntimeRequest = (method, requestParams) => {
    if (method !== "plugin/read") {
      return threadRequest(method, requestParams);
    }
    const key = JSON.stringify(requestParams ?? {});
    const cached = pluginDetailReads.get(key);
    if (cached) {
      return cached;
    }
    if (params.pluginDetailCache?.has(key)) {
      return Promise.resolve(params.pluginDetailCache.get(key));
    }
    let retried = false;
    const pending = threadRequest(method, requestParams)
      .catch((error: unknown) => {
        if (!isTransientCodexPluginReadError(error)) {
          throw error;
        }
        retried = true;
        // The existing request owner keeps this read inside the same deadline.
        return threadRequest(method, requestParams);
      })
      .then((response) => {
        params.pluginDetailCache?.set(key, response);
        return response;
      })
      .catch((error: unknown) => {
        // Keep definite RPC failures and an exhausted retry for this build so
        // app refreshes cannot amplify them. Activation and later builds reset it.
        if (
          !retried &&
          !(error instanceof CodexAppServerRpcError) &&
          pluginDetailReads.get(key) === pending
        ) {
          pluginDetailReads.delete(key);
        }
        throw error;
      });
    pluginDetailReads.set(key, pending);
    return pending;
  };
  let inputFingerprint = buildCodexPluginThreadConfigInputFingerprint({
    pluginConfig: params.pluginConfig,
    appCacheKey: params.appCacheKey,
  });
  const policy = resolveCodexPluginsPolicy(params.pluginConfig);
  if (!policy.enabled) {
    return emptyPluginThreadConfig({
      enabled: false,
      inputFingerprint,
      configPatch: buildDisabledAppsConfigPatch(),
    });
  }

  const startupSearches = new Map<ResolvedCodexPluginPolicy, CodexPluginSearchSnapshot>();
  const readInventory = (suppressAppInventoryRefresh?: true) =>
    readCodexPluginInventory({
      pluginConfig: params.pluginConfig,
      policy,
      request: inventoryRequest,
      startupSearches,
      searchDeadlineMs: params.searchDeadlineMs,
      appCache,
      appCacheKey: params.appCacheKey,
      appInventoryCacheKey: threadAppCacheKey,
      configCwd: params.configCwd,
      metadataCache: params.metadataCache,
      nowMs: params.nowMs,
      suppressAppInventoryRefresh,
    });
  let inventory: CodexPluginInventory =
    policy.pluginPolicies.length > 0
      ? await readInventory(true)
      : { policy, records: [], diagnostics: [] };
  const refreshInventory = async (options: { forceRefetch: boolean; reason: string }) => {
    await refreshCodexPluginAppInventory(params, appCache, {
      ...options,
      targetAppIds: collectCodexPluginOwnedAppIds(inventory),
    });
    inventory = await readInventory();
    inputFingerprint = buildCodexPluginThreadConfigInputFingerprint({
      pluginConfig: params.pluginConfig,
      appCacheKey: params.appCacheKey,
    });
  };
  const activationRequired = inventory.records.some((record) => record.activationRequired);
  const appInventoryMissing = shouldRefreshMissingAppInventory(params, policy, inventory);
  const appInventoryRefreshDeferredForActivation = activationRequired && appInventoryMissing;
  // Install/enable first so the initial app snapshot observes newly activated plugin apps.
  if (!activationRequired && appInventoryMissing) {
    await refreshInventory({
      // OpenClaw is missing its process-local snapshot, but Codex may already
      // have a current inventory. Avoid rebuilding the entire remote catalog
      // during thread startup; post-install and readiness repair still force.
      forceRefetch: false,
      reason: "initial_missing",
    });
  }
  const activationDiagnostics: CodexPluginThreadConfigDiagnostic[] = [];
  const activationResults: CodexPluginActivationResult[] = [];
  for (const record of inventory.records) {
    if (!record.activationRequired) {
      continue;
    }
    // Activation can change the installed manifest; its next inventory must be fresh.
    pluginDetailReads.clear();
    params.pluginDetailCache?.clear();
    const activation = await ensureCodexPluginActivation({
      identity: record.policy,
      inventoryPlugin: record,
      request: threadRequest,
      appCache,
      appCacheKey: params.appCacheKey,
      appInventoryCacheKey: threadAppCacheKey,
      configCwd: params.configCwd,
      metadataCache: params.metadataCache,
      deferAppInventoryRefresh: true,
      targetAppIds: record.ownedAppIds,
    });
    activationResults.push(activation);
    if (!activation.ok) {
      activationDiagnostics.push({
        code: "plugin_activation_failed",
        plugin: record.policy,
        message: activation.diagnostics.map((item) => item.message).join(" ") || activation.reason,
      });
    }
  }
  const postInstallRefreshRequired = activationResults.some(
    (activation) => activation.ok && activation.installAttempted,
  );
  // Activation can become unnecessary or fail before it refreshes apps. Rebuild the
  // deferred missing snapshot so unrelated active plugin apps are not silently erased.
  const deferredMissingRefreshRequired =
    appInventoryRefreshDeferredForActivation &&
    !postInstallRefreshRequired &&
    shouldRefreshMissingAppInventory(params, policy, inventory);
  if (postInstallRefreshRequired || deferredMissingRefreshRequired) {
    await refreshInventory({
      forceRefetch: true,
      reason: postInstallRefreshRequired ? "post_install" : "deferred_missing",
    });
  }
  if (shouldForceRefreshCodexNotReadyPluginApps(params, policy, inventory)) {
    await refreshInventory({
      forceRefetch: true,
      reason: "not_ready_plugin_apps",
    });
  }

  const accountAppsResult: Awaited<ReturnType<typeof readCodexThreadAdmissibleAccountApps>> =
    policy.allowAllPlugins
      ? await readCodexThreadAdmissibleAccountApps(params, appCache)
      : { apps: [], installedApps: [] };
  // A deny-all thread needs no native settings; read them only before admitting an app.
  let appAdmissionConfig: Promise<CodexPluginThreadAppAdmissionConfig> | undefined;
  const getAdmissionConfig = () => (appAdmissionConfig ??= readCodexConfigForAppAdmission(params));

  const diagnostics: CodexPluginThreadConfigDiagnostic[] = [
    ...inventory.diagnostics,
    ...activationDiagnostics,
    ...(accountAppsResult.diagnostic ? [accountAppsResult.diagnostic] : []),
  ];
  let runtimeTools: ReturnType<typeof readCodexAppRuntimeTools> | undefined;
  const getRuntimeTools = () => (runtimeTools ??= readReadOnlyRuntimeTools(params, diagnostics));
  const provisionalAppIds = new Set<string>();
  const { apps } = buildDisabledAppsConfigPatch();
  const policyApps: Record<string, CodexAppPolicyContextEntry> = {};
  const pluginAppIds: Record<string, string[]> = {};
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
    // Codex omits disabled plugin ownership from app/read display names. A
    // broad account policy cannot safely proceed without authoritative detail.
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
    const activation = activationResults.find(
      (item) => item.identity.configKey === record.policy.configKey,
    );
    if (activation?.ok === false || (record.activationRequired && !activation?.ok)) {
      continue;
    }
    // Search results are not evidence that an install took effect.
    if (record.activationRequired && activation?.installAttempted) {
      diagnostics.push({
        code: "plugin_activation_failed",
        plugin: record.policy,
        message: `Codex did not confirm activation of ${record.policy.pluginName} in ${record.policy.marketplaceName}.`,
      });
      continue;
    }
    if (record.appOwnership !== "proven") {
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
      provisionalAppIds.add(app.id);
      // Native tools are scoped to the app, not to the owning plugin. A second
      // enabled owner must not remove a read-only cap through iteration order.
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
    // An explicit plugin policy is more specific than the account-wide policy.
    // Reserve proven ownership even when activation/readiness fails so a broad
    // account policy cannot re-admit an app that the explicit path excluded.
    if (pluginOwnedAppIds.has(codexAppIdentityKey(app.id))) {
      continue;
    }
    const admissionConfig = await getAdmissionConfig();
    if (resolveCodexExplicitAppEnablement(admissionConfig.layers, app.id) === false) {
      continue;
    }
    const accountApp = toCodexPluginOwnedAccountApp(
      app,
      accountAppsResult.installedApps.find((installed) => installed.id === app.id),
    );
    // Global callability does not prove this thread's workspace/managed policy.
    provisionalAppIds.add(app.id);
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

  const configPatch =
    Object.keys(policyApps).length === 0
      ? buildDisabledAppsConfigPatch()
      : disableUnlistedCodexApps({ apps }, (await getAdmissionConfig()).config);
  const policyContext = buildPluginAppPolicyContext(policyApps, pluginAppIds);
  return {
    enabled: true,
    configPatch,
    ...(provisionalAppIds.size > 0
      ? { provisionalAppIds: Array.from(provisionalAppIds).toSorted() }
      : {}),
    fingerprint: fingerprintCodexPluginThreadConfig({
      inputFingerprint,
      configPatch,
      policyContext,
    }),
    inputFingerprint,
    policyContext,
    inventory,
    diagnostics,
  };
}

function isTransientCodexPluginReadError(error: unknown): boolean {
  // Native remote_plugin_catalog_error_to_jsonrpc uses INTERNAL_ERROR for auth
  // failures too. Only its explicit transient HTTP status form permits a reread.
  return (
    error instanceof CodexAppServerRpcError &&
    error.method === "plugin/read" &&
    error.code === -32603 &&
    /^read remote plugin details: remote plugin catalog request to \S+ failed with status (?:408|500|502|503|504)(?:\s|:)/u.test(
      error.message,
    )
  );
}

/** Deep-merges optional Codex thread config patches, returning undefined when empty. */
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

function emptyPluginThreadConfig(params: {
  enabled: boolean;
  inputFingerprint: string;
  configPatch?: JsonObject;
}): CodexPluginThreadConfig {
  const policyContext = buildPluginAppPolicyContext({}, {});
  return {
    enabled: params.enabled,
    fingerprint: fingerprintCodexPluginThreadConfig({
      inputFingerprint: params.inputFingerprint,
      configPatch: params.configPatch,
      policyContext,
    }),
    inputFingerprint: params.inputFingerprint,
    ...(params.configPatch ? { configPatch: params.configPatch } : {}),
    policyContext,
    diagnostics: [],
  };
}

export function buildDisabledAppsConfigPatch(): JsonObject & { apps: JsonObject } {
  return {
    "features.apps": false,
    apps: {
      _default: {
        enabled: false,
        destructive_enabled: false,
        open_world_enabled: false,
      },
    },
  };
}

export function disableUnlistedCodexApps(
  configPatch: { apps: JsonObject },
  nativeConfig: Record<string, unknown>,
): JsonObject & { apps: JsonObject } {
  const apps = { ...configPatch.apps };
  // Native app.enabled wins over _default. Bindings store admitted apps only,
  // so every configured app outside that allowlist needs an explicit denial.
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
  const approvalTools = isJsonObject(approvalOverrides.tools) ? approvalOverrides.tools : {};
  return {
    ...approvalOverrides,
    enabled: true,
    destructive_enabled: policy.allowDestructiveActions,
    open_world_enabled: policy.allowOpenWorld !== false,
    ...(policy.readOnlyTools !== undefined
      ? {
          default_tools_enabled: false,
          tools: mergeCodexThreadConfigs(approvalTools, policy.readOnlyTools),
        }
      : {}),
    // Native app/link/tool approval settings merge underneath this patch. Only
    // explicit ask replaces them, so native prompt and approve modes survive replay.
    ...(policy.destructiveApprovalMode === "ask"
      ? { default_tools_approval_mode: "auto", approvals_reviewer: "user" }
      : {}),
  };
}

/** Rebuilds the safe per-thread apps patch persisted with a Codex thread binding. */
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

/** Projects current ask overrides before a side thread replays its bound app policy. */
export async function refreshCodexPluginAppApprovalPolicy(params: {
  policyContext: PluginAppPolicyContext;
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
  const targetApps = Object.entries(params.policyContext.apps)
    .filter(([, app]) => app.destructiveApprovalMode === "ask" || app.readOnlyTools !== undefined)
    .toSorted(([left], [right]) => left.localeCompare(right));
  const targetAppIds = targetApps.map(([id]) => id);
  const diagnostics: CodexPluginThreadConfigDiagnostic[] = [];
  // A persisted binding can be replayed before any normal turn after restart.
  // Fresh targeted inventory retains the current non-read-only tool scope.
  const readParams = { ...params, appCacheKey: "approval-policy-replay" };
  const [inventory, admissionConfig, runtimeTools] = await Promise.all([
    targetAppIds.length > 0
      ? refreshCodexPluginAppInventory(readParams, new CodexAppInventoryCache(), { targetAppIds })
      : undefined,
    readCodexConfigForAppAdmission(readParams),
    targetApps.some(([, policy]) => policy.readOnlyTools !== undefined)
      ? readReadOnlyRuntimeTools(params, diagnostics)
      : undefined,
  ]);
  const configPatch = disableUnlistedCodexApps(
    buildCodexPluginAppsConfigPatchFromPolicyContext(params.policyContext),
    admissionConfig.config,
  );
  const currentApps = new Map(
    inventory?.apps.map((app) => [
      app.id,
      toCodexPluginOwnedAccountApp(
        app,
        inventory.installedApps.find((installed) => installed.id === app.id),
      ),
    ]),
  );
  const apps = { ...params.policyContext.apps };
  for (const [id, policy] of targetApps) {
    const app = currentApps.get(id);
    if (!app) {
      diagnostics.push({
        code: "app_not_ready",
        message: `Could not verify current Codex app approval policy for ${id}; the app was not exposed.`,
      });
    } else {
      const currentPolicy = { ...policy };
      if (policy.readOnlyTools !== undefined) {
        currentPolicy.readOnlyTools = buildCodexAppReadOnlyTools(
          admissionConfig.config,
          app,
          runtimeTools?.get(id),
          policy.readOnlyTools,
        );
      }
      apps[id] = currentPolicy;
      configPatch.apps[id] = buildEnabledAppConfig(
        currentPolicy,
        policy.destructiveApprovalMode === "ask"
          ? buildCodexAppApprovalOverrides(admissionConfig.config, app)
          : undefined,
      );
      continue;
    }
    delete apps[id];
    // Native app.enabled wins over apps._default.enabled; omission cannot revoke it.
    configPatch.apps[id] = { enabled: false };
  }
  return {
    policyContext: buildPluginAppPolicyContext(
      apps,
      Object.fromEntries(
        Object.entries(params.policyContext.pluginAppIds).map(([key, ids]) => [
          key,
          ids.filter((id) => Object.hasOwn(apps, id)),
        ]),
      ),
    ),
    configPatch,
    diagnostics,
  };
}

export function buildPluginAppPolicyContext(
  apps: Record<string, CodexAppPolicyContextEntry>,
  pluginAppIds: Record<string, string[]>,
): PluginAppPolicyContext {
  return {
    fingerprint: fingerprintCodexPolicy({ version: 2, apps, pluginAppIds }),
    apps,
    pluginAppIds,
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

// Native request keys may be dotted. Normalize each policy patch before merging
// layers so a retained dotted key cannot override the final managed environment.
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
  // Spreading creates own data properties, including literal native config keys
  // such as __proto__; assignment into an empty object would drop those overrides.
  const merged: JsonObject = { ...left, ...right };
  for (const [key, value] of Object.entries(right)) {
    const existing = left[key];
    if (Object.hasOwn(left, key) && isJsonObject(existing) && isJsonObject(value)) {
      merged[key] = mergeJsonObjects(existing, value);
    }
  }
  return merged;
}
