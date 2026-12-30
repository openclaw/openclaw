import { stat } from "node:fs/promises";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import {
  postgresCapabilityRecovery,
  postgresSchemaRecovery,
} from "../infra/database-engine/physical-facts-contract.js";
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

function postgresPreparationHint(error: unknown) {
  const causes = collectNestedErrorCandidates(error);
  const recovery = [postgresSchemaRecovery, postgresCapabilityRecovery].find((hint) =>
    causes.some((cause) => cause instanceof Error && cause.message.includes(hint)),
  );
  return recovery ? `Cannot read PostgreSQL plugin state. ${recovery}` : undefined;
}

export async function withPluginLoadState<T>(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv | undefined,
  load: () => Promise<T>,
  onUnavailable?: (hint?: string) => T,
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
      return onUnavailable(postgresPreparationHint(error));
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
      ref?.source === "env" && isValidEnvSecretRefId(ref.id)
        ? `Cannot resolve database.postgres.connection for plugin state. Restore the ${ref.id} environment variable if missing, check its secret provider, and retry.`
        : undefined,
    );
  }
  return withDatabaseEngineSelection(selection, prepare);
}
