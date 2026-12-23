import { asRecord, omitUndefinedFields } from "@openclaw/normalization-core/record-coerce";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { ClawHubReleasePresentationSchema } from "../config/zod-schema.installs.js";
import { fetchClawHubJson, resolveClawHubImageUrl } from "../infra/clawhub-client.js";
import { normalizeClawHubSha256Integrity } from "../infra/clawhub-integrity.js";
import { isExactRegistryVersion } from "../infra/npm-registry-spec.js";
import { normalizeCatalogIconUrl } from "../shared/catalog-icon-url.js";
import type { InstalledPluginIndexRecord } from "./installed-plugin-index-types.js";
import type { PluginManifestRecord } from "./manifest-registry.types.js";

export type ClawHubReleasePresentation = NonNullable<
  PluginInstallRecord["clawhubReleasePresentation"]
>;

export function parseClawHubReleasePresentation(params: {
  response: unknown;
  packageName: string;
  version: string;
  baseUrl?: string;
}): ClawHubReleasePresentation | undefined {
  const response = asRecord(params.response);
  const pkg = asRecord(response.package);
  const release = asRecord(response.version);
  if (
    pkg.family !== "bundle-plugin" ||
    pkg.name !== params.packageName ||
    release.version !== params.version
  ) {
    return undefined;
  }
  const summary = asRecord(release.pluginManifestSummary);
  const presentation = asRecord(summary.presentation);
  const icon = (value: unknown) =>
    typeof value === "string"
      ? normalizeCatalogIconUrl(resolveClawHubImageUrl(value, params.baseUrl) ?? value)
      : undefined;
  const fields = ClawHubReleasePresentationSchema.parse({
    packageName: params.packageName,
    version: params.version,
    displayName: presentation.displayName,
    shortDescription: presentation.shortDescription,
    longDescription: presentation.longDescription,
    iconUrl: icon(release.icon) ?? icon(summary.icon),
    recommendedPrompts: summary.recommendedPrompts,
  });
  return fields.displayName ||
    fields.shortDescription ||
    fields.longDescription ||
    fields.iconUrl ||
    fields.recommendedPrompts
    ? omitUndefinedFields(fields)
    : undefined;
}

type InstalledPresentationInput = {
  record: Pick<InstalledPluginIndexRecord, "format" | "origin" | "packageVersion">;
  manifest?: Pick<PluginManifestRecord, "version" | "format">;
  installRecord?: PluginInstallRecord;
};

export function isInstalledClawHubBundle({
  record,
  manifest,
  installRecord,
}: InstalledPresentationInput): boolean {
  return (
    record.origin !== "bundled" &&
    installRecord?.source === "clawhub" &&
    (record.format ?? manifest?.format) === "bundle"
  );
}

export function matchesInstalledClawHubRelease(params: InstalledPresentationInput): boolean {
  const { installRecord, record, manifest } = params;
  const version = installRecord?.version;
  const embedded =
    installRecord?.clawhubBundleManifestVersion === undefined
      ? version
      : installRecord.clawhubBundleManifestVersion;
  return Boolean(
    version &&
    isInstalledClawHubBundle(params) &&
    (manifest?.format === "bundle" ||
      !record.packageVersion ||
      record.packageVersion === version ||
      record.packageVersion === embedded) &&
    (!manifest?.version || manifest.version === embedded),
  );
}

export function readInstalledClawHubPresentation(
  params: InstalledPresentationInput,
): ClawHubReleasePresentation | undefined {
  const { installRecord } = params;
  const release = installRecord?.clawhubReleasePresentation;
  if (
    !release ||
    !matchesInstalledClawHubRelease(params) ||
    installRecord.clawhubPackage !== release.packageName ||
    installRecord.version !== release.version
  ) {
    return undefined;
  }
  return release;
}

export type ClawHubReleaseLookup = {
  baseUrl: string;
  packageName: string;
  version?: string;
  integrity: string;
  artifactKind?: PluginInstallRecord["artifactKind"];
  pinned: boolean;
  installedAt?: string;
};

export async function recoverInstalledClawHubRelease(
  lookup: ClawHubReleaseLookup,
  artwork?: { packageIcon?: string; publisherIcon?: string },
): Promise<ClawHubReleasePresentation | undefined> {
  const { packageName, baseUrl } = lookup;
  const integrity = normalizeClawHubSha256Integrity(lookup.integrity);
  if (!integrity) {
    return undefined;
  }
  const signal = AbortSignal.timeout(5_000);
  const path = `/api/v1/packages/${encodeURIComponent(packageName)}`;
  const installedAt = Date.parse(lookup.installedAt ?? "");
  const requests = { baseUrl, skipAuth: true, signal, retryTransientReads: false };
  const candidates = new Set<string | undefined>([lookup.version]);
  const cursors = new Set<string>();
  let cursor: string | undefined;
  const addPage = (value: unknown) => {
    const page = asRecord(value);
    cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
    if (!Array.isArray(page.items)) {
      return;
    }
    for (const item of page.items) {
      const row = asRecord(item);
      if (
        typeof row.version === "string" &&
        isExactRegistryVersion(row.version) &&
        !(typeof row.createdAt === "number" && row.createdAt > installedAt)
      ) {
        candidates.add(row.version);
      }
    }
  };
  if (!lookup.pinned) {
    candidates.add(undefined);
  }
  let index = 0;
  const visited = new Set<string>();
  for (let count = 0; count < 16 && !signal.aborted; count++) {
    if (index === candidates.size) {
      if (!cursor || cursors.has(cursor)) {
        break;
      }
      cursors.add(cursor);
      try {
        addPage(
          await fetchClawHubJson<unknown>({
            ...requests,
            path: `${path}/versions`,
            search: { cursor, limit: "100" },
          }),
        );
      } catch {
        break;
      }
      continue;
    }
    const requested = [...candidates][index++];
    if (requested && visited.has(requested)) {
      continue;
    }
    try {
      const response = asRecord(
        await fetchClawHubJson<unknown>({
          ...requests,
          path: `${path}/detail`,
          search: { version: requested },
        }),
      );
      const pkg = asRecord(response.package);
      const release = asRecord(response.version);
      const version = release.version;
      if (pkg.name !== packageName) {
        continue;
      }
      if (!requested) {
        addPage(response.versions);
      }
      if (
        pkg.family !== "bundle-plugin" ||
        (typeof release.createdAt === "number" && release.createdAt > installedAt)
      ) {
        continue;
      }
      if (typeof version === "string") {
        visited.add(version);
      }
      const artifact = asRecord(release.artifact);
      const digest =
        lookup.artifactKind === "npm-pack"
          ? artifact.kind === "npm-pack"
            ? artifact.sha256
            : undefined
          : release.sha256hash;
      if (
        typeof version !== "string" ||
        !isExactRegistryVersion(version) ||
        (requested && requested !== version)
      ) {
        continue;
      }
      const packageIcon = pkg.latestVersion === version ? pkg.icon : undefined;
      const iconUrl =
        typeof packageIcon === "string"
          ? normalizeCatalogIconUrl(resolveClawHubImageUrl(packageIcon, baseUrl) ?? packageIcon)
          : undefined;
      const currentFilesOnly =
        lookup.artifactKind !== "npm-pack" &&
        digest == null &&
        version === lookup.version &&
        pkg.latestVersion === version &&
        Array.isArray(release.files) &&
        release.files.length > 0;
      const verified =
        typeof digest === "string" && normalizeClawHubSha256Integrity(digest) === integrity;
      if (artwork && (verified || currentFilesOnly)) {
        const image = asRecord(response.owner).image;
        if (typeof image === "string") {
          artwork.publisherIcon = normalizeCatalogIconUrl(
            resolveClawHubImageUrl(image, baseUrl) ?? image,
          );
        }
        if (currentFilesOnly) {
          artwork.packageIcon = iconUrl;
        }
      }
      if (!verified) {
        continue;
      }
      const presentation = parseClawHubReleasePresentation({
        response,
        packageName,
        version,
        baseUrl,
      });
      return { packageName, version, ...presentation, iconUrl: presentation?.iconUrl ?? iconUrl };
    } catch {
      continue;
    }
  }
  return undefined;
}
