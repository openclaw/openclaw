import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readConfigMachineState } from "../state/config-machine-state.js";
import {
  getActiveOpenClawStateDatabaseReadSnapshot,
  getActiveOpenClawStateDatabaseReadSnapshotAsync,
  isArtifactPreservingStateRead,
} from "../state/openclaw-state-db-readonly.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  hasActivePluginInstallRoots,
  resolveActivePluginInstallRoots,
} from "./install-root-context.js";
import {
  assertPluginCacheCurrent,
  getPluginCache,
  getPluginCacheRetirementSignal,
  getProcessPluginCache,
  preparePluginCacheFact,
} from "./plugin-cache.js";
import { registerPluginMetadataProcessMemoLifecycleClear } from "./plugin-metadata-lifecycle.js";
import { readPluginMetadataStateRow } from "./plugin-metadata-state-worker.js";

type BundledDiscoveryMode = "compat" | "allowlist" | undefined;

function parseBundledDiscoveryMode(value: unknown): BundledDiscoveryMode {
  return value === "compat" || value === "allowlist" ? value : undefined;
}

function resolveBundledDiscoveryOptions(
  options: OpenClawStateDatabaseOptions,
): OpenClawStateDatabaseOptions {
  return options.path || options.database || !hasActivePluginInstallRoots()
    ? options
    : {
        ...options,
        env: {
          ...(options.env ?? process.env),
          OPENCLAW_STATE_DIR: resolveActivePluginInstallRoots(options.env).stateDir,
        },
      };
}

export function readBundledDiscoveryMode(
  options: OpenClawStateDatabaseOptions = {},
  behavior: { artifactPreservingReadOnly?: boolean } = {},
): "compat" | "allowlist" | undefined {
  const resolvedOptions = resolveBundledDiscoveryOptions(options);
  const value = readConfigMachineState<unknown>(
    "plugins.bundledDiscovery",
    resolvedOptions,
    behavior,
  );
  return parseBundledDiscoveryMode(value);
}

const discoveryState = resolveGlobalSingleton<{
  memoized?: { key: string; value: BundledDiscoveryMode };
  snapshotModes: WeakMap<object, { value: BundledDiscoveryMode }>;
}>(Symbol.for("openclaw.bundledDiscoveryMode"), () => ({
  snapshotModes: new WeakMap(),
}));

registerPluginMetadataProcessMemoLifecycleClear(() => {
  clearBundledDiscoveryModeMemo();
});

function resolveBundledDiscoveryMemoKey(env: NodeJS.ProcessEnv): string {
  const scopedEnv = hasActivePluginInstallRoots()
    ? { ...env, OPENCLAW_STATE_DIR: resolveActivePluginInstallRoots(env).stateDir }
    : env;
  return resolveOpenClawStateSqlitePath(scopedEnv);
}

export function readBundledDiscoveryModeMemoized(
  env: NodeJS.ProcessEnv = process.env,
  behavior: { artifactPreservingReadOnly?: boolean } = {},
  readPreparedValue?: (databasePath: string) => unknown,
): "compat" | "allowlist" | undefined {
  const options = env === process.env ? {} : { env };
  const snapshot =
    behavior.artifactPreservingReadOnly || isArtifactPreservingStateRead()
      ? getActiveOpenClawStateDatabaseReadSnapshot(resolveBundledDiscoveryOptions(options))
      : undefined;
  if (snapshot || behavior.artifactPreservingReadOnly) {
    const prepared = snapshot && discoveryState.snapshotModes.get(snapshot);
    if (prepared) {
      return prepared.value;
    }
    const value = readBundledDiscoveryMode(options, behavior);
    if (snapshot) {
      discoveryState.snapshotModes.set(snapshot, { value });
    }
    return value;
  }
  const key = resolveBundledDiscoveryMemoKey(env);
  if (discoveryState.memoized?.key !== key) {
    const owner = getPluginCache();
    const prepared = owner.preparedBundledDiscoveryModes.get(key);
    if (prepared && "value" in prepared) {
      assertPluginCacheCurrent(getPluginCacheRetirementSignal(owner));
      discoveryState.memoized = { key, value: prepared.value.value };
    } else {
      discoveryState.memoized = {
        key,
        value: readPreparedValue
          ? parseBundledDiscoveryMode(readPreparedValue(key))
          : readBundledDiscoveryMode(env === process.env ? {} : { env }),
      };
    }
  }
  return discoveryState.memoized.value;
}

export async function prepareBundledDiscoveryMode(
  env: NodeJS.ProcessEnv = process.env,
  readPreparedRow?: (databasePath: string) => Promise<{ value_json: string } | undefined>,
): Promise<() => void> {
  const owner = getPluginCache();
  const key = resolveBundledDiscoveryMemoKey(env);
  const options = resolveBundledDiscoveryOptions({ env });
  const snapshot = isArtifactPreservingStateRead()
    ? await getActiveOpenClawStateDatabaseReadSnapshotAsync(options)
    : undefined;
  if (snapshot) {
    const existing = discoveryState.snapshotModes.get(snapshot);
    let value = existing?.value;
    if (!existing) {
      const row = readPreparedRow
        ? await readPreparedRow(key)
        : await readPluginMetadataStateRow("bundled-discovery", options);
      value = parseBundledDiscoveryMode(row ? JSON.parse(row.value_json) : undefined);
    }
    const activate = () => {
      discoveryState.snapshotModes.set(snapshot, { value });
      if (owner.kind === "operation") {
        owner.preparedBundledDiscoveryModes.set(key, { value: { value, generation: owner } });
      }
    };
    activate();
    return activate;
  }
  const cache = owner.preparedBundledDiscoveryModes;
  const prepared = await preparePluginCacheFact(owner, cache, key, async () => {
    let value: BundledDiscoveryMode;
    if (discoveryState.memoized?.key === key) {
      value = discoveryState.memoized.value;
    } else {
      const row = readPreparedRow
        ? await readPreparedRow(key)
        : await readPluginMetadataStateRow(
            "bundled-discovery",
            resolveBundledDiscoveryOptions({ env }),
          );
      value = parseBundledDiscoveryMode(row ? JSON.parse(row.value_json) : undefined);
    }
    return { value, generation: owner };
  });
  const activate = () => {
    prepared.assertCurrent();
    discoveryState.memoized = { key, value: prepared.value.value };
  };
  activate();
  return activate;
}

export function clearBundledDiscoveryModeMemo(): void {
  discoveryState.memoized = undefined;
  discoveryState.snapshotModes = new WeakMap();
  for (const cache of new Set([getPluginCache(), getProcessPluginCache()])) {
    cache.preparedBundledDiscoveryModes.clear();
  }
}
