import fs from "node:fs";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isEmbeddedStandaloneModule } from "../../cli-invocation.mjs";
import { matchRootFileOpenFailure, openRootFile } from "../infra/boundary-file-read.js";
import { resolveRootPath } from "../infra/boundary-path.js";
import type { PluginDiagnostic } from "./manifest-types.js";
import {
  getPackageManifestMetadata,
  resolvePackageExtensionEntries,
  type PackageManifest,
} from "./manifest.js";
import {
  isTypeScriptPackageEntry,
  listBuiltRuntimeEntryCandidates,
} from "./package-entrypoints.js";
import { checkPluginCacheEntry, pluginCacheExistsSync } from "./plugin-cache-files.js";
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
  rejectHardlinks?: boolean;
};

function reportPackageEntryDiagnostic(
  params: Pick<PackageEntrySourceParams, "diagnostics" | "pluginIdHint" | "sourceLabel">,
  level: PluginDiagnostic["level"],
  message: string,
): null {
  params.diagnostics.push({
    level,
    ...(params.pluginIdHint ? { pluginId: params.pluginIdHint } : {}),
    message,
    source: params.sourceLabel,
  });
  return null;
}

function resolvePackageRuntimeExtensionEntries(params: {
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

/** Validates package extension/setup entries before installing a plugin package. */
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

  const candidate = candidates.find((entry) => pluginCacheExistsSync(entry)) ?? source;
  const opened = checkPluginCacheEntry({
    rootDir: params.packageDir,
    relativePath: path.relative(params.packageDir, candidate),
    rootRealPath: params.packageRootRealPath,
    rejectHardlinks,
  });
  if (!opened.ok) {
    return matchRootFileOpenFailure(opened, {
      path: () => null,
      io: () =>
        reportPackageEntryDiagnostic(
          params,
          "warn",
          `extension entry unreadable (I/O error): ${params.entryPath}`,
        ),
      fallback: () =>
        reportPackageEntryDiagnostic(
          params,
          "error",
          `extension entry escapes package directory: ${params.entryPath}`,
        ),
    });
  }
  return opened.exists ? opened.path : null;
}

function resolveSafePackageEntry(
  params: PackageEntrySourceParams,
): { relativePath: string; existingSource?: string } | null {
  const absolutePath = path.resolve(params.packageDir, params.entryPath);
  if (pluginCacheExistsSync(absolutePath)) {
    const existingSource = resolvePackageEntrySource(params);
    if (!existingSource) {
      return null;
    }
    return {
      relativePath: path.relative(params.packageDir, absolutePath).replace(/\\/g, "/"),
      existingSource,
    };
  }

  const checked = checkPluginCacheEntry({
    rootDir: params.packageDir,
    relativePath: params.entryPath,
    rootRealPath: params.packageRootRealPath,
    rejectHardlinks: params.rejectHardlinks ?? true,
  });
  if (!checked.ok) {
    return reportPackageEntryDiagnostic(
      params,
      "error",
      `extension entry escapes package directory: ${params.entryPath}`,
    );
  }
  return { relativePath: path.relative(params.packageDir, absolutePath).replace(/\\/g, "/") };
}

function resolvePackageRuntimeEntrySource(
  params: PackageEntrySourceParams & {
    sourceEntryLabel?: string;
    runtimeEntryPath?: string;
    runtimeEntryLabel?: string;
    origin: PluginOrigin;
    // undefined preserves the origin default; false explicitly allows source fallback.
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
    for (const candidate of builtEntryCandidates) {
      if (!pluginCacheExistsSync(path.resolve(params.packageDir, candidate))) {
        continue;
      }
      return resolvePackageEntrySource({
        ...params,
        entryPath: candidate,
      });
    }
    // Installed packages must ship compiled JS for TS entries; only trusted source paths fall back.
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

/** Resolves the runtime setup source for a plugin package manifest. */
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

/** Resolves runtime extension sources for a plugin package manifest. */
export function resolvePackageRuntimeExtensionSources(
  params: Parameters<typeof resolvePackageRuntimeExtensions>[0],
): string[] {
  return resolvePackageRuntimeExtensions(params).map((entry) => entry.source);
}

/** Keeps declarations paired with their runtime sources when earlier entries cannot resolve. */
function resolvePackageRuntimeExtensions(params: {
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

export function derivePackagePluginIdHint(packageName: unknown): string | undefined {
  const rawPackageName = normalizeOptionalString(packageName);
  if (!rawPackageName) {
    return undefined;
  }
  // Scoped package names must normalize to their unscoped runtime owner so
  // diagnostics, config keys, and discovered plugin identities cannot diverge.
  const unscoped = rawPackageName.slice(rawPackageName.lastIndexOf("/") + 1);
  for (const suffix of ["-provider", "-plugin"]) {
    if (unscoped.endsWith(suffix) && unscoped.length > suffix.length) {
      return unscoped.slice(0, -suffix.length);
    }
  }
  return normalizeOptionalString(unscoped);
}

type ResolvedPluginPackageEntry = {
  idHint: string;
  entryPath: string;
  source: string;
  legacyRuntimeId?: string;
};

export function resolvePluginPackageEntries(
  params: Omit<Parameters<typeof resolvePackageRuntimeExtensions>[0], "extensions"> & {
    extensions?: readonly string[];
    manifestId?: string;
  },
): ResolvedPluginPackageEntry[] {
  const extensions =
    params.extensions ?? resolvePackageExtensionEntries(params.manifest ?? undefined).entries;
  const resolved = resolvePackageRuntimeExtensions({ ...params, extensions });
  const metadata = getPackageManifestMetadata(params.manifest ?? undefined);
  const packageId =
    normalizeOptionalString(params.manifestId) ??
    normalizeOptionalString(metadata?.plugin?.id) ??
    derivePackagePluginIdHint(params.manifest?.name) ??
    path.basename(params.packageDir);
  if (extensions.length === 1) {
    return resolved.map((entry) => ({ ...entry, idHint: packageId }));
  }

  const declaredNameOf = (entry: string) => path.win32.parse(entry).name;
  const declarations = groupPluginRecords(extensions, declaredNameOf);
  const hasRuntimeMapping =
    Array.isArray(metadata?.runtimeExtensions) && metadata.runtimeExtensions.length > 0;
  const entries = resolved.map(({ entryPath, source }) => ({
    entryPath,
    source,
    declaredName: declaredNameOf(entryPath),
    runtimeName: path.parse(source).name,
  }));
  const runtimeGroups = groupPluginRecords(entries, (entry) => entry.runtimeName);
  const keepRuntimeName = new Set<string>();
  for (const [name, group] of declarations) {
    if (group.length > 1) {
      keepRuntimeName.add(name);
    }
  }
  // Keep both released owners when a declaration would take another entry's old ID.
  for (const { declaredName, runtimeName } of entries) {
    if (
      declaredName !== runtimeName &&
      declarations.has(runtimeName) &&
      runtimeGroups.get(runtimeName)?.length === 1
    ) {
      keepRuntimeName.add(declaredName);
      keepRuntimeName.add(runtimeName);
    }
  }
  const result: ResolvedPluginPackageEntry[] = [];
  const reportedIds = new Set<string>();
  for (const [source, group] of groupPluginRecords(entries, (entry) => entry.source)) {
    if (group.length > 1) {
      reportPackageEntryDiagnostic(
        { ...params, pluginIdHint: packageId },
        "error",
        `plugin package entries ${group.map((entry) => entry.entryPath).join(", ")} ` +
          `resolve to the same runtime file "${path.relative(params.packageDir, source)}"`,
      );
      continue;
    }
    const { entryPath, declaredName, runtimeName } = group[0]!;
    const siblings = runtimeGroups.get(runtimeName)!;
    // Inferred builds preserve the basename. Only a paired runtime declaration can rename it.
    const usesRuntimeName = !hasRuntimeMapping || keepRuntimeName.has(declaredName);
    if (usesRuntimeName && siblings.length > 1) {
      if (!reportedIds.has(runtimeName)) {
        reportedIds.add(runtimeName);
        const id = `${packageId}/${runtimeName}`;
        reportPackageEntryDiagnostic(
          { ...params, pluginIdHint: id },
          "error",
          `plugin package entries collide on derived id "${id}" ` +
            `(${siblings.map((entry) => path.relative(params.packageDir, entry.source)).join(", ")}); ` +
            "rename the entry files to unique basenames",
        );
      }
      continue;
    }
    result.push({
      idHint: `${packageId}/${usesRuntimeName ? runtimeName : declaredName}`,
      entryPath,
      source,
      ...(!usesRuntimeName && declaredName !== runtimeName && siblings.length === 1
        ? { legacyRuntimeId: `${packageId}/${runtimeName}` }
        : {}),
    });
  }
  return result;
}
