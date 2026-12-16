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
  resolveCodexPluginsPolicy,
  type CodexPluginMarketplaceName,
  type ResolvedCodexPluginPolicy,
  type ResolvedCodexPluginsPolicy,
} from "./config.js";
import type {
  CodexPluginMetadataCache,
  CodexPluginSearchSnapshot,
} from "./plugin-metadata-cache.js";
import type { CodexAppServerRequestResult, v2 } from "./protocol.js";
import { withTimeout } from "./timeout.js";

const CODEX_PLUGINS_REMOTE_MARKETPLACE_NAME = `${CODEX_PLUGINS_MARKETPLACE_NAME}-remote`;
// Codex serves the curated catalog under this wire name for API-key/Bedrock
// accounts (codex-rs/core-plugins is_openai_curated_marketplace_name). It is
// the same logical catalog, so configured `openai-curated` plugins resolve
// from it and marketplace refs normalize back to CODEX_PLUGINS_MARKETPLACE_NAME.
const CODEX_PLUGINS_API_MARKETPLACE_NAME = "openai-api-curated";
const PLUGIN_SEARCH_PAGE_LIMIT = 16;
const PLUGIN_SEARCH_MAX_PAGES = 8;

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
const pluginSearchPage = z.object({
  data: z.array(
    z.object({
      marketplaceName: z.string().min(1),
      marketplacePath: z.string().nullable(),
      plugin: pluginSummarySchema,
    }),
  ),
  nextCursor: z.string().nullable(),
});

export type CodexPluginRuntimeRequest = (method: string, params?: unknown) => Promise<unknown>;

type CodexPluginMarketplaceResponse = v2.PluginInstalledResponse | v2.PluginListResponse;

export type CodexPluginMarketplaceRef = {
  name: CodexPluginMarketplaceName;
  path?: string;
  remoteMarketplaceName?: string;
};

type CodexPluginInventoryDiagnosticCode =
  | "disabled"
  | "marketplace_missing"
  | "plugin_missing"
  | "plugin_search_failed"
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
  toolSummaries?: CodexAppInventorySnapshot["apps"][number]["toolSummaries"];
  id: string;
  name: string;
  accessible: boolean;
  enabled: boolean;
  needsAuth: boolean;
  /** Current non-read-only tool keys; absent when Codex omits tool metadata. */
  approvalOverrideToolConfigKeys?: readonly string[];
};

type CodexPluginInventoryRecord = {
  policy: ResolvedCodexPluginPolicy;
  searchMarketplace?: CodexPluginMarketplaceRef;
  summary: v2.PluginSummary;
  detail?: v2.PluginDetail;
  activationRequired: boolean;
  authRequired: boolean;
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
  pluginConfig?: unknown;
  policy?: ResolvedCodexPluginsPolicy;
  request: CodexPluginRuntimeRequest;
  appCache?: CodexAppInventoryCache;
  appCacheKey?: string;
  appInventoryCacheKey?: string;
  configCwd?: string;
  metadataCache?: CodexPluginMetadataCache;
  startupSearches?: Map<ResolvedCodexPluginPolicy, CodexPluginSearchSnapshot>;
  searchDeadlineMs?: number;
  nowMs?: number;
  suppressAppInventoryRefresh?: boolean;
};

export async function readCodexPluginInventory(
  params: ReadCodexPluginInventoryParams,
): Promise<CodexPluginInventory> {
  const policy = params.policy ?? resolveCodexPluginsPolicy(params.pluginConfig);
  if (!policy.enabled) {
    return {
      policy,
      records: [],
      diagnostics: [
        {
          code: "disabled",
          message: "Native Codex plugin support is disabled.",
        },
      ],
    };
  }

  const appInventory = readCachedAppInventory(params);
  const installedPlugins = await readInstalledCodexPluginMetadata({ ...params, policy });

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
    const { marketplaceName, pluginName } = pluginPolicy;
    const installed = findCodexMarketplacePluginSummary(
      installedPlugins,
      marketplaceName,
      pluginName,
    );
    let resolvedPlugin = installed;
    let hasMarketplace =
      !installed &&
      installedPlugins.marketplaces.some((marketplace) =>
        marketplaceMatchesConfiguredName(marketplace.name, marketplaceName),
      );
    if (
      !installed &&
      pluginPolicy.enabled &&
      marketplaceName !== CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME
    ) {
      // A full plugin/list can exceed the transport limit and disconnect every
      // pending request. Keep startup scoped to the configured identity, even on a miss.
      const search =
        params.startupSearches?.get(pluginPolicy) ??
        (await searchCodexPluginMetadata(
          params,
          pluginPolicy,
          hasMarketplace && installedPlugins.marketplaceLoadErrors.length === 0,
        ));
      params.startupSearches?.set(pluginPolicy, search);
      if (search.failure) {
        diagnostics.push({
          code: "plugin_search_failed",
          plugin: pluginPolicy,
          message: `Codex plugin search for ${pluginName} in ${marketplaceName} was ${search.failure}. OpenClaw skipped this plugin.`,
        });
        continue;
      }
      hasMarketplace ||= search.hasMarketplace;
      if (search.match) {
        const { plugin, marketplaceName: name, marketplacePath: path } = search.match;
        resolvedPlugin = {
          marketplace: marketplaceRef({ name, path }, marketplaceName),
          summary: { ...plugin, enabled: false },
        };
      }
    }
    if (!resolvedPlugin) {
      diagnostics.push({
        code: hasMarketplace ? "plugin_missing" : "marketplace_missing",
        plugin: pluginPolicy,
        message: hasMarketplace
          ? `${pluginName} was not found in ${marketplaceName}.`
          : `Codex marketplace ${marketplaceName} was not found.`,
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
    const detail = await readPluginDetail(
      params,
      resolvedPlugin.marketplace,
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
    if (installed && summary.installed && !summary.enabled) {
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
      ...(!installed ? { searchMarketplace: resolvedPlugin.marketplace } : {}),
      summary,
      ...(detail ? { detail } : {}),
      activationRequired:
        pluginPolicy.enabled &&
        (unavailableByMarketplacePolicy || !summary.installed || !summary.enabled),
      authRequired: apps.some((app) => app.needsAuth || !app.accessible),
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
  options: { forceRefetch?: boolean } = {},
): Promise<v2.PluginListResponse> {
  const requestParams = {
    ...(params.configCwd ? { cwds: [params.configCwd] } : {}),
    ...(options.forceRefetch ? { forceRefetch: true } : {}),
  };
  if (!params.metadataCache || !params.appCacheKey) {
    return (await params.request("plugin/list", requestParams)) as v2.PluginListResponse;
  }
  const snapshot = await params.metadataCache.load({
    appCacheKey: params.appCacheKey,
    queryKind: "curated-global",
    requestParams,
    request: async (method, listedParams) =>
      (await params.request(method, listedParams)) as v2.PluginListResponse,
    // Upstream can fail open to local-only results when fetching remote
    // catalogs. Never settle a negative without the requested marketplace.
    cacheable: (response: v2.PluginListResponse) =>
      response.marketplaces.some((marketplace) => isOpenAiCuratedMarketplaceName(marketplace.name)),
  });
  return snapshot.response;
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
  params: ReadCodexPluginInventoryParams & { policy: ResolvedCodexPluginsPolicy },
): Promise<v2.PluginInstalledResponse> {
  const requestParams = (
    params.configCwd ? { cwds: [params.configCwd] } : {}
  ) satisfies v2.PluginInstalledParams;
  const request = () => requestInstalledCodexPlugins(params.request, requestParams);
  if (!params.metadataCache || !params.appCacheKey) {
    return request();
  }
  const snapshot = await params.metadataCache.load({
    appCacheKey: params.appCacheKey,
    queryKind: "installed",
    requestParams,
    request,
    cacheable: (response) =>
      params.policy.pluginPolicies.every((pluginPolicy) => {
        if (!pluginPolicy.enabled && !params.policy.allowAllPlugins) {
          return true;
        }
        return Boolean(findConfiguredMarketplacePlugin(response, pluginPolicy));
      }),
  });
  return snapshot.response;
}

function isSettledMissingPluginPolicy(params: {
  pluginPolicy: ResolvedCodexPluginPolicy;
  metadataCache: CodexPluginMetadataCache;
  appCacheKey: string;
  configCwd?: string;
}): boolean {
  const { appCacheKey, configCwd, metadataCache, pluginPolicy } = params;
  const installed = metadataCache.read(
    appCacheKey,
    "installed",
    configCwd ? { cwds: [configCwd] } : {},
  );
  if (installed && findConfiguredMarketplacePlugin(installed.response, pluginPolicy)) {
    return false;
  }
  if (pluginPolicy.marketplaceName === CODEX_PLUGINS_WORKSPACE_MARKETPLACE_NAME) {
    return Boolean(installed);
  }
  const search = metadataCache.read(
    appCacheKey,
    "search",
    pluginSearchParams(pluginPolicy, configCwd),
    pluginPolicy.marketplaceName,
  );
  return Boolean(search && !search.response.match);
}

function pluginSearchParams(
  { pluginName, marketplaceName }: ResolvedCodexPluginPolicy,
  configCwd?: string,
): v2.PluginSearchParams {
  const suffix = `@${marketplaceName}`;
  const scope = isOpenAiCuratedMarketplaceName(marketplaceName)
    ? "global"
    : marketplaceName === "created-by-me-remote"
      ? "personal"
      : marketplaceName.startsWith("workspace-shared-with-me")
        ? "workspace"
        : undefined;
  return {
    searchTerm: pluginName.endsWith(suffix) ? pluginName.slice(0, -suffix.length) : pluginName,
    limit: PLUGIN_SEARCH_PAGE_LIMIT,
    ...(scope ? { scope } : {}),
    ...(configCwd ? { cwds: [configCwd] } : {}),
  };
}

async function searchCodexPluginMetadata(
  params: ReadCodexPluginInventoryParams,
  policy: ResolvedCodexPluginPolicy,
  knownMarketplace: boolean,
): Promise<CodexPluginSearchSnapshot> {
  const requestParams = pluginSearchParams(policy, params.configCwd);
  const request = async (): Promise<CodexPluginSearchSnapshot> => {
    const seen = new Set<string>();
    let cursor: string | undefined;
    let hasMarketplace = false;
    let match: CodexPluginSearchSnapshot["match"];
    for (let page = 0; page < PLUGIN_SEARCH_MAX_PAGES; page++) {
      let response: unknown;
      try {
        response = await params.request("plugin/search", {
          ...requestParams,
          ...(cursor ? { cursor } : {}),
        });
      } catch {
        return { hasMarketplace, failure: "unavailable" };
      }
      const parsed = pluginSearchPage.safeParse(response);
      if (!parsed.success) {
        return { hasMarketplace, failure: "incomplete" };
      }
      const { data, nextCursor } = parsed.data;
      for (const result of data) {
        if (!marketplaceMatchesConfiguredName(result.marketplaceName, policy.marketplaceName)) {
          continue;
        }
        hasMarketplace = true;
        const { plugin, marketplaceName, marketplacePath } = result;
        if (
          plugin.id !== requestParams.searchTerm &&
          pluginNameFromPluginId(plugin.id, marketplaceName) !== requestParams.searchTerm
        ) {
          continue;
        }
        if (match) {
          return { hasMarketplace, failure: "ambiguous" };
        }
        const source = marketplacePath === null ? plugin.remotePluginId : marketplacePath;
        if (!source?.trim()) {
          return { hasMarketplace, failure: "incomplete" };
        }
        match = result;
      }
      if (nextCursor === null) {
        return { hasMarketplace, match };
      }
      if (!nextCursor.trim() || seen.has(nextCursor)) {
        break;
      }
      seen.add(nextCursor);
      cursor = nextCursor;
    }
    return { hasMarketplace, failure: "incomplete" };
  };
  if (!params.metadataCache || !params.appCacheKey) {
    return request();
  }
  const pending = params.metadataCache
    .load({
      appCacheKey: params.appCacheKey,
      queryKind: "search",
      requestParams,
      catalogScope: policy.marketplaceName,
      request,
      cacheable: (response) => knownMarketplace || response.hasMarketplace,
    })
    .then((snapshot) => snapshot.response);
  if (params.searchDeadlineMs === undefined) {
    return pending;
  }
  try {
    return await withTimeout(
      pending,
      Math.max(1, params.searchDeadlineMs - performance.now()),
      "Codex plugin search deadline elapsed",
    );
  } catch {
    return { hasMarketplace: false, failure: "incomplete" };
  }
}

function readCachedAppInventory(
  params: ReadCodexPluginInventoryParams,
): CodexAppInventoryCacheRead | undefined {
  if (!params.appCache || !params.appCacheKey) {
    return undefined;
  }
  const request: CodexAppInventoryRequest = async (method, requestParams) =>
    (await params.request(method, requestParams)) as CodexAppServerRequestResult<typeof method>;
  return params.appCache.read({
    key: params.appInventoryCacheKey ?? params.appCacheKey,
    request,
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
  if (marketplace.remoteMarketplaceName && !summary.remotePluginId) {
    diagnostics.push({
      code: "plugin_detail_unavailable",
      plugin: pluginPolicy,
      message: `${pluginPolicy.pluginName} detail unavailable: Codex did not return a remote plugin id.`,
    });
    return undefined;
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
    diagnostics.push({
      code: "plugin_detail_unavailable",
      plugin: pluginPolicy,
      message: `${pluginPolicy.pluginName} detail unavailable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
    return undefined;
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
  const installedApps = params.appInventory?.snapshot?.installedApps ?? [];
  return detailApps
    .map((app) => {
      const info = findCodexAppById(appInfos, app.id);
      if (!info) {
        return {
          id: app.id,
          name: app.name,
          accessible: false,
          enabled: false,
          needsAuth: true,
        };
      }
      return Object.assign(
        toCodexPluginOwnedAccountApp(info, findCodexAppById(installedApps, info.id)),
        { name: app.name },
      );
    })
    .toSorted((left, right) => left.id.localeCompare(right.id));
}

export function toCodexPluginOwnedAccountApp(
  app: CodexAppInventorySnapshot["apps"][number],
  installedApp: v2.InstalledApp | undefined,
): CodexPluginOwnedApp {
  return {
    id: app.id,
    name: app.name,
    accessible: true,
    enabled: installedApp?.enabled ?? false,
    // Modern plugin summaries carry no auth bit; account-authorized
    // app/read metadata is the canonical connector access proof.
    needsAuth: false,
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
    if (!marketplaceMatchesConfiguredName(marketplace.name, plugin.marketplaceName)) {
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
  name: string,
  configuredMarketplaceName: string,
): boolean {
  return isOpenAiCuratedMarketplaceName(configuredMarketplaceName)
    ? isOpenAiCuratedMarketplaceName(name)
    : name === configuredMarketplaceName;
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
  marketplace: Pick<v2.PluginMarketplaceEntry, "name" | "path">,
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
