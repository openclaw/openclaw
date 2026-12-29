import path from "node:path";
import { isConfigRuntimeEnvVarAllowed } from "../../config/config-env-vars.js";
import { resolveStateDir } from "../../config/paths.js";
import { collectEnvSecretRefIds } from "../../config/resolution-facts.js";
import type { OpenClawConfig } from "../../config/types.js";
import {
  clearMissingManagedServiceEnvKeys,
  readManagedSystemdServiceEnvKeysFromEnvironment,
} from "../../daemon/service-managed-env.js";
import { resolveConfigDir } from "../../infra/config-dir.js";

export function resolveTrustedGatewayDotEnvOptions(
  env: NodeJS.ProcessEnv,
  selectedByConfig = false,
) {
  const stateEnvPath = path.join(resolveStateDir(env), ".env");
  const configEnvPath = path.join(resolveConfigDir(env), ".env");
  return {
    ...(selectedByConfig ? { entryFilter: isConfigRuntimeEnvVarAllowed } : {}),
    overrideKeys: readManagedSystemdServiceEnvKeysFromEnvironment(env),
    stateEnvPath,
    ...(path.resolve(stateEnvPath) === path.resolve(configEnvPath)
      ? {}
      : { additionalEnvPaths: [configEnvPath] }),
  };
}

export function reconcileManagedGatewayEnv(
  env: NodeJS.ProcessEnv,
  presentKeys: Iterable<string>,
  config: OpenClawConfig,
): void {
  clearMissingManagedServiceEnvKeys({
    environment: env,
    managedKeys: readManagedSystemdServiceEnvKeysFromEnvironment(env),
    presentKeys,
    preserveKeys: collectEnvSecretRefIds(config),
  });
}
