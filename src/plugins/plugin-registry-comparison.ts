import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  InstalledPluginIndex,
  InstalledPluginIndexRecord,
} from "./installed-plugin-index-types.js";
import { isPathInside, safeRealpathSync } from "./path-safety.js";
import type {
  PluginRegistryDifference,
  PluginRegistryDifferenceFacet,
} from "./plugin-registry-snapshot.types.js";
import { groupPluginRecords } from "./record-groups.js";

export function isContainedPluginPath(
  rootPath: string,
  targetPath: string,
  cache: Map<string, string>,
): boolean {
  const resolveProjectedPath = (inputPath: string): string | null => {
    const target = path.resolve(inputPath);
    for (let cursor = target; ; cursor = path.dirname(cursor)) {
      const cached = cache.get(cursor);
      if (cached !== undefined) {
        return cursor === target ? cached : path.resolve(cached, path.relative(cursor, target));
      }
      try {
        const stat = fs.lstatSync(cursor);
        let realCursor: string | null = null;
        if (process.platform !== "win32" && !stat.isSymbolicLink()) {
          const parent = path.dirname(cursor);
          if (parent !== cursor) {
            const cachedParent = cache.get(parent);
            if (cachedParent !== undefined) {
              realCursor = path.join(cachedParent, path.basename(cursor));
              cache.set(cursor, realCursor);
            }
          }
        }
        realCursor ??= safeRealpathSync(cursor, cache);
        return realCursor
          ? cursor === target
            ? realCursor
            : path.resolve(realCursor, path.relative(cursor, target))
          : null;
      } catch {
        if (cursor === path.dirname(cursor)) {
          return null;
        }
      }
    }
  };
  const root = resolveProjectedPath(rootPath);
  if (!root) {
    return false;
  }
  if (rootPath === targetPath) {
    return true;
  }
  const target = resolveProjectedPath(targetPath);
  return Boolean(target && isPathInside(root, target));
}

function resolvePluginRegistryRecordContent(
  plugin: InstalledPluginIndexRecord,
  comparePackageJsonPath: boolean,
): unknown {
  const {
    doctorContractFile: _doctorContractFile,
    manifestFile: _manifestFile,
    sourceAdmissions: _sourceAdmissions,
    packageBuild,
    packageJson,
    ...record
  } = plugin;
  const stableRecord = Object.assign(
    record,
    packageBuild?.bundledDist === undefined
      ? {}
      : { packageBuild: { bundledDist: packageBuild.bundledDist } },
  );
  if (!packageJson || !comparePackageJsonPath) {
    return stableRecord;
  }
  const { fileSignature: _fileSignature, ...stablePackageJson } = packageJson;
  return Object.assign(stableRecord, {
    packageJson: stablePackageJson,
  });
}

export function resolvePluginRegistryContent(
  index: InstalledPluginIndex,
  comparePackageJsonPath: boolean,
  excludedPlugins?: ReadonlyMap<string, string>,
): unknown {
  const {
    generatedAtMs: _generatedAtMs,
    refreshReason: _refreshReason,
    warning: _warning,
    ...content
  } = index;
  const excludedRoots = [...(excludedPlugins?.values() ?? [])].map((root) => path.resolve(root));
  const exclusionPathCache = new Map<string, string>();
  return {
    ...content,
    diagnostics: excludedPlugins
      ? content.diagnostics.filter(
          (diagnostic) =>
            !(
              (diagnostic.pluginId && excludedPlugins.has(diagnostic.pluginId)) ||
              (diagnostic.source &&
                excludedRoots.some((root) =>
                  isContainedPluginPath(root, diagnostic.source!, exclusionPathCache),
                ))
            ),
        )
      : content.diagnostics,
    installRecords: excludedPlugins
      ? Object.fromEntries(
          Object.entries(content.installRecords).filter(
            ([pluginId]) => !excludedPlugins.has(pluginId),
          ),
        )
      : content.installRecords,
    plugins: content.plugins
      .filter((plugin) => !excludedPlugins?.has(plugin.pluginId))
      .map((plugin) => resolvePluginRegistryRecordContent(plugin, comparePackageJsonPath)),
  };
}

export function diffPluginRegistryRecords(
  persisted: InstalledPluginIndex,
  derived: InstalledPluginIndex,
  comparePackageJsonPath: boolean,
  excludedPlugins: ReadonlyMap<string, string>,
): PluginRegistryDifference[] {
  const persistedPlugins = new Map(persisted.plugins.map((plugin) => [plugin.pluginId, plugin]));
  const derivedPlugins = new Map(derived.plugins.map((plugin) => [plugin.pluginId, plugin]));
  const persistedDiagnostics = groupPluginRecords(persisted.diagnostics, (entry) => entry.pluginId);
  const derivedDiagnostics = groupPluginRecords(derived.diagnostics, (entry) => entry.pluginId);
  const pluginIds = new Set([
    ...persistedPlugins.keys(),
    ...derivedPlugins.keys(),
    ...Object.keys(persisted.installRecords),
    ...Object.keys(derived.installRecords),
    ...[...persistedDiagnostics.keys(), ...derivedDiagnostics.keys()].filter(
      (pluginId): pluginId is string => Boolean(pluginId),
    ),
  ]);
  return [...pluginIds]
    .filter((pluginId) => !excludedPlugins.has(pluginId))
    .toSorted((left, right) => left.localeCompare(right))
    .flatMap((pluginId) => {
      const persistedPlugin = persistedPlugins.get(pluginId);
      const derivedPlugin = derivedPlugins.get(pluginId);
      const facets: Array<[PluginRegistryDifferenceFacet, unknown, unknown]> = [
        [
          "record",
          persistedPlugin
            ? resolvePluginRegistryRecordContent(persistedPlugin, comparePackageJsonPath)
            : undefined,
          derivedPlugin
            ? resolvePluginRegistryRecordContent(derivedPlugin, comparePackageJsonPath)
            : undefined,
        ],
        ["install", persisted.installRecords[pluginId], derived.installRecords[pluginId]],
        [
          "diagnostics",
          persistedDiagnostics.get(pluginId) ?? [],
          derivedDiagnostics.get(pluginId) ?? [],
        ],
      ];
      const changed = facets
        .filter(([, before, after]) => !isDeepStrictEqual(before, after))
        .map(([facet]) => facet);
      return changed.length === 0
        ? []
        : [
            {
              pluginId,
              changed,
              persistedSource: persistedPlugin?.source ?? persistedPlugin?.manifestPath ?? null,
              derivedSource: derivedPlugin?.source ?? derivedPlugin?.manifestPath ?? null,
            },
          ];
    });
}
