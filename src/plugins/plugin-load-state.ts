import { stat } from "node:fs/promises";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { selectDatabaseEngine } from "../infra/database-engine/registry.js";
import { hasErrnoCode } from "../infra/errno.js";
import { preparePluginMetadataMachineStateAsync } from "./installed-plugin-index-record-state.js";
import { resolveInstalledPluginIndexStorePath } from "./installed-plugin-index-store-path.js";
import { createPluginCache, getPluginCache } from "./plugin-cache.js";

// Until the CLI has selected PostgreSQL, config validation can only see the
// local anchor. Keep that provisional view out of the plugin execution cache.
export function getPluginMetadataReadCache(config?: OpenClawConfig) {
  if (
    config &&
    !getDatabaseEngineSelection() &&
    selectDatabaseEngine({ id: "state", postgres: true }, config) === "postgres"
  ) {
    return createPluginCache();
  }
  return getPluginCache();
}

// CLI startup can defer engine selection. Resolve it before a synchronous snapshot
// captures the source publisher, and keep it through the registry's migration check.
export async function withPluginLoadState<T>(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv | undefined,
  load: () => Promise<T>,
  onUnavailable?: (error: unknown) => T,
): Promise<T> {
  const selected = getDatabaseEngineSelection();
  const engine =
    selected?.effectiveEngines.state ??
    selectDatabaseEngine({ id: "state", postgres: true }, config);
  if (engine !== "postgres") {
    return load();
  }
  const prepare = async () => {
    const activate = await preparePluginMetadataMachineStateAsync({ env });
    activate();
    return load();
  };
  if (selected) {
    return prepare();
  }
  // Receipts only update existing stores. A fresh CLI profile without a local
  // anchor must still be able to register unrelated commands without a DSN.
  try {
    await stat(resolveInstalledPluginIndexStorePath({ env }));
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return load();
    }
    throw error;
  }
  const { resolveDatabaseEngineSelection } = await import("../infra/database-engine/config.js");
  let selection;
  try {
    selection = await resolveDatabaseEngineSelection(config, env);
  } catch (error) {
    if (!onUnavailable) {
      throw error;
    }
    return onUnavailable(error);
  }
  return withDatabaseEngineSelection(selection, prepare);
}
