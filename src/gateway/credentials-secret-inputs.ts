import {
  cloneConfigWithResolutionFacts,
  hasUnresolvedConfigPath,
  resolveConfigSecretRef,
} from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { findStartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import {
  isMissingSecretRefResolutionError,
  isProviderScopedSecretResolutionError,
  isSecretResolutionError,
} from "../secrets/resolve-errors.js";
import { materializeSecretInput } from "../secrets/resolve-secret-input-string.js";
import {
  GatewaySecretRefUnavailableError,
  resolveExplicitGatewayAuth,
  resolveGatewayCredentialsFromConfig,
  trimToUndefined,
  type GatewayCredentialMode,
} from "./credentials.js";
import {
  ALL_GATEWAY_SECRET_INPUT_PATHS,
  assignResolvedGatewaySecretInput,
  isSupportedGatewaySecretInputPath,
  isTokenGatewaySecretInputPath,
  readGatewaySecretInputValue,
  type SupportedGatewaySecretInputPath,
} from "./secret-input-paths.js";

type GatewayCredentialSecretInputOptions = Omit<
  Parameters<typeof resolveGatewayCredentialsFromConfig>[0],
  "cfg"
> & {
  config: OpenClawConfig;
};

async function resolveConfiguredGatewaySecretInput(params: {
  config: OpenClawConfig;
  path: SupportedGatewaySecretInputPath;
  env: NodeJS.ProcessEnv;
}): Promise<string | undefined> {
  const configuredValue = readGatewaySecretInputValue(params.config, params.path);
  const ref = resolveConfigSecretRef({
    config: params.config,
    path: params.path,
    value: configuredValue,
    defaults: params.config.secrets?.defaults,
  });
  const materialize = () =>
    materializeSecretInput({
      config: params.config,
      value: ref ?? configuredValue,
      env: params.env,
      normalize: trimToUndefined,
      onResolveRefError: (error, failedRef) => {
        if (isSecretResolutionError(error) && error.code === "SECRET_REF_REDACTED_VALUE") {
          throw error;
        }
        const maintenanceError = findStartupMaintenanceRequiredError(error);
        if (maintenanceError) {
          throw maintenanceError;
        }
        if (
          isProviderScopedSecretResolutionError(error) ||
          (isSecretResolutionError(error) && error.code === "SECRET_REF_PROVIDER_ERROR")
        ) {
          throw new GatewaySecretRefUnavailableError(params.path, "provider-unavailable");
        }
        const missingEnvVar =
          failedRef.source === "env" &&
          (hasUnresolvedConfigPath(params.config, params.path) ||
            isMissingSecretRefResolutionError({ ref: failedRef, error }))
            ? failedRef.id
            : undefined;
        const denied =
          !missingEnvVar &&
          isSecretResolutionError(error) &&
          error.code === "SECRET_REF_POLICY_DENIED";
        throw new GatewaySecretRefUnavailableError(
          params.path,
          denied ? "policy-denied" : undefined,
          missingEnvVar,
        );
      },
    });
  const value =
    ref?.source === "store" &&
    !getDatabaseEngineSelection() &&
    resolveDatabaseFamilyEngines(params.config).state === "postgres"
      ? await withDatabaseEngineSelection(
          await resolveConfiguredDatabaseEngineSelection(params),
          materialize,
        )
      : await materialize();
  if (!value) {
    throw new Error(`${params.path} resolved to an empty or non-string value.`);
  }
  return value;
}

async function resolveConfiguredDatabaseEngineSelection(params: {
  config: OpenClawConfig;
  path: SupportedGatewaySecretInputPath;
  env: NodeJS.ProcessEnv;
}) {
  const { resolveDatabaseEngineSelection } = await import("../infra/database-engine/config.js");
  try {
    return await resolveDatabaseEngineSelection(params.config, params.env);
  } catch {
    throw new GatewaySecretRefUnavailableError(params.path, "provider-unavailable");
  }
}

function hasConfiguredGatewaySecretRef(
  config: OpenClawConfig,
  path: SupportedGatewaySecretInputPath,
): boolean {
  return Boolean(
    resolveConfigSecretRef({
      config,
      path,
      value: readGatewaySecretInputValue(config, path),
      defaults: config.secrets?.defaults,
    }),
  );
}

function localAuthModeAllowsGatewaySecretInputPath(params: {
  authMode: string | undefined;
  path: SupportedGatewaySecretInputPath;
}): boolean {
  const { authMode, path } = params;
  if (authMode === "none") {
    return false;
  }
  if (authMode === "trusted-proxy") {
    return !isTokenGatewaySecretInputPath(path);
  }
  if (authMode === "token") {
    return isTokenGatewaySecretInputPath(path);
  }
  if (authMode === "password") {
    return !isTokenGatewaySecretInputPath(path);
  }
  return true;
}

function canGatewaySecretInputPathWin(params: {
  options: GatewayCredentialSecretInputOptions;
  env: NodeJS.ProcessEnv;
  config: OpenClawConfig;
  path: SupportedGatewaySecretInputPath;
}): boolean {
  if (!hasConfiguredGatewaySecretRef(params.config, params.path)) {
    return false;
  }
  const mode: GatewayCredentialMode =
    params.options.modeOverride ?? (params.config.gateway?.mode === "remote" ? "remote" : "local");
  if (
    mode === "local" &&
    !localAuthModeAllowsGatewaySecretInputPath({
      authMode: params.config.gateway?.auth?.mode,
      path: params.path,
    })
  ) {
    return false;
  }
  const sentinel = `__OPENCLAW_GATEWAY_SECRET_REF_PROBE_${params.path.replaceAll(".", "_")}__`;
  const probeConfig = cloneConfigWithResolutionFacts(params.config);
  for (const candidatePath of ALL_GATEWAY_SECRET_INPUT_PATHS) {
    if (!hasConfiguredGatewaySecretRef(probeConfig, candidatePath)) {
      continue;
    }
    assignResolvedGatewaySecretInput({
      config: probeConfig,
      path: candidatePath,
      value: undefined,
    });
  }
  assignResolvedGatewaySecretInput({
    config: probeConfig,
    path: params.path,
    value: sentinel,
  });
  try {
    const resolved = resolveGatewayCredentialsFromConfig({
      ...params.options,
      cfg: probeConfig,
      env: params.env,
    });
    const authMode = params.config.gateway?.auth?.mode;
    const tokenCanWin =
      resolved.token === sentinel &&
      ((mode === "local" && authMode === "token") || !resolved.password);
    const passwordCanWin =
      resolved.password === sentinel &&
      ((mode === "local" && (authMode === "password" || authMode === "trusted-proxy")) ||
        !resolved.token);
    return tokenCanWin || passwordCanWin;
  } catch {
    return false;
  }
}

export function gatewaySecretInputPathCanWin(
  params: GatewayCredentialSecretInputOptions & { path: SupportedGatewaySecretInputPath },
): boolean {
  const { path, env = process.env, ...options } = params;
  return canGatewaySecretInputPathWin({
    options: {
      ...options,
      explicitAuth: resolveExplicitGatewayAuth(options.explicitAuth),
    },
    env,
    config: params.config,
    path,
  });
}

export async function resolveGatewayCredentialsWithSecretInputs(
  params: GatewayCredentialSecretInputOptions,
): Promise<{ token?: string; password?: string }> {
  const explicitAuth = resolveExplicitGatewayAuth(params.explicitAuth);
  if (explicitAuth.token || explicitAuth.password) {
    return explicitAuth;
  }
  const options = { ...params, explicitAuth };
  const env = options.env ?? process.env;
  const config = options.config;
  let resolvedConfig = config;
  const resolvePath = async (path: SupportedGatewaySecretInputPath) => {
    const value = await resolveConfiguredGatewaySecretInput({ config: resolvedConfig, path, env });
    assignResolvedGatewaySecretInput({ config: resolvedConfig, path, value });
  };
  for (const path of ALL_GATEWAY_SECRET_INPUT_PATHS) {
    if (!canGatewaySecretInputPathWin({ options, env, config: resolvedConfig, path })) {
      continue;
    }
    if (resolvedConfig === config) {
      resolvedConfig = cloneConfigWithResolutionFacts(config);
    }
    try {
      await resolvePath(path);
    } catch (error) {
      if (isSecretResolutionError(error) && error.code === "SECRET_REF_REDACTED_VALUE") {
        throw error;
      }
    }
  }
  const resolvedPaths = new Set<SupportedGatewaySecretInputPath>();
  for (;;) {
    try {
      return resolveGatewayCredentialsFromConfig({ ...options, cfg: resolvedConfig, env });
    } catch (error) {
      if (!(error instanceof GatewaySecretRefUnavailableError)) {
        throw error;
      }
      const path = error.path;
      if (!isSupportedGatewaySecretInputPath(path) || resolvedPaths.has(path)) {
        throw error;
      }
      if (resolvedConfig === config) {
        resolvedConfig = cloneConfigWithResolutionFacts(config);
      }
      await resolvePath(path);
      resolvedPaths.add(path);
    }
  }
}
