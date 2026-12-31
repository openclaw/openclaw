import path from "node:path";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import {
  inspectPluginInstallRecordMap,
  type PluginInstallRecordMapState,
} from "../config/plugin-install-record-map.js";
import {
  prepareBundledDiscoveryMode,
  readBundledDiscoveryMode,
  readBundledDiscoveryModeMemoized,
} from "./bundled-discovery-state.js";
import {
  INSTALLED_PLUGIN_INDEX_STATE_KEY,
  readPluginMetadataStateRowSync,
  readPluginMetadataStateRowsSync,
  type PluginMetadataStateRow,
} from "./installed-plugin-index-row.js";
import {
  resolveInstalledPluginIndexStateDatabaseOptions,
  resolveInstalledPluginIndexStorePath,
  type InstalledPluginIndexStoreOptions,
} from "./installed-plugin-index-store-path.js";
import type { PersistedInstalledPluginIndexCacheEntry } from "./plugin-cache-management.js";
import { getPluginCache, preparePluginCacheFact } from "./plugin-cache.js";
import {
  resolvePluginInstallStateRoot,
  resolveStateInstallRecords,
} from "./plugin-install-state-root.js";
import {
  readPluginMetadataStateRow,
  readPluginMetadataStateRows,
} from "./plugin-metadata-state-worker.js";

function readPersistedInstalledPluginIndexRowSync(
  options: InstalledPluginIndexStoreOptions,
): { value_json: string } | undefined {
  if (options.filePath?.endsWith(".json")) {
    return undefined;
  }
  return readPluginMetadataStateRowSync(
    "installed-index",
    resolveInstalledPluginIndexStateDatabaseOptions(options),
    options.artifactPreservingReadOnly,
  );
}

export function getPersistedInstalledPluginIndexCacheEntry(
  options: InstalledPluginIndexStoreOptions,
  readRow: () => { value_json: string } | undefined = () =>
    readPersistedInstalledPluginIndexRowSync(options),
): PersistedInstalledPluginIndexCacheEntry {
  const cache = getPluginCache().persistedInstalledIndex;
  const key = path.resolve(resolveInstalledPluginIndexStorePath(options));
  const current = cache.get(key);
  if (current && "value" in current) {
    return current.value;
  }
  const row = readRow();
  const entry: PersistedInstalledPluginIndexCacheEntry = {
    state: row
      ? { status: "present", value: safeParseJson(row.value_json) }
      : { status: "missing" },
    stateRoot: resolvePluginInstallStateRoot(options),
  };
  cache.set(key, { value: entry });
  return entry;
}

export function preparePluginMetadataMachineState(options: InstalledPluginIndexStoreOptions): void {
  const env = options.env ?? process.env;
  readBundledDiscoveryModeMemoized(env, options, (databasePath) => {
    const key = path.resolve(resolveInstalledPluginIndexStorePath(options));
    const current = getPluginCache().persistedInstalledIndex.get(key);
    if (
      path.resolve(databasePath) !== key ||
      options.filePath?.endsWith(".json") ||
      (current && "value" in current)
    ) {
      return readBundledDiscoveryMode({ env }, options);
    }
    const rows = readPluginMetadataStateRowsSync(
      ["plugins.bundledDiscovery", INSTALLED_PLUGIN_INDEX_STATE_KEY],
      resolveInstalledPluginIndexStateDatabaseOptions(options),
      options.artifactPreservingReadOnly,
    );
    const mode = rows.find((row) => row.state_key === "plugins.bundledDiscovery");
    const value: unknown = mode ? JSON.parse(mode.value_json) : undefined;
    getPersistedInstalledPluginIndexCacheEntry(options, () =>
      rows.find((row) => row.state_key === INSTALLED_PLUGIN_INDEX_STATE_KEY),
    );
    return value;
  });
}

export async function preparePluginMetadataMachineStateAsync(
  options: InstalledPluginIndexStoreOptions,
): Promise<() => void> {
  const key = path.resolve(resolveInstalledPluginIndexStorePath(options));
  const databaseOptions = resolveInstalledPluginIndexStateDatabaseOptions(options);
  let rows: Promise<PluginMetadataStateRow[]> | undefined;
  const readRows = () =>
    (rows ??= readPluginMetadataStateRows(
      ["plugins.bundledDiscovery", INSTALLED_PLUGIN_INDEX_STATE_KEY],
      databaseOptions,
      options.artifactPreservingReadOnly,
    ));
  const activateDiscovery = await prepareBundledDiscoveryMode(options.env, async (databasePath) => {
    const current = getPluginCache().persistedInstalledIndex.get(key);
    if (path.resolve(databasePath) !== key || options.filePath?.endsWith(".json") || current) {
      return readPluginMetadataStateRow(
        "bundled-discovery",
        { path: databasePath, env: options.env },
        options.artifactPreservingReadOnly,
      );
    }
    return (await readRows()).find((row) => row.state_key === "plugins.bundledDiscovery");
  });
  activateDiscovery();
  const installed = await preparePersistedInstalledPluginIndexCacheEntry(
    options,
    rows
      ? async () =>
          (await readRows()).find((row) => row.state_key === INSTALLED_PLUGIN_INDEX_STATE_KEY)
      : undefined,
  );
  activateDiscovery();
  installed.assertCurrent();
  return () => {
    activateDiscovery();
    installed.assertCurrent();
  };
}

export async function preparePersistedInstalledPluginIndexCacheEntry(
  options: InstalledPluginIndexStoreOptions = {},
  readPreparedRow?: () => Promise<{ value_json: string } | undefined>,
): Promise<{ entry: PersistedInstalledPluginIndexCacheEntry; assertCurrent: () => void }> {
  const owner = getPluginCache();
  const key = path.resolve(resolveInstalledPluginIndexStorePath(options));
  const databaseOptions = resolveInstalledPluginIndexStateDatabaseOptions(options);
  const stateRoot = resolvePluginInstallStateRoot(options);
  const prepared = await preparePluginCacheFact(
    owner,
    owner.persistedInstalledIndex,
    key,
    async () => {
      const row = options.filePath?.endsWith(".json")
        ? undefined
        : readPreparedRow
          ? await readPreparedRow()
          : await readPluginMetadataStateRow(
              "installed-index",
              databaseOptions,
              options.artifactPreservingReadOnly,
            );
      return {
        state: row
          ? { status: "present", value: safeParseJson(row.value_json) }
          : { status: "missing" },
        stateRoot,
      } satisfies PersistedInstalledPluginIndexCacheEntry;
    },
  );
  return { entry: prepared.value, assertCurrent: prepared.assertCurrent };
}

export function inspectPersistedInstalledPluginIndexInstallRecords(
  entry: PersistedInstalledPluginIndexCacheEntry,
): PluginInstallRecordMapState {
  if (!entry.records) {
    const state = entry.state;
    const value = state.status === "present" ? state.value : undefined;
    const records = (value as { index?: { installRecords?: unknown } } | undefined)?.index
      ?.installRecords;
    entry.records =
      state.status === "missing"
        ? { status: "missing" }
        : records === undefined
          ? { status: "invalid" }
          : inspectPluginInstallRecordMap(records);
    if (entry.stateRoot && entry.records.status === "valid") {
      entry.records = {
        status: "valid",
        records: resolveStateInstallRecords(entry.records.records, entry.stateRoot),
      };
    }
  }
  return entry.records;
}

export function inspectPersistedInstalledPluginIndexInstallRecordsSync(
  options: InstalledPluginIndexStoreOptions = {},
): PluginInstallRecordMapState {
  return inspectPersistedInstalledPluginIndexInstallRecords(
    getPersistedInstalledPluginIndexCacheEntry(options),
  );
}
