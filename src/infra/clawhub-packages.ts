import { isRecord as isJsonObject } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ExternalPluginCompatibility } from "../../packages/plugin-package-contract/src/index.js";
import {
  ClawHubRequestError,
  fetchClawHubJson,
  readClawHubStringField,
  readRequiredClawHubBooleanField,
  readRequiredClawHubStringArrayField,
  readRequiredClawHubStringField,
  type ClawHubFetchOptions,
} from "./clawhub-client.js";
import { reportClawHubInstallTelemetry } from "./clawhub-telemetry.js";

export type ClawHubPackageFamily = "skill" | "code-plugin" | "bundle-plugin" | "template";
export type ClawHubPackageChannel = "official" | "community" | "private";
export type ClawHubPackageCompatibility = ExternalPluginCompatibility;
type ClawHubPackageHostTarget = {
  os?: string | null;
  arch?: string | null;
  libc?: string | null;
  key?: string | null;
};
type ClawHubPackageEnvironmentSummary = {
  requiresLocalDesktop?: boolean;
  requiresBrowser?: boolean;
  requiresAudioDevice?: boolean;
  requiresNetwork?: boolean;
  requiresExternalServices?: string[];
  requiresOsPermissions?: string[];
  supportsRemoteHost?: boolean;
  knownUnsupported?: string[];
};
export type ClawHubPackageArtifactSummary = {
  kind?: string | null;
  sha256?: string | null;
  size?: number | null;
  format?: string | null;
  npmIntegrity?: string | null;
  npmShasum?: string | null;
  npmTarballName?: string | null;
  npmUnpackedSize?: number | null;
  npmFileCount?: number | null;
  downloadUrl?: string | null;
  tarballUrl?: string | null;
  legacyDownloadUrl?: string | null;
};
type ClawHubArtifactScanState =
  | "pending"
  | "clean"
  | "suspicious"
  | "malicious"
  | "not-run"
  | (string & {});
type ClawHubArtifactModerationState = "approved" | "quarantined" | "revoked" | (string & {});
export type ClawHubPackageSecurityTrust = {
  scanStatus?: ClawHubArtifactScanState | null;
  moderationState?: ClawHubArtifactModerationState | null;
  blockedFromDownload: boolean;
  reasons: string[];
  pending: boolean;
  stale: boolean;
};
export type ClawHubResolvedArtifact =
  | {
      kind: "npm-pack";
      sha256?: string | null;
      size?: number | null;
      format?: "tgz" | (string & {});
      downloadUrl?: string | null;
      npmIntegrity: string;
      npmShasum?: string | null;
    }
  | {
      source: "clawhub";
      artifactKind: "legacy-zip";
      packageName: string;
      version: string;
      downloadUrl?: string | null;
      artifactSha256?: string | null;
      scanState?: ClawHubArtifactScanState | null;
      moderationState?: ClawHubArtifactModerationState | null;
    }
  | {
      source: "clawhub";
      artifactKind: "npm-pack";
      packageName: string;
      version: string;
      downloadUrl?: string | null;
      npmIntegrity: string;
      npmShasum?: string | null;
      artifactSha256?: string | null;
      scanState?: ClawHubArtifactScanState | null;
      moderationState?: ClawHubArtifactModerationState | null;
    };
export type ClawHubPackageArtifactResolverResponse = {
  package?: {
    name?: string | null;
    displayName?: string | null;
    family?: ClawHubPackageFamily | (string & {}) | null;
  } | null;
  version?:
    | ({
        version?: string | null;
        createdAt?: number | null;
        changelog?: string | null;
        distTags?: string[];
        files?: unknown[];
        sha256hash?: string | null;
        compatibility?: ClawHubPackageCompatibility | null;
        artifact?: ClawHubPackageArtifactSummary | null;
        clawpack?: ClawHubPackageClawPackSummary | null;
      } & Record<string, unknown>)
    | string
    | null;
  artifact?: ClawHubResolvedArtifact | null;
};
export type ClawHubPackageSecurityResponse = {
  package?: {
    name?: string | null;
    displayName?: string | null;
    family?: ClawHubPackageFamily | (string & {}) | null;
  } | null;
  release?: {
    id?: string | null;
    version?: string | null;
    artifactKind?: string | null;
    artifactSha256?: string | null;
    npmIntegrity?: string | null;
    npmShasum?: string | null;
  } | null;
  overview: string;
  verdict?: string;
  securityAuditUrl: string;
  trust: ClawHubPackageSecurityTrust;
};
export type ClawHubPackageClawPackSummary = {
  available: boolean;
  specVersion?: number | null;
  format?: string | null;
  sha256?: string | null;
  size?: number | null;
  fileCount?: number | null;
  manifestSha256?: string | null;
  npmIntegrity?: string | null;
  npmShasum?: string | null;
  npmTarballName?: string | null;
  builtAt?: number | null;
  buildVersion?: string | null;
  hostTargets?: ClawHubPackageHostTarget[];
  environment?: ClawHubPackageEnvironmentSummary | null;
  runtimeBundles?: unknown[];
};
type ClawHubTemplateManifestSummary = {
  schemaVersion: 1;
  agent: { id: string; name?: string; description?: string };
  workspace: { bootstrapFiles: string[]; fileCount: number };
  packages: { skillCount: number; pluginCount: number };
  profiles?: { count: number; hasOpenClaw: boolean };
  extensions?: { count: number };
  mcpServerCount: number;
  cronJobCount: number;
};
export type ClawHubPackageListItem = {
  name: string;
  displayName: string;
  family: ClawHubPackageFamily;
  runtimeId?: string | null;
  channel: ClawHubPackageChannel;
  isOfficial: boolean;
  summary?: string | null;
  icon?: string | null;
  ownerHandle?: string | null;
  ownerOfficial?: boolean;
  categories?: string[] | null;
  createdAt: number;
  updatedAt: number;
  latestVersion?: string | null;
  featuredAt?: number;
  capabilityTags?: string[];
  executesCode?: boolean;
  verificationTier?: string | null;
  stats?: {
    downloads?: number;
    installs?: number;
    stars?: number;
    versions?: number;
  } | null;
  clawpackAvailable?: boolean;
  hostTargetKeys?: string[];
  environmentFlags?: string[];
  artifact?: ClawHubPackageArtifactSummary | null;
  clawpack?: ClawHubPackageClawPackSummary;
};
export type ClawHubPackageListResponse = {
  items: ClawHubPackageListItem[];
  nextCursor: string | null;
};
export type ClawHubPackageDetail = {
  package:
    | (ClawHubPackageListItem & {
        tags?: Record<string, string>;
        compatibility?: ClawHubPackageCompatibility | null;
        capabilities?: {
          executesCode?: boolean;
          runtimeId?: string;
          capabilityTags?: string[];
          bundleFormat?: string;
          hostTargets?: string[];
          pluginKind?: string;
          channels?: string[];
          providers?: string[];
          hooks?: string[];
          bundledSkills?: string[];
        } | null;
        verification?: {
          tier?: string;
          scope?: string;
          summary?: string;
          sourceRepo?: string;
          sourceCommit?: string;
          hasProvenance?: boolean;
          scanStatus?: string;
        } | null;
        scanStatus?: string | null;
        templateManifestSummary?: ClawHubTemplateManifestSummary | null;
      })
    | null;
  owner?: {
    handle?: string | null;
    displayName?: string | null;
    image?: string | null;
    official?: boolean;
  } | null;
};

export type ClawHubPackageVersion = {
  package: {
    name: string;
    displayName: string;
    family: ClawHubPackageFamily;
  } | null;
  version: {
    version: string;
    createdAt: number;
    changelog: string;
    icon?: string | null;
    distTags?: string[];
    files?: Array<{
      path: string;
      size?: number;
      sha256: string;
      contentType?: string;
    }>;
    sha256hash?: string | null;
    compatibility?: ClawHubPackageCompatibility | null;
    capabilities?: NonNullable<ClawHubPackageDetail["package"]>["capabilities"];
    verification?: NonNullable<ClawHubPackageDetail["package"]>["verification"];
    artifact?: ClawHubPackageArtifactSummary | null;
    clawpack?: ClawHubPackageClawPackSummary;
    templateManifestSummary?: ClawHubTemplateManifestSummary | null;
  } | null;
};

export type ClawHubPackageSearchResult = {
  score: number;
  package: ClawHubPackageListItem;
};

function parseOptionalSecurityPackage(value: unknown): ClawHubPackageSecurityResponse["package"] {
  if (value === undefined || value === null) {
    return value;
  }
  if (!isJsonObject(value)) {
    throw new Error(
      "Malformed ClawHub security response: expected package to be an object or null.",
    );
  }
  const result: NonNullable<ClawHubPackageSecurityResponse["package"]> = {};
  for (const field of ["name", "displayName", "family"] as const) {
    const parsed = readClawHubStringField(value, field, "security package");
    if (parsed !== undefined) {
      result[field] = parsed;
    }
  }
  return result;
}

function parseOptionalSecurityRelease(value: unknown): ClawHubPackageSecurityResponse["release"] {
  if (value === undefined || value === null) {
    return value;
  }
  if (!isJsonObject(value)) {
    throw new Error(
      "Malformed ClawHub security response: expected release to be an object or null.",
    );
  }
  const result: NonNullable<ClawHubPackageSecurityResponse["release"]> = {};
  const releaseId = readClawHubStringField(value, "releaseId", "security release");
  const legacyId = readClawHubStringField(value, "id", "security release");
  const version = readClawHubStringField(value, "version", "security release");
  const id = releaseId ?? legacyId;
  if (id !== undefined) {
    result.id = id;
  }
  if (version !== undefined) {
    result.version = version;
  }
  for (const field of ["artifactKind", "artifactSha256", "npmIntegrity", "npmShasum"] as const) {
    const parsed = readClawHubStringField(value, field, "security release");
    if (parsed !== undefined) {
      result[field] = parsed;
    }
  }
  return result;
}

export function parseClawHubPackageSecurityResponse(
  value: unknown,
): ClawHubPackageSecurityResponse {
  if (!isJsonObject(value)) {
    throw new Error("Malformed ClawHub security response: expected an object.");
  }
  const trust = value.trust;
  if (!isJsonObject(trust)) {
    throw new Error("Malformed ClawHub security response: expected trust to be an object.");
  }
  const parsedTrust: ClawHubPackageSecurityTrust = {
    blockedFromDownload: readRequiredClawHubBooleanField(
      trust,
      "blockedFromDownload",
      "security trust",
    ),
    reasons: readRequiredClawHubStringArrayField(trust, "reasons", "security trust"),
    pending: readRequiredClawHubBooleanField(trust, "pending", "security trust"),
    stale: readRequiredClawHubBooleanField(trust, "stale", "security trust"),
  };
  const scanStatus = readClawHubStringField(trust, "scanStatus", "security trust");
  const moderationState = readClawHubStringField(trust, "moderationState", "security trust");
  if (scanStatus !== undefined) {
    parsedTrust.scanStatus = scanStatus;
  }
  if (moderationState !== undefined) {
    parsedTrust.moderationState = moderationState;
  }
  const result: ClawHubPackageSecurityResponse = {
    overview: readRequiredClawHubStringField(value, "overview", "security response"),
    securityAuditUrl: readRequiredClawHubStringField(
      value,
      "securityAuditUrl",
      "security response",
    ),
    trust: parsedTrust,
  };
  const parsedPackage = parseOptionalSecurityPackage(value.package);
  const verdict = readClawHubStringField(value, "verdict", "security response");
  if (verdict) {
    result.verdict = verdict;
  }
  const parsedRelease = parseOptionalSecurityRelease(value.release);
  if (parsedPackage !== undefined) {
    result.package = parsedPackage;
  }
  if (parsedRelease !== undefined) {
    result.release = parsedRelease;
  }
  return result;
}

export async function fetchClawHubPackageDetail(
  params: ClawHubFetchOptions & {
    name: string;
  },
): Promise<ClawHubPackageDetail> {
  return await fetchClawHubJson<ClawHubPackageDetail>({
    baseUrl: params.baseUrl,
    path: `/api/v1/packages/${encodeURIComponent(params.name)}`,
    token: params.token,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  });
}

export type ClawHubTemplatesOverviewOptions = ClawHubFetchOptions & {
  limit?: number;
  includeCategoryEntries?: boolean;
};

export async function fetchClawHubTemplatesOverview(
  params: ClawHubTemplatesOverviewOptions,
): Promise<unknown> {
  try {
    return await fetchClawHubJson<unknown>({
      ...params,
      path: "/api/v1/templates/overview",
      search: {
        limit: String(params.limit ?? 8),
        include: params.includeCategoryEntries === true ? "categoryEntries" : undefined,
      },
    });
  } catch (error) {
    if (error instanceof ClawHubRequestError && error.status === 404) {
      return { complete: false };
    }
    throw error;
  }
}

export async function listClawHubPackages(
  params: ClawHubFetchOptions & {
    family?: ClawHubPackageFamily;
    isOfficial?: boolean;
    category?: string;
    featured?: boolean;
    limit?: number;
    cursor?: string;
  },
): Promise<ClawHubPackageListResponse> {
  const result = await fetchClawHubJson<ClawHubPackageListResponse>({
    baseUrl: params.baseUrl,
    path: "/api/v1/packages",
    token: params.token,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    search: {
      family: params.family,
      isOfficial: params.isOfficial === undefined ? undefined : String(params.isOfficial),
      category: params.category,
      featured: params.featured ? "true" : undefined,
      limit: params.limit === undefined ? undefined : String(params.limit),
      cursor: params.cursor,
    },
  });
  if (
    !isJsonObject(result) ||
    !Array.isArray(result.items) ||
    !result.items.every(isJsonObject) ||
    (result.nextCursor !== null && typeof result.nextCursor !== "string")
  ) {
    throw new Error("Malformed ClawHub package list response.");
  }
  return result;
}

export type ClawHubPackageVersionListResponse = {
  items: Array<{ version: string }>;
  nextCursor: string | null;
};

export async function listClawHubPackageVersions(
  params: ClawHubFetchOptions & { name: string; limit?: number; cursor?: string },
): Promise<ClawHubPackageVersionListResponse> {
  const result = await fetchClawHubJson<ClawHubPackageVersionListResponse>({
    baseUrl: params.baseUrl,
    path: `/api/v1/packages/${encodeURIComponent(params.name)}/versions`,
    token: params.token,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    search: {
      limit: params.limit === undefined ? undefined : String(params.limit),
      cursor: params.cursor,
    },
  });
  if (
    !isJsonObject(result) ||
    !Array.isArray(result.items) ||
    !result.items.every((item) => isJsonObject(item) && typeof item.version === "string") ||
    (result.nextCursor !== null && typeof result.nextCursor !== "string")
  ) {
    throw new Error("Malformed ClawHub package version list response.");
  }
  return result;
}

export async function fetchClawHubPackageVersion(
  params: ClawHubFetchOptions & {
    name: string;
    version: string;
  },
): Promise<ClawHubPackageVersion> {
  return await fetchClawHubJson<ClawHubPackageVersion>({
    baseUrl: params.baseUrl,
    path: `/api/v1/packages/${encodeURIComponent(params.name)}/versions/${encodeURIComponent(
      params.version,
    )}`,
    token: params.token,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  });
}

export async function fetchClawHubPackageArtifact(
  params: ClawHubFetchOptions & {
    name: string;
    version: string;
  },
): Promise<ClawHubPackageArtifactResolverResponse> {
  return await fetchClawHubJson<ClawHubPackageArtifactResolverResponse>({
    baseUrl: params.baseUrl,
    path: `/api/v1/packages/${encodeURIComponent(params.name)}/versions/${encodeURIComponent(
      params.version,
    )}/artifact`,
    token: params.token,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  });
}

export async function fetchClawHubPackageSecurity(
  params: ClawHubFetchOptions & {
    name: string;
    version: string;
  },
): Promise<ClawHubPackageSecurityResponse> {
  const response = await fetchClawHubJson<unknown>({
    baseUrl: params.baseUrl,
    path: `/api/v1/packages/${encodeURIComponent(params.name)}/versions/${encodeURIComponent(
      params.version,
    )}/security`,
    token: params.token,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  });
  return parseClawHubPackageSecurityResponse(response);
}

export async function searchClawHubPackages(
  params: ClawHubFetchOptions & {
    query: string;
    family?: ClawHubPackageFamily;
    isOfficial?: boolean;
    category?: string;
    limit?: number;
  },
): Promise<ClawHubPackageSearchResult[]> {
  const result = await fetchClawHubJson<{ results: ClawHubPackageSearchResult[] }>({
    baseUrl: params.baseUrl,
    path: "/api/v1/packages/search",
    token: params.token,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    search: {
      q: params.query.trim(),
      family: params.family,
      isOfficial: params.isOfficial === undefined ? undefined : String(params.isOfficial),
      category: params.category,
      limit: params.limit ? String(params.limit) : undefined,
    },
  });
  return result.results ?? [];
}

export async function reportClawHubPluginInstallTelemetry(
  params: ClawHubFetchOptions & {
    packageName: string;
    version?: string | null;
  },
): Promise<void> {
  return await reportClawHubInstallTelemetry(params, () => {
    const packageName = normalizeOptionalString(params.packageName);
    return packageName
      ? {
          event: "plugin_install",
          packageName,
          version: params.version ?? undefined,
        }
      : undefined;
  });
}

export function resolveLatestVersionFromPackage(detail: ClawHubPackageDetail): string | null {
  return detail.package?.latestVersion ?? detail.package?.tags?.latest ?? null;
}
