import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { extractErrorCode, formatErrorMessageWithCode, hasErrnoCode } from "../infra/errors.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolveUserPath } from "../utils.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import { normalizePluginId } from "./config-state.js";
import type { PluginDiagnostic } from "./manifest-types.js";
import type { OpenClawPackageManifest } from "./manifest.js";
import { resolvePackagePluginApiRange, satisfiesPluginApiRange } from "./package-compat.js";
import {
  pluginCacheExistsSync,
  pluginCacheStatSync,
  readPluginCacheDirectory,
  readPluginCacheFile,
} from "./plugin-cache-files.js";
import type { PluginStatFacts } from "./plugin-cache-files.types.js";
import type { PluginOrigin } from "./plugin-origin.types.js";
import { PLUGIN_AVAILABILITY_POLICY } from "./runtime-degraded-state.js";

const CONFIGURED_PLUGIN_PATH_UNAVAILABLE = "configured-plugin-path-unavailable";
const CONFIGURED_PLUGIN_PATH_INSPECTION_FAILED = "configured-plugin-path-inspection-failed";

const OPENSHELL_2026_12_20_NPM_ENTRY_SHA256 =
  "23ee8250fc7384a4dfcff89bdc026aefb75407d8add21e344d4429d9b526098e";

function matchesPublishedOpenShellEntry(params: {
  packageDir: string;
  rootRealPath?: string;
  rejectHardlinks?: boolean;
}): boolean {
  const entry = readPluginCacheFile({
    rootDir: params.packageDir,
    rootRealPath: params.rootRealPath,
    rejectHardlinks: params.rejectHardlinks ?? true,
    relativePath: "dist/index.js",
    maxBytes: 74_204,
  });
  return entry.ok && entry.hash === OPENSHELL_2026_12_20_NPM_ENTRY_SHA256;
}

export function shouldSkipIncompatiblePackagePluginApi(params: {
  inspectingPreviousArtifact?: boolean;
  origin: PluginOrigin;
  packageManifest: OpenClawPackageManifest | undefined;
  packageName?: string;
  packageVersion?: string;
  rootRealPath?: string;
  rejectHardlinks?: boolean;
  pluginId: string;
  packageDir: string;
  env: NodeJS.ProcessEnv;
  diagnostics: PluginDiagnostic[];
}): boolean {
  if (params.origin === "bundled") {
    return false;
  }
  const packagePluginApiRangeCheck = resolvePackagePluginApiRange(params.packageManifest);
  if (!packagePluginApiRangeCheck.ok) {
    params.diagnostics.push({
      level: "warn",
      configDisposition: "preserve",
      source: path.join(params.packageDir, "package.json"),
      message: `invalid package plugin API metadata: ${packagePluginApiRangeCheck.error}; skipping discovery (check package.json openclaw.compat.pluginApi)`,
      pluginId: params.pluginId,
    });
    return true;
  }
  const packagePluginApiRange = packagePluginApiRangeCheck.range;
  if (!packagePluginApiRange || params.inspectingPreviousArtifact) {
    return false;
  }
  const compatibilityHostVersion = resolveCompatibilityHostVersion(params.env);
  const supported = satisfiesPluginApiRange(compatibilityHostVersion, packagePluginApiRange);
  if (
    supported &&
    params.packageName === "@openclaw/openshell-sandbox" &&
    params.packageVersion === "2026.12.20" &&
    Array.isArray(params.packageManifest?.runtimeExtensions) &&
    params.packageManifest.runtimeExtensions.includes("./dist/index.js") &&
    matchesPublishedOpenShellEntry(params)
  ) {
    params.diagnostics.push({
      level: "warn",
      configDisposition: "preserve",
      source: path.join(params.packageDir, "package.json"),
      pluginId: params.pluginId,
      message:
        "OpenShell 2026.12.20 requires workspace SDK exports unavailable on this host; skipping discovery. Keep the matching stable host and provider together until a compatible provider is installed.",
    });
    return true;
  }
  if (supported) {
    return false;
  }
  params.diagnostics.push({
    level: "warn",
    configDisposition: "preserve",
    source: path.join(params.packageDir, "package.json"),
    message: `plugin requires plugin API ${packagePluginApiRange}, but this host is ${compatibilityHostVersion}; skipping discovery (check "openclaw --version", OPENCLAW_COMPATIBILITY_HOST_VERSION, or run "openclaw doctor")`,
    pluginId: params.pluginId,
  });
  return true;
}

export function isConfiguredPluginPathDiagnosticCode(code: unknown) {
  return (
    code === CONFIGURED_PLUGIN_PATH_UNAVAILABLE || code === CONFIGURED_PLUGIN_PATH_INSPECTION_FAILED
  );
}

export function pluginPathFailureDiagnostic(
  source: string,
  origin: PluginOrigin,
  error: unknown,
): PluginDiagnostic {
  if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
    const errorCode = extractErrorCode(error) ?? "UNKNOWN";
    const recovery =
      errorCode === "EACCES" || errorCode === "EPERM"
        ? `Fix permissions on ${source}`
        : errorCode === "ELOOP"
          ? `Fix the symbolic link loop at ${source}`
          : `Resolve the filesystem inspection error on ${source}`;
    const fixHint = `${recovery}, then run \`${PLUGIN_AVAILABILITY_POLICY.repairCommand}\`.`;
    return {
      level: "warn",
      code:
        origin === "config"
          ? CONFIGURED_PLUGIN_PATH_INSPECTION_FAILED
          : "plugin-discovery-inspection-failed",
      ...(origin === "config" ? { configDisposition: "preserve" as const } : {}),
      errorCode,
      source,
      fixHint,
      message: `${origin === "config" ? "Configured plugin load path" : "Plugin discovery path"} inspection failed: ${source} (${formatErrorMessageWithCode(error)}). Uninspected plugin configuration is preserved. ${fixHint}`,
    };
  }
  return origin === "config"
    ? {
        level: "warn",
        code: CONFIGURED_PLUGIN_PATH_UNAVAILABLE,
        configDisposition: "preserve",
        source,
        message: `Configured plugin load path is unavailable: ${source}. Uninspected plugin configuration is preserved. Restore access to the path, then run \`${PLUGIN_AVAILABILITY_POLICY.repairCommand}\`.`,
      }
    : { level: "error", source, message: `plugin path not found: ${source}` };
}

export function inspectPluginLoadPath(
  source: string,
  origin: PluginOrigin,
  diagnostics: PluginDiagnostic[],
): PluginStatFacts | null {
  try {
    const stat = pluginCacheStatSync(source, true);
    if (!stat && !pluginCacheExistsSync(source)) {
      diagnostics.push(pluginPathFailureDiagnostic(source, origin, undefined));
    }
    if (origin === "config" && stat) {
      if (stat.isDirectory()) {
        readPluginCacheDirectory(source);
      } else if (!stat.isFile()) {
        throw Object.assign(new Error("Plugin load path is not a regular file or directory"), {
          code: "ERR_INVALID_FILE_TYPE",
        });
      }
    }
    return stat;
  } catch (error) {
    diagnostics.push(pluginPathFailureDiagnostic(source, origin, error));
    return null;
  }
}

const warnedUninspectedPluginMessages = new AsyncLocalStorage<Set<string>>();

export function withUninspectedPluginWarningScope<T>(run: () => T): T {
  const existing = warnedUninspectedPluginMessages.getStore();
  return existing ? run() : warnedUninspectedPluginMessages.run(new Set<string>(), run);
}

export function findUninspectedPluginDiagnostic(diagnostics: readonly PluginDiagnostic[]) {
  return diagnostics.find((diagnostic) => diagnostic.configDisposition === "preserve");
}

function uninspectedPluginDiagnosticKey(diagnostic: PluginDiagnostic): string {
  return `${diagnostic.code ?? ""}\0${diagnostic.source ?? ""}\0${diagnostic.message}`;
}

function formatUninspectedPluginDiagnosticWarning(diagnostic: PluginDiagnostic): string {
  const source = diagnostic.source?.trim();
  if (!source || diagnostic.message.includes(source)) {
    return diagnostic.message;
  }
  return `${diagnostic.message} (${source})`;
}

function findUninspectedPluginDiagnostics(
  diagnostics: readonly PluginDiagnostic[],
): PluginDiagnostic[] {
  const seen = new Set<string>();
  const matches: PluginDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    if (diagnostic.configDisposition !== "preserve") {
      continue;
    }
    const key = uninspectedPluginDiagnosticKey(diagnostic);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    matches.push(diagnostic);
  }
  return matches;
}

export function warnUninspectedPluginDiagnostics(
  diagnostics: readonly PluginDiagnostic[],
  warn: (message: string) => void,
  subsystem = "plugins/doctor-contracts",
): PluginDiagnostic | undefined {
  const matches = findUninspectedPluginDiagnostics(diagnostics);
  if (matches.length === 0) {
    return undefined;
  }
  const warned = warnedUninspectedPluginMessages.getStore() ?? new Set<string>();
  for (const diagnostic of matches) {
    const key = `${subsystem}\0${uninspectedPluginDiagnosticKey(diagnostic)}`;
    if (warned.has(key)) {
      continue;
    }
    warned.add(key);
    warn(formatUninspectedPluginDiagnosticWarning(diagnostic));
  }
  return matches[0];
}

export function pluginDiagnosticToConfigWarning(diagnostic: PluginDiagnostic, configPath: string) {
  return {
    path: configPath,
    message: diagnostic.message,
    code: diagnostic.code,
    source: diagnostic.source,
    ...(diagnostic.errorCode ? { errorCode: diagnostic.errorCode } : {}),
    ...(diagnostic.fixHint ? { fixHint: diagnostic.fixHint } : {}),
  };
}

export function hasIncompletePluginDiscovery(diagnostics: readonly PluginDiagnostic[]): boolean {
  return diagnostics.some(
    (diagnostic) => diagnostic.level === "error" || diagnostic.configDisposition === "preserve",
  );
}

export function createBlockedPluginDiagnosticLookup(params: {
  diagnostics: readonly PluginDiagnostic[];
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}) {
  const BLOCKED_PLUGIN_CANDIDATE_PREFIX = "blocked plugin candidate:";
  const blockedPluginDiagnostics = new Map<string, { message: string; source?: string }>();
  const blockedPluginDiagnosticsWithSource: Array<{ message: string; source: string }> = [];
  const normalizeBlockedDiagnosticPath = (value: string | undefined): string => {
    const trimmed = value?.trim();
    if (!trimmed) {
      return "";
    }
    try {
      return path.resolve(resolveUserPath(trimmed, params.env ?? process.env));
    } catch {
      return path.resolve(trimmed);
    }
  };
  for (const diag of params.diagnostics) {
    if (!diag.message.startsWith(BLOCKED_PLUGIN_CANDIDATE_PREFIX)) {
      continue;
    }
    if (!diag.pluginId && diag.source) {
      blockedPluginDiagnosticsWithSource.push({ message: diag.message, source: diag.source });
    }
    if (diag.pluginId) {
      const normalizedPluginId = normalizePluginId(diag.pluginId);
      for (const key of [diag.pluginId, normalizedPluginId]) {
        if (key && !blockedPluginDiagnostics.has(key)) {
          blockedPluginDiagnostics.set(key, {
            message: diag.message,
            ...(diag.source ? { source: diag.source } : {}),
          });
        }
      }
    }
  }
  const blockedDiagnosticSourceMatchesPluginId = (
    diagnostic: { message: string; source: string },
    pluginId: string,
  ): boolean => {
    const normalizedPluginId = normalizePluginId(pluginId);
    if (!normalizedPluginId) {
      return false;
    }
    const sourcePath = normalizeBlockedDiagnosticPath(diagnostic.source);
    if (!sourcePath) {
      return false;
    }
    if (
      normalizePluginId(path.basename(sourcePath)) === normalizedPluginId ||
      normalizePluginId(path.basename(path.dirname(sourcePath))) === normalizedPluginId
    ) {
      return true;
    }
    for (const loadPath of params.config?.plugins?.load?.paths ?? []) {
      const resolvedLoadPath = normalizeBlockedDiagnosticPath(loadPath);
      if (
        resolvedLoadPath &&
        normalizePluginId(path.basename(resolvedLoadPath)) === normalizedPluginId &&
        (isPathInside(resolvedLoadPath, sourcePath) || isPathInside(sourcePath, resolvedLoadPath))
      ) {
        return true;
      }
    }
    return false;
  };
  return (pluginId: string) =>
    blockedPluginDiagnostics.get(pluginId) ??
    blockedPluginDiagnostics.get(normalizePluginId(pluginId)) ??
    blockedPluginDiagnosticsWithSource.find((diagnostic) =>
      blockedDiagnosticSourceMatchesPluginId(diagnostic, pluginId),
    );
}
