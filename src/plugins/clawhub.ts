import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { normalizeOpenClawVersionBase } from "../config/version.js";
import {
  DEFAULT_MAX_ARCHIVE_BYTES_ZIP,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_EXTRACTED_BYTES,
  DEFAULT_MAX_ENTRY_BYTES,
  type ArchiveEntryKind,
} from "../infra/archive.js";
import {
  downloadClawHubPackageArchive,
  type ClawHubInstallSource,
} from "../infra/clawhub-artifacts.js";
import {
  ClawHubRequestError,
  isDefaultClawHubBaseUrl,
  resolveClawHubBaseUrl,
} from "../infra/clawhub-client.js";
import { checkClawHubPackageTrust } from "../infra/clawhub-install-trust.js";
import {
  normalizeClawHubSha256Integrity,
  normalizeClawHubSha256Hex,
} from "../infra/clawhub-integrity.js";
import {
  fetchClawHubPackageArtifact,
  fetchClawHubPackageDetail,
  fetchClawHubPackageVersion,
  listClawHubPackageVersions,
  resolveLatestVersionFromPackage,
  type ClawHubPackageArtifactSummary,
  type ClawHubPackageArtifactResolverResponse,
  type ClawHubPackageCompatibility,
  type ClawHubPackageDetail,
  type ClawHubPackageClawPackSummary,
  type ClawHubResolvedArtifact,
} from "../infra/clawhub-packages.js";
import { parseClawHubPluginSpec } from "../infra/clawhub-spec.js";
import { formatErrorMessage } from "../infra/errors.js";
import { pathExists } from "../infra/fs-safe.js";
import type { ExtractedArchiveVerification } from "../infra/install-flow.js";
import type { TimedInstallModeOptions } from "../infra/install-mode-options.js";
import { withInstallActivity } from "../infra/install-progress.js";
import { isExactSemverVersion, isPrereleaseSemverVersion } from "../infra/npm-registry-spec.js";
import {
  comparePackageUpdateVersions,
  isPackageVersionDowngrade,
  readInstalledPackageVersion,
} from "../infra/package-update-utils.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import type { RuntimeVersionEnv } from "../version.js";
import { detectBundleManifestFormat, readInstalledBundleVersion } from "./bundle-manifest.js";
import {
  CLAWHUB_GENERATED_ARCHIVE_METADATA_FILE,
  mapClawHubArchiveReadFailure,
  verifyClawHubExtractedFiles,
  type ClawHubFileVerificationEntry,
} from "./clawhub-archive-verification.js";
import {
  buildClawHubInstallFailure,
  CLAWHUB_INSTALL_ERROR_CODE,
  type ClawHubInstallFailure,
} from "./clawhub-error-codes.js";
import {
  normalizeClawHubClawPackInstallFields,
  type ClawHubPluginInstallRecordFields,
} from "./clawhub-install-records.js";
import { isDefaultOfficialClawHubPackage } from "./clawhub-official-source.js";
import {
  formatClawHubReleaseLabel,
  formatClawHubSpecifier,
  logClawHubPackageSummary,
  type PluginInstallLogger,
} from "./clawhub-presentation.js";
import { prepareClawHubInstalledRetention } from "./clawhub-retained-install.js";
import { detectNativePackageInstallSource } from "./install-package.js";
import { resolvePluginInstallDir, validatePluginId } from "./install-paths.js";
import type { InstallSafetyOverrides } from "./install-security-scan.js";
import { copyPluginInstallTransactionRequest } from "./install-transaction.js";
import type { PluginInstallArtifactCallbacks } from "./install-types.js";
import {
  installPluginFromArchive,
  PLUGIN_INSTALL_ERROR_CODE,
  type InstallPluginResult,
} from "./install.js";
import { checkMinHostVersion, parseMinHostVersionRequirement } from "./min-host-version.js";
import { isValidPluginApiRange, satisfiesPluginApiRange } from "./package-compat.js";

export { CLAWHUB_INSTALL_ERROR_CODE };

type ClawHubFileEntryLike = {
  path?: unknown;
  sha256?: unknown;
};

type ClawHubArchiveVerification =
  | {
      kind: "archive-integrity";
      integrity: string;
    }
  | {
      kind: "file-list";
      files: ClawHubFileVerificationEntry[];
    };

type ClawHubArchiveVerificationResolution =
  | {
      ok: true;
      verification: ClawHubArchiveVerification | null;
    }
  | ClawHubInstallFailure;

type ClawHubArtifactResolverVersion = NonNullable<
  Exclude<ClawHubPackageArtifactResolverResponse["version"], string | null | undefined>
>;

type ClawHubInstallArtifactDecision = {
  version: string;
  compatibility?: ClawHubPackageCompatibility | null;
  verification: ClawHubArchiveVerification | null;
  clawpack?: ClawHubPackageArtifactSummary | ClawHubPackageClawPackSummary | null;
};

const CLAWHUB_ARCHIVE_LIMITS = {
  maxArchiveBytes: DEFAULT_MAX_ARCHIVE_BYTES_ZIP,
  maxEntries: DEFAULT_MAX_ENTRIES,
  maxExtractedBytes: DEFAULT_MAX_EXTRACTED_BYTES,
  maxEntryBytes: DEFAULT_MAX_ENTRY_BYTES,
};

function resolveClawHubNpmPackArtifact(
  version: Pick<ClawHubArtifactResolverVersion, "artifact" | "clawpack">,
): ClawHubPackageArtifactSummary | ClawHubPackageClawPackSummary | null {
  if (version.artifact?.kind === "npm-pack") {
    return version.artifact;
  }
  if (version.clawpack?.available === true) {
    return version.clawpack;
  }
  return null;
}

type ClawHubResolvedArtifactWire = {
  artifactKind?: string | null;
  kind?: string | null;
  artifactSha256?: string | null;
  sha256?: string | null;
  npmIntegrity?: string | null;
  npmShasum?: string | null;
  size?: number | null;
  downloadUrl?: string | null;
};

function resolveTopLevelNpmPackArtifact(
  artifact: ClawHubResolvedArtifact | null | undefined,
): ClawHubPackageArtifactSummary | null {
  const wire = artifact as ClawHubResolvedArtifactWire | null | undefined;
  const artifactKind = wire?.artifactKind ?? wire?.kind;
  if (artifactKind !== "npm-pack") {
    return null;
  }
  if (typeof wire?.npmIntegrity !== "string") {
    return null;
  }
  return {
    kind: "npm-pack",
    format: "tgz",
    sha256: wire.artifactSha256 ?? wire.sha256 ?? null,
    npmIntegrity: wire.npmIntegrity,
    npmShasum: wire.npmShasum ?? null,
    size: wire.size ?? null,
    downloadUrl: wire.downloadUrl ?? null,
  };
}

function resolveTopLevelLegacyArchiveVerification(
  artifact: ClawHubResolvedArtifact | null | undefined,
): ClawHubArchiveVerification | null {
  const wire = artifact as ClawHubResolvedArtifactWire | null | undefined;
  const artifactKind = wire?.artifactKind ?? wire?.kind;
  const artifactSha256 = wire?.artifactSha256 ?? wire?.sha256;
  if (artifactKind !== "legacy-zip" || typeof artifactSha256 !== "string") {
    return null;
  }
  const integrity = normalizeClawHubSha256Integrity(artifactSha256);
  return integrity ? { kind: "archive-integrity", integrity } : null;
}

function mapClawHubRequestError(
  error: unknown,
  context: { stage: "package" | "version"; name: string; version?: string },
): ClawHubInstallFailure {
  if (error instanceof ClawHubRequestError && error.status === 404) {
    if (context.stage === "package") {
      return buildClawHubInstallFailure(
        "Package not found on ClawHub.",
        CLAWHUB_INSTALL_ERROR_CODE.PACKAGE_NOT_FOUND,
      );
    }
    return buildClawHubInstallFailure(
      `Version not found on ClawHub: ${context.name}@${context.version ?? "unknown"}.`,
      CLAWHUB_INSTALL_ERROR_CODE.VERSION_NOT_FOUND,
    );
  }
  return buildClawHubInstallFailure(formatErrorMessage(error));
}

function isClawHubArtifactDownloadPolicyBlock(error: unknown): boolean {
  if (!(error instanceof ClawHubRequestError)) {
    return false;
  }
  const body = normalizeLowercaseStringOrEmpty(error.responseBody);
  return (
    body.includes("blocked from download") ||
    body.includes("download disabled") ||
    body.includes("disabled download") ||
    body.includes("cannot be downloaded") ||
    body.includes("malicious") ||
    body.includes("quarantine") ||
    body.includes("revoked")
  );
}

function validateClawHubRelativePath(value: unknown): { path: string } | { error: string } {
  if (typeof value !== "string") {
    return { error: `non-string value of type ${typeof value}` };
  }
  if (value.length === 0) {
    return { error: "empty string" };
  }
  if (value.trim() !== value) {
    return { error: `path "${value}" has leading or trailing whitespace` };
  }
  if (value.includes("\\")) {
    return { error: `path "${value}" contains backslashes` };
  }
  if (value.startsWith("/")) {
    return { error: `path "${value}" is absolute` };
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment.length === 0)) {
    return { error: `path "${value}" contains an empty segment` };
  }
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return { error: `path "${value}" contains dot segments` };
  }
  return { path: value };
}

function describeInvalidClawHubSha256(value: unknown): string {
  if (typeof value !== "string") {
    return `non-string value of type ${typeof value}`;
  }
  if (value.length === 0) {
    return "empty string";
  }
  if (value.trim().length === 0) {
    return "whitespace-only string";
  }
  return `value "${value}" is not a 64-character hexadecimal SHA-256 digest`;
}

function resolveClawHubArchiveVerification(
  metadata: Pick<ClawHubArtifactResolverVersion, "sha256hash" | "files">,
  packageName: string,
  version: string,
): ClawHubArchiveVerificationResolution {
  const sha256hashValue = metadata.sha256hash;
  const sha256hash = normalizeOptionalString(sha256hashValue);
  const integrity = sha256hash ? normalizeClawHubSha256Integrity(sha256hash) : null;
  if (integrity) {
    return {
      ok: true,
      verification: {
        kind: "archive-integrity",
        integrity,
      },
    };
  }
  if (sha256hashValue !== undefined && sha256hashValue !== null) {
    const detail =
      typeof sha256hashValue === "string" && sha256hashValue.trim().length === 0
        ? "empty string"
        : typeof sha256hashValue === "string"
          ? `unrecognized value "${sha256hashValue.trim()}"`
          : `non-string value of type ${typeof sha256hashValue}`;
    return buildClawHubInstallFailure(
      `ClawHub version metadata for "${packageName}@${version}" has an invalid sha256hash (${detail}).`,
      CLAWHUB_INSTALL_ERROR_CODE.MISSING_ARCHIVE_INTEGRITY,
    );
  }
  const files = metadata.files;
  if (!Array.isArray(files) || files.length === 0) {
    return {
      ok: true,
      verification: null,
    };
  }
  const normalizedFiles: ClawHubFileVerificationEntry[] = [];
  const seenPaths = new Set<string>();
  for (const [index, file] of files.entries()) {
    if (!file || typeof file !== "object") {
      return buildClawHubInstallFailure(
        `ClawHub version metadata for "${packageName}@${version}" has an invalid files[${index}] entry (expected an object, got ${file === null ? "null" : typeof file}).`,
        CLAWHUB_INSTALL_ERROR_CODE.MISSING_ARCHIVE_INTEGRITY,
      );
    }
    const fileRecord = file as ClawHubFileEntryLike;
    const validatedPath = validateClawHubRelativePath(fileRecord.path);
    const sha256Value = normalizeOptionalString(fileRecord.sha256);
    const sha256 = sha256Value ? normalizeClawHubSha256Hex(sha256Value) : null;
    if ("error" in validatedPath) {
      return buildClawHubInstallFailure(
        `ClawHub version metadata for "${packageName}@${version}" has an invalid files[${index}].path (${validatedPath.error}).`,
        CLAWHUB_INSTALL_ERROR_CODE.MISSING_ARCHIVE_INTEGRITY,
      );
    }
    const filePath = validatedPath.path;
    if (filePath === CLAWHUB_GENERATED_ARCHIVE_METADATA_FILE) {
      return buildClawHubInstallFailure(
        `ClawHub version metadata for "${packageName}@${version}" must not include generated file "${filePath}" in files[].`,
        CLAWHUB_INSTALL_ERROR_CODE.MISSING_ARCHIVE_INTEGRITY,
      );
    }
    if (!sha256) {
      return buildClawHubInstallFailure(
        `ClawHub version metadata for "${packageName}@${version}" has an invalid files[${index}].sha256 (${describeInvalidClawHubSha256(fileRecord.sha256)}).`,
        CLAWHUB_INSTALL_ERROR_CODE.MISSING_ARCHIVE_INTEGRITY,
      );
    }
    if (seenPaths.has(filePath)) {
      return buildClawHubInstallFailure(
        `ClawHub version metadata for "${packageName}@${version}" has duplicate files[] path "${filePath}".`,
        CLAWHUB_INSTALL_ERROR_CODE.MISSING_ARCHIVE_INTEGRITY,
      );
    }
    seenPaths.add(filePath);
    normalizedFiles.push({ path: filePath, sha256 });
  }
  return {
    ok: true,
    verification: {
      kind: "file-list",
      files: normalizedFiles,
    },
  };
}

async function resolveCompatiblePackageVersion(params: {
  detail: ClawHubPackageDetail;
  requestedVersion?: string;
  baseUrl?: string;
  token?: string;
  timeoutMs?: number;
}): Promise<({ ok: true } & ClawHubInstallArtifactDecision) | ClawHubInstallFailure> {
  const requestedVersion = params.requestedVersion
    ? (params.detail.package?.tags?.[params.requestedVersion] ?? params.requestedVersion)
    : resolveLatestVersionFromPackage(params.detail);
  if (!requestedVersion) {
    return buildClawHubInstallFailure(
      `ClawHub package "${params.detail.package?.name ?? "unknown"}" has no installable version.`,
      CLAWHUB_INSTALL_ERROR_CODE.NO_INSTALLABLE_VERSION,
    );
  }
  let artifactResponse: ClawHubPackageArtifactResolverResponse;
  try {
    artifactResponse = await fetchClawHubPackageArtifact({
      name: params.detail.package?.name ?? "",
      version: requestedVersion,
      baseUrl: params.baseUrl,
      token: params.token,
      timeoutMs: params.timeoutMs,
    });
  } catch (error) {
    if (
      error instanceof ClawHubRequestError &&
      error.status === 404 &&
      error.requestPath.endsWith("/artifact")
    ) {
      try {
        const versionDetail = await fetchClawHubPackageVersion({
          name: params.detail.package?.name ?? "",
          version: requestedVersion,
          baseUrl: params.baseUrl,
          token: params.token,
          timeoutMs: params.timeoutMs,
        });
        artifactResponse = { version: versionDetail.version };
      } catch (versionError) {
        return mapClawHubRequestError(versionError, {
          stage: "version",
          name: params.detail.package?.name ?? "unknown",
          version: requestedVersion,
        });
      }
    } else {
      return mapClawHubRequestError(error, {
        stage: "version",
        name: params.detail.package?.name ?? "unknown",
        version: requestedVersion,
      });
    }
  }
  let artifactVersion: ClawHubArtifactResolverVersion;
  if (
    artifactResponse.version &&
    typeof artifactResponse.version === "object" &&
    !Array.isArray(artifactResponse.version)
  ) {
    artifactVersion = artifactResponse.version;
  } else if (
    typeof artifactResponse.version === "string" &&
    artifactResponse.version.trim().length > 0
  ) {
    artifactVersion = { version: artifactResponse.version.trim() };
  } else {
    artifactVersion = { version: requestedVersion };
  }
  const resolvedVersion = normalizeOptionalString(artifactVersion.version) ?? requestedVersion;
  const latestVersion = resolveLatestVersionFromPackage(params.detail);
  const packageCompatibilityFallback =
    resolvedVersion === latestVersion ? (params.detail.package?.compatibility ?? null) : null;
  let versionEndpointCompatibility: ClawHubPackageCompatibility | null = null;
  if (!artifactVersion.compatibility && resolvedVersion !== latestVersion) {
    try {
      const selectedVersion = await fetchClawHubPackageVersion({
        name: params.detail.package?.name ?? "",
        version: resolvedVersion,
        baseUrl: params.baseUrl,
        token: params.token,
        timeoutMs: params.timeoutMs,
      });
      versionEndpointCompatibility = selectedVersion.version?.compatibility ?? null;
    } catch (error) {
      return mapClawHubRequestError(error, {
        stage: "version",
        name: params.detail.package?.name ?? "unknown",
        version: resolvedVersion,
      });
    }
  }
  const compatibility =
    artifactVersion.compatibility ?? versionEndpointCompatibility ?? packageCompatibilityFallback;
  if (params.detail.package?.family === "skill") {
    return {
      ok: true,
      version: resolvedVersion,
      compatibility,
      verification: null,
      clawpack:
        artifactVersion.clawpack ?? resolveTopLevelNpmPackArtifact(artifactResponse.artifact),
    };
  }
  const clawpack =
    resolveClawHubNpmPackArtifact(artifactVersion) ??
    resolveTopLevelNpmPackArtifact(artifactResponse.artifact);
  const verificationState = resolveClawHubArchiveVerification(
    artifactVersion,
    params.detail.package?.name ?? "unknown",
    resolvedVersion,
  );
  if (!verificationState.ok && !normalizeClawHubClawPackInstallFields(clawpack).clawpackSha256) {
    return verificationState;
  }
  return {
    ok: true,
    version: resolvedVersion,
    compatibility,
    verification: verificationState.ok
      ? (verificationState.verification ??
        resolveTopLevelLegacyArchiveVerification(artifactResponse.artifact))
      : null,
    clawpack,
  };
}

function hasDownloadableArtifact(artifact: ClawHubInstallArtifactDecision): boolean {
  return Boolean(
    artifact.verification ||
    normalizeClawHubClawPackInstallFields(artifact.clawpack).clawpackSha256,
  );
}

function hasValidCompatibilityMetadata(
  compatibility: ClawHubPackageCompatibility | null | undefined,
): boolean {
  const { pluginApiRange, minGatewayVersion } = compatibility ?? {};
  return (
    (!pluginApiRange || isValidPluginApiRange(pluginApiRange)) &&
    (!minGatewayVersion ||
      parseMinHostVersionRequirement(minGatewayVersion, { allowLegacyBareSemver: true }) !== null)
  );
}

function validateClawHubReleaseCompatibility(params: {
  packageName: string;
  compatibility: ClawHubPackageCompatibility | null | undefined;
  runtimeVersion: string;
}): ClawHubInstallFailure | null {
  const { packageName, compatibility, runtimeVersion } = params;
  if (
    compatibility?.pluginApiRange &&
    !satisfiesPluginApiRange(runtimeVersion, compatibility.pluginApiRange)
  ) {
    return buildClawHubInstallFailure(
      `Plugin "${packageName}" requires plugin API ${compatibility.pluginApiRange}, but this OpenClaw runtime exposes ${runtimeVersion}. Upgrade OpenClaw or choose an explicit compatible plugin version.`,
      CLAWHUB_INSTALL_ERROR_CODE.INCOMPATIBLE_PLUGIN_API,
    );
  }

  const minGatewayVersion = compatibility?.minGatewayVersion;
  if (minGatewayVersion) {
    const minGatewayVersionCheck = checkMinHostVersion({
      currentVersion: runtimeVersion,
      minHostVersion: minGatewayVersion,
      allowLegacyBareSemver: true,
    });
    if (!minGatewayVersionCheck.ok) {
      if (minGatewayVersionCheck.kind === "invalid") {
        return buildClawHubInstallFailure(
          `ClawHub package "${packageName}" declares invalid minGatewayVersion metadata "${sanitizeTerminalText(minGatewayVersion)}"; report the package metadata to its publisher.`,
          CLAWHUB_INSTALL_ERROR_CODE.INVALID_GATEWAY_VERSION,
        );
      }
      if (minGatewayVersionCheck.kind === "unknown_host_version") {
        return buildClawHubInstallFailure(
          `Plugin "${packageName}" requires OpenClaw >=${minGatewayVersionCheck.requirement.minimumLabel}, but this host version could not be determined. Re-run from a released build or set OPENCLAW_VERSION and retry.`,
          CLAWHUB_INSTALL_ERROR_CODE.UNKNOWN_GATEWAY_VERSION,
        );
      }
      return buildClawHubInstallFailure(
        `Plugin "${packageName}" requires OpenClaw >=${minGatewayVersionCheck.requirement.minimumLabel}, but this host is ${minGatewayVersionCheck.currentVersion}. Upgrade OpenClaw or choose an explicit compatible plugin version.`,
        CLAWHUB_INSTALL_ERROR_CODE.INCOMPATIBLE_GATEWAY,
      );
    }
  }
  return null;
}

async function resolveNewestCompatiblePackageVersion(
  params: Parameters<typeof resolveCompatiblePackageVersion>[0] & {
    spec: string;
    runtimeVersion: string;
    expectedIntegrity?: string | null;
    resolveInstalledVersion: () => Promise<string | null | undefined>;
    logger?: PluginInstallLogger;
  },
): ReturnType<typeof resolveCompatiblePackageVersion> {
  const { runtimeVersion } = params;
  const selected = await resolveCompatiblePackageVersion(params);
  const requested = params.requestedVersion?.toLowerCase();
  if (
    !selected.ok ||
    (requested && requested !== "latest") ||
    params.expectedIntegrity ||
    !normalizeOpenClawVersionBase(runtimeVersion) ||
    !hasValidCompatibilityMetadata(selected.compatibility)
  ) {
    return selected;
  }
  const name = params.detail.package?.name ?? "";
  if (
    !validateClawHubReleaseCompatibility({
      packageName: name,
      compatibility: selected.compatibility,
      runtimeVersion,
    })
  ) {
    return selected;
  }
  const installedVersion = await params.resolveInstalledVersion();
  if (
    installedVersion === null ||
    (installedVersion !== undefined && !isExactSemverVersion(installedVersion))
  ) {
    return selected;
  }
  const warnInspectFailure = (target: string, error: string) =>
    params.logger?.warn?.(
      sanitizeTerminalText(
        `Could not inspect ${target} while looking for a compatible plugin version: ${error}`,
      ),
    );
  const versions: string[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  try {
    do {
      const listing = await listClawHubPackageVersions({
        name,
        limit: 100,
        cursor,
        baseUrl: params.baseUrl,
        token: params.token,
        timeoutMs: params.timeoutMs,
      });
      versions.push(...listing.items.map((item) => item.version));
      const next = listing.nextCursor;
      cursor = next && !seenCursors.has(next) ? next : undefined;
      if (cursor) {
        seenCursors.add(cursor);
      }
    } while (cursor);
  } catch (error) {
    warnInspectFailure(`${name} versions`, formatErrorMessage(error));
    return selected;
  }
  const candidates = versions
    .filter((version) => !isPrereleaseSemverVersion(version))
    .filter((version) => comparePackageUpdateVersions(version, selected.version) < 0)
    .filter((version) => !isPackageVersionDowngrade(installedVersion, version))
    .toSorted(comparePackageUpdateVersions)
    .toReversed();
  for (const version of candidates) {
    const candidate = await resolveCompatiblePackageVersion({
      ...params,
      requestedVersion: version,
    });
    if (!candidate.ok) {
      if (candidate.code === CLAWHUB_INSTALL_ERROR_CODE.VERSION_NOT_FOUND) {
        continue;
      }
      warnInspectFailure(`${name}@${version}`, candidate.error);
      return selected;
    }
    if (
      hasDownloadableArtifact(candidate) &&
      !validateClawHubReleaseCompatibility({
        packageName: name,
        compatibility: candidate.compatibility,
        runtimeVersion,
      })
    ) {
      params.logger?.warn?.(
        sanitizeTerminalText(
          `Resolved ${params.spec} to ${name}@${selected.version}, but that version is incompatible with this OpenClaw runtime (${runtimeVersion}); using newest compatible ${name}@${candidate.version}.`,
        ),
      );
      return candidate;
    }
  }
  return selected;
}

async function resolveReplacedPluginVersion(
  params: Pick<
    Parameters<typeof installPluginFromClawHub>[0],
    "expectedPluginId" | "extensionsDir" | "installedCopy" | "mode"
  >,
  detail: ClawHubPackageDetail,
): Promise<string | null | undefined> {
  if (params.mode !== "update") {
    return undefined;
  }
  const pluginId =
    normalizeOptionalString(params.expectedPluginId) ??
    normalizeOptionalString(detail.package?.runtimeId) ??
    normalizeOptionalString(detail.package?.capabilities?.runtimeId);
  if (!pluginId || validatePluginId(pluginId)) {
    return null;
  }
  const installPath =
    params.installedCopy?.installPath ?? resolvePluginInstallDir(pluginId, params.extensionsDir);
  if (!params.installedCopy && !(await pathExists(installPath))) {
    return undefined;
  }
  const isBundle =
    !(await detectNativePackageInstallSource(installPath)) &&
    detectBundleManifestFormat(installPath) !== null;
  const version = isBundle
    ? readInstalledBundleVersion(installPath, pluginId)
    : await readInstalledPackageVersion(installPath);
  return version ?? params.installedCopy?.recordedVersion ?? null;
}

export async function installPluginFromClawHub(
  params: InstallSafetyOverrides &
    TimedInstallModeOptions<PluginInstallLogger> &
    PluginInstallArtifactCallbacks & {
      spec: string;
      baseUrl?: string;
      token?: string;
      extensionsDir?: string;
      expectedPluginId?: string;
      expectedIntegrity?: string;
      env?: RuntimeVersionEnv;
      confirmOnUpdate?: boolean;
      confirmInstall?: (warning?: string) => boolean | Promise<boolean>;
      requireClawHubTrust?: boolean;
      retainInstalled?: { record: PluginInstallRecord; installPath: string };
      installedCopy?: { installPath: string; recordedVersion?: string };
      clawhubInstallSource?: ClawHubInstallSource;
    },
): Promise<
  | ({
      ok: true;
    } & Extract<InstallPluginResult, { ok: true }> & {
        clawhub: ClawHubPluginInstallRecordFields;
        packageName: string;
        unchanged?: true;
        warning?: string;
      })
  | ClawHubInstallFailure
  | Extract<InstallPluginResult, { ok: false }>
> {
  const parsed = parseClawHubPluginSpec(params.spec);
  if (!parsed?.name) {
    return buildClawHubInstallFailure(
      `invalid ClawHub plugin spec: ${params.spec}`,
      CLAWHUB_INSTALL_ERROR_CODE.INVALID_SPEC,
    );
  }
  const expectedIntegrity =
    params.expectedIntegrity === undefined
      ? undefined
      : normalizeClawHubSha256Integrity(params.expectedIntegrity);
  if (params.expectedIntegrity !== undefined && !expectedIntegrity) {
    return buildClawHubInstallFailure(
      `invalid expected ClawHub archive integrity: ${sanitizeTerminalText(params.expectedIntegrity)}`,
      CLAWHUB_INSTALL_ERROR_CODE.MISSING_ARCHIVE_INTEGRITY,
    );
  }

  params.logger?.info?.(`Resolving ${formatClawHubSpecifier(parsed)}…`);
  const resolved = await withInstallActivity(params.logger, "resolve", async () => {
    let detail: ClawHubPackageDetail;
    try {
      detail = await fetchClawHubPackageDetail({
        name: parsed.name,
        baseUrl: params.baseUrl,
        token: params.token,
        timeoutMs: params.timeoutMs,
      });
    } catch (error) {
      return mapClawHubRequestError(error, {
        stage: "package",
        name: parsed.name,
      });
    }
    const runtimeVersion = resolveCompatibilityHostVersion(params.env);
    const versionState = await resolveNewestCompatiblePackageVersion({
      detail,
      requestedVersion: parsed.version,
      baseUrl: params.baseUrl,
      token: params.token,
      timeoutMs: params.timeoutMs,
      spec: formatClawHubSpecifier(parsed),
      runtimeVersion,
      expectedIntegrity,
      resolveInstalledVersion: () => resolveReplacedPluginVersion(params, detail),
      logger: params.logger,
    });
    if (!versionState.ok) {
      return versionState;
    }
    const pkg = detail.package;
    if (!pkg) {
      return buildClawHubInstallFailure(
        "Package not found on ClawHub.",
        CLAWHUB_INSTALL_ERROR_CODE.PACKAGE_NOT_FOUND,
      );
    }
    if (pkg.family === "skill") {
      const installRef = pkg.ownerHandle ? `@${pkg.ownerHandle}/${pkg.name}` : pkg.name;
      return buildClawHubInstallFailure(
        `"${pkg.name}" is a skill. Use "openclaw skills install ${installRef}" instead.`,
        CLAWHUB_INSTALL_ERROR_CODE.SKILL_PACKAGE,
      );
    }
    if (pkg.family !== "code-plugin" && pkg.family !== "bundle-plugin") {
      return buildClawHubInstallFailure(
        `Unsupported ClawHub package family: ${pkg.family}`,
        CLAWHUB_INSTALL_ERROR_CODE.UNSUPPORTED_FAMILY,
      );
    }
    if (pkg.channel === "private") {
      return buildClawHubInstallFailure(
        `"${pkg.name}" is private on ClawHub and cannot be installed anonymously.`,
        CLAWHUB_INSTALL_ERROR_CODE.PRIVATE_PACKAGE,
      );
    }

    const compatibilityFailure = validateClawHubReleaseCompatibility({
      packageName: pkg.name,
      compatibility: versionState.compatibility,
      runtimeVersion,
    });
    if (compatibilityFailure) {
      return compatibilityFailure;
    }
    const clawhubFamily = pkg.family;
    const expectedPluginIdInput = params.expectedPluginId;
    const packageRuntimeId = normalizeOptionalString(detail.package?.runtimeId);
    const capabilitiesRuntimeId = normalizeOptionalString(detail.package?.capabilities?.runtimeId);
    if (packageRuntimeId && capabilitiesRuntimeId && packageRuntimeId !== capabilitiesRuntimeId) {
      const failure: Extract<InstallPluginResult, { ok: false }> = {
        ok: false,
        error: `ClawHub package runtime id mismatch: package advertises "${sanitizeTerminalText(packageRuntimeId)}" but capabilities advertise "${sanitizeTerminalText(capabilitiesRuntimeId)}".`,
        code: PLUGIN_INSTALL_ERROR_CODE.PLUGIN_ID_MISMATCH,
      };
      return failure;
    }

    const advertisedRuntimeId = packageRuntimeId ?? capabilitiesRuntimeId;
    const expectedPluginId = normalizeOptionalString(expectedPluginIdInput);
    if (expectedPluginId && advertisedRuntimeId && expectedPluginId !== advertisedRuntimeId) {
      const failure: Extract<InstallPluginResult, { ok: false }> = {
        ok: false,
        error: `ClawHub package runtime id mismatch: expected "${sanitizeTerminalText(expectedPluginId)}", got "${sanitizeTerminalText(advertisedRuntimeId)}".`,
        code: PLUGIN_INSTALL_ERROR_CODE.PLUGIN_ID_MISMATCH,
      };
      return failure;
    }
    const resolvedExpectedPluginId = expectedPluginId ?? advertisedRuntimeId;
    return {
      ok: true as const,
      detail,
      versionState,
      expectedPluginId: resolvedExpectedPluginId,
      clawhubFamily,
    };
  });
  if (!resolved.ok) {
    return resolved;
  }
  const { detail, versionState, expectedPluginId, clawhubFamily } = resolved;
  const expectedClawPackSha256 = normalizeClawHubClawPackInstallFields(
    versionState.clawpack,
  ).clawpackSha256;
  const canonicalPackageName = detail.package?.name ?? parsed.name;
  const officialClawHubPackage = detail.package
    ? isDefaultOfficialClawHubPackage({ baseUrl: params.baseUrl, pkg: detail.package })
    : false;
  logClawHubPackageSummary({
    detail,
    version: versionState.version,
    compatibility: versionState.compatibility,
    baseUrl: params.baseUrl,
    logger: params.logger,
  });
  const trustResult =
    officialClawHubPackage && !params.requireClawHubTrust
      ? null
      : await checkClawHubPackageTrust({
          subject: { kind: "plugin", packageName: canonicalPackageName },
          version: versionState.version,
          baseUrl: params.baseUrl,
          token: params.token,
          timeoutMs: params.timeoutMs,
          logger: params.logger,
          mode: params.mode,
        });
  if (trustResult && !trustResult.ok) {
    return trustResult;
  }
  if (
    (params.mode !== "update" || params.confirmOnUpdate) &&
    params.confirmInstall &&
    !(await params.confirmInstall(trustResult?.warning))
  ) {
    return buildClawHubInstallFailure("Install cancelled.");
  }
  if (!hasDownloadableArtifact(versionState)) {
    return buildClawHubInstallFailure(
      `ClawHub package "${canonicalPackageName}@${versionState.version}" does not expose a downloadable plugin artifact yet. Use "npm:${canonicalPackageName}@${versionState.version}" for launch installs while ClawHub artifact routing is being rolled out.`,
      CLAWHUB_INSTALL_ERROR_CODE.ARTIFACT_UNAVAILABLE,
    );
  }
  const releaseLabel = formatClawHubReleaseLabel(canonicalPackageName, versionState.version);

  let archive;
  params.logger?.info?.(
    `Downloading ${detail.package?.family === "bundle-plugin" ? "bundle" : "plugin"} ${releaseLabel} from ClawHub…`,
  );
  try {
    archive = await withInstallActivity(params.logger, "download", () =>
      downloadClawHubPackageArchive({
        name: canonicalPackageName,
        version: versionState.version,
        artifact: expectedClawPackSha256 ? "clawpack" : "archive",
        baseUrl: params.baseUrl,
        token: params.token,
        timeoutMs: params.timeoutMs,
        installSource: params.clawhubInstallSource,
      }),
    );
  } catch (error) {
    if (isClawHubArtifactDownloadPolicyBlock(error)) {
      return buildClawHubInstallFailure(
        `ClawHub blocked artifact download for "${canonicalPackageName}@${versionState.version}"; install was not started. ${formatErrorMessage(error)}`,
        CLAWHUB_INSTALL_ERROR_CODE.CLAWHUB_DOWNLOAD_BLOCKED,
        undefined,
        versionState.version,
      );
    }
    const downloadErrorMessage = formatErrorMessage(error);
    return buildClawHubInstallFailure(
      expectedClawPackSha256 && error instanceof ClawHubRequestError
        ? `ClawHub artifact download for "${canonicalPackageName}@${versionState.version}" is not available yet (${downloadErrorMessage}). Use "npm:${canonicalPackageName}@${versionState.version}" for launch installs while ClawHub artifact routing is being rolled out.`
        : downloadErrorMessage,
      expectedClawPackSha256 &&
        error instanceof ClawHubRequestError &&
        error.status === 404 &&
        error.requestPath.endsWith("/artifact/download")
        ? CLAWHUB_INSTALL_ERROR_CODE.ARTIFACT_DOWNLOAD_UNAVAILABLE
        : error instanceof ClawHubRequestError
          ? CLAWHUB_INSTALL_ERROR_CODE.ARTIFACT_UNAVAILABLE
          : undefined,
    );
  }
  try {
    let verification: ExtractedArchiveVerification<ClawHubInstallFailure> | undefined;
    if (expectedIntegrity && archive.integrity !== expectedIntegrity) {
      return buildClawHubInstallFailure(
        `ClawHub archive integrity mismatch for "${releaseLabel}": expected ${expectedIntegrity}, got ${archive.integrity}.`,
        CLAWHUB_INSTALL_ERROR_CODE.ARCHIVE_INTEGRITY_MISMATCH,
      );
    }
    if (expectedClawPackSha256) {
      const expectedClawPackIntegrity = normalizeClawHubSha256Integrity(expectedClawPackSha256);
      const expectedNpmIntegrity = normalizeOptionalString(versionState.clawpack?.npmIntegrity);
      if (
        archive.artifact !== "clawpack" ||
        archive.clawpackHeaderSha256 !== expectedClawPackSha256 ||
        archive.sha256Hex !== expectedClawPackSha256 ||
        archive.integrity !== expectedClawPackIntegrity
      ) {
        return buildClawHubInstallFailure(
          `ClawHub ClawPack integrity mismatch for "${releaseLabel}": expected ${expectedClawPackSha256}, got ${archive.sha256Hex}.`,
          CLAWHUB_INSTALL_ERROR_CODE.ARCHIVE_INTEGRITY_MISMATCH,
        );
      }
      if (expectedNpmIntegrity && archive.npmIntegrity !== expectedNpmIntegrity) {
        return buildClawHubInstallFailure(
          `ClawHub ClawPack npm integrity mismatch for "${releaseLabel}": expected ${expectedNpmIntegrity}, got ${archive.npmIntegrity ?? "unknown"}.`,
          CLAWHUB_INSTALL_ERROR_CODE.ARCHIVE_INTEGRITY_MISMATCH,
        );
      }
      const expectedNpmShasum = normalizeOptionalString(versionState.clawpack?.npmShasum);
      if (expectedNpmShasum && archive.npmShasum !== expectedNpmShasum) {
        return buildClawHubInstallFailure(
          `ClawHub ClawPack npm shasum mismatch for "${releaseLabel}": expected ${expectedNpmShasum}, got ${archive.npmShasum ?? "unknown"}.`,
          CLAWHUB_INSTALL_ERROR_CODE.ARCHIVE_INTEGRITY_MISMATCH,
        );
      }
    } else if (versionState.verification?.kind === "archive-integrity") {
      if (archive.integrity !== versionState.verification.integrity) {
        return buildClawHubInstallFailure(
          `ClawHub archive integrity mismatch for "${releaseLabel}": expected ${versionState.verification.integrity}, got ${archive.integrity}.`,
          CLAWHUB_INSTALL_ERROR_CODE.ARCHIVE_INTEGRITY_MISMATCH,
        );
      }
    } else if (versionState.verification) {
      const files = versionState.verification.files;
      const archiveEntries = new Map<string, ArchiveEntryKind>();
      verification = {
        limits: CLAWHUB_ARCHIVE_LIMITS,
        entryFilter: (entry) => {
          if (entry.kind !== "directory") {
            archiveEntries.set(entry.path, entry.kind);
          }
          return "extract";
        },
        onExtractionError: mapClawHubArchiveReadFailure,
        verify: async (extractDir) => {
          const result = await verifyClawHubExtractedFiles({
            extractDir,
            archiveEntries,
            packageName: canonicalPackageName,
            packageVersion: versionState.version,
            files,
          });
          if (!result.ok) {
            return result;
          }
          const validatedPaths = files
            .map((file) => file.path)
            .toSorted()
            .join(", ");
          const validatedGeneratedPaths =
            result.validatedGeneratedPaths.length > 0
              ? ` Validated generated metadata files present in archive: ${result.validatedGeneratedPaths.join(", ")} (JSON parse plus slug/version match only).`
              : "";
          params.logger?.warn?.(
            `ClawHub package "${releaseLabel}" is missing sha256hash; falling back to files[] verification. Validated files: ${validatedPaths}.${validatedGeneratedPaths}`,
          );
          return null;
        },
      };
    }
    const clawhubRegistry = resolveClawHubBaseUrl(params.baseUrl);
    const retention = await prepareClawHubInstalledRetention({
      install: { ...params, expectedPluginId },
      officialClawHubPackage,
      clawhubAuthority: isDefaultClawHubBaseUrl(params.baseUrl) ? "openclaw" : "third-party",
      canonicalPackageName,
      version: versionState.version,
      artifactKind: expectedClawPackSha256 ? "npm-pack" : "legacy-zip",
      hasAttestedDigest: Boolean(
        expectedClawPackSha256 || versionState.verification?.kind === "archive-integrity",
      ),
      integrity: archive.integrity,
    });
    const sourceRecord = {
      source: "clawhub" as const,
      spec: params.spec,
      clawhubUrl: clawhubRegistry,
      clawhubPackage: canonicalPackageName,
      clawhubChannel: detail.package!.channel,
      integrity: archive.integrity,
    };
    const installResult =
      retention.retainedResult ??
      (await installPluginFromArchive<ClawHubInstallFailure>(
        copyPluginInstallTransactionRequest(params, {
          archivePath: archive.archivePath,
          repairDependencies: retention.repairDependencies,
          verification,
          onInstallPolicyWarning: params.onInstallPolicyWarning,
          trustedSourceLinkedOfficialInstall: officialClawHubPackage,
          config: params.config,
          logger: params.logger,
          mode: params.mode,
          extensionsDir: params.extensionsDir,
          timeoutMs: params.timeoutMs,
          workTimeoutMs: params.workTimeoutMs,
          dryRun: params.dryRun,
          expectedPluginId,
          beforePersistentApply: params.beforePersistentApply,
          onPluginArtifactInspect: params.onPluginArtifactInspect,
          onPluginArtifactAccept:
            params.onPluginArtifactAccept &&
            ((artifact) => params.onPluginArtifactAccept!({ ...artifact, sourceRecord })),
          onBeforePluginArtifactCommit:
            params.onBeforePluginArtifactCommit &&
            ((artifact) => params.onBeforePluginArtifactCommit!({ ...artifact, sourceRecord })),
          installPolicyRequest: retention.installPolicyRequest,
        }),
      ));
    if (!installResult.ok) {
      return installResult;
    }

    const pkg = detail.package!;
    const clawpackFields = normalizeClawHubClawPackInstallFields(versionState.clawpack);
    const observedClawPackArtifactFields =
      archive.artifact === "clawpack"
        ? ({
            artifactKind: "npm-pack",
            artifactFormat: "tgz",
            ...(archive.npmIntegrity ? { npmIntegrity: archive.npmIntegrity } : {}),
            ...(archive.npmShasum ? { npmShasum: archive.npmShasum } : {}),
            ...(archive.npmTarballName ? { npmTarballName: archive.npmTarballName } : {}),
          } satisfies Partial<ClawHubPluginInstallRecordFields>)
        : ({
            artifactKind: "legacy-zip",
            artifactFormat: "zip",
          } satisfies Partial<ClawHubPluginInstallRecordFields>);
    const expectedTarballName = normalizeOptionalString(versionState.clawpack?.npmTarballName);
    return {
      ...installResult,
      ...(retention.retainedResult ? { unchanged: true as const } : {}),
      ...(trustResult?.warning ? { warning: trustResult.warning } : {}),
      packageName: canonicalPackageName,
      clawhub: {
        source: "clawhub",
        clawhubUrl: clawhubRegistry,
        clawhubPackage: canonicalPackageName,
        clawhubFamily,
        clawhubChannel: pkg.channel,
        version: installResult.version ?? versionState.version,
        integrity: archive.integrity,
        resolvedAt: new Date().toISOString(),
        ...clawpackFields,
        ...observedClawPackArtifactFields,
        ...(trustResult ? trustResult.trustInstallRecordFields : {}),
        ...(expectedTarballName && !archive.npmTarballName
          ? { npmTarballName: expectedTarballName }
          : {}),
      },
    };
  } finally {
    await archive.cleanup().catch((error: unknown) => {
      params.logger?.warn?.(
        `Failed to remove temporary ClawHub archive: ${formatErrorMessage(error)}`,
      );
    });
  }
}
