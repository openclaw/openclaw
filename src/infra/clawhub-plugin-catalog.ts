import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type {
  ClawHubDownloadability,
  ClawHubSelectedRelease,
} from "../../packages/gateway-protocol/src/schema/clawhub-listing.js";
import type {
  PluginDiscoveryDetail,
  PluginDiscoveryCategory,
  PluginsCatalogBrowseResult,
  PluginInstallTrust,
} from "../../packages/gateway-protocol/src/schema/plugins.js";
import {
  declaredPluginCapabilities,
  isPluginCapabilityDefinition,
  parsePluginCapabilities,
} from "../../packages/plugin-package-contract/src/capabilities.js";
import { usesPluginCatalogOrder } from "../../packages/plugin-package-contract/src/catalog-order.js";
import { validatePluginCategories } from "../../packages/plugin-package-contract/src/index.js";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { normalizeCatalogIconUrl } from "../plugins/catalog-icon-registry.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { monotonicDeadlineAfter, remainingMonotonicMs } from "../shared/monotonic-time.js";
import { isCanonicalClawHubPackageName } from "../templates/schema-portability.js";
import {
  ClawHubRequestError,
  fetchClawHubJson,
  isClawHubTelemetryDisabled,
  isDefaultClawHubBaseUrl,
  readClawHubNonEmptyStringFields,
  readClawHubStringArrayField,
  readClawHubStringField,
  readRequiredClawHubBooleanField as readRequiredBoolean,
  readRequiredClawHubNumberField,
  readRequiredClawHubStringField,
  resolveClawHubImageUrl,
  resolveClawHubBaseUrl,
  type ClawHubRequestParams,
} from "./clawhub-client.js";
import {
  parseClawHubPluginCapabilities,
  parseClawHubPluginMcpServer,
  parseClawHubPluginCompatibility,
  type ClawHubPluginCompatibility,
  type ClawHubPluginCapabilities,
} from "./clawhub-plugin-manifest.js";
import {
  readClawHubPluginReleaseFacts,
  type ClawHubPluginSecurity,
} from "./clawhub-plugin-release.js";
import { formatErrorMessage } from "./errors.js";
import { createStaleWhileRevalidateCache } from "./stale-while-revalidate-cache.js";

type ClawHubAppConnection = {
  app: { slug: string; name: string; iconUrl?: string };
  connectors: { id: string; name: string; packageName: string; appId: string }[];
};

type ClawHubConnectionEvidence = {
  connections?: ClawHubAppConnection[];
  connectionsIncomplete?: boolean;
};

export type ClawHubPluginCatalogEntry = {
  packageName: string;
  displayName: string;
  family: "code-plugin" | "bundle-plugin";
  summary?: string;
  ownerHandle?: string;
  isOfficial: boolean;
  categories: string[];
  capabilities?: string[] | null;
  latestVersion?: string;
  runtimeId?: string;
  iconUrl?: string;
  downloads?: number;
  installs?: number;
  verificationTier?: string;
  featured?: boolean;
  trending?: boolean;
  featuredRank?: number;
  trendingRank?: number;
};

export type ClawHubPluginDetail = ClawHubPluginCatalogEntry &
  ClawHubPluginCapabilities & {
    owner?: NonNullable<SchemaContract<PluginDiscoveryDetail["author"]>>;
    topics: string[];
    createdAt?: number;
    updatedAt?: number;
    readme?: string;
    repositoryUrl?: string;
    documentationUrl?: string;
    compatibility?: ClawHubPluginCompatibility;
    configFields: SchemaContract<PluginDiscoveryDetail["configuration"]>;
    mcpServers: string[];
    mcpServerDetails?: PluginDiscoveryDetail["mcpServerDetails"];
    skills: SchemaContract<PluginDiscoveryDetail["skills"]>;
    versions: ClawHubPluginVersion[];
    registry: string;
    tags: Record<string, string>;
    selectedRelease: ClawHubSelectedRelease | null;
    downloadability: ClawHubDownloadability;
    metadata: NonNullable<SchemaContract<PluginDiscoveryDetail["metadata"]>>;
    trust?: PluginInstallTrust;
    verification?: ClawHubPluginVerification;
    security?: ClawHubPluginSecurity;
  };

type ClawHubPluginVersion = PluginDiscoveryDetail["versions"][number];

type ClawHubPluginVerification = NonNullable<SchemaContract<PluginDiscoveryDetail["verification"]>>;

export type ClawHubPluginCategory = SchemaContract<PluginDiscoveryCategory>;

export type ClawHubPluginVersionCategories = {
  name: string;
  version: string;
  categories: string[] | null;
};

type ClawHubReadOptions = Pick<
  ClawHubRequestParams,
  "baseUrl" | "token" | "skipAuth" | "timeoutMs" | "signal"
>;

const BARE_ICON_KEY = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const PLUGIN_CATEGORY_ICON_KEYS = new Set([
  "activity",
  "book-open",
  "brain",
  "bot",
  "database",
  "git-branch",
  "globe",
  "message-circle",
  "message-square",
  "mic",
  "monitor",
  "package",
  "palette",
  "shield",
  "wrench",
  "plug",
  "code-xml",
  "server",
  "files",
  "inbox",
  "list-todo",
  "calendar-days",
  "wallet-cards",
  "megaphone",
  "chart-no-axes-combined",
  "workflow",
  "search",
]);

function readOptionalNonNegativeNumber(
  value: Record<string, unknown>,
  field: string,
  context: string,
  kind: "number" | "integer" = "number",
): number | undefined {
  const candidate = value[field];
  if (candidate === undefined || candidate === null) {
    return undefined;
  }
  if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate < 0) {
    throw new Error(`Malformed ClawHub ${context}: expected ${field} to be non-negative.`);
  }
  if (kind === "integer" && !Number.isInteger(candidate)) {
    throw new Error(`Malformed ClawHub ${context}: expected ${field} to be an integer.`);
  }
  return candidate;
}

function readOptionalBoolean(
  value: Record<string, unknown>,
  field: string,
  context: string,
): boolean | undefined {
  return value[field] == null ? undefined : readRequiredBoolean(value, field, context);
}

function isCatalogContractMap(value: unknown): value is Record<string, string[]> {
  return isRecord(value) && Object.values(value).every(isStringArray);
}

function readCatalogCapabilities(value: Record<string, unknown>): string[] | null | undefined {
  if (value.capabilities !== undefined) {
    return isStringArray(value.capabilities) ? value.capabilities : null;
  }
  if (value.contracts === undefined) {
    return undefined;
  }
  return isCatalogContractMap(value.contracts) ? declaredPluginCapabilities(value.contracts) : null;
}

function parseCatalogPackage(
  value: unknown,
  context: string,
  baseUrl?: string,
  includeCapabilities = false,
): ClawHubPluginCatalogEntry {
  if (!isRecord(value)) {
    throw new Error(`Malformed ClawHub ${context}: expected package to be an object.`);
  }
  const family = readRequiredClawHubStringField(value, "family", context);
  if (family !== "code-plugin" && family !== "bundle-plugin") {
    throw new Error(`Malformed ClawHub ${context}: unsupported package family ${family}.`);
  }
  const stats = readOptionalRecord(value, "stats", context);
  const display = readClawHubNonEmptyStringFields(
    value,
    ["summary", "ownerHandle", "latestVersion", "runtimeId"],
    context,
  );
  const icon =
    readClawHubStringField(value, "icon", context) ??
    readClawHubStringField(value, "ownerImage", context);
  const iconUrl = resolveClawHubImageUrl(icon, baseUrl) ?? icon;
  const verificationTier = readClawHubStringField(value, "verificationTier", context);
  const featured = readOptionalBoolean(value, "featured", context);
  const trending = readOptionalBoolean(value, "trending", context);
  const featuredRank = readOptionalNonNegativeNumber(value, "featuredRank", context, "integer");
  const trendingRank = readOptionalNonNegativeNumber(value, "trendingRank", context, "integer");
  const downloads = stats
    ? readOptionalNonNegativeNumber(stats, "downloads", `${context} stats`)
    : undefined;
  const installs = stats
    ? readOptionalNonNegativeNumber(stats, "installs", `${context} stats`)
    : undefined;
  return {
    packageName: readRequiredClawHubStringField(value, "name", context),
    displayName: readRequiredClawHubStringField(value, "displayName", context),
    family,
    isOfficial: readOptionalBoolean(value, "isOfficial", context) === true,
    categories: readClawHubStringArrayField(value, "categories", context) ?? [],
    ...(includeCapabilities ? { capabilities: readCatalogCapabilities(value) } : {}),
    ...display,
    ...(iconUrl ? { iconUrl } : {}),
    ...(verificationTier ? { verificationTier } : {}),
    ...(featured !== undefined ? { featured } : {}),
    ...(trending !== undefined ? { trending } : {}),
    ...(featuredRank !== undefined ? { featuredRank } : {}),
    ...(trendingRank !== undefined ? { trendingRank } : {}),
    ...(downloads !== undefined ? { downloads } : {}),
    ...(installs !== undefined ? { installs } : {}),
  };
}

function parsePluginCategories(value: unknown): ClawHubPluginCategory[] {
  if (!isRecord(value) || !Array.isArray(value.categories)) {
    throw new Error(
      "Malformed ClawHub plugin categories response: expected categories to be an array.",
    );
  }
  const seenSlugs = new Set<string>();
  const seenOrders = new Set<number>();
  const categories = value.categories.map((entry, index): ClawHubPluginCategory => {
    if (!isRecord(entry)) {
      throw new Error(`Malformed ClawHub plugin category ${index}: expected an object.`);
    }
    const slug = readRequiredClawHubStringField(entry, "slug", `plugin category ${index}`);
    const icon = readRequiredClawHubStringField(entry, "icon", `plugin category ${index}`);
    const order = readRequiredClawHubNumberField(entry, "order", `plugin category ${index}`);
    if (!BARE_ICON_KEY.test(icon)) {
      throw new Error(`Malformed ClawHub plugin category ${slug}: invalid icon key.`);
    }
    if (!Number.isInteger(order) || order < 0 || seenSlugs.has(slug) || seenOrders.has(order)) {
      throw new Error(`Malformed ClawHub plugin category ${slug}: duplicate or invalid ordering.`);
    }
    const pinnedPackages = readClawHubStringArrayField(
      entry,
      "pinnedPackages",
      `plugin category ${slug}`,
    );
    if (
      pinnedPackages &&
      (new Set(pinnedPackages).size !== pinnedPackages.length ||
        pinnedPackages.some((name) => !name.trim() || name !== name.trim()))
    ) {
      throw new Error(
        `Malformed ClawHub plugin category ${slug}: duplicate or invalid pinned package.`,
      );
    }
    seenSlugs.add(slug);
    seenOrders.add(order);
    return {
      slug,
      label: readRequiredClawHubStringField(entry, "label", `plugin category ${slug}`),
      description: readRequiredClawHubStringField(entry, "description", `plugin category ${slug}`),
      icon: PLUGIN_CATEGORY_ICON_KEYS.has(icon) ? icon : "package",
      order,
      ...(pinnedPackages ? { pinnedPackages } : {}),
      ...readClawHubNonEmptyStringFields(entry, ["previewCursor"], `plugin category ${slug}`),
    };
  });
  return categories.toSorted((left, right) => left.order - right.order);
}

function readOptionalRecord(
  source: Record<string, unknown>,
  field: string,
  context: string,
): Record<string, unknown> | undefined {
  const value = source[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error(`Malformed ClawHub ${context}: expected ${field} to be an object.`);
  }
  return value;
}

function parseManifest(
  value: Record<string, unknown> | undefined,
): Pick<
  ClawHubPluginDetail,
  | "compatibility"
  | "configFields"
  | "mcpServers"
  | "mcpServerDetails"
  | "skills"
  | keyof ClawHubPluginCapabilities
> {
  if (!value) {
    return { configFields: [], mcpServers: [], skills: [] };
  }
  const { configFields, mcpServers, bundledSkills } = value;
  if (!Array.isArray(configFields) || !Array.isArray(mcpServers) || !Array.isArray(bundledSkills)) {
    throw new Error("Malformed ClawHub plugin manifest summary: expected capability arrays.");
  }
  const compatibility = parseClawHubPluginCompatibility(
    readOptionalRecord(value, "compatibility", "plugin manifest summary"),
    "plugin manifest compatibility",
  );
  const mcpServerDetails = mcpServers.map(parseClawHubPluginMcpServer);
  return {
    ...(compatibility ? { compatibility } : {}),
    ...parseClawHubPluginCapabilities(value),
    configFields: configFields.map((entry, index) => {
      if (!isRecord(entry)) {
        throw new Error(`Malformed ClawHub plugin config field ${index}: expected an object.`);
      }
      const description = readClawHubStringField(
        entry,
        "description",
        `plugin config field ${index}`,
      );
      return Object.assign(
        {
          name: readRequiredClawHubStringField(entry, "name", `plugin config field ${index}`),
          required: readRequiredBoolean(entry, "required", `plugin config field ${index}`),
          sensitive: readRequiredBoolean(entry, "sensitive", `plugin config field ${index}`),
        },
        description ? { description } : {},
      );
    }),
    mcpServers: mcpServerDetails.map(({ name }) => name),
    ...(mcpServerDetails.length ? { mcpServerDetails } : {}),
    skills: bundledSkills.map((entry, index) => {
      if (!isRecord(entry)) {
        throw new Error(`Malformed ClawHub bundled skill ${index}: expected an object.`);
      }
      const description = readClawHubStringField(entry, "description", `bundled skill ${index}`);
      return Object.assign(
        { name: readRequiredClawHubStringField(entry, "name", `bundled skill ${index}`) },
        description ? { description } : {},
      );
    }),
  };
}

function parseVerification(
  value: Record<string, unknown> | undefined,
): ClawHubPluginVerification | undefined {
  if (!value) {
    return undefined;
  }
  const display = readClawHubNonEmptyStringFields(
    value,
    ["summary", "sourceRepo", "sourceCommit", "sourcePath", "scanStatus"],
    "plugin verification",
  );
  return {
    tier: readRequiredClawHubStringField(value, "tier", "plugin verification"),
    ...display,
  };
}

function parseVersions(value: unknown): ClawHubPluginVersion[] {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    throw new Error("Malformed ClawHub plugin versions response: expected items to be an array.");
  }
  return value.items.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`Malformed ClawHub plugin version ${index}: expected an object.`);
    }
    const changelog = readClawHubStringField(entry, "changelog", `plugin version ${index}`);
    return {
      version: readRequiredClawHubStringField(entry, "version", `plugin version ${index}`),
      createdAt: readRequiredClawHubNumberField(entry, "createdAt", `plugin version ${index}`),
      changelog: changelog ?? "",
      tags: readClawHubStringArrayField(entry, "distTags", `plugin version ${index}`) ?? [],
    };
  });
}

function readConnectionId(value: unknown, max: number): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    value === value.trim()
    ? value
    : undefined;
}

function readConnectionDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512) {
    return undefined;
  }
  return truncateUtf16Safe(value.trim().replace(/\s+/gu, " "), 120) || undefined;
}

function readAppConnections(response: Record<string, unknown>): ClawHubConnectionEvidence {
  const evidence: ClawHubConnectionEvidence =
    typeof response.connectionsIncomplete === "boolean"
      ? { connectionsIncomplete: response.connectionsIncomplete }
      : {};
  const value = response.connections;
  if (!Array.isArray(value) || value.length > 1) {
    return evidence;
  }
  if (value.length === 0) {
    return { ...evidence, connections: [] };
  }
  const [entry] = value;
  if (!isRecord(entry) || !isRecord(entry.app) || !Array.isArray(entry.connectors)) {
    return evidence;
  }
  const slug = readConnectionId(entry.app.slug, 160);
  const name = readConnectionDisplayName(entry.app.name);
  if (!slug || !name) {
    return evidence;
  }
  const iconUrl =
    typeof entry.app.iconUrl === "string" ? normalizeCatalogIconUrl(entry.app.iconUrl) : undefined;
  const connectors: ClawHubAppConnection["connectors"] = [];
  const candidates = entry.connectors.slice(0, 5);
  if (candidates.length < entry.connectors.length) {
    evidence.connectionsIncomplete = true;
  }
  for (const item of candidates) {
    if (!isRecord(item)) {
      continue;
    }
    const id = readConnectionId(item.id, 128);
    const connectorName = readConnectionDisplayName(item.name);
    const appId = readConnectionId(item.appId, 256);
    const packageName = readConnectionId(item.packageName, 214);
    if (
      id &&
      connectorName &&
      appId &&
      packageName &&
      isCanonicalClawHubPackageName(packageName) &&
      !connectors.some((other) => other.packageName === packageName)
    ) {
      connectors.push({ id, name: connectorName, packageName, appId });
    }
  }
  if (connectors.length || !entry.connectors.length) {
    evidence.connections = [{ app: { slug, name, ...(iconUrl ? { iconUrl } : {}) }, connectors }];
  }
  return evidence;
}

type CatalogReadParams = ClawHubReadOptions & {
  query?: string;
  searchSource?: "openclaw-control-ui";
  intent?: "all" | "trending" | "official" | "featured";
  officialOnly?: boolean;
  category?: string;
  capabilities?: string;
  cursor?: string;
  limit?: number;
};
type CatalogReadResult = ClawHubConnectionEvidence &
  Pick<
    PluginsCatalogBrowseResult,
    "capabilityFilterIncomplete" | "manualContinuation" | "remoteError" | "retryAfterMs"
  > & {
    items: ClawHubPluginCatalogEntry[];
    categories?: ClawHubPluginCategory[];
    nextCursor?: string;
  };

const capabilityVocabularies = createStaleWhileRevalidateCache<ReadonlySet<string>>({
  maxEntries: 16,
  ttlMs: 300_000,
  errorTtlMs: (error) =>
    error instanceof ClawHubRequestError
      ? error.status === 404
        ? 30_000
        : (error.retryAfterMs ?? 0)
      : 0,
});
const MAX_CAPABILITY_PAGES_PER_READ = 8;
const getCapabilityScanBudgetMs = () => resolveTimeoutMs("infra.capability-scan-budget", 25_000);

async function registryFiltersCapabilities(
  baseUrl: string,
  requested: readonly string[],
  signal?: AbortSignal,
): Promise<{
  status: "supported" | NonNullable<CatalogReadResult["capabilityFilterIncomplete"]>;
  retryAfterMs?: number;
}> {
  try {
    const { value } = await capabilityVocabularies.read(
      baseUrl,
      async () => {
        const response = await fetchClawHubJson<unknown>({
          baseUrl,
          path: "/api/v1/plugins/capabilities",
          skipAuth: true,
          retryTransientReads: false,
          timeoutMs: resolveTimeoutMs("infra.clawhub-plugin-catalog", 4000),
        });
        if (!isRecord(response) || !Array.isArray(response.capabilities)) {
          throw new Error("Malformed ClawHub plugin capability vocabulary.");
        }
        return new Set(
          response.capabilities.flatMap((entry) =>
            isRecord(entry) && isPluginCapabilityDefinition(entry.contractKey, entry.slug)
              ? [entry.slug]
              : [],
          ),
        );
      },
      { allowStale: false, signal },
    );
    return { status: requested.every((slug) => value.has(slug)) ? "supported" : "unsupported" };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ClawHubRequestError && error.status === 429) {
      return { status: "unavailable", retryAfterMs: error.retryAfterMs ?? 0 };
    }
    return {
      status:
        error instanceof ClawHubRequestError && error.status === 404
          ? "unsupported"
          : "unavailable",
    };
  }
}

export async function fetchClawHubPluginCatalog(
  params: CatalogReadParams,
): Promise<CatalogReadResult> {
  const requested = parsePluginCapabilities(params.capabilities);
  if (!requested.length) {
    return fetchClawHubPluginCatalogPage({ ...params, capabilities: undefined });
  }
  const baseUrl = resolveClawHubBaseUrl(params.baseUrl);
  const capabilities = requested.join(",");
  const caller = params.signal ?? getAsyncWorkSignal();
  caller?.throwIfAborted();
  const deadline = monotonicDeadlineAfter(getCapabilityScanBudgetMs());
  const budget = new AbortController();
  const signal = caller ? AbortSignal.any([caller, budget.signal]) : budget.signal;
  let completed: CatalogReadResult | undefined;
  let invalidDeclaration = false;
  let support: Awaited<ReturnType<typeof registryFiltersCapabilities>> | undefined;

  function project(page: CatalogReadResult, manual: boolean): CatalogReadResult {
    const items = page.items.filter(({ capabilities: declared }) =>
      declared === undefined
        ? support?.status === "supported"
        : declared !== null && requested.every((slug) => declared.includes(slug)),
    );
    const verification = invalidDeclaration
      ? "unavailable"
      : (support?.status ??
        (page.items.some((item) => item.capabilities === undefined) ? "unavailable" : undefined));
    return {
      ...page,
      items,
      ...(verification && verification !== "supported"
        ? { capabilityFilterIncomplete: verification }
        : {}),
      ...(support?.retryAfterMs !== undefined ? { retryAfterMs: support.retryAfterMs } : {}),
      ...(manual && page.nextCursor ? { manualContinuation: true } : {}),
    };
  }

  function checkpoint(): CatalogReadResult | undefined {
    if (completed) {
      return project(completed, true);
    }
    return params.cursor
      ? { items: [], nextCursor: params.cursor, manualContinuation: true }
      : undefined;
  }

  return await raceWithTimeout(
    async () => {
      const visited = new Set<string>();
      let cursor = params.cursor;
      for (let page = 1; ; page++) {
        signal.throwIfAborted();
        if (cursor) {
          visited.add(cursor);
        }
        const { nextCursor, ...result } = await fetchClawHubPluginCatalogPage({
          ...params,
          baseUrl,
          capabilities,
          cursor,
          signal,
        });
        signal.throwIfAborted();
        const next = nextCursor && !visited.has(nextCursor) ? nextCursor : undefined;
        completed = { ...result, ...(next ? { nextCursor: next } : {}) };
        invalidDeclaration ||= result.items.some((item) => item.capabilities === null);
        if (!support && result.items.some((item) => item.capabilities === undefined)) {
          support = await registryFiltersCapabilities(baseUrl, requested, signal);
        }
        const stopScan =
          support?.retryAfterMs !== undefined ||
          page >= MAX_CAPABILITY_PAGES_PER_READ ||
          remainingMonotonicMs(deadline) <= 0;
        const filtered = project(completed, stopScan);
        if (filtered.items.length || !next || stopScan) {
          return filtered;
        }
        cursor = next;
      }
    },
    getCapabilityScanBudgetMs(),
    (): CatalogReadResult => {
      caller?.throwIfAborted();
      const error = new Error("ClawHub capability scan exceeded its 25-second reply budget.");
      budget.abort(error);
      const saved = checkpoint();
      if (!saved) {
        throw error;
      }
      return saved;
    },
    { ref: false, signal: caller },
  ).catch((error: unknown) => {
    caller?.throwIfAborted();
    const saved = checkpoint();
    const retryAfterMs = error instanceof ClawHubRequestError ? error.retryAfterMs : undefined;
    if (!saved && retryAfterMs === undefined) {
      throw error;
    }
    return {
      ...(saved ?? { items: [] }),
      remoteError: formatErrorMessage(error),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  });
}

async function fetchClawHubPluginCatalogPage(
  params: CatalogReadParams,
): Promise<CatalogReadResult> {
  const query = params.query?.trim();
  const shared = {
    baseUrl: params.baseUrl,
    token: params.token,
    skipAuth: params.skipAuth,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  };
  if (query) {
    const searchSource = isClawHubTelemetryDisabled() ? undefined : params.searchSource;
    const value = await fetchClawHubJson<unknown>({
      ...shared,
      path: "/api/v1/plugins/search",
      retryTransientReads: searchSource === undefined,
      search: {
        q: query,
        searchSource,
        category: params.category,
        capabilities: params.capabilities,
        isOfficial: params.officialOnly || params.intent === "official" ? "true" : undefined,
        limit: params.limit ? String(params.limit) : undefined,
      },
    });
    const baseUrl = params.baseUrl;
    if (!isRecord(value) || !Array.isArray(value.results)) {
      throw new Error("Malformed ClawHub plugin search response: expected results to be an array.");
    }
    return {
      ...readAppConnections(value),
      items: value.results.map((result, index) => {
        if (!isRecord(result)) {
          throw new Error(`Malformed ClawHub plugin search result ${index}: expected an object.`);
        }
        return parseCatalogPackage(
          result.package,
          `plugin search result ${index}`,
          baseUrl,
          Boolean(params.capabilities),
        );
      }),
    };
  }
  const intent = params.intent ?? "all";
  const legacyOfficialCursor = intent === "official" && params.cursor?.startsWith("pkgplugins:");
  const curatedCategory =
    Boolean(params.category) &&
    !legacyOfficialCursor &&
    usesPluginCatalogOrder(intent, params.category);
  const value = await fetchClawHubJson<unknown>({
    ...shared,
    skipAuth:
      params.skipAuth ??
      (intent === "all" &&
        Boolean(params.category) &&
        !params.token &&
        isDefaultClawHubBaseUrl(params.baseUrl)),
    path: "/api/v1/plugins",
    search: {
      category: params.category,
      capabilities: params.capabilities,
      cursor: params.cursor,
      featured: params.intent === "featured" ? "true" : undefined,
      isOfficial: params.officialOnly || params.intent === "official" ? "true" : undefined,
      curated: curatedCategory ? "true" : undefined,
      sort:
        params.intent === "featured"
          ? undefined
          : params.intent === "trending"
            ? "trending"
            : "downloads",
      limit: params.limit ? String(params.limit) : undefined,
    },
  });
  const baseUrl = params.baseUrl;
  if (!isRecord(value) || !Array.isArray(value.items)) {
    throw new Error("Malformed ClawHub plugin catalog response: expected items to be an array.");
  }
  const nextCursor = readClawHubStringField(value, "nextCursor", "plugin catalog response");
  return {
    items: value.items.map((item, index) =>
      parseCatalogPackage(
        item,
        `plugin catalog item ${index}`,
        baseUrl,
        Boolean(params.capabilities),
      ),
    ),
    ...(nextCursor ? { nextCursor } : {}),
    ...(value.categories !== undefined ? { categories: parsePluginCategories(value) } : {}),
  };
}

export async function fetchClawHubPluginOverview(
  options: ClawHubReadOptions = {},
): Promise<{ items: ClawHubPluginCatalogEntry[]; categories: ClawHubPluginCategory[] }> {
  const value = await fetchClawHubJson<unknown>({
    ...options,
    skipAuth: options.skipAuth ?? (!options.token && isDefaultClawHubBaseUrl(options.baseUrl)),
    path: "/api/v1/plugins/overview",
    search: { previewCursors: "true" },
  });
  if (!isRecord(value) || !Array.isArray(value.items)) {
    throw new Error("Malformed ClawHub plugin overview response: expected items to be an array.");
  }
  return {
    items: value.items.map((item, index) =>
      parseCatalogPackage(item, `plugin overview item ${index}`, options.baseUrl),
    ),
    categories: parsePluginCategories(value),
  };
}

export async function fetchClawHubPluginCategories(
  options: ClawHubReadOptions = {},
): Promise<ClawHubPluginCategory[]> {
  const value = await fetchClawHubJson<unknown>({
    ...options,
    skipAuth: options.skipAuth ?? (!options.token && isDefaultClawHubBaseUrl(options.baseUrl)),
    path: "/api/v1/plugins/categories",
  });
  return parsePluginCategories(value);
}

export async function fetchClawHubPluginVersionCategories(
  params: ClawHubReadOptions & {
    packages: ReadonlyArray<{ name: string; version: string }>;
  },
): Promise<ClawHubPluginVersionCategories[]> {
  if (params.packages.length === 0) {
    return [];
  }
  if (params.packages.length > 200) {
    throw new Error("ClawHub plugin category batch cannot exceed 200 packages.");
  }
  const value = await fetchClawHubJson<unknown>({
    ...params,
    method: "POST",
    path: "/api/v1/packages/categories:batch",
    json: { packages: params.packages },
  });
  if (!isRecord(value) || !Array.isArray(value.packages)) {
    throw new Error(
      "Malformed ClawHub plugin category batch response: expected packages to be an array.",
    );
  }
  return value.packages.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`Malformed ClawHub plugin category batch item ${index}: expected an object.`);
    }
    const rawCategories = entry.categories;
    let categories: string[] | null;
    if (rawCategories === null) {
      categories = null;
    } else {
      const validation = validatePluginCategories(rawCategories);
      if (!validation.ok || !validation.categories) {
        throw new Error(
          `Malformed ClawHub plugin category batch item ${index}: expected categories to be a string array or null.`,
        );
      }
      categories = validation.categories;
    }
    return {
      name: readRequiredClawHubStringField(entry, "name", `plugin category batch item ${index}`),
      version: readRequiredClawHubStringField(
        entry,
        "version",
        `plugin category batch item ${index}`,
      ),
      categories,
    };
  });
}

export async function fetchClawHubPluginDetail(
  params: ClawHubReadOptions & { packageName: string; version?: string },
): Promise<ClawHubPluginDetail> {
  const value = await fetchClawHubJson<unknown>({
    ...params,
    path: `/api/v1/packages/${encodeURIComponent(params.packageName)}/detail`,
    search: { version: params.version },
  });
  if (!isRecord(value)) {
    throw new Error("Malformed ClawHub plugin detail response: expected an object.");
  }
  if (!isRecord(value.package)) {
    throw new Error("Malformed ClawHub plugin detail response: expected package to be an object.");
  }
  const catalog = parseCatalogPackage(value.package, "plugin detail", params.baseUrl);
  if (catalog.packageName !== params.packageName.trim().toLowerCase()) {
    throw new Error("ClawHub returned a different plugin package identity.");
  }
  const tagsRecord = readOptionalRecord(value.package, "tags", "plugin detail") ?? {};
  const tags = Object.fromEntries(
    Object.keys(tagsRecord).map((tag) => [
      tag,
      readRequiredClawHubStringField(tagsRecord, tag, "plugin tags"),
    ]),
  );
  const topics = readClawHubStringArrayField(value.package, "topics", "plugin detail") ?? [];
  const createdAt = readOptionalNonNegativeNumber(value.package, "createdAt", "plugin detail");
  const updatedAt = readOptionalNonNegativeNumber(value.package, "updatedAt", "plugin detail");
  const packageCompatibility = parseClawHubPluginCompatibility(
    readOptionalRecord(value.package, "compatibility", "plugin detail"),
    "plugin compatibility",
  );
  const ownerRecord = readOptionalRecord(value, "owner", "plugin detail response");
  const ownerFields = readClawHubNonEmptyStringFields(
    ownerRecord ?? {},
    ["handle", "displayName"],
    "plugin owner",
  );
  const ownerHandle = ownerFields.handle;
  const ownerImageUrl = ownerRecord
    ? readClawHubStringField(ownerRecord, "image", "plugin owner")
    : undefined;

  const versionRecord = readOptionalRecord(value, "version", "plugin detail response");
  const { selectedRelease, readme, security, trust, downloadability } =
    await readClawHubPluginReleaseFacts({
      value,
      versionRecord,
      packageName: catalog.packageName,
      version: params.version,
    });
  const manifestRecord = versionRecord
    ? readOptionalRecord(versionRecord, "pluginManifestSummary", "plugin version")
    : undefined;
  const manifest = parseManifest(manifestRecord);
  const verification = parseVerification(
    versionRecord ? readOptionalRecord(versionRecord, "verification", "plugin version") : undefined,
  );
  const owner = {
    ...ownerFields,
    ...(ownerImageUrl ? { imageUrl: ownerImageUrl } : {}),
    ...(typeof ownerRecord?.official === "boolean" ? { official: ownerRecord.official } : {}),
  };
  return {
    ...catalog,
    registry: resolveClawHubBaseUrl(params.baseUrl),
    tags,
    selectedRelease,
    downloadability,
    metadata: {
      manifest: manifestRecord ? "available" : "missing",
      readme: readme != null ? "available" : "missing",
      security: security ? "available" : "missing",
    },
    ...(trust ? { trust } : {}),
    ...(ownerHandle && !catalog.ownerHandle ? { ownerHandle } : {}),
    ...(Object.keys(owner).length > 0 ? { owner } : {}),
    topics,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(readme ? { readme } : {}),
    ...(verification?.sourceRepo ? { repositoryUrl: verification.sourceRepo } : {}),
    ...(packageCompatibility ? { compatibility: packageCompatibility } : {}),
    ...manifest,
    versions: parseVersions(value.versions),
    ...(verification ? { verification } : {}),
    ...(security ? { security } : {}),
  };
}
