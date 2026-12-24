import { asRecord, omitUndefinedFields } from "@openclaw/normalization-core/record-coerce";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { ClawHubReleasePresentationSchema } from "../config/zod-schema.installs.js";
import { fetchClawHubJson, resolveClawHubImageUrl } from "../infra/clawhub-client.js";
import { normalizeClawHubSha256Integrity } from "../infra/clawhub-integrity.js";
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
    (manifest?.format ?? record.format) === "bundle"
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
  selector?: string;
  installedAt?: string;
};

const MAX_RELEASE_LOOKUPS = 16;

// Bundle versions are trimmed registry labels, not necessarily SemVer. Never let
// a dot segment change the endpoint when a label is placed in the request path.
function isBundleReleaseVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    value !== "." &&
    value !== ".."
  );
}

export type ClawHubReleaseArtwork = {
  packageIcon?: string;
  publisherIcon?: string;
  // Exact pins do not need a package read unless the icon route needs fallback art.
  packageLookup?: { verifiedVersion?: string };
};

export async function recoverInstalledClawHubRelease(
  lookup: ClawHubReleaseLookup,
  artwork?: ClawHubReleaseArtwork,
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
  const versions = new Set<string>();
  let match: ClawHubReleasePresentation | undefined;
  let filesOnly: string | undefined;
  const icon = (value: unknown) =>
    typeof value === "string"
      ? normalizeCatalogIconUrl(resolveClawHubImageUrl(value, baseUrl) ?? value)
      : undefined;
  let registryPackage: Record<string, unknown> | undefined;
  const readPackage = async () => {
    const response = asRecord(await fetchClawHubJson<unknown>({ ...requests, path }));
    const pkg = asRecord(response.package);
    if (pkg.name !== packageName) {
      return undefined;
    }
    if (artwork) {
      artwork.publisherIcon = icon(asRecord(response.owner).image);
    }
    return pkg;
  };
  let pin = lookup.pinned ? lookup.version : undefined;
  try {
    // As at install time, a named tag takes precedence over a literal label.
    // A tag can move, so recover the original archive instead of following it.
    if (lookup.selector) {
      registryPackage = await readPackage();
      if (!registryPackage) {
        return undefined;
      }
      if (
        !Object.hasOwn(asRecord(registryPackage.tags), lookup.selector) &&
        lookup.selector !== "latest"
      ) {
        pin = lookup.selector;
      }
    }
    if (lookup.pinned || pin) {
      if (!isBundleReleaseVersion(pin)) {
        return undefined;
      }
      versions.add(pin);
    } else {
      // Publisher identity does not depend on a complete release history.
      if (artwork && !registryPackage) {
        registryPackage = await readPackage();
        if (!registryPackage) {
          return undefined;
        }
      }
      const cursors = new Set<string>();
      const listed = new Set<string>();
      let cursor: string | undefined;
      do {
        if (
          signal.aborted ||
          cursors.size >= MAX_RELEASE_LOOKUPS ||
          (cursor && cursors.has(cursor))
        ) {
          return undefined;
        }
        if (cursor) {
          cursors.add(cursor);
        }
        const page = asRecord(
          await fetchClawHubJson<unknown>({
            ...requests,
            path: `${path}/versions`,
            search: { cursor, limit: "100" },
          }),
        );
        if (
          !Array.isArray(page.items) ||
          (page.nextCursor != null && typeof page.nextCursor !== "string")
        ) {
          return undefined;
        }
        for (const item of page.items) {
          const row = asRecord(item);
          if (!isBundleReleaseVersion(row.version) || listed.has(row.version)) {
            return undefined;
          }
          listed.add(row.version);
          if (typeof row.createdAt === "number" && row.createdAt > installedAt) {
            continue;
          }
          versions.add(row.version);
          if (versions.size > MAX_RELEASE_LOOKUPS) {
            return undefined;
          }
        }
        cursor = page.nextCursor || undefined;
      } while (cursor);
      registryPackage ??= await readPackage();
      if (!registryPackage || asRecord(registryPackage.stats).versions !== listed.size) {
        return undefined;
      }
    }
    for (const version of versions) {
      if (signal.aborted) {
        return undefined;
      }
      const response = asRecord(
        await fetchClawHubJson<unknown>({
          ...requests,
          path: `${path}/versions/${encodeURIComponent(version)}`,
        }),
      );
      const pkg = asRecord(response.package);
      const release = asRecord(response.version);
      if (pkg.name !== packageName || release.version !== version) {
        return undefined;
      }
      if (
        pkg.family !== "bundle-plugin" ||
        (typeof release.createdAt === "number" && release.createdAt > installedAt)
      ) {
        continue;
      }
      const artifact = asRecord(release.artifact);
      let digest = release.sha256hash;
      if (lookup.artifactKind === "npm-pack") {
        const clawpack = asRecord(release.clawpack);
        if (artifact.kind === "npm-pack") {
          digest = artifact.sha256;
        } else if (clawpack.available === true) {
          digest = clawpack.sha256;
        } else if (artifact.kind === "legacy-zip" || clawpack.available === false) {
          // ZIP-only publications cannot be the installed npm pack.
          continue;
        } else {
          return undefined;
        }
      }
      if (
        lookup.artifactKind !== "npm-pack" &&
        digest == null &&
        version === (pin ?? lookup.version) &&
        Array.isArray(release.files) &&
        release.files.length
      ) {
        filesOnly = version;
      }
      const candidate = typeof digest === "string" ? normalizeClawHubSha256Integrity(digest) : null;
      // A files-only ZIP can still deliver the same bytes as another publication.
      if (!candidate && !pin) {
        return undefined;
      }
      if (candidate !== integrity) {
        continue;
      }
      if (match) {
        return undefined;
      }
      match = {
        packageName,
        version,
        ...parseClawHubReleasePresentation({ response, packageName, version, baseUrl }),
      };
    }
  } catch {
    if (!pin) {
      return undefined;
    }
  }
  if (!artwork || signal.aborted) {
    return match;
  }
  const verifiedVersion = match?.version ?? filesOnly;
  if (!registryPackage) {
    artwork.packageLookup = { verifiedVersion };
  } else if (verifiedVersion && registryPackage.latestVersion === verifiedVersion) {
    artwork.packageIcon = icon(registryPackage.icon);
  }
  return match;
}
