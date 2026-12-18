import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { loadNpmPackageVersions, resolveNpmSpecMetadata } from "../infra/install-source-utils.js";
import {
  isPrereleaseSemverVersion,
  type NpmSpecResolution,
  type ParsedRegistryNpmSpec,
} from "../infra/npm-registry-spec.js";
import { comparePackageUpdateVersions } from "../infra/package-update-utils.js";
import type { PluginInstallRuntime } from "./install-shared.js";
import {
  PLUGIN_INSTALL_ERROR_CODE,
  type PluginInstallFailureResult,
  type PluginInstallLogger,
} from "./install-types.js";
import { validateOpenClawPackageInstallCompatibility } from "./package-compat.js";

export function isNpmPackageNotFoundMessage(error: string): boolean {
  const normalized = error.trim();
  if (normalized.startsWith("Package not found on npm:")) {
    return true;
  }
  return /E404|404 not found|not in this registry/i.test(normalized);
}

export type TrustedOfficialPrereleaseResolution = {
  resolvedPrereleaseVersion: string;
  warning: string;
} & (
  | { kind: "stable"; resolution: NpmSpecResolution }
  | { kind: "prerelease-only"; resolution: NpmSpecResolution }
  | { kind: "allow-prerelease-only" }
);

export async function resolveTrustedOfficialPrereleaseResolution(params: {
  spec: ParsedRegistryNpmSpec;
  resolvedPrereleaseVersion: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  killProcessTree?: boolean;
}): Promise<TrustedOfficialPrereleaseResolution | null> {
  if (!params.spec.name.startsWith("@openclaw/")) {
    return null;
  }
  const semverVersions = await loadNpmPackageVersions({
    packageName: params.spec.name,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    killProcessTree: params.killProcessTree,
  });
  if (!semverVersions) {
    return null;
  }
  const stableVersion = semverVersions
    .filter((value) => !isPrereleaseSemverVersion(value))
    .toSorted(comparePackageUpdateVersions)
    .at(-1);
  let version = stableVersion;
  if (!stableVersion) {
    const prereleaseVersion = semverVersions.toSorted(comparePackageUpdateVersions).at(-1);
    if (!prereleaseVersion) {
      return null;
    }
    if (prereleaseVersion === params.resolvedPrereleaseVersion) {
      return {
        kind: "allow-prerelease-only",
        resolvedPrereleaseVersion: params.resolvedPrereleaseVersion,
        warning: `Resolved ${params.spec.raw} to prerelease version ${params.resolvedPrereleaseVersion}; allowing it because this trusted official OpenClaw package has no stable npm versions yet.`,
      };
    }
    version = prereleaseVersion;
  }

  const spec = `${params.spec.name}@${version}`;
  const metadataResult = await resolveNpmSpecMetadata({
    spec,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
  });
  if (!metadataResult.ok) {
    return null;
  }
  return {
    kind: stableVersion ? "stable" : "prerelease-only",
    resolution: metadataResult.metadata,
    resolvedPrereleaseVersion: params.resolvedPrereleaseVersion,
    warning: stableVersion
      ? `Resolved ${params.spec.raw} to prerelease version ${params.resolvedPrereleaseVersion}; falling back to stable ${spec} for this trusted official OpenClaw install.`
      : `Resolved ${params.spec.raw} to prerelease version ${params.resolvedPrereleaseVersion}; using newest prerelease ${spec} because this trusted official OpenClaw package has no stable npm versions yet.`,
  };
}

function shouldResolveLatestCompatibleNpmVersion(spec: ParsedRegistryNpmSpec): boolean {
  return (
    spec.selectorKind === "none" ||
    (spec.selectorKind === "tag" && (spec.selector ?? "").toLowerCase() === "latest")
  );
}

function shouldResolveCompatiblePrereleaseNpmVersion(params: {
  spec: ParsedRegistryNpmSpec;
  currentVersion: string;
}): boolean {
  if (!isPrereleaseSemverVersion(params.currentVersion)) {
    return false;
  }
  if (params.spec.selectorKind === "none") {
    return true;
  }
  return (
    params.spec.selectorKind === "tag" && (params.spec.selector ?? "").toLowerCase() !== "latest"
  );
}

export function resolvePrereleaseChannel(version: string): string | null {
  if (!isPrereleaseSemverVersion(version)) {
    return null;
  }
  const match = /^\s*v?\d+\.\d+\.\d+-([0-9A-Za-z]+)(?:[.-]|$)/.exec(version);
  return match?.[1]?.toLowerCase() ?? null;
}

export function canResolveAroundCompatibilityError(error: PluginInstallFailureResult): boolean {
  return (
    error.code === PLUGIN_INSTALL_ERROR_CODE.INCOMPATIBLE_HOST_VERSION ||
    error.code === PLUGIN_INSTALL_ERROR_CODE.INCOMPATIBLE_PLUGIN_API
  );
}

export function validateNpmResolutionCompatibility(params: {
  runtime: PluginInstallRuntime;
  parsedSpec: ParsedRegistryNpmSpec;
  expectedPluginId?: string;
  resolution: NpmSpecResolution;
}): PluginInstallFailureResult | null {
  return validateOpenClawPackageInstallCompatibility({
    currentHostVersion: params.runtime.resolveCompatibilityHostVersion(),
    pluginId: params.expectedPluginId ?? params.resolution.name ?? params.parsedSpec.name,
    packageMetadata: params.resolution.packageOpenClaw,
  });
}

export async function resolveLatestCompatibleNpmResolution(params: {
  runtime: PluginInstallRuntime;
  parsedSpec: ParsedRegistryNpmSpec;
  expectedPluginId?: string;
  currentResolution: NpmSpecResolution;
  timeoutMs: number;
  signal?: AbortSignal;
  logger: PluginInstallLogger;
}): Promise<NpmSpecResolution | null> {
  if (!params.currentResolution.version) {
    return null;
  }
  const currentVersion = params.currentResolution.version;
  const allowPrereleaseCandidates = shouldResolveCompatiblePrereleaseNpmVersion({
    spec: params.parsedSpec,
    currentVersion,
  });
  const prereleaseChannel = allowPrereleaseCandidates
    ? resolvePrereleaseChannel(currentVersion)
    : null;
  if (!shouldResolveLatestCompatibleNpmVersion(params.parsedSpec) && !allowPrereleaseCandidates) {
    return null;
  }

  const compatible = await findNewestCompatibleNpmResolution({
    packageName: params.parsedSpec.name,
    belowVersion: currentVersion,
    isCandidate: (version) =>
      allowPrereleaseCandidates
        ? resolvePrereleaseChannel(version) === prereleaseChannel
        : !isPrereleaseSemverVersion(version),
    isCompatible: (resolution) =>
      !validateNpmResolutionCompatibility({
        runtime: params.runtime,
        parsedSpec: params.parsedSpec,
        expectedPluginId: params.expectedPluginId,
        resolution,
      }),
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    onInspectFailure: (spec, error) =>
      params.logger.warn?.(
        terminalText`Could not inspect ${spec} while looking for a compatible plugin version: ${error}`,
      ),
  });
  if (compatible) {
    params.logger.warn?.(
      terminalText`Resolved ${params.parsedSpec.raw} to ${params.currentResolution.resolvedSpec ?? currentVersion}, but that version is incompatible with this OpenClaw runtime; using newest compatible ${compatible.resolvedSpec ?? `${params.parsedSpec.name}@${compatible.version}`}.`,
    );
  }
  return compatible;
}

export async function findNewestCompatibleNpmResolution(params: {
  packageName: string;
  belowVersion: string;
  isCandidate: (version: string) => boolean;
  isCompatible: (resolution: NpmSpecResolution) => boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onInspectFailure?: (spec: string, error: string, category?: "metadata-env") => void;
  onListFailure?: () => void;
}): Promise<NpmSpecResolution | null> {
  const versions = await loadNpmPackageVersions({
    packageName: params.packageName,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    killProcessTree: true,
  });
  if (!versions) {
    params.onListFailure?.();
    return null;
  }
  const candidates = versions
    .filter(params.isCandidate)
    .filter((version) => comparePackageUpdateVersions(version, params.belowVersion) < 0)
    .toSorted(comparePackageUpdateVersions)
    .toReversed();
  for (const version of candidates) {
    const spec = `${params.packageName}@${version}`;
    const metadataResult = await resolveNpmSpecMetadata({
      spec,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    });
    if (!metadataResult.ok) {
      params.onInspectFailure?.(spec, metadataResult.error, metadataResult.category);
      continue;
    }
    if (params.isCompatible(metadataResult.metadata)) {
      return metadataResult.metadata;
    }
  }
  return null;
}
