import type { ConfigFileSnapshot } from "../../config/types.openclaw.js";
import { withPostgresWriter } from "../../infra/database-engine/writer-operation.js";
import { createUpdateConfigFailure } from "./update-command-config-failure.js";

async function readUpdateDatabaseEngineConfig(env: NodeJS.ProcessEnv, profileOnly = false) {
  const [
    { cloneEnvWithPlatformSemantics },
    { createConfigIO },
    { isConfigReadFailure },
    { loadDotEnvAsync },
  ] = await Promise.all([
    import("../../config/env-vars.js"),
    import("../../config/io.js"),
    import("../../config/io.invalid-config.js"),
    import("../../infra/dotenv.js"),
  ]);
  const configEnv = cloneEnvWithPlatformSemantics(env);
  await loadDotEnvAsync(profileOnly ? { env: configEnv, cwd: undefined } : { env: configEnv });
  const snapshot = await createConfigIO({
    env: configEnv,
    observe: false,
    pluginValidation: "core-only",
    ...(profileOnly ? { shellEnvFallback: "defer" } : {}),
  }).readConfigFileSnapshot();
  return {
    configEnv,
    snapshot,
    readFailed: isConfigReadFailure(snapshot),
    sourceInvalid: snapshot.issues.some((issue) => issue.errorCode === "CONFIG_SOURCE_INVALID"),
  };
}

export async function withUpdateDatabaseEngine<T>(
  env: NodeJS.ProcessEnv,
  run: (configReadable: boolean, malformedConfig?: ConfigFileSnapshot) => Promise<T>,
  opts?: { dryRun?: boolean },
): Promise<T> {
  const { configEnv, snapshot, readFailed, sourceInvalid } =
    await readUpdateDatabaseEngineConfig(env);
  if (readFailed || sourceInvalid) {
    if (opts?.dryRun) {
      return await run(false, readFailed ? undefined : snapshot);
    }
    throw createUpdateConfigFailure(snapshot, undefined, configEnv);
  }
  return await withConfiguredUpdateDatabaseEngine(snapshot.sourceConfig, configEnv, () =>
    run(true),
  );
}

export async function withGatewayRecoveryDatabase<T>(
  env: NodeJS.ProcessEnv,
  run: () => Promise<T>,
) {
  const { configEnv, snapshot, readFailed, sourceInvalid } = await readUpdateDatabaseEngineConfig(
    env,
    true,
  );
  if (readFailed || sourceInvalid) {
    throw createUpdateConfigFailure(snapshot, undefined, configEnv);
  }
  return await withScopedDatabaseEngine(snapshot.sourceConfig, configEnv, run);
}

async function withScopedDatabaseEngine<T>(
  config: ConfigFileSnapshot["sourceConfig"],
  env: NodeJS.ProcessEnv,
  run: () => Promise<T>,
): Promise<T> {
  const [{ resolveDatabaseEngineSelection }, { withDatabaseEngineSelection }] = await Promise.all([
    import("../../infra/database-engine/config.js"),
    import("../../infra/database-engine/context.js"),
  ]);
  const selection = await resolveDatabaseEngineSelection(config, env);
  return await withDatabaseEngineSelection(selection, run);
}

async function withConfiguredUpdateDatabaseEngine<T>(
  config: ConfigFileSnapshot["sourceConfig"],
  env: NodeJS.ProcessEnv,
  run: () => Promise<T>,
): Promise<T> {
  return await withScopedDatabaseEngine(config, env, async () => {
    const { preparePostgresPoolForUpdate } = await import("../../infra/postgres-sync/pool.js");
    await preparePostgresPoolForUpdate("openclaw update repair");
    return await withPostgresWriter(run);
  });
}

export async function withUpdateFinishDatabaseEngines<T>(
  env: NodeJS.ProcessEnv,
  recordHistory: () => T,
  finish: (recorded: T) => Promise<void>,
): Promise<void> {
  const { configEnv, snapshot, readFailed, sourceInvalid } =
    await readUpdateDatabaseEngineConfig(env);
  if (readFailed || sourceInvalid) {
    throw createUpdateConfigFailure(snapshot, undefined, configEnv);
  }
  const config = snapshot.sourceConfig;
  const { resolveDatabaseFamilyEngines } = await import("../../infra/database-engine/registry.js");
  if (resolveDatabaseFamilyEngines(config).state === "sqlite") {
    const { withDatabaseEngineSelection } = await import("../../infra/database-engine/context.js");
    const recorded = withDatabaseEngineSelection(
      { effectiveEngines: resolveDatabaseFamilyEngines({}) },
      recordHistory,
    );
    return await withConfiguredUpdateDatabaseEngine(config, configEnv, () => finish(recorded));
  }
  return await withConfiguredUpdateDatabaseEngine(config, configEnv, () => finish(recordHistory()));
}
