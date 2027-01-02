import { createConfigRuntimeEnv } from "../../config/config-env-vars.js";
import { resolveConfigSecretRef } from "../../config/resolution-facts.js";
import type { OpenClawConfig } from "../../config/types.js";
import { resolveCanonicalConfiguredSecretInputString as resolveConfiguredSecretInputString } from "../../gateway/resolve-configured-secret-input-string.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";
import type { DatabaseEngineInput, DatabaseEngineSelection } from "./types.js";
export type { DatabaseEngineInput } from "./types.js";

export async function resolveDatabaseEngineInput(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DatabaseEngineInput> {
  return config.database?.engine === "postgres"
    ? resolveDatabasePostgresInput(config, env)
    : undefined;
}

export async function resolveDatabaseEngineSelection(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DatabaseEngineSelection> {
  const effectiveEngines = Object.freeze(resolveDatabaseFamilyEngines(config));
  if (!Object.values(effectiveEngines).includes("postgres")) {
    return Object.freeze({ effectiveEngines });
  }
  return Object.freeze({
    effectiveEngines,
    postgres: await resolveDatabasePostgresInput(config, env),
  });
}

async function resolveDatabasePostgresInput(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Promise<Exclude<DatabaseEngineInput, undefined>> {
  const postgres = config.database?.postgres;
  const runtimeEnv = createConfigRuntimeEnv(config, env);
  async function resolveConnection(key: "connection" | "readConnection") {
    const path = `database.postgres.${key}`;
    const input = postgres?.[key];
    const ref = resolveConfigSecretRef({
      config,
      path,
      value: input,
      defaults: config.secrets?.defaults,
      includeResolved: true,
    });
    if (ref?.source === "store") {
      throw new Error(
        "PostgreSQL bootstrap cannot use a store-backed SecretRef; use env, file or exec.",
      );
    }
    const resolved = await resolveConfiguredSecretInputString({
      config,
      env: runtimeEnv,
      value: input,
      path,
    });
    return { ...resolved, ...(ref?.source === "env" ? { connectionEnvKey: ref.id } : {}) };
  }
  const { value, unresolvedRefReason, connectionEnvKey } = await resolveConnection("connection");
  if (!value) {
    throw new Error(
      unresolvedRefReason
        ? `${unresolvedRefReason} Configure a resolvable PostgreSQL DSN (prefer a SecretRef).`
        : "The PostgreSQL connection is missing. Set database.postgres.connection to your database address.",
    );
  }
  const reader =
    postgres?.readConnection === undefined ? undefined : await resolveConnection("readConnection");
  return Object.freeze({
    connection: value,
    schemaPrefix: postgres?.schemaPrefix ?? "openclaw",
    ...(connectionEnvKey ? { connectionEnvKey } : {}),
    ...(reader
      ? {
          reader: Object.freeze({
            connection: reader.value ?? "",
            maxLagMs: postgres?.readMaxLagMs ?? 5000,
            timeoutMs: postgres?.readTimeoutMs ?? 1500,
            ...(reader.connectionEnvKey ? { connectionEnvKey: reader.connectionEnvKey } : {}),
          }),
        }
      : {}),
    ...(postgres?.recoveryCaptures === "server" ? { serverRecoveryCaptures: true as const } : {}),
    ...(postgres?.ownership === "installation" ? { ownership: "installation" as const } : {}),
  });
}
