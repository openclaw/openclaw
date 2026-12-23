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
  const embedded = installRecord?.clawhubBundleManifestVersion ?? version;
  return Boolean(
    version &&
    isInstalledClawHubBundle(params) &&
    (!record.packageVersion ||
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
  version: string;
  integrity: string;
  artifactKind?: PluginInstallRecord["artifactKind"];
  pinned: boolean;
};

export async function recoverInstalledClawHubRelease(
  lookup: ClawHubReleaseLookup,
): Promise<ClawHubReleasePresentation | undefined> {
  const { packageName, baseUrl } = lookup;
  const integrity = normalizeClawHubSha256Integrity(lookup.integrity);
  if (!integrity) {
    return undefined;
  }
  const signal = AbortSignal.timeout(5_000);
  for (const requested of lookup.pinned ? [lookup.version] : [lookup.version, undefined]) {
    if (signal.aborted) {
      break;
    }
    try {
      const response = asRecord(
        await fetchClawHubJson<unknown>({
          baseUrl,
          path: `/api/v1/packages/${encodeURIComponent(packageName)}/detail`,
          search: { version: requested },
          skipAuth: true,
          signal,
          retryTransientReads: false,
        }),
      );
      const pkg = asRecord(response.package);
      const release = asRecord(response.version);
      const version = release.version;
      const artifact = asRecord(release.artifact);
      const digest =
        lookup.artifactKind === "npm-pack"
          ? artifact.kind === "npm-pack"
            ? artifact.sha256
            : undefined
          : release.sha256hash;
      if (
        pkg.name !== packageName ||
        pkg.family !== "bundle-plugin" ||
        typeof version !== "string" ||
        !isExactRegistryVersion(version) ||
        (requested && requested !== version) ||
        typeof digest !== "string" ||
        normalizeClawHubSha256Integrity(digest) !== integrity
      ) {
        continue;
      }
      const presentation = parseClawHubReleasePresentation({
        response,
        packageName,
        version,
        baseUrl,
      });
      const packageIcon = pkg.latestVersion === version ? pkg.icon : undefined;
      return {
        packageName,
        version,
        ...presentation,
        iconUrl:
          presentation?.iconUrl ??
          (typeof packageIcon === "string"
            ? normalizeCatalogIconUrl(resolveClawHubImageUrl(packageIcon, baseUrl) ?? packageIcon)
            : undefined),
      };
    } catch {
      continue;
    }
  }
  return undefined;
}
