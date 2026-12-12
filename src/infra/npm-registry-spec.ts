import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  compareBuild,
  parse as parseSemver,
  prerelease as parseSemverPrerelease,
  valid as validSemver,
} from "semver";
import {
  compareOpenClawReleaseVersions,
  isOpenClawCorrectionSemver,
  normalizeLegacyDotBetaVersion,
  parseOpenClawReleaseVersion,
  toOpenClawComparableVersion,
} from "./semver.js";

export { compareOpenClawReleaseVersions };
export { resolveNpmJsonEntries } from "../../scripts/lib/npm-json-output.mts";

export type NpmSpecResolution = {
  name?: string;
  version?: string;
  resolvedSpec?: string;
  integrity?: string;
  shasum?: string;
  resolvedAt?: string;
  packageOpenClaw?: Record<string, unknown>;
};

type NpmResolutionFields = {
  resolvedName?: string;
  resolvedVersion?: string;
  resolvedSpec?: string;
  integrity?: string;
  shasum?: string;
  resolvedAt?: string;
};

export function buildNpmResolutionFields(resolution?: NpmSpecResolution): NpmResolutionFields {
  return {
    resolvedName: resolution?.name,
    resolvedVersion: resolution?.version,
    resolvedSpec: resolution?.resolvedSpec,
    integrity: resolution?.integrity,
    shasum: resolution?.shasum,
    resolvedAt: resolution?.resolvedAt,
  };
}

const DIST_TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Parsed registry-only npm spec accepted by plugin install flows.
 * Selectors are limited to exact versions and dist-tags; URL/git/file specs
 * are rejected before they can execute on the gateway host.
 */
export type ParsedRegistryNpmSpec = {
  name: string;
  raw: string;
  selector?: string;
  selectorKind: "none" | "exact-version" | "tag";
  selectorIsPrerelease: boolean;
};

export function parseRegistryNpmSpecResult(
  rawSpec: string,
): { ok: true; parsed: ParsedRegistryNpmSpec } | { ok: false; error: string } {
  const spec = rawSpec.trim();
  if (!spec) {
    return { ok: false, error: "missing npm spec" };
  }
  if (/\s/.test(spec)) {
    return { ok: false, error: "unsupported npm spec: whitespace is not allowed" };
  }
  // Registry-only: no URLs, git, file, or alias protocols.
  // Keep strict: this runs on the gateway host.
  if (spec.includes("://")) {
    return { ok: false, error: "unsupported npm spec: URLs are not allowed" };
  }
  if (spec.includes("#")) {
    return { ok: false, error: "unsupported npm spec: git refs are not allowed" };
  }
  if (spec.includes(":")) {
    return { ok: false, error: "unsupported npm spec: protocol specs are not allowed" };
  }

  const at = spec.lastIndexOf("@");
  const hasSelector = at > 0;
  const name = hasSelector ? spec.slice(0, at) : spec;
  const selector = hasSelector ? spec.slice(at + 1) : "";

  // Accept only registry package names; file paths, aliases, and URL/git specs are intentionally
  // rejected before this point because plugin installs run on the gateway host.
  const unscopedName = /^[a-z0-9][a-z0-9-._~]*$/;
  const scopedName = /^@[a-z0-9][a-z0-9-._~]*\/[a-z0-9][a-z0-9-._~]*$/;
  const isValidName = name.startsWith("@") ? scopedName.test(name) : unscopedName.test(name);
  if (!isValidName) {
    return {
      ok: false,
      error: "unsupported npm spec: expected <name> or <name>@<version> from the npm registry",
    };
  }
  let exactVersion: string | null = null;
  if (hasSelector) {
    if (!selector) {
      return { ok: false, error: "unsupported npm spec: missing version/tag after @" };
    }
    if (/[\\/]/.test(selector)) {
      return { ok: false, error: "unsupported npm spec: invalid version/tag" };
    }
    exactVersion = validSemver(selector);
    if (!exactVersion && !DIST_TAG_RE.test(selector)) {
      return {
        ok: false,
        error: "unsupported npm spec: use an exact version or dist-tag (ranges are not allowed)",
      };
    }
  }
  return {
    ok: true,
    parsed: {
      name,
      raw: spec,
      ...(hasSelector ? { selector } : {}),
      selectorKind: !hasSelector ? "none" : exactVersion ? "exact-version" : "tag",
      selectorIsPrerelease:
        exactVersion !== null &&
        parseSemverPrerelease(exactVersion) !== null &&
        !isOpenClawStableCorrectionVersion(selector),
    },
  };
}

/** Parses a registry-only npm package spec into package name and optional selector metadata. */
export function parseRegistryNpmSpec(rawSpec: string): ParsedRegistryNpmSpec | null {
  const parsed = parseRegistryNpmSpecResult(rawSpec);
  return parsed.ok ? parsed.parsed : null;
}

/** Validates a registry-only npm spec and returns a user-facing error when rejected. */
export function validateRegistryNpmSpec(rawSpec: string): string | null {
  const parsed = parseRegistryNpmSpecResult(rawSpec);
  return parsed.ok ? null : parsed.error;
}

/** Returns whether a value is an exact semver selector, with optional leading `v`. */
export function isExactSemverVersion(value: string): boolean {
  return validSemver(value.trim()) !== null;
}

/** Returns whether npm reads `<name>@<value>` as an exact registry version. */
export function isExactRegistryVersion(value: string): boolean {
  // npm-package-arg recognizes archives before semver, including after a package name.
  return isExactSemverVersion(value) && !/\.(?:tgz|tar\.gz|tar)$/iu.test(value.trim());
}

/** Returns whether a version is an OpenClaw monthly patch stable correction release. */
function isOpenClawStableCorrectionVersion(value: string): boolean {
  const parsed = parseOpenClawReleaseVersion(value);
  return parsed !== null && isOpenClawCorrectionSemver(parsed);
}

/** Resolves stable correction releases to their shared base release cohort. */
export function resolveOpenClawReleaseCohortVersion(value: string): string {
  const trimmed = value.trim();
  const parsed = parseOpenClawReleaseVersion(trimmed);
  return parsed && isOpenClawCorrectionSemver(parsed)
    ? `${parsed.major}.${parsed.minor}.${parsed.patch}`
    : trimmed;
}

/** Compares update versions, preserving monthly corrections and legacy dot-beta tags. */
export function compareSemverStrings(a: string | null, b: string | null): number | null {
  const comparable = (value: string | null): string | null => {
    const normalized = value ? normalizeLegacyDotBetaVersion(value) : null;
    const parsed = normalized
      ? (parseSemver(normalized) ?? parseOpenClawReleaseVersion(normalized.replace(/^v/iu, "")))
      : null;
    if (!parsed) {
      return null;
    }
    // Classify each version once. Pairwise calendar fallbacks make mixed release sorts cyclic.
    // SemVer.version discards real build metadata; only calendar corrections get a synthetic rank.
    return parseOpenClawReleaseVersion(parsed.version)
      ? toOpenClawComparableVersion(parsed)
      : parsed.version;
  };
  const left = comparable(a);
  const right = comparable(b);
  return left && right ? compareBuild(left, right) : null;
}

/** Returns whether an exact semver value is a prerelease, excluding stable correction releases. */
export function isPrereleaseSemverVersion(value: string): boolean {
  const trimmed = value.trim();
  return parseSemverPrerelease(trimmed) !== null && !isOpenClawStableCorrectionVersion(trimmed);
}

/**
 * Enforces explicit opt-in before an npm spec may resolve to a prerelease.
 * Bare specs and `latest` stay on stable releases unless the resolved version
 * is an OpenClaw stable correction.
 */
export function isPrereleaseResolutionAllowed(params: {
  spec: ParsedRegistryNpmSpec;
  resolvedVersion?: string;
}): boolean {
  if (!params.resolvedVersion || !isPrereleaseSemverVersion(params.resolvedVersion)) {
    return true;
  }
  // Bare specs and `latest` should not drift into beta/rc builds; prereleases require a tag or
  // exact prerelease selector so automation remains stable.
  if (params.spec.selectorKind === "none") {
    return false;
  }
  if (params.spec.selectorKind === "exact-version") {
    return params.spec.selectorIsPrerelease;
  }
  return normalizeLowercaseStringOrEmpty(params.spec.selector) !== "latest";
}

/** Formats the install error shown when a registry spec resolves to a disallowed prerelease. */
export function formatPrereleaseResolutionError(params: {
  spec: ParsedRegistryNpmSpec;
  resolvedVersion: string;
}): string {
  const selectorHint =
    params.spec.selectorKind === "none" ||
    normalizeLowercaseStringOrEmpty(params.spec.selector) === "latest"
      ? `Use "npm:${params.spec.name}@beta" (or another prerelease tag) or an exact prerelease version to opt in explicitly.`
      : `Use an explicit prerelease tag or exact prerelease version if you want prerelease installs.`;
  return `Resolved ${params.spec.raw} to prerelease version ${params.resolvedVersion}, but prereleases are only installed when explicitly requested. ${selectorHint}`;
}
