import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import {
  copyPluginInstallRecordMap,
  createPluginInstallRecordMap,
  getPluginInstallRecordMapEntry,
  setPluginInstallRecordMapEntry,
} from "../config/plugin-install-record-map.js";
import { readPluginLoadPathsFromConfig } from "../config/plugin-load-path-source.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolveUserPath } from "../infra/home-dir.js";
import { canonicalizeContainmentRootSync } from "../infra/path-containment.js";
import { isPathInside } from "../infra/path-guards.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { resolvePluginInstallDir } from "./install-paths.js";
import {
  resolveActivePluginInstallRoots,
  resolvePluginInstallRoots,
  type PluginInstallStateRoot,
} from "./install-root-context.js";
import { hashJson } from "./installed-plugin-index-hash.js";
import { resolveInstalledPluginIndexInstallOwner } from "./installed-plugin-index-install-owner.js";
import {
  resolveInstalledPluginIndexStorePath,
  type InstalledPluginIndexStoreOptions,
} from "./installed-plugin-index-store-path.js";
import type {
  InstalledPluginIndex,
  InstalledPluginIndexRecord,
} from "./installed-plugin-index-types.js";
import { configReferencesNpmInstallPath } from "./installs.js";
import { safeRealpathSync } from "./path-safety.js";

type ManagedInstallLocation = {
  kind: "extensions" | "git" | "npm";
  stateDir: string;
  relativePath: string;
};

export function resolvePluginInstallStateRoot(
  options: InstalledPluginIndexStoreOptions,
): PluginInstallStateRoot {
  const env = options.env ?? process.env;
  const active = resolveActivePluginInstallRoots(env);
  return {
    databasePath: resolveInstalledPluginIndexStorePath(options),
    env,
    installRoots:
      options.stateDir && options.stateDir !== active.stateDir
        ? resolvePluginInstallRoots({ ...env, OPENCLAW_STATE_DIR: options.stateDir })
        : active,
  };
}

/** Compares the database files, because one state directory can be reached by several paths. */
export function isOwnStateDir(stateDir: string, databasePath: string): boolean {
  const recordedDatabasePath = resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir });
  return (
    existsSync(recordedDatabasePath) &&
    existsSync(databasePath) &&
    sameFileIdentity(
      statSync(recordedDatabasePath, { bigint: true }),
      statSync(databasePath, { bigint: true }),
    )
  );
}

function isAnotherStateDir(stateDir: string, databasePath: string): boolean {
  return (
    existsSync(resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir })) &&
    !isOwnStateDir(stateDir, databasePath)
  );
}

function listManagedInstallLocations(installPath: string): ManagedInstallLocation[] {
  const { root: volume } = path.parse(installPath);
  const segments = installPath.slice(volume.length).split(path.sep);
  return segments.slice(0, -1).flatMap((kind, index) =>
    kind === "extensions" || kind === "git" || kind === "npm"
      ? [
          {
            kind,
            stateDir: path.join(volume, ...segments.slice(0, index)),
            relativePath: path.join(...segments.slice(index + 1)),
          },
        ]
      : [],
  );
}

export function isInstalledInAnotherState(
  installPath: string,
  options: InstalledPluginIndexStoreOptions = {},
): boolean {
  const { databasePath, installRoots } = resolvePluginInstallStateRoot(options);
  const locations = listManagedInstallLocations(installPath);
  return (
    !locations.some(
      ({ kind, relativePath }) =>
        path.join(installRoots[`${kind}Dir`], relativePath) === installPath,
    ) && locations.some(({ stateDir }) => isAnotherStateDir(stateDir, databasePath))
  );
}

export function resolveRecordedExtensionsDir(params: {
  pluginId: string;
  installPath: string;
}): string | undefined {
  const extensionsDir = path.dirname(params.installPath);
  try {
    return resolvePluginInstallDir(params.pluginId, extensionsDir) === params.installPath &&
      !isInstalledInAnotherState(params.installPath)
      ? extensionsDir
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveOwnPath(recordedPath: string, root: PluginInstallStateRoot): string {
  for (const { kind, stateDir, relativePath } of listManagedInstallLocations(recordedPath)) {
    const ownPath = path.join(root.installRoots[`${kind}Dir`], relativePath);
    if (ownPath === recordedPath) {
      return recordedPath;
    }
    if (existsSync(ownPath)) {
      const recordedRealPath = safeRealpathSync(recordedPath);
      return !recordedRealPath ||
        (recordedRealPath !== safeRealpathSync(ownPath) &&
          isAnotherStateDir(stateDir, root.databasePath))
        ? ownPath
        : recordedPath;
    }
  }
  return recordedPath;
}

export function isLinkedPathInstallRecord(
  record: PluginInstallRecord,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (record.source !== "path") {
    return false;
  }
  if (!record.sourcePath || !record.installPath) {
    return true;
  }
  const [source, install] = [record.sourcePath, record.installPath].map((recordedPath) =>
    canonicalizeContainmentRootSync(resolveUserPath(recordedPath, env)),
  );
  return source === install;
}

export function resolveStateInstallRecord(
  record: PluginInstallRecord,
  root: PluginInstallStateRoot,
): PluginInstallRecord {
  if (!record.installPath || isLinkedPathInstallRecord(record, root.env)) {
    return record;
  }
  const recordedPath = resolveUserPath(record.installPath, root.env);
  const installPath = resolveOwnPath(recordedPath, root);
  return installPath === recordedPath ? record : { ...record, installPath };
}

function readConfiguredLoadPaths(root: PluginInstallStateRoot): string[] | undefined {
  try {
    return readPluginLoadPathsFromConfig(root.installRoots.configPath, root.env);
  } catch {
    return undefined;
  }
}

function ownsConfiguredLoadPath(
  install: PluginInstallRecord,
  root: PluginInstallStateRoot,
  readLoadPaths = () => readConfiguredLoadPaths(root),
): boolean {
  if (install.source !== "npm") {
    return false;
  }
  const paths = readLoadPaths();
  const config = { plugins: { load: { paths } } };
  return !paths || configReferencesNpmInstallPath({ config, install, env: root.env });
}

/**
 * Points copied install records at this state directory's own files. An npm install that
 * `plugins.load.paths` lists by its exact folder owns that entry and keeps its recorded folder:
 * updating or uninstalling it changes the entry too, and finds it by the folder in the record.
 * While the config cannot be read, any npm install may be listed there.
 */
export function resolveStateInstallRecords(
  records: Record<string, PluginInstallRecord>,
  root: PluginInstallStateRoot,
  readLoadPaths = () => readConfiguredLoadPaths(root),
): Record<string, PluginInstallRecord> {
  let configured: { loadPaths: string[] | undefined } | undefined;
  const readLoadPathsOnce = () => (configured ??= { loadPaths: readLoadPaths() }).loadPaths;
  const resolved = createPluginInstallRecordMap<PluginInstallRecord>();
  for (const [pluginId, record] of Object.entries(records)) {
    const own = resolveStateInstallRecord(record, root);
    const keepsRecordedPath =
      own !== record && ownsConfiguredLoadPath(record, root, readLoadPathsOnce);
    setPluginInstallRecordMapEntry(resolved, pluginId, keepsRecordedPath ? record : own);
  }
  return resolved;
}

/**
 * Whether a recorded install is in another state directory and does not own the entry in
 * `plugins.load.paths` that loads it. An update goes to this state directory and only moves an entry
 * that the install owns, so the recorded files would keep loading. Installs from a local path are
 * never updated.
 */
export function isConfiguredFromAnotherState(
  install: PluginInstallRecord,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    install.source !== "path" &&
    install.installPath !== undefined &&
    isInstalledInAnotherState(resolveUserPath(install.installPath, env), { env }) &&
    !ownsConfiguredLoadPath(install, resolvePluginInstallStateRoot({ env }))
  );
}

function relocateInstalledPlugin(
  plugin: InstalledPluginIndexRecord,
  from: string,
  to: string,
  record: PluginInstallRecord | undefined,
): InstalledPluginIndexRecord {
  const source = canonicalizeContainmentRootSync(from);
  const target = canonicalizeContainmentRootSync(to);
  const relocate = (file: string) => {
    const current = canonicalizeContainmentRootSync(file);
    return isPathInside(source, current) ? path.join(target, path.relative(source, current)) : file;
  };
  const {
    sourceAdmissions: _sourceAdmissions,
    sourceSnapshot: _sourceSnapshot,
    sourceSnapshotWarning: _sourceSnapshotWarning,
    ...retained
  } = plugin;
  return {
    ...retained,
    rootDir: relocate(plugin.rootDir),
    manifestPath: relocate(plugin.manifestPath),
    ...(plugin.source ? { source: relocate(plugin.source) } : {}),
    ...(plugin.setupSource ? { setupSource: relocate(plugin.setupSource) } : {}),
    ...(record ? { installRecordHash: hashJson(record) } : {}),
  };
}

export function resolveStateInstalledPluginIndex(
  index: InstalledPluginIndex,
  root: PluginInstallStateRoot,
): InstalledPluginIndex {
  const installRecords = resolveStateInstallRecords(index.installRecords, root);
  const plugins = index.plugins.map((plugin) => {
    if (plugin.origin !== "global") {
      return plugin;
    }
    const owner = resolveInstalledPluginIndexInstallOwner(plugin);
    const stored = owner ? getPluginInstallRecordMapEntry(index.installRecords, owner) : undefined;
    const record = owner ? getPluginInstallRecordMapEntry(installRecords, owner) : undefined;
    if (stored?.installPath && record?.installPath) {
      const recordedPath = resolveUserPath(stored.installPath, root.env);
      return record === stored
        ? plugin
        : relocateInstalledPlugin(plugin, recordedPath, record.installPath, record);
    }
    if (record && isLinkedPathInstallRecord(record, root.env)) {
      return plugin;
    }
    const ownPath = resolveOwnPath(plugin.rootDir, root);
    return ownPath === plugin.rootDir
      ? plugin
      : relocateInstalledPlugin(plugin, plugin.rootDir, ownPath, record);
  });
  return { ...index, installRecords, plugins };
}

export function retainStoredInstallPaths(
  storedRecords: ReadonlyArray<readonly [pluginId: string, record: PluginInstallRecord]>,
  index: InstalledPluginIndex,
  root: PluginInstallStateRoot,
): InstalledPluginIndex {
  const installRecords = copyPluginInstallRecordMap(index.installRecords);
  const plugins = [...index.plugins];
  for (const [pluginId, stored] of storedRecords) {
    const own = resolveStateInstallRecord(stored, root);
    if (
      own === stored ||
      !own.installPath ||
      !stored.installPath ||
      !isDeepStrictEqual(own, getPluginInstallRecordMapEntry(index.installRecords, pluginId))
    ) {
      continue;
    }
    setPluginInstallRecordMapEntry(installRecords, pluginId, stored);
    const recordedPath = resolveUserPath(stored.installPath, root.env);
    for (const [position, plugin] of plugins.entries()) {
      if (
        plugin.origin === "global" &&
        resolveInstalledPluginIndexInstallOwner(plugin) === pluginId
      ) {
        plugins[position] = relocateInstalledPlugin(plugin, own.installPath, recordedPath, stored);
      }
    }
  }
  return { ...index, installRecords, plugins };
}
