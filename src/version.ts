import { createRequire } from "node:module";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveLoadedCommitHash } from "./infra/git-commit.js";

const CORE_PACKAGE_NAME = "openclaw";

const PACKAGE_JSON_CANDIDATES = [
  "../package.json",
  "../../package.json",
  "../../../package.json",
  "./package.json",
] as const;

const BUILD_INFO_CANDIDATES = [
  "../build-info.json",
  "../../build-info.json",
  "./build-info.json",
] as const;

function readStringFromJsonCandidates(
  moduleUrl: string,
  candidates: readonly string[],
  field: "version",
  requirePackageName = false,
): string | null {
  try {
    const require = createRequire(moduleUrl);
    for (const candidate of candidates) {
      try {
        const parsed = require(candidate) as { name?: unknown; version?: unknown };
        const value = normalizeOptionalString(parsed[field]);
        if (!value) {
          continue;
        }
        if (requirePackageName && parsed.name !== CORE_PACKAGE_NAME) {
          continue;
        }
        return value;
      } catch {}
    }
    return null;
  } catch {
    return null;
  }
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = normalizeOptionalString(value);
    if (trimmed && trimmed.toLowerCase() !== "undefined" && trimmed.toLowerCase() !== "null") {
      return trimmed;
    }
  }
  return undefined;
}

function readVersionFromPackageJsonForModuleUrl(moduleUrl: string): string | null {
  return readStringFromJsonCandidates(moduleUrl, PACKAGE_JSON_CANDIDATES, "version", true);
}

function readVersionFromBuildInfoForModuleUrl(moduleUrl: string): string | null {
  return readStringFromJsonCandidates(moduleUrl, BUILD_INFO_CANDIDATES, "version");
}

export function readBuildIdFromBuildInfoForModuleUrl(moduleUrl: string): string | null {
  return readBuildProvenanceForModuleUrl(moduleUrl)?.buildId ?? null;
}

export type BuildProvenance = {
  buildId: string;
  version?: string;
  commit?: string;
  builtAt?: string;
  buildInfoPath?: string;
};

export function readBuildProvenanceForModuleUrl(moduleUrl: string): BuildProvenance | null {
  try {
    const require = createRequire(moduleUrl);
    for (const candidate of BUILD_INFO_CANDIDATES) {
      try {
        // SAFETY: every field is read as unknown and normalized before use.
        const parsed = require(candidate) as Record<string, unknown>;
        const buildId = normalizeOptionalString(parsed.buildId);
        if (buildId && buildId.length <= 96) {
          const provenance: BuildProvenance = { buildId };
          for (const field of ["version", "commit", "builtAt"] as const) {
            const value = normalizeOptionalString(parsed[field]);
            if (value) {
              provenance[field] = value;
            }
          }
          try {
            provenance.buildInfoPath = require.resolve(candidate);
          } catch {}
          return provenance;
        }
      } catch {}
    }
  } catch {}
  return null;
}

export function resolveVersionFromModuleUrl(moduleUrl: string): string | null {
  return (
    readVersionFromBuildInfoForModuleUrl(moduleUrl) ||
    readVersionFromPackageJsonForModuleUrl(moduleUrl)
  );
}

export function resolveBinaryVersion(params: {
  moduleUrl: string;
  bundledVersion?: string;
}): string {
  return (
    resolveVersionFromModuleUrl(params.moduleUrl) || firstNonEmpty(params.bundledVersion) || "0.0.0"
  );
}

export type RuntimeVersionEnv = {
  [key: string]: string | undefined;
};

const RUNTIME_SERVICE_VERSION_FALLBACK = "unknown";
type RuntimeVersionPreference = "env-first" | "runtime-first";

export function resolveUsableRuntimeVersion(version: string | undefined): string | undefined {
  const trimmed = normalizeOptionalString(version);
  if (!trimmed || trimmed === "0.0.0") {
    return undefined;
  }
  return trimmed;
}

function resolveVersionFromRuntimeSources(params: {
  env: RuntimeVersionEnv;
  runtimeVersion: string | undefined;
  fallback: string;
  preference: RuntimeVersionPreference;
}): string {
  const preferredCandidates =
    params.preference === "env-first"
      ? [params.env["OPENCLAW_VERSION"], params.runtimeVersion]
      : [params.runtimeVersion, params.env["OPENCLAW_VERSION"]];
  return (
    firstNonEmpty(...preferredCandidates, params.env["npm_package_version"]) ?? params.fallback
  );
}

export function resolveRuntimeServiceVersion(
  env: RuntimeVersionEnv = process.env as RuntimeVersionEnv,
  fallback = RUNTIME_SERVICE_VERSION_FALLBACK,
): string {
  return resolveVersionFromRuntimeSources({
    env,
    runtimeVersion: resolveUsableRuntimeVersion(VERSION),
    fallback,
    preference: "env-first",
  });
}

const RUNTIME_SERVICE_BUILD = readBuildProvenanceForModuleUrl(import.meta.url);
const RUNTIME_SERVICE_COMMIT = resolveLoadedCommitHash({ moduleUrl: import.meta.url });

export function resolveRuntimeServiceBuildId(): string | null {
  return RUNTIME_SERVICE_BUILD?.buildId ?? null;
}

export function resolveRuntimeServiceBuildProvenance(): BuildProvenance | null {
  return RUNTIME_SERVICE_BUILD;
}

export function resolveRuntimeServiceCommit(): string | null {
  return RUNTIME_SERVICE_COMMIT;
}

export function resolveRuntimeServiceBuiltAt(): string | null {
  const builtAt = Date.parse(RUNTIME_SERVICE_BUILD?.builtAt ?? "");
  return Number.isFinite(builtAt) ? new Date(builtAt).toISOString() : null;
}

export function resolveCompatibilityHostVersion(
  env: RuntimeVersionEnv = process.env as RuntimeVersionEnv,
): string {
  const explicitCompatibilityVersion = firstNonEmpty(env.OPENCLAW_COMPATIBILITY_HOST_VERSION);
  if (explicitCompatibilityVersion) {
    return explicitCompatibilityVersion;
  }
  return resolveVersionFromRuntimeSources({
    env,
    runtimeVersion: resolveUsableRuntimeVersion(VERSION),
    fallback: RUNTIME_SERVICE_VERSION_FALLBACK,
    preference: env === (process.env as RuntimeVersionEnv) ? "runtime-first" : "env-first",
  });
}

export const VERSION = resolveBinaryVersion({
  moduleUrl: import.meta.url,
  bundledVersion: process.env.OPENCLAW_BUNDLED_VERSION,
});
