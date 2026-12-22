import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";
import { findCodexAppById } from "./app-identity.js";
import type {
  CodexAppInventoryCache,
  CodexAppInventoryCacheRead,
  CodexAppInventoryRequest,
  CodexAppInventorySnapshot,
} from "./app-inventory-cache.js";
import {
  CODEX_PLUGINS_MARKETPLACE_NAME,
  CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME,
  type CodexPluginMarketplaceName,
  type ResolvedCodexPluginPolicy,
  type ResolvedCodexPluginsPolicy,
} from "./config.js";
import type {
  CodexPluginMetadataCache,
  CodexPluginMetadataQueryKind,
} from "./plugin-metadata-cache.js";
import type { CodexAppServerRequestResult, v2 } from "./protocol.js";

const CODEX_PLUGINS_REMOTE_MARKETPLACE_NAME = `${CODEX_PLUGINS_MARKETPLACE_NAME}-remote`;
// Codex serves the curated catalog under this wire name for API-key/Bedrock
// accounts (codex-rs/core-plugins is_openai_curated_marketplace_name). It is
// the same logical catalog, so configured `openai-curated` plugins resolve
// from it and marketplace refs normalize back to CODEX_PLUGINS_MARKETPLACE_NAME.
const CODEX_PLUGINS_API_MARKETPLACE_NAME = "openai-api-curated";

const pluginSummarySchema = z.custom<v2.PluginSummary>(
  (value) =>
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    typeof value.installed === "boolean" &&
    typeof value.enabled === "boolean" &&
    (value.remotePluginId == null || typeof value.remotePluginId === "string") &&
    (value.availability === undefined || typeof value.availability === "string") &&
    (value.installPolicy === undefined || typeof value.installPolicy === "string"),
);
const installedPluginInventory = z.object({
  marketplaces: z.array(
    z.object({
      name: z.string().min(1),
      path: z.string().nullish(),
      plugins: z.array(pluginSummarySchema),
    }),
  ),
  marketplaceLoadErrors: z.array(z.object({ marketplacePath: z.string(), message: z.string() })),
});

export type CodexPluginRuntimeRequest = (method: string, params?: unknown) => Promise<unknown>;

/** Adapts plugin discovery requests to the two app inventory methods and optional thread. */
export function createCodexAppInventoryRequest(params: {
  request: CodexPluginRuntimeRequest;
  threadId?: string;
}): CodexAppInventoryRequest {
  return async (method, requestParams) =>
    (await params.request(
      method,
      params.threadId ? { ...requestParams, threadId: params.threadId } : requestParams,
    )) as CodexAppServerRequestResult<typeof method>;
}

type CodexPluginMarketplaceResponse = v2.PluginInstalledResponse | v2.PluginListResponse;

export type CodexPluginMarketplaceRef = {
  name: CodexPluginMarketplaceName;
  path?: string;
  remoteMarketplaceName?: string;
};

type CodexPluginInventoryDiagnosticCode =
  | "marketplace_missing"
  | "plugin_missing"
  | "plugin_disabled"
  | "plugin_detail_unavailable"
  | "app_inventory_missing"
  | "app_inventory_stale"
  | "app_ownership_ambiguous";

export type CodexPluginInventoryDiagnostic = {
  code: CodexPluginInventoryDiagnosticCode;
  plugin?: ResolvedCodexPluginPolicy;
  message: string;
};

export type CodexPluginOwnedApp = {
  id: string;
  name: string;
  accessible: boolean;
  toolSummaries?: CodexAppInventorySnapshot["apps"][number]["toolSummaries"];
  /** Current non-read-only tool keys; absent when Codex omits tool metadata. */
  approvalOverrideToolConfigKeys?: readonly string[];
};

type CodexPluginInventoryRecord = {
  policy: ResolvedCodexPluginPolicy;
  summary: v2.PluginSummary;
  detail?: v2.PluginDetail;
  activationRequired: boolean;
  appOwnership: "proven" | "ambiguous" | "none";
  ownedAppIds: string[];
  apps: CodexPluginOwnedApp[];
};

export type CodexPluginInventory = {
  policy: ResolvedCodexPluginsPolicy;
  records: CodexPluginInventoryRecord[];
  diagnostics: CodexPluginInventoryDiagnostic[];
  appInventory?: CodexAppInventoryCacheRead;
};

type ReadCodexPluginInventoryParams = {
  policy: ResolvedCodexPluginsPolicy;
  request: CodexPluginRuntimeRequest;
  appCache?: CodexAppInventoryCache;
  appCacheKey?: string;
  appInventoryCacheKey?: string;
  configCwd?: string;
  threadId?: string;
  metadataCache?: CodexPluginMetadataCache;
  nowMs?: number;
  suppressAppInventoryRefresh?: boolean;
};

export async function readCodexPluginInventory(
  params: ReadCodexPluginInventoryParams,
): Promise<CodexPluginInventory> {
  const { policy } = params;
  const appInventory = readCachedAppInventory(params);
  const installedPlugins = await readInstalledCodexPluginMetadata(params);
  const pluginCatalogs = new Map<string | undefined, v2.PluginListResponse>();

  const diagnostics: CodexPluginInventoryDiagnostic[] = [];
  const records: CodexPluginInventoryRecord[] = [];
  if (appInventory?.state === "missing") {
    diagnostics.push({
      code: "app_inventory_missing",
      message: "Cached Codex app inventory is missing; plugin apps are excluded for this setup.",
    });
  } else if (appInventory?.state === "stale") {
    diagnostics.push({
      code: "app_inventory_stale",
      message: "Cached Codex app inventory is stale; using stale app readiness and refreshing.",
    });
  }

  for (const pluginPolicy of policy.pluginPolicies) {
    if (!pluginPolicy.enabled && !policy.allowAllPlugins) {
      continue;
    }
    let listed: CodexPluginMarketplaceResponse = installedPlugins;
    let resolvedPlugin = findConfiguredMarketplacePlugin(listed, pluginPolicy);
    if (
      !resolvedPlugin &&
      pluginPolicy.enabled &&
      pluginPolicy.marketplaceName !== CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME
    ) {
      // Installed snapshots exclude uninstalled plugins. Read only the
      // explicitly configured marketplace; non-curated packages still require
      // an owner-issued install command before they can be activated.
      const catalogKey = pluginMetadataCatalogScope(pluginPolicy.marketplaceName);
      let catalog = pluginCatalogs.get(catalogKey);
      if (!catalog) {
        catalog = await listCodexPluginMetadata(params, pluginPolicy.marketplaceName);
        pluginCatalogs.set(catalogKey, catalog);
      }
      listed = catalog;
      resolvedPlugin = findConfiguredMarketplacePlugin(listed, pluginPolicy);
    }
    const hasMarketplace = listed.marketplaces.some((marketplace) =>
      marketplaceMatchesConfiguredName(marketplace, pluginPolicy.marketplaceName),
    );
    if (!hasMarketplace) {
      diagnostics.push({
        code: "marketplace_missing",
        plugin: pluginPolicy,
        message: `Codex marketplace ${pluginPolicy.marketplaceName} was not found.`,
      });
      continue;
    }
    if (!resolvedPlugin) {
      diagnostics.push({
        code: "plugin_missing",
        plugin: pluginPolicy,
        message: `${pluginPolicy.pluginName} was not found in ${pluginPolicy.marketplaceName}.`,
      });
      continue;
    }
    const { summary } = resolvedPlugin;
    const unavailableByMarketplacePolicy =
      summary.availability === "DISABLED_BY_ADMIN" || summary.installPolicy === "NOT_AVAILABLE";
    if (unavailableByMarketplacePolicy) {
      diagnostics.push({
        code: "plugin_disabled",
        plugin: pluginPolicy,
        message: `${pluginPolicy.pluginName} is unavailable in ${pluginPolicy.marketplaceName}.`,
      });
      if (!summary.installed) {
        continue;
      }
    }
    const pluginMarketplace = marketplaceRef(
      resolvedPlugin.marketplace,
      pluginPolicy.marketplaceName,
    );
    const detail = await readPluginDetail(
      params,
      pluginMarketplace,
      pluginPolicy,
      summary,
      diagnostics,
    );
    const ownedAppIds = detail?.apps.map((app) => app.id).filter(Boolean) ?? [];
    const appOwnership = detail?.apps.length
      ? "proven"
      : appInventory?.snapshot?.apps.some((app) => app.pluginDisplayNames.includes(summary.name))
        ? "ambiguous"
        : "none";
    if (appOwnership === "ambiguous") {
      diagnostics.push({
        code: "app_ownership_ambiguous",
        plugin: pluginPolicy,
        message: `${pluginPolicy.pluginName} has only display-name app matches; apps are not exposed until ownership is stable.`,
      });
    }
    if (summary.installed && !summary.enabled) {
      diagnostics.push({
        code: "plugin_disabled",
        plugin: pluginPolicy,
        message: `${pluginPolicy.pluginName} is installed in Codex but disabled.`,
      });
    }

    const apps = resolveOwnedApps({
      pluginPolicy,
      detail,
      appInventory,
    });
    records.push({
      policy: pluginPolicy,
      summary,
      ...(detail ? { detail } : {}),
      activationRequired:
        pluginPolicy.enabled &&
        (unavailableByMarketplacePolicy || !summary.installed || !summary.enabled),
      appOwnership,
      ownedAppIds: Array.from(new Set([...ownedAppIds, ...apps.map((app) => app.id)])).toSorted(),
      apps,
    });
  }

  // Saved configuration is a discovery request, not proof of a runtime plugin.
  const missingKeys = new Set<string>();
  for (const diagnostic of diagnostics) {
    if (diagnostic.code === "plugin_missing" || diagnostic.code === "marketplace_missing") {
      if (diagnostic.plugin) {
        missingKeys.add(diagnostic.plugin.configKey);
      }
      embeddedAgentLog.error(diagnostic.message, { code: diagnostic.code });
    }
  }
  return {
    policy: {
      ...policy,
      pluginPolicies: policy.pluginPolicies.filter((plugin) => !missingKeys.has(plugin.configKey)),
    },
    records,
    diagnostics,
    ...(appInventory ? { appInventory } : {}),
  };
}

/** Finds a configured plugin only in its authorized marketplace identity. */
export function findCodexMarketplacePluginSummary(
  listed: CodexPluginMarketplaceResponse,
  marketplaceName: CodexPluginMarketplaceName,
  pluginName: string,
): { marketplace: CodexPluginMarketplaceRef; summary: v2.PluginSummary } | undefined {
  const resolved = findConfiguredMarketplacePlugin(listed, { marketplaceName, pluginName });
  return resolved
    ? {
        marketplace: marketplaceRef(resolved.marketplace, marketplaceName),
        summary: resolved.summary,
      }
    : undefined;
}

/** Builds plugin/read or plugin/install params from a marketplace reference. */
export function pluginReadParams(
  marketplace: CodexPluginMarketplaceRef,
  pluginName: string,
): v2.PluginReadParams {
  return {
    ...(marketplace.path ? { marketplacePath: marketplace.path } : {}),
    ...(marketplace.remoteMarketplaceName
      ? { remoteMarketplaceName: marketplace.remoteMarketplaceName }
      : {}),
    pluginName,
  };
}

export function resolveRecoverableCodexPluginConfigKeys(params: {
  policy: ResolvedCodexPluginsPolicy;
  metadataCache: CodexPluginMetadataCache;
  appCacheKey: string;
  configCwd?: string;
}): string[] {
  return params.policy.pluginPolicies
    .filter(
      (pluginPolicy) =>
        pluginPolicy.enabled && !isSettledMissingPluginPolicy({ ...params, pluginPolicy }),
    )
    .map((pluginPolicy) => pluginPolicy.configKey)
    .toSorted();
}

export async function listCodexPluginMetadata(
  params: Pick<
    ReadCodexPluginInventoryParams,
    "request" | "metadataCache" | "appCacheKey" | "configCwd"
  >,
  marketplaceName: CodexPluginMarketplaceName,
  options: { forceRefetch?: boolean } = {},
): Promise<v2.PluginListResponse> {
  const requestParams = {
    ...buildPluginCatalogRequestParams(params, marketplaceName),
    ...(options.forceRefetch ? { forceRefetch: true } : {}),
  };
  if (!params.metadataCache || !params.appCacheKey) {
    return (await params.request("plugin/list", requestParams)) as v2.PluginListResponse;
  }
  return await params.metadataCache.load({
    appCacheKey: params.appCacheKey,
    queryKind: "curated-global",
    requestParams,
    catalogScope: pluginMetadataCatalogScope(marketplaceName),
    request: async (method, listedParams) =>
      (await params.request(method, listedParams)) as v2.PluginListResponse,
    // Upstream can fail open to local-only results when fetching remote
    // catalogs. Never settle a negative without the requested marketplace.
    cacheable: (response: v2.PluginListResponse) =>
      response.marketplaces.some((marketplace) =>
        marketplaceMatchesConfiguredName(marketplace, marketplaceName),
      ),
  });
}

export async function requestInstalledCodexPlugins(
  request: CodexPluginRuntimeRequest,
  params: v2.PluginInstalledParams,
): Promise<v2.PluginInstalledResponse> {
  const response = installedPluginInventory.safeParse(await request("plugin/installed", params));
  if (!response.success) {
    throw new Error("Codex returned an incomplete installed plugin inventory.");
  }
  return response.data;
}

async function readInstalledCodexPluginMetadata(
  params: ReadCodexPluginInventoryParams,
): Promise<v2.PluginInstalledResponse> {
  const requestParams = (
    params.configCwd ? { cwds: [params.configCwd] } : {}
  ) satisfies v2.PluginInstalledParams;
  if (!params.metadataCache || !params.appCacheKey) {
    return (await params.request("plugin/installed", requestParams)) as v2.PluginInstalledResponse;
  }
  return await params.metadataCache.load({
    appCacheKey: params.appCacheKey,
    queryKind: "installed",
    requestParams,
    request: async (method, installedParams) =>
      (await params.request(method, installedParams)) as v2.PluginInstalledResponse,
    // Codex can fail open to local-only marketplaces when its remote installed
    // fetch fails. Never settle a snapshot that cannot prove a configured owner.
    cacheable: (response) =>
      params.policy.pluginPolicies.every((pluginPolicy) => {
        if (!pluginPolicy.enabled && !params.policy.allowAllPlugins) {
          return true;
        }
        return Boolean(findConfiguredMarketplacePlugin(response, pluginPolicy));
      }),
  });
}

function isSettledMissingPluginPolicy(params: {
  pluginPolicy: ResolvedCodexPluginPolicy;
  metadataCache: CodexPluginMetadataCache;
  appCacheKey: string;
  configCwd?: string;
}): boolean {
  const queryKind: CodexPluginMetadataQueryKind =
    params.pluginPolicy.marketplaceName === CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME
      ? "installed"
      : "curated-global";
  const requestParams =
    queryKind === "installed"
      ? params.configCwd
        ? { cwds: [params.configCwd] }
        : {}
      : buildPluginCatalogRequestParams(params, params.pluginPolicy.marketplaceName);
  const listed = params.metadataCache.read(
    params.appCacheKey,
    queryKind,
    requestParams,
    queryKind === "curated-global"
      ? pluginMetadataCatalogScope(params.pluginPolicy.marketplaceName)
      : undefined,
  );
  if (!listed) {
    return false;
  }
  return !findConfiguredMarketplacePlugin(listed, params.pluginPolicy);
}

function pluginMetadataCatalogScope(
  marketplaceName: CodexPluginMarketplaceName,
): string | undefined {
  return isOpenAiCuratedMarketplaceName(marketplaceName) ? undefined : marketplaceName;
}

function buildPluginCatalogRequestParams(
  params: { configCwd?: string },
  marketplaceName: CodexPluginMarketplaceName,
): v2.PluginListParams {
  const marketplaceKinds =
    marketplaceName === "created-by-me-remote"
      ? (["created-by-me-remote"] as const)
      : marketplaceName.startsWith("workspace-shared-with-me")
        ? (["shared-with-me"] as const)
        : undefined;
  return {
    ...(params.configCwd ? { cwds: [params.configCwd] } : {}),
    ...(marketplaceKinds ? { marketplaceKinds: [...marketplaceKinds] } : {}),
  } satisfies v2.PluginListParams;
}

function readCachedAppInventory(
  params: ReadCodexPluginInventoryParams,
): CodexAppInventoryCacheRead | undefined {
  if (!params.appCache || !params.appCacheKey) {
    return undefined;
  }
  return params.appCache.read({
    key: params.appInventoryCacheKey ?? params.appCacheKey,
    request: createCodexAppInventoryRequest(params),
    nowMs: params.nowMs,
    suppressRefresh: params.suppressAppInventoryRefresh,
  });
}

async function readPluginDetail(
  params: ReadCodexPluginInventoryParams,
  marketplace: CodexPluginMarketplaceRef,
  pluginPolicy: ResolvedCodexPluginPolicy,
  summary: v2.PluginSummary,
  diagnostics: CodexPluginInventoryDiagnostic[],
): Promise<v2.PluginDetail | undefined> {
  const unavailable = (message: () => string) => {
    diagnostics.push({
      code: "plugin_detail_unavailable",
      plugin: pluginPolicy,
      message: `${pluginPolicy.pluginName} detail unavailable: ${message()}`,
    });
    return undefined;
  };
  if (marketplace.remoteMarketplaceName && !summary.remotePluginId) {
    return unavailable(() => "Codex did not return a remote plugin id.");
  }
  try {
    const response = (await params.request(
      "plugin/read",
      pluginReadParams(
        marketplace,
        marketplace.remoteMarketplaceName && summary.remotePluginId
          ? summary.remotePluginId
          : pluginPolicy.pluginName,
      ),
    )) as v2.PluginReadResponse;
    return response.plugin;
  } catch (error) {
    return unavailable(() => (error instanceof Error ? error.message : String(error)));
  }
}

function resolveOwnedApps(params: {
  pluginPolicy: ResolvedCodexPluginPolicy;
  detail?: v2.PluginDetail;
  appInventory?: CodexAppInventoryCacheRead;
}): CodexPluginOwnedApp[] {
  const detailApps = params.detail?.apps ?? [];
  if (detailApps.length === 0) {
    return [];
  }
  if (params.appInventory?.state === "missing") {
    embeddedAgentLog.warn("codex plugin inventory missing app inventory for detail apps", {
      configKey: params.pluginPolicy.configKey,
      pluginName: params.pluginPolicy.pluginName,
      appIds: detailApps.map((app) => app.id).toSorted(),
    });
    return [];
  }
  const appInfos = params.appInventory?.snapshot?.apps ?? [];
  return detailApps
    .map((app) => {
      const info = findCodexAppById(appInfos, app.id);
      if (!info) {
        return {
          id: app.id,
          name: app.name,
          accessible: false,
        };
      }
      const ownedApp = toCodexPluginOwnedAccountApp(info);
      ownedApp.name = app.name;
      return ownedApp;
    })
    .toSorted((left, right) => left.id.localeCompare(right.id));
}

export function toCodexPluginOwnedAccountApp(
  app: CodexAppInventorySnapshot["apps"][number],
): CodexPluginOwnedApp {
  return {
    id: app.id,
    name: app.name,
    accessible: true,
    ...(app.toolSummaries ? { toolSummaries: app.toolSummaries } : {}),
    ...resolveOwnedAppApprovalOverrideKeys(app),
  };
}

/** Returns current tool keys whose overrides could bypass the requested reviewer. */
function resolveOwnedAppApprovalOverrideKeys(
  app: Pick<CodexAppServerRequestResult<"app/read">["apps"][number], "name" | "toolSummaries">,
): Pick<CodexPluginOwnedApp, "approvalOverrideToolConfigKeys"> {
  if (!app.toolSummaries) {
    return {};
  }
  const appName = app.name.trim();
  const prefixes = [...new Set([appName, appName.toLowerCase()])].filter(Boolean);
  // Agents: app/read includes disabled tools. Keep every non-read-only alias,
  // including collisions with read-only titles; retired names cannot authorize
  // a current tool and must not prevent the entire app from being admitted.
  const keys = new Set<string>();
  for (const tool of app.toolSummaries) {
    if (tool.isReadOnly) {
      continue;
    }
    keys.add(tool.name);
    if (tool.title) {
      keys.add(tool.title);
    }
    for (const prefix of prefixes) {
      keys.add(`${prefix}_${tool.name}`);
    }
  }
  return { approvalOverrideToolConfigKeys: Array.from(keys).toSorted() };
}

function findPluginSummary(
  marketplace: v2.PluginMarketplaceEntry,
  pluginName: string,
): v2.PluginSummary | undefined {
  const exact = marketplace.plugins.find(
    (plugin) => plugin.id === pluginName || plugin.id === `${pluginName}@${marketplace.name}`,
  );
  if (exact) {
    return exact;
  }
  const matches = marketplace.plugins.filter(
    (plugin) =>
      plugin.name === pluginName ||
      pluginNameFromPluginId(plugin.id, marketplace.name) === pluginName,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function findConfiguredMarketplacePlugin(
  listed: CodexPluginMarketplaceResponse,
  plugin: Pick<ResolvedCodexPluginPolicy, "marketplaceName" | "pluginName">,
): { marketplace: v2.PluginMarketplaceEntry; summary: v2.PluginSummary } | undefined {
  if (plugin.marketplaceName === CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME) {
    // Workspace display names are not unique; use the exact configured catalog id.
    const marketplace = listed.marketplaces.find(
      (entry) => entry.name === CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME,
    );
    const summary = marketplace?.plugins.find((entry) => entry.id === plugin.pluginName);
    return marketplace && summary ? { marketplace, summary } : undefined;
  }
  for (const marketplace of listed.marketplaces) {
    if (!marketplaceMatchesConfiguredName(marketplace, plugin.marketplaceName)) {
      continue;
    }
    const summary = findPluginSummary(marketplace, plugin.pluginName);
    if (summary) {
      return { marketplace, summary };
    }
  }
  return undefined;
}

function marketplaceMatchesConfiguredName(
  marketplace: v2.PluginMarketplaceEntry,
  configuredMarketplaceName: CodexPluginMarketplaceName,
): boolean {
  return isOpenAiCuratedMarketplaceName(configuredMarketplaceName)
    ? isOpenAiCuratedMarketplaceName(marketplace.name)
    : marketplace.name === configuredMarketplaceName;
}

function pluginNameFromPluginId(pluginId: string, marketplaceName: string): string | undefined {
  const trimmed = pluginId.trim();
  if (!trimmed) {
    return undefined;
  }
  const marketplaceSuffix = `@${marketplaceName}`;
  const withoutMarketplaceSuffix = trimmed.endsWith(marketplaceSuffix)
    ? trimmed.slice(0, -marketplaceSuffix.length)
    : trimmed;
  return withoutMarketplaceSuffix.split("/").at(-1)?.trim() || undefined;
}

export function marketplaceRef(
  marketplace: v2.PluginMarketplaceEntry,
  name: CodexPluginMarketplaceName,
): CodexPluginMarketplaceRef {
  return {
    name,
    ...(marketplace.path ? { path: marketplace.path } : {}),
    ...(!marketplace.path ? { remoteMarketplaceName: marketplace.name } : {}),
  };
}

export function isOpenAiCuratedMarketplaceName(marketplaceName: string): boolean {
  return (
    marketplaceName === CODEX_PLUGINS_MARKETPLACE_NAME ||
    marketplaceName === CODEX_PLUGINS_REMOTE_MARKETPLACE_NAME ||
    marketplaceName === CODEX_PLUGINS_API_MARKETPLACE_NAME
  );
}
