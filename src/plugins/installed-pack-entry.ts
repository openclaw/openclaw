import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { shouldRejectHardlinkedPluginFiles } from "./hardlink-policy.js";
import type { InstalledPluginIndexRecord } from "./installed-plugin-index-types.js";
import { getPackageManifestMetadata, loadPluginManifest } from "./manifest.js";
import { readPackEntryAlias, projectPackEntryRow } from "./pack-entry-alias.js";
import { resolvePluginPackageEntries } from "./package-entry-resolution.js";
import { parsePluginCacheJson, readPluginCacheFile } from "./plugin-cache-files.js";

export type PackEntryNames = { id: string; runtimeId: string };
type EntryRecord = Pick<
  InstalledPluginIndexRecord,
  "pluginId" | "rootDir" | "source" | "packageJson" | "origin"
>;

/** Match both names to the same checked file, including siblings omitted by scoped indexes. */
function prepareInstalledPackEntryLookup(env: NodeJS.ProcessEnv) {
  const packages = new Map<string, Map<string, { id: string; runtimeId?: string }> | null>();
  return (row: EntryRecord): PackEntryNames | false | undefined => {
    if (!row.pluginId.includes("/") || !row.packageJson?.path || !row.source || !row.rootDir) {
      return undefined;
    }
    const key = JSON.stringify([
      row.rootDir,
      row.packageJson.path,
      row.packageJson.hash,
      row.origin,
    ]);
    let entries = packages.get(key);
    if (entries === undefined) {
      packages.set(key, null);
      const rejectHardlinks = shouldRejectHardlinkedPluginFiles({
        origin: row.origin,
        rootDir: row.rootDir,
        env,
      });
      const file = readPluginCacheFile({
        rootDir: row.rootDir,
        relativePath: row.packageJson.path,
        rejectHardlinks,
      });
      if (!file.ok || file.hash !== row.packageJson.hash) {
        return undefined;
      }
      const parsed = parsePluginCacheJson(file);
      if (!parsed.ok || !isRecord(parsed.value)) {
        return undefined;
      }
      const runtimes = getPackageManifestMetadata(parsed.value)?.runtimeExtensions;
      if (!Array.isArray(runtimes) || runtimes.length < 2) {
        return undefined;
      }
      entries = new Map();
      packages.set(key, entries);
      const manifest = loadPluginManifest(row.rootDir, rejectHardlinks);
      for (const entry of resolvePluginPackageEntries({
        packageDir: path.resolve(row.rootDir, path.dirname(row.packageJson.path)),
        manifest: parsed.value,
        manifestId: manifest.ok ? manifest.manifest.id : undefined,
        origin: row.origin,
        sourceLabel: row.rootDir,
        rejectHardlinks,
        diagnostics: [],
      })) {
        entries.set(entry.source, { id: entry.idHint, runtimeId: entry.legacyRuntimeId });
      }
    }
    if (!entries) {
      return undefined;
    }
    const entry = entries.get(row.source);
    if (!entry || (row.pluginId !== entry.id && row.pluginId !== entry.runtimeId)) {
      return false;
    }
    return entry.runtimeId ? { id: entry.id, runtimeId: entry.runtimeId } : undefined;
  };
}

/** Project a complete inventory before its enabled rows or requested IDs are selected. */
export function bindInstalledPackEntries<T extends EntryRecord>(
  rows: readonly T[],
  env: NodeJS.ProcessEnv,
) {
  let lookup: ReturnType<typeof prepareInstalledPackEntryLookup> | undefined;
  const names: PackEntryNames[] = [];
  const unresolved = new Set<T>();
  const plugins = rows.map((row) => {
    if (!row.pluginId.includes("/")) {
      return row;
    }
    const known = readPackEntryAlias(row);
    const entry = known
      ? { id: row.pluginId, runtimeId: known }
      : (lookup ??= prepareInstalledPackEntryLookup(env))(row);
    if (entry === false) {
      unresolved.add(row);
    }
    if (!entry) {
      return row;
    }
    names.push(entry);
    return known ? row : projectPackEntryRow(row, entry.id, entry.runtimeId);
  });
  return { plugins, names, unresolved };
}
