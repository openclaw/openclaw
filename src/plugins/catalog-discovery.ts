import type {
  PluginCatalogEntry,
  PluginDiscoveryCategory,
  PluginDiscoveryDetail,
  PluginDiscoveryEntry,
  PluginDiscoveryLocalFacts,
  PluginsInspectResult,
  PluginsListResult,
} from "../../packages/gateway-protocol/src/schema/plugins.js";
import { declaredPluginCapabilities } from "../../packages/plugin-package-contract/src/capabilities.js";
import {
  comparePluginCatalogEntries,
  usesPluginCatalogOrder,
} from "../../packages/plugin-package-contract/src/catalog-order.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isDefaultClawHubBaseUrl } from "../infra/clawhub-client.js";
import type {
  ClawHubPluginCatalogEntry,
  ClawHubPluginDetail,
} from "../infra/clawhub-plugin-catalog.js";
import { buildPluginCapabilitySummary } from "./capability-summary.js";
import { emptyInstalledPluginComponents } from "./installed-plugin-components.js";
import { projectPluginOverviewCapabilities } from "./installed-plugin-overview.js";
import type { PluginManifestRecord } from "./manifest-registry.types.js";
import {
  getOfficialExternalPluginCatalogEntryForLegacyNpmPackage,
  resolveOfficialExternalPluginId,
  resolveOfficialExternalPluginInstallSources,
  resolveOfficialExternalPluginLabel,
} from "./official-external-plugin-catalog.js";

const DISCOVERY_ID_PREFIX = "ch_";
const LOCAL_DISCOVERY_ID_PREFIX = "local_";
const DISCOVERY_ID_PAYLOAD = /^[A-Za-z0-9_-]+$/u;

function normalizedAlias(value: string | null | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized || undefined;
}

function indexClawHubPlugins(
  plugins: readonly PluginCatalogEntry[],
): Map<string, PluginCatalogEntry> {
  const index = new Map<string, PluginCatalogEntry>();
  for (const plugin of plugins) {
    const packageName = localClawHubIdentity(plugin);
    const identity = normalizedAlias(packageName);
    if (identity) {
      index.set(identity, plugin);
    }
  }
  return index;
}

function projectLocalFacts(
  plugin: PluginCatalogEntry | undefined,
  mutationAllowed: boolean,
  remoteInstallable = true,
): PluginDiscoveryLocalFacts {
  if (!plugin) {
    return {
      present: false,
      installed: false,
      enabled: false,
      state: "not-installed",
      action: mutationAllowed ? "install" : "unavailable",
    };
  }
  return {
    present: true,
    installed: plugin.installed,
    enabled: plugin.enabled,
    state: plugin.state,
    pluginId: plugin.id,
    ...(!plugin.installed && plugin.install ? { install: plugin.install } : {}),
    action: plugin.installed
      ? "manage"
      : mutationAllowed && (remoteInstallable || plugin.install)
        ? "install"
        : "unavailable",
  };
}

function encodeDiscoveryId(prefix: string, identity: string): string {
  const normalized = identity.trim();
  if (!normalized) {
    throw new Error("Cannot encode an empty plugin discovery identity.");
  }
  return `${prefix}${Buffer.from(normalized, "utf8").toString("base64url")}`;
}

export function encodePluginDiscoveryId(packageName: string): string {
  const normalized = packageName.trim();
  if (!normalized) {
    throw new Error("Cannot encode an empty ClawHub package identity.");
  }
  return encodeDiscoveryId(DISCOVERY_ID_PREFIX, normalized);
}

function encodeLocalPluginDiscoveryId(identity: string): string {
  return encodeDiscoveryId(LOCAL_DISCOVERY_ID_PREFIX, identity);
}

export function pluginCatalogId(plugin: Pick<PluginCatalogEntry, "id" | "clawhubPackage">): string {
  return plugin.clawhubPackage
    ? encodePluginDiscoveryId(plugin.clawhubPackage)
    : encodeLocalPluginDiscoveryId(plugin.id);
}

export function resolvePluginDiscoveryIdentity(
  id: string,
): { origin: "clawhub" | "local"; identity: string } | undefined {
  const prefix = id.startsWith(DISCOVERY_ID_PREFIX)
    ? DISCOVERY_ID_PREFIX
    : id.startsWith(LOCAL_DISCOVERY_ID_PREFIX)
      ? LOCAL_DISCOVERY_ID_PREFIX
      : undefined;
  if (!prefix) {
    return undefined;
  }
  const payload = id.slice(prefix.length);
  if (!payload || !DISCOVERY_ID_PAYLOAD.test(payload)) {
    return undefined;
  }
  try {
    const identity = Buffer.from(payload, "base64url").toString("utf8");
    const encoded = encodeDiscoveryId(prefix, identity);
    return encoded === id
      ? { origin: prefix === DISCOVERY_ID_PREFIX ? "clawhub" : "local", identity }
      : undefined;
  } catch {
    return undefined;
  }
}

export function joinClawHubPluginCatalog(params: {
  remote: readonly ClawHubPluginCatalogEntry[];
  categories?: readonly PluginDiscoveryCategory[];
  local: PluginsListResult;
  registry?: string;
  allowRetiredReplacement?: boolean;
  useInstalledInventoryId?: boolean;
  includeBundledOnly?: boolean;
  intent?: "all" | "bundled" | "trending" | "official" | "updated" | "featured";
  category?: string;
  capabilityFilter?: {
    slugs: readonly string[];
    manifests: ReadonlyMap<string, Pick<PluginManifestRecord, "artifactContracts">>;
  };
  query?: string;
  cursor?: string;
}): PluginDiscoveryEntry[] {
  const localIndex = indexClawHubPlugins(params.local.plugins);
  const allowRetiredReplacement =
    params.allowRetiredReplacement !== false && isDefaultClawHubBaseUrl(params.registry);
  const replacementIds = new Set<string>();
  const filter = params.capabilityFilter;
  const matches = (id: string) => {
    if (!filter) {
      return true;
    }
    const declared = declaredPluginCapabilities(filter.manifests.get(id)?.artifactContracts);
    return filter.slugs.every((slug) => declared.includes(slug));
  };
  const remote = params.remote.map((plugin) => {
    const localPlugin = localIndex.get(normalizedAlias(plugin.packageName) ?? "");
    const replacement =
      localPlugin?.installed || !allowRetiredReplacement
        ? undefined
        : resolveRetiredClawHubReplacement(plugin, params.local);
    if (replacement) {
      replacementIds.add(replacement.id);
      return projectRetiredClawHubReplacement(
        plugin,
        replacement,
        params.local,
        params.useInstalledInventoryId === true,
        params.categories,
      );
    }
    const categories = [
      ...new Set([...plugin.categories, ...(localPlugin?.capabilityCategories ?? [])]),
    ];
    const local = projectLocalFacts(localPlugin, params.local.mutationAllowed);
    if (localPlugin?.installed && !matches(localPlugin.id)) {
      local.publishedOnlyCapabilityMatch = true;
    }
    return {
      id: encodePluginDiscoveryId(plugin.packageName),
      catalog: {
        name: plugin.displayName,
        packageName: plugin.packageName,
        ...(plugin.summary ? { summary: plugin.summary } : {}),
        family: plugin.family,
        ...(plugin.ownerHandle ? { author: plugin.ownerHandle } : {}),
        official: plugin.isOfficial,
        categories,
        ...categoryPriorityFacts(plugin.packageName, categories, params.categories),
        ...(plugin.iconUrl ? { imageUrl: plugin.iconUrl } : {}),
        ...(plugin.latestVersion ? { latestVersion: plugin.latestVersion } : {}),
        ...(plugin.downloads !== undefined ? { downloads: plugin.downloads } : {}),
        ...(plugin.installs !== undefined ? { installs: plugin.installs } : {}),
        ...(plugin.verificationTier ? { verificationTier: plugin.verificationTier } : {}),
        ...(plugin.featured !== undefined ? { featured: plugin.featured } : {}),
        ...(plugin.trending !== undefined ? { trending: plugin.trending } : {}),
        ...(plugin.featuredRank !== undefined ? { featuredRank: plugin.featuredRank } : {}),
        ...(plugin.trendingRank !== undefined ? { trendingRank: plugin.trendingRank } : {}),
        publishedToClawHub: true,
      },
      local,
    };
  });
  if ((!params.includeBundledOnly && params.intent !== "all") || params.cursor) {
    return remote;
  }
  const publishedPackages = new Set(
    params.remote.map((plugin) => normalizedAlias(plugin.packageName)),
  );
  const query = normalizedAlias(params.query)?.normalize("NFC");
  const localOnly = params.local.plugins
    .filter(
      (plugin) =>
        matches(plugin.id) &&
        !replacementIds.has(plugin.id) &&
        !publishedPackages.has(normalizedAlias(localClawHubIdentity(plugin))) &&
        ((params.intent === "all" &&
          plugin.installed &&
          (!params.categories ||
            params.query?.trim() ||
            plugin.capabilityCategories?.some(
              (category) => !params.category || category === params.category,
            ))) ||
          (params.includeBundledOnly &&
            plugin.origin === "bundled" &&
            (params.intent !== "bundled" || Boolean(filter) || !localClawHubIdentity(plugin)))),
    )
    .filter((plugin) => {
      const categories = localDiscoveryCategories(plugin);
      if (params.category && !categories.includes(params.category)) {
        return false;
      }
      if (!query) {
        return true;
      }
      return [plugin.id, plugin.packageName, plugin.name, plugin.description, ...categories]
        .flatMap((value) => (value ? [value.toLowerCase().normalize("NFC")] : []))
        .some((value) => value.includes(query));
    })
    .toSorted((left, right) => left.name.localeCompare(right.name))
    .map((plugin) =>
      projectLocalDiscoveryEntry(
        plugin,
        params.local.mutationAllowed,
        params.includeBundledOnly && plugin.origin === "bundled",
        params.categories,
      ),
    );
  const joined = [...localOnly, ...remote];
  return !query && usesPluginCatalogOrder(params.intent, params.category)
    ? joined.toSorted((left, right) => comparePluginCatalogEntries(left, right, params.category))
    : joined;
}

function localDiscoveryCategories(plugin: PluginCatalogEntry): string[] {
  return [
    ...new Set([
      ...(plugin.categories ?? (plugin.category ? [plugin.category] : [])),
      ...(plugin.capabilityCategories ?? []),
    ]),
  ];
}

function localClawHubIdentity(plugin: PluginCatalogEntry): string | undefined {
  return (
    plugin.clawhubPackage ??
    (plugin.install?.source === "clawhub" ? plugin.install.packageName : undefined)
  );
}

function resolveRetiredClawHubReplacement(
  remote: ClawHubPluginCatalogEntry,
  local: PluginsListResult,
): PluginCatalogEntry | undefined {
  if (!remote.isOfficial) {
    return undefined;
  }
  const entry = getOfficialExternalPluginCatalogEntryForLegacyNpmPackage(remote.packageName);
  if (!entry?.name) {
    return undefined;
  }
  const id = resolveOfficialExternalPluginId(entry);
  const [source] = resolveOfficialExternalPluginInstallSources(entry);
  if (!id || source?.source !== "npm" || !source.expectedIntegrity) {
    return undefined;
  }
  const packageName = entry.name;
  return (
    local.plugins.find((plugin) => plugin.id === id && plugin.packageName === packageName) ?? {
      id,
      packageName,
      name: resolveOfficialExternalPluginLabel(entry),
      ...(entry.description ? { description: entry.description } : {}),
      origin: "official",
      installed: false,
      enabled: false,
      state: "not-installed",
      install: { source: "official", pluginId: id },
    }
  );
}

function projectRetiredClawHubReplacement(
  remote: ClawHubPluginCatalogEntry,
  replacement: PluginCatalogEntry,
  local: PluginsListResult,
  useInstalledInventoryId: boolean,
  categories?: readonly PluginDiscoveryCategory[],
): PluginDiscoveryEntry {
  const projected = projectLocalDiscoveryEntry(
    {
      ...replacement,
      categories: [...new Set([...remote.categories, ...localDiscoveryCategories(replacement)])],
    },
    local.mutationAllowed,
    true,
    categories,
  );
  return {
    ...projected,
    id:
      useInstalledInventoryId && replacement.installed
        ? pluginCatalogId(replacement)
        : encodePluginDiscoveryId(remote.packageName),
    catalog: { ...projected.catalog, official: true },
  };
}

function projectLocalDiscoveryEntry(
  plugin: PluginCatalogEntry,
  mutationAllowed: boolean,
  publicationVerified = false,
  categories?: readonly PluginDiscoveryCategory[],
): PluginDiscoveryEntry {
  const clawhubIdentity = localClawHubIdentity(plugin);
  const publishedToClawHub = clawhubIdentity ? true : publicationVerified ? false : undefined;
  const packageName = plugin.clawhubPackage ?? plugin.packageName;
  const official = plugin.origin === "bundled";
  return {
    id: clawhubIdentity
      ? encodePluginDiscoveryId(clawhubIdentity)
      : encodeLocalPluginDiscoveryId(plugin.id),
    catalog: {
      name: plugin.name,
      ...(packageName ? { packageName } : {}),
      ...(plugin.description ? { summary: plugin.description } : {}),
      official,
      ...(official ? { author: "openclaw" } : {}),
      categories: localDiscoveryCategories(plugin),
      ...(official
        ? categoryPriorityFacts(packageName, localDiscoveryCategories(plugin), categories)
        : {}),
      ...(publishedToClawHub !== undefined ? { publishedToClawHub } : {}),
      ...(plugin.version ? { latestVersion: plugin.version } : {}),
    },
    local: projectLocalFacts(plugin, mutationAllowed, false),
  };
}

function categoryPriorityFacts(
  packageName: string | undefined,
  memberships: readonly string[],
  categories: readonly PluginDiscoveryCategory[] = [],
): { categoryRanks?: Record<string, number> } {
  const ranks = categories.flatMap((category) => {
    const rank =
      packageName && memberships.includes(category.slug)
        ? (category.pinnedPackages?.indexOf(packageName) ?? -1)
        : -1;
    return rank >= 0 ? [[category.slug, rank] as const] : [];
  });
  return ranks.length ? { categoryRanks: Object.fromEntries(ranks) } : {};
}

export function findLocalPluginByIdentity(
  local: PluginsListResult,
  identity: string,
  origin: "clawhub" | "local" = "clawhub",
): PluginCatalogEntry | undefined {
  return origin === "local"
    ? local.plugins.find((plugin) => plugin.id === identity)
    : indexClawHubPlugins(local.plugins).get(normalizedAlias(identity) ?? "");
}

export function joinLocalPluginDetail(params: {
  plugin: PluginCatalogEntry;
  local: PluginsListResult;
  inspection?: PluginsInspectResult;
}): { plugin: PluginDiscoveryEntry; detail: PluginDiscoveryDetail } {
  const plugin = projectLocalDiscoveryEntry(params.plugin, params.local.mutationAllowed);
  const inspection = params.inspection;
  const capabilities = inspection?.overview?.capabilities;
  const contracts = { ...capabilities?.contracts };
  if (inspection?.declared.tools.length) {
    contracts.tools = inspection.declared.tools;
  }
  return {
    plugin,
    detail: {
      origin: "local",
      ...(plugin.catalog.official
        ? { author: { handle: "openclaw", displayName: "OpenClaw", official: true } }
        : inspection?.overview?.publisherName
          ? { author: { displayName: inspection.overview.publisherName } }
          : {}),
      ...(params.plugin.packageName ? { packageName: params.plugin.packageName } : {}),
      topics: [],
      ...(params.plugin.recommendedPrompts !== undefined
        ? { recommendedPrompts: params.plugin.recommendedPrompts }
        : inspection?.overview?.recommendedPrompts !== undefined
          ? { recommendedPrompts: inspection.overview.recommendedPrompts }
          : {}),
      ...(inspection?.overview?.readme ? { readme: inspection.overview.readme } : {}),
      ...(inspection?.overview?.repositoryUrl
        ? { repositoryUrl: inspection.overview.repositoryUrl }
        : {}),
      ...(inspection?.overview?.documentationUrl
        ? { documentationUrl: inspection.overview.documentationUrl }
        : {}),
      ...(Object.keys(contracts).length ? { contracts } : {}),
      ...(capabilities?.providers.length ? { providers: capabilities.providers } : {}),
      ...(capabilities?.channels.length ? { channels: capabilities.channels } : {}),
      ...(capabilities?.ui !== undefined ? { uiCapabilities: capabilities.ui } : {}),
      configuration: [],
      mcpServers: inspection?.components.mcpServers ?? [],
      skills: (inspection?.components.skills ?? []).map((name) => ({ name })),
      versions: [],
      selectedRelease: null,
      downloadability: {
        status: "unknown",
        reason: "Local metadata does not establish ClawHub release downloadability.",
      },
    },
  };
}

export function joinClawHubPluginDetail(params: {
  remote: ClawHubPluginDetail;
  local: PluginsListResult;
  allowRetiredReplacement?: boolean;
}): { plugin: PluginDiscoveryEntry; detail: PluginDiscoveryDetail } {
  const { remote, local } = params;
  const replacement =
    params.allowRetiredReplacement &&
    isDefaultClawHubBaseUrl(remote.registry) &&
    !findLocalPluginByIdentity(local, remote.packageName)?.installed
      ? resolveRetiredClawHubReplacement(remote, local)
      : undefined;
  if (replacement) {
    return {
      ...joinLocalPluginDetail({ plugin: replacement, local }),
      plugin: projectRetiredClawHubReplacement(remote, replacement, local, false),
    };
  }
  const [plugin] = joinClawHubPluginCatalog({
    remote: [remote],
    local,
    allowRetiredReplacement: false,
  });
  if (!plugin) {
    throw new Error("ClawHub returned no plugin detail.");
  }
  const detail: PluginDiscoveryDetail = {
    origin: "clawhub",
    packageName: params.remote.packageName,
    registry: params.remote.registry,
    tags: params.remote.tags,
    selectedRelease: params.remote.selectedRelease,
    downloadability: params.remote.downloadability,
    metadata: params.remote.metadata,
    ...(params.remote.owner ? { author: params.remote.owner } : {}),
    topics: params.remote.topics,
    ...(params.remote.createdAt !== undefined ? { createdAt: params.remote.createdAt } : {}),
    ...(params.remote.updatedAt !== undefined ? { updatedAt: params.remote.updatedAt } : {}),
    ...(params.remote.readme ? { readme: params.remote.readme } : {}),
    ...(params.remote.repositoryUrl ? { repositoryUrl: params.remote.repositoryUrl } : {}),
    ...(params.remote.documentationUrl ? { documentationUrl: params.remote.documentationUrl } : {}),
    ...(params.remote.compatibility ? { compatibility: params.remote.compatibility } : {}),
    ...(params.remote.contracts ? { contracts: params.remote.contracts } : {}),
    ...(params.remote.providers ? { providers: params.remote.providers } : {}),
    ...(params.remote.channels ? { channels: params.remote.channels } : {}),
    ...(params.remote.uiCapabilities !== undefined
      ? { uiCapabilities: params.remote.uiCapabilities }
      : {}),
    ...(params.remote.recommendedPrompts !== undefined
      ? { recommendedPrompts: params.remote.recommendedPrompts }
      : {}),
    configuration: params.remote.configFields,
    mcpServers: params.remote.mcpServers,
    ...(params.remote.mcpServerDetails ? { mcpServerDetails: params.remote.mcpServerDetails } : {}),
    skills: params.remote.skills,
    versions: params.remote.versions,
    ...(params.remote.verification ? { verification: params.remote.verification } : {}),
    ...(params.remote.security ? { security: params.remote.security } : {}),
  };
  return { plugin, detail };
}

export function projectClawHubPluginInspection(params: {
  remote: ClawHubPluginDetail;
  local: PluginsListResult;
  config: OpenClawConfig;
}): PluginsInspectResult {
  const { remote, local, config } = params;
  const localPlugin = findLocalPluginByIdentity(local, remote.packageName);
  const installedPlugin = localPlugin?.installed ? localPlugin : undefined;
  const runtimePlugin = remote.runtimeId
    ? findLocalPluginByIdentity(
        { ...local, plugins: local.plugins.filter((plugin) => plugin.id === remote.runtimeId) },
        remote.packageName,
      )
    : undefined;
  const summary = buildPluginCapabilitySummary({
    manifest: {
      contracts: remote.contracts,
      channels: remote.channels,
      providers: remote.providers,
      mcpServers: Object.fromEntries(remote.mcpServers.map((name) => [name, {}])),
      skills: remote.skills.map((skill) => skill.name),
    },
    origin: "global",
    entryConfig: runtimePlugin?.installed ? config.plugins?.entries?.[runtimePlugin.id] : undefined,
    conversationAccessAccepted: "if-declared",
  });
  const catalog = joinClawHubPluginDetail({ remote, local });
  return {
    ok: true,
    plugin: {
      id: installedPlugin?.id ?? catalog.plugin.id,
      name: remote.displayName,
      ...(remote.selectedRelease ? { version: remote.selectedRelease.version } : {}),
      ...(remote.summary ? { description: remote.summary } : {}),
      origin: "clawhub",
      installed: Boolean(installedPlugin),
      enabled: installedPlugin?.enabled ?? false,
    },
    source: {
      kind: "clawhub",
      packageName: remote.packageName,
    },
    ...summary,
    declaredSurfaceStatus: remote.metadata.manifest === "available" ? "partial" : "unavailable",
    components: emptyInstalledPluginComponents(),
    overview: {
      ...(remote.recommendedPrompts !== undefined
        ? { recommendedPrompts: remote.recommendedPrompts }
        : {}),
      ...(remote.metadata.manifest === "available"
        ? {
            capabilities: projectPluginOverviewCapabilities(
              summary.declared,
              remote.uiCapabilities,
            ),
          }
        : {}),
      ...(remote.readme ? { readme: remote.readme } : {}),
      ...(remote.repositoryUrl ? { repositoryUrl: remote.repositoryUrl } : {}),
      ...(remote.documentationUrl ? { documentationUrl: remote.documentationUrl } : {}),
      ...(remote.owner?.displayName ? { publisherName: remote.owner.displayName } : {}),
    },
    ...(remote.trust ? { trust: remote.trust } : {}),
    catalog,
  };
}
