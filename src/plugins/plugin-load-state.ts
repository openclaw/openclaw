import { stat } from "node:fs/promises";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { selectDatabaseEngine } from "../infra/database-engine/registry.js";
import { hasErrnoCode } from "../infra/errno.js";
import { isValidEnvSecretRefId } from "../secrets/ref-contract.js";
import { preparePluginMetadataMachineStateAsync } from "./installed-plugin-index-record-state.js";
import { resolveInstalledPluginIndexStorePath } from "./installed-plugin-index-store-path.js";
import { createPluginCache, getPluginCache } from "./plugin-cache.js";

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

export async function withPluginLoadState<T>(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv | undefined,
  load: () => Promise<T>,
  onUnavailable?: (envKey?: string) => T,
): Promise<T> {
  const selected = getDatabaseEngineSelection();
  const engine =
    selected?.effectiveEngines.state ??
    selectDatabaseEngine({ id: "state", postgres: true }, config);
  if (engine !== "postgres") {
    return load();
  }
  const prepare = async () => {
    try {
      const activate = await preparePluginMetadataMachineStateAsync({ env });
      activate();
    } catch (error) {
      if (!onUnavailable) {
        throw error;
      }
      return onUnavailable();
    }
    return load();
  };
  if (selected) {
    return prepare();
  }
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
    const ref = resolveConfigSecretRef({
      config,
      path: "database.postgres.connection",
      value: config.database?.postgres?.connection,
      defaults: config.secrets?.defaults,
      includeResolved: true,
    });
    return onUnavailable(
      ref?.source === "env" && isValidEnvSecretRefId(ref.id) ? ref.id : undefined,
    );
  }
  return withDatabaseEngineSelection(selection, prepare);
}
