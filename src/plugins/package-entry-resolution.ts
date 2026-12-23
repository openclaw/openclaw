import fs from "node:fs";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isEmbeddedStandaloneModule } from "../../cli-invocation.mjs";
import {
  isRootFileMissingFailure,
  matchRootFileOpenFailure,
  openRootFile,
  type RootFileOpenFailure,
} from "../infra/boundary-file-read.js";
import { resolveRootPath } from "../infra/boundary-path.js";
import { hasErrnoCode } from "../infra/errno.js";
import { pluginPathFailureDiagnostic } from "./discovery-availability.js";
import type { PluginDiagnostic } from "./manifest-types.js";
import { getPackageManifestMetadata, type PackageManifest } from "./manifest.js";
import {
  isTypeScriptPackageEntry,
  listBuiltRuntimeEntryCandidates,
} from "./package-entrypoints.js";
import { checkPluginCacheEntry, pluginCacheStatSync } from "./plugin-cache-files.js";
import type { PluginOrigin } from "./plugin-origin.types.js";
import { groupPluginRecords } from "./record-groups.js";

type ExtensionEntryValidation = { ok: true; exists: boolean } | { ok: false; error: string };

type RuntimeExtensionsResolution =
  | { ok: true; runtimeExtensions: string[] }
  | { ok: false; error: string };

type PackageEntrySourceParams = {
  packageDir: string;
  packageRootRealPath?: string;
  entryPath: string;
  pluginIdHint?: string;
  sourceLabel: string;
  diagnostics: PluginDiagnostic[];
  origin: PluginOrigin;
  rejectHardlinks?: boolean;
};

function reportPackageEntryDiagnostic(
  params: Pick<PackageEntrySourceParams, "diagnostics" | "pluginIdHint" | "sourceLabel" | "origin">,
  level: PluginDiagnostic["level"],
  message: string,
  failure?: RootFileOpenFailure,
): null {
  params.diagnostics.push({
    ...(failure &&
    !(failure.reason === "path" && !failure.error) &&
    !isRootFileMissingFailure(failure)
      ? pluginPathFailureDiagnostic(params.sourceLabel, params.origin, failure.error ?? failure)
      : {}),
    level,
    ...(params.pluginIdHint ? { pluginId: params.pluginIdHint } : {}),
    message,
    source: params.sourceLabel,
  });
  return null;
}

export function resolvePackageRuntimeExtensionEntries(params: {
  manifest: PackageManifest | null | undefined;
  extensions: readonly string[];
}): RuntimeExtensionsResolution {
  const declared = getPackageManifestMetadata(params.manifest ?? undefined)?.runtimeExtensions;
  const runtimeExtensions: string[] = [];
  if (!Array.isArray(declared)) {
    return { ok: true, runtimeExtensions };
  }
  for (const [index, entry] of declared.entries()) {
    const normalized = normalizeOptionalString(entry);
    if (!normalized) {
      return {
        ok: false,
        error: `package.json openclaw.runtimeExtensions[${index}] must be a non-empty string`,
      };
    }
    runtimeExtensions.push(normalized);
  }
  if (runtimeExtensions.length > 0 && runtimeExtensions.length !== params.extensions.length) {
    return {
      ok: false,
      error:
        `package.json openclaw.runtimeExtensions length (${runtimeExtensions.length}) ` +
        `must match openclaw.extensions length (${params.extensions.length})`,
    };
  }
  return { ok: true, runtimeExtensions };
}

function missingCompiledRuntimeEntryMessage(params: {
  context: "install" | "installed";
  entry: string;
  candidates: readonly string[];
}): string {
  const label = params.context === "install" ? "package install" : "installed plugin package";
  const recovery =
    params.context === "install"
      ? "retry installation after the publisher ships compiled JavaScript"
      : "update or reinstall the plugin after the publisher ships compiled JavaScript, or disable/uninstall the plugin until then";
  return `${label} requires compiled runtime output for TypeScript entry ${params.entry}: expected ${params.candidates.join(", ")}. This is a plugin packaging issue, not a local config problem; ${recovery}. TypeScript source fallback is only supported for source checkouts and local development paths.`;
}

async function validatePackageExtensionEntry(params: {
  packageDir: string;
  entry: string;
  label: string;
  requireExisting: boolean;
}): Promise<ExtensionEntryValidation> {
  const absolutePath = path.resolve(params.packageDir, params.entry);
  try {
    const resolved = await resolveRootPath({
      absolutePath,
      rootPath: params.packageDir,
      boundaryLabel: "plugin package directory",
    });
    if (isEmbeddedStandaloneModule(absolutePath)) {
      return { ok: true, exists: true };
    }
    if (!resolved.exists) {
      return params.requireExisting
        ? { ok: false, error: `${params.label} not found: ${params.entry}` }
        : { ok: true, exists: false };
    }
  } catch {
    return {
      ok: false,
      error: `${params.label} escapes plugin directory: ${params.entry}`,
    };
  }

  const opened = await openRootFile({
    absolutePath,
    rootPath: params.packageDir,
    boundaryLabel: "plugin package directory",
  });
  if (!opened.ok) {
    return matchRootFileOpenFailure(opened, {
      path: () => ({ ok: false, error: `${params.label} not found: ${params.entry}` }),
      io: () => ({ ok: false, error: `${params.label} unreadable: ${params.entry}` }),
      validation: () => ({
        ok: false,
        error: `${params.label} failed plugin directory boundary checks: ${params.entry}`,
      }),
      fallback: () => ({
        ok: false,
        error: `${params.label} failed plugin directory boundary checks: ${params.entry}`,
      }),
    });
  }
  fs.closeSync(opened.fd);
  return { ok: true, exists: true };
}

async function validatePackageEntryForInstall(params: {
  packageDir: string;
  entry: string;
  runtimeEntry?: string;
  entryKind: "extension" | "setup";
  allowSourceTypeScriptEntries?: boolean;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const entryLabel = `${params.entryKind} entry`;
  const validateEntry = (entry: string, label = entryLabel, requireExisting = false) =>
    validatePackageExtensionEntry({
      packageDir: params.packageDir,
      entry,
      label,
      requireExisting,
    });
  const sourceEntry = await validateEntry(params.entry);
  if (!sourceEntry.ok) {
    return sourceEntry;
  }

  if (params.runtimeEntry) {
    const runtimeResult = await validateEntry(params.runtimeEntry, `runtime ${entryLabel}`, true);
    return runtimeResult.ok ? { ok: true } : runtimeResult;
  }

  const builtEntryCandidates = listBuiltRuntimeEntryCandidates(params.entry);
  for (const builtEntry of builtEntryCandidates) {
    const builtResult = await validateEntry(builtEntry, `inferred runtime ${entryLabel}`);
    if (!builtResult.ok) {
      return builtResult;
    }
    if (builtResult.exists) {
      return { ok: true };
    }
  }

  if (
    sourceEntry.exists &&
    (!isTypeScriptPackageEntry(params.entry) || params.allowSourceTypeScriptEntries)
  ) {
    return { ok: true };
  }
  if (builtEntryCandidates.length > 0) {
    return {
      ok: false,
      error: missingCompiledRuntimeEntryMessage({
        context: "install",
        entry: params.entry,
        candidates: builtEntryCandidates,
      }),
    };
  }
  return { ok: false, error: `${params.entryKind} entry not found: ${params.entry}` };
}

export async function validatePackageExtensionEntriesForInstall(params: {
  packageDir: string;
  extensions: string[];
  manifest: PackageManifest;
  allowSourceTypeScriptEntries?: boolean;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const runtimeResolution = resolvePackageRuntimeExtensionEntries(params);
  if (!runtimeResolution.ok) {
    return runtimeResolution;
  }

  for (const [index, entry] of params.extensions.entries()) {
    const result = await validatePackageEntryForInstall({
      packageDir: params.packageDir,
      entry,
      runtimeEntry: runtimeResolution.runtimeExtensions[index],
      entryKind: "extension",
      allowSourceTypeScriptEntries: params.allowSourceTypeScriptEntries,
    });
    if (!result.ok) {
      return result;
    }
  }

  const packageManifest = getPackageManifestMetadata(params.manifest);
  const setupEntry = normalizeOptionalString(packageManifest?.setupEntry);
  const runtimeSetupEntry = normalizeOptionalString(packageManifest?.runtimeSetupEntry);
  if (runtimeSetupEntry && !setupEntry) {
    return {
      ok: false,
      error: "package.json openclaw.runtimeSetupEntry requires openclaw.setupEntry",
    };
  }
  if (setupEntry) {
    return await validatePackageEntryForInstall({
      packageDir: params.packageDir,
      entry: setupEntry,
      runtimeEntry: runtimeSetupEntry,
      entryKind: "setup",
      allowSourceTypeScriptEntries: params.allowSourceTypeScriptEntries,
    });
  }

  return { ok: true };
}

function findExistingPackageEntry(
  params: PackageEntrySourceParams,
  candidates: readonly string[],
): string | undefined {
  for (const candidate of candidates) {
    const source = path.resolve(params.packageDir, candidate);
    try {
      if (pluginCacheStatSync(source, true)) {
        return candidate;
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
        params.diagnostics.push(pluginPathFailureDiagnostic(source, params.origin, error));
      }
    }
  }
  return undefined;
}

function resolvePackageEntrySource(params: PackageEntrySourceParams): string | null {
  const source = path.resolve(params.packageDir, params.entryPath);
  const rejectHardlinks = params.rejectHardlinks ?? true;
  const candidates = [source];
  if (!rejectHardlinks) {
    const builtCandidate = source.replace(/\.[^.]+$/u, ".js");
    if (builtCandidate !== source) {
      candidates.push(builtCandidate);
    }
  }

  // Probe failures remain visible to cleanup, but do not select an entry.
  // Once selected, a candidate must pass safety validation without fallback.
  const candidate = findExistingPackageEntry(params, candidates) ?? source;
  return (
    resolveSafePackageEntry({
      ...params,
      entryPath: path.relative(params.packageDir, candidate),
    })?.existingSource ?? null
  );
}

function resolveSafePackageEntry(
  params: PackageEntrySourceParams,
): { relativePath: string; existingSource?: string } | null {
  const absolutePath = path.resolve(params.packageDir, params.entryPath);
  const relativePath = path.relative(params.packageDir, absolutePath).replace(/\\/g, "/");
  const checked = checkPluginCacheEntry({
    rootDir: params.packageDir,
    relativePath: params.entryPath,
    rootRealPath: params.packageRootRealPath,
    rejectHardlinks: params.rejectHardlinks ?? true,
  });
  if (!checked.ok) {
    if (isRootFileMissingFailure(checked) || (checked.reason === "path" && !checked.error)) {
      return { relativePath };
    }
    return reportPackageEntryDiagnostic(
      params,
      checked.reason === "io" ? "warn" : "error",
      checked.reason === "io"
        ? `extension entry unreadable (I/O error): ${params.entryPath}`
        : `extension entry escapes package directory: ${params.entryPath}`,
      checked,
    );
  }
  return { relativePath, ...(checked.exists ? { existingSource: checked.path } : {}) };
}

function resolvePackageRuntimeEntrySource(
  params: PackageEntrySourceParams & {
    sourceEntryLabel?: string;
    runtimeEntryPath?: string;
    runtimeEntryLabel?: string;
    origin: PluginOrigin;
    requireBuiltRuntimeEntry?: boolean;
  },
): string | null {
  const safeEntry = resolveSafePackageEntry(params);
  if (!safeEntry) {
    return null;
  }

  if (params.runtimeEntryPath) {
    const runtimeSource = resolvePackageEntrySource({
      ...params,
      entryPath: params.runtimeEntryPath,
    });
    if (runtimeSource) {
      return runtimeSource;
    }
    return reportPackageEntryDiagnostic(
      params,
      "error",
      `${params.runtimeEntryLabel ?? "runtime entry"} not found: ${params.runtimeEntryPath}`,
    );
  }

  if (params.origin === "config" || params.origin === "global") {
    const builtEntryCandidates = listBuiltRuntimeEntryCandidates(safeEntry.relativePath);
    const candidate = findExistingPackageEntry(params, builtEntryCandidates);
    if (candidate) {
      return resolvePackageEntrySource({ ...params, entryPath: candidate });
    }
    if (
      (params.requireBuiltRuntimeEntry ?? params.origin === "global") &&
      isTypeScriptPackageEntry(safeEntry.relativePath)
    ) {
      return reportPackageEntryDiagnostic(
        params,
        "warn",
        missingCompiledRuntimeEntryMessage({
          context: "installed",
          entry: safeEntry.relativePath,
          candidates: builtEntryCandidates,
        }),
      );
    }
  }

  if (safeEntry.existingSource) {
    return safeEntry.existingSource;
  }

  if (params.rejectHardlinks === false) {
    const trustedFallbackSource = resolvePackageEntrySource(params);
    if (trustedFallbackSource) {
      return trustedFallbackSource;
    }
  }

  return reportPackageEntryDiagnostic(
    params,
    "error",
    `${params.sourceEntryLabel ?? "extension entry"} not found: ${safeEntry.relativePath}`,
  );
}

export function resolvePackageSetupSource(params: {
  packageDir: string;
  packageRootRealPath?: string;
  manifest: PackageManifest | null;
  pluginIdHint?: string;
  origin: PluginOrigin;
  requireBuiltRuntimeEntry?: boolean;
  sourceLabel: string;
  diagnostics: PluginDiagnostic[];
  rejectHardlinks?: boolean;
}): string | null {
  const packageManifest = getPackageManifestMetadata(params.manifest ?? undefined);
  const setupEntryPath = normalizeOptionalString(packageManifest?.setupEntry);
  if (!setupEntryPath) {
    return null;
  }
  return resolvePackageRuntimeEntrySource({
    ...params,
    entryPath: setupEntryPath,
    sourceEntryLabel: "setup entry",
    runtimeEntryPath: normalizeOptionalString(packageManifest?.runtimeSetupEntry),
    runtimeEntryLabel: "runtime setup entry",
    pluginIdHint:
      params.pluginIdHint ??
      normalizeOptionalString(packageManifest?.plugin?.id) ??
      normalizeOptionalString(packageManifest?.channel?.id),
  });
}

export function resolvePackageRuntimeExtensionSources(
  params: Parameters<typeof resolvePackageRuntimeExtensions>[0],
): string[] {
  return resolvePackageRuntimeExtensions(params).map((entry) => entry.source);
}

export function resolvePackageRuntimeExtensions(params: {
  packageDir: string;
  packageRootRealPath?: string;
  manifest: PackageManifest | null;
  extensions: readonly string[];
  origin: PluginOrigin;
  pluginIdHint?: string;
  requireBuiltRuntimeEntry?: boolean;
  sourceLabel: string;
  diagnostics: PluginDiagnostic[];
  rejectHardlinks?: boolean;
}): Array<{ entryPath: string; source: string }> {
  const runtimeResolution = resolvePackageRuntimeExtensionEntries(params);
  if (!runtimeResolution.ok) {
    reportPackageEntryDiagnostic(params, "error", runtimeResolution.error);
    return [];
  }

  return params.extensions.flatMap((entryPath, index) => {
    const source = resolvePackageRuntimeEntrySource({
      ...params,
      entryPath,
      sourceEntryLabel: "extension entry",
      runtimeEntryPath: runtimeResolution.runtimeExtensions[index],
      runtimeEntryLabel: "runtime extension entry",
    });
    return source ? [{ entryPath, source }] : [];
  });
}

export type PackEntryIdHints = { idHint: string; runtimeIdHint?: string };

function preparePackEntryIds(
  packageId: string,
  extensions: readonly string[],
  runtimeIds: Iterable<string>,
) {
  const declared = groupPluginRecords(extensions, (file) =>
    path.win32.parse(file).name.toLowerCase(),
  );
  const released = groupPluginRecords(runtimeIds, (id) => id.toLowerCase());
  return (entry: string, runtimeId: string): PackEntryIdHints => {
    const name = path.win32.parse(entry).name;
    const idHint = packageId + "/" + name;
    return extensions.length > 1 &&
      declared.get(name.toLowerCase())?.length === 1 &&
      released.get(runtimeId.toLowerCase())?.length === 1 &&
      !released.has(idHint.toLowerCase())
      ? { idHint, runtimeIdHint: runtimeId }
      : { idHint: runtimeId };
  };
}

export function resolvePluginPackageEntryIds(
  packageId: string,
  extensions: readonly string[],
  sources: readonly { entryPath: string; source: string }[],
) {
  const groups = groupPluginRecords(sources, ({ source }) =>
    extensions.length > 1 ? packageId + "/" + path.parse(source).name : packageId,
  );
  const entryIds = preparePackEntryIds(packageId, extensions, groups.keys());
  const entries: Array<PackEntryIdHints & { entryPath: string; source: string }> = [];
  const collisions: Array<{ id: string; sources: string[] }> = [];
  for (const [idHint, group] of groups) {
    if (extensions.length > 1 && group.length > 1) {
      collisions.push({ id: idHint, sources: group.map((entry) => entry.source) });
      continue;
    }
    for (const entry of group) {
      entries.push({ ...entry, ...entryIds(entry.entryPath, idHint) });
    }
  }
  return { entries, collisions };
}
