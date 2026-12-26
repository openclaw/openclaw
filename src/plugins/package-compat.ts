import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  prerelease as parseSemverPrerelease,
  satisfies as satisfiesSemver,
  validRange,
} from "semver";
import { PLUGIN_INSTALL_ERROR_CODE, type PluginInstallFailureResult } from "./install-types.js";
import { checkMinHostVersion } from "./min-host-version.js";

function normalizePartialComparableVersion(version: string): {
  version: string;
  isPartial: boolean;
} {
  const trimmed = version.trim();
  return /^[vV]?[0-9]+\.[0-9]+$/.test(trimmed)
    ? { version: `${trimmed}.0`, isPartial: true }
    : { version: trimmed, isPartial: false };
}

function normalizePluginApiVersionForComparator(version: string, target: string): string {
  const normalizedCorrection = OPENCLAW_NUMERIC_CORRECTION_PATTERN.exec(version.trim())?.[1];
  if (normalizedCorrection) {
    return normalizedCorrection;
  }
  return parseSemverPrerelease(normalizePartialComparableVersion(target).version)
    ? version
    : (OPENCLAW_RELEASE_SUFFIX_PATTERN.exec(version.trim())?.[1] ?? version);
}

function parseComparator(token: string): { target: string; comparator: string } | null {
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token);
  const operator = match?.[1] ?? "";
  const target = match?.[2]?.trim();
  if (!target || /^[<>=^~]/.test(target)) {
    return null;
  }
  const normalizedTarget = normalizePartialComparableVersion(target);
  const comparator =
    normalizedTarget.isPartial && !operator
      ? `>=${normalizedTarget.version}`
      : `${operator}${normalizedTarget.version}`;
  return validRange(comparator, { includePrerelease: true }) === null
    ? null
    : { target, comparator };
}

function parsePluginApiRange(range: string) {
  if (range.includes("||")) {
    return null;
  }
  const comparators = normalizeStringEntries(range.trim().split(/\s+/)).map(parseComparator);
  return comparators.length > 0 && comparators.every((entry) => entry !== null)
    ? comparators
    : null;
}

export function isValidPluginApiRange(range: string): boolean {
  return parsePluginApiRange(range) !== null;
}

const OPENCLAW_RELEASE_SUFFIX_PATTERN =
  /^[vV]?(\d{4}\.[1-9]\d?\.[1-9]\d*)(?:-\d+|-(?:alpha|beta|rc)\.\d+)$/i;
const OPENCLAW_NUMERIC_CORRECTION_PATTERN = /^[vV]?(\d{4}\.[1-9]\d?\.[1-9]\d*)-\d+$/;

/** Result of reading package.json openclaw.compat.pluginApi metadata. */
type PackagePluginApiRangeResult = { ok: true; range?: string } | { ok: false; error: string };

/** Resolves the plugin API compatibility range declared by package metadata. */
export function resolvePackagePluginApiRange(
  packageMetadata: unknown,
): PackagePluginApiRangeResult {
  if (!isRecord(packageMetadata) || !("compat" in packageMetadata)) {
    return { ok: true };
  }
  const compat = packageMetadata.compat;
  if (compat === undefined || compat === null) {
    return { ok: true };
  }
  if (!isRecord(compat)) {
    return { ok: false, error: "package.json openclaw.compat must be an object" };
  }
  if (!("pluginApi" in compat)) {
    return { ok: true };
  }
  const pluginApi = compat.pluginApi;
  if (typeof pluginApi !== "string") {
    return { ok: false, error: "package.json openclaw.compat.pluginApi must be a string" };
  }
  const range = pluginApi.trim();
  if (!range) {
    return { ok: false, error: "package.json openclaw.compat.pluginApi must not be empty" };
  }
  return { ok: true, range };
}

/** Checks whether a host plugin API version satisfies a package plugin API range. */
export function satisfiesPluginApiRange(
  pluginApiVersion: string,
  pluginApiRange?: string | null,
): boolean {
  if (!pluginApiRange) {
    return true;
  }
  return (
    parsePluginApiRange(pluginApiRange)?.every(({ target, comparator }) =>
      satisfiesSemver(
        normalizePluginApiVersionForComparator(pluginApiVersion, target),
        comparator,
        { includePrerelease: true },
      ),
    ) ?? false
  );
}

type PackageCompatibilityParams = {
  currentHostVersion: string;
  packageMetadata?: unknown;
  allowLegacyBareSemver?: boolean;
};

export function checkOpenClawPackageCompatibility(params: PackageCompatibilityParams) {
  const { currentHostVersion } = params;
  const installMetadata = isRecord(params.packageMetadata)
    ? params.packageMetadata.install
    : undefined;
  const minHostVersionCheck = checkMinHostVersion({
    currentVersion: currentHostVersion,
    minHostVersion: isRecord(installMetadata) ? installMetadata.minHostVersion : undefined,
    allowLegacyBareSemver: params.allowLegacyBareSemver,
  });
  if (!minHostVersionCheck.ok) {
    return minHostVersionCheck;
  }

  // Host requirements take precedence in both install errors and registry diagnostics.
  const pluginApiRangeCheck = resolvePackagePluginApiRange(params.packageMetadata);
  if (!pluginApiRangeCheck.ok) {
    return { ...pluginApiRangeCheck, kind: "invalid_plugin_api" as const };
  }
  const pluginApiRange = pluginApiRangeCheck.range;
  if (pluginApiRange && !satisfiesPluginApiRange(currentHostVersion, pluginApiRange)) {
    return { ok: false as const, kind: "incompatible_plugin_api" as const, range: pluginApiRange };
  }
  return { ok: true as const };
}

export function validateOpenClawPackageInstallCompatibility(
  params: PackageCompatibilityParams & { pluginId: string },
): PluginInstallFailureResult | null {
  const compatibility = checkOpenClawPackageCompatibility(params);
  if (compatibility.ok) {
    return null;
  }
  switch (compatibility.kind) {
    case "invalid":
      return {
        ok: false,
        error: `invalid package.json openclaw.install.minHostVersion: ${compatibility.error}`,
        code: PLUGIN_INSTALL_ERROR_CODE.INVALID_MIN_HOST_VERSION,
      };
    case "unknown_host_version":
      return {
        ok: false,
        error: `plugin "${params.pluginId}" requires OpenClaw >=${compatibility.requirement.minimumLabel}, but this host version could not be determined. Re-run from a released build or set OPENCLAW_VERSION and retry.`,
        code: PLUGIN_INSTALL_ERROR_CODE.UNKNOWN_HOST_VERSION,
      };
    case "incompatible":
      return {
        ok: false,
        error: `plugin "${params.pluginId}" requires OpenClaw >=${compatibility.requirement.minimumLabel}, but this host is ${compatibility.currentVersion}. Upgrade OpenClaw and retry.`,
        code: PLUGIN_INSTALL_ERROR_CODE.INCOMPATIBLE_HOST_VERSION,
      };
    case "invalid_plugin_api":
      return {
        ok: false,
        error: `invalid package.json openclaw.compat.pluginApi: ${compatibility.error}`,
        code: PLUGIN_INSTALL_ERROR_CODE.INVALID_PLUGIN_API,
      };
    default:
      return {
        ok: false,
        error: `plugin "${params.pluginId}" requires plugin API ${compatibility.range}, but this OpenClaw runtime exposes ${params.currentHostVersion}. Upgrade OpenClaw or install a compatible plugin version and retry.`,
        code: PLUGIN_INSTALL_ERROR_CODE.INCOMPATIBLE_PLUGIN_API,
      };
  }
}
