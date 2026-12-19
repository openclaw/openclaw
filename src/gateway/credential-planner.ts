import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import { containsEnvVarReference } from "../config/env-substitution.js";
import {
  getAuthoredConfigSecretRef,
  getConfigResolutionFacts,
  hasUnresolvedConfigPath,
} from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasConfiguredSecretInput, resolveSecretInputRef } from "../config/types.secrets.js";
import type { SupportedGatewaySecretInputPath } from "./secret-input-paths.js";

export type GatewayCredentialPlan = ReturnType<typeof createGatewayCredentialPlan>;

export const trimToUndefined = normalizeOptionalString;

export function trimCredentialToUndefined(value: unknown): string | undefined {
  const trimmed = trimToUndefined(value);
  if (trimmed && containsEnvVarReference(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function createGatewayCredentialPlan(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  defaults?: NonNullable<OpenClawConfig["secrets"]>["defaults"];
}) {
  const env = params.env ?? process.env;
  const gateway = params.config.gateway;
  const remote = gateway?.remote;
  const defaults = params.defaults ?? params.config.secrets?.defaults;
  const authMode = gateway?.auth?.mode;
  const envToken = trimToUndefined(env.OPENCLAW_GATEWAY_TOKEN);
  const envPassword = trimToUndefined(env.OPENCLAW_GATEWAY_PASSWORD);

  function resolveInput(path: SupportedGatewaySecretInputPath, value: unknown) {
    const resolutionFacts = getConfigResolutionFacts(params.config);
    if (
      hasUnresolvedConfigPath(params.config, path) ||
      getAuthoredConfigSecretRef(params.config, path)
    ) {
      return {
        path,
        configured: true,
        refPath: path,
        hasSecretRef: false,
      };
    }
    if (resolutionFacts !== null && typeof value === "string") {
      return {
        path,
        configured: Boolean(trimToUndefined(value)),
        value: trimToUndefined(value),
        hasSecretRef: false,
      };
    }
    const ref = resolveSecretInputRef({ value, defaults }).ref;
    return {
      path,
      configured: hasConfiguredSecretInput(value, defaults),
      value: ref ? undefined : trimToUndefined(value),
      refPath: ref ? path : undefined,
      hasSecretRef: ref !== null,
    };
  }

  const localToken = resolveInput("gateway.auth.token", gateway?.auth?.token);
  const localPassword = resolveInput("gateway.auth.password", gateway?.auth?.password);
  const remoteToken = resolveInput("gateway.remote.token", remote?.token);
  const remotePassword = resolveInput("gateway.remote.password", remote?.password);

  const localTokenCanWin =
    authMode !== "password" && authMode !== "none" && authMode !== "trusted-proxy";
  const localPasswordCanWin =
    authMode === "password" ||
    authMode === "trusted-proxy" ||
    (authMode !== "token" && authMode !== "none" && !(envToken || localToken.configured));
  const tokenCanWin = Boolean(envToken || localToken.configured || remoteToken.configured);
  const passwordCanWin =
    authMode === "password" ||
    authMode === "trusted-proxy" ||
    (authMode !== "token" && authMode !== "none" && !tokenCanWin);
  const localTokenSurfaceActive =
    localTokenCanWin &&
    (authMode === "token" ||
      (authMode === undefined && !(envPassword || localPassword.configured)));

  const remoteMode = gateway?.mode === "remote";
  const remoteUrlConfigured = Boolean(trimToUndefined(remote?.url));
  const tailscaleRemoteExposure =
    gateway?.tailscale?.mode === "serve" || gateway?.tailscale?.mode === "funnel";
  const remoteConfiguredSurface = remoteMode || remoteUrlConfigured || tailscaleRemoteExposure;
  const remoteTokenFallbackActive = localTokenCanWin && !envToken && !localToken.configured;
  const remotePasswordFallbackActive =
    authMode !== "trusted-proxy" && !envPassword && !localPassword.configured && passwordCanWin;

  return {
    configuredMode: gateway?.mode === "remote" ? ("remote" as const) : ("local" as const),
    authMode,
    envToken,
    envPassword,
    localToken,
    localPassword,
    remoteToken,
    remotePassword,
    localTokenCanWin,
    localPasswordCanWin,
    localTokenSurfaceActive,
    tokenCanWin,
    passwordCanWin,
    remoteMode,
    remoteUrlConfigured,
    tailscaleRemoteExposure,
    remoteConfiguredSurface,
    remoteTokenFallbackActive,
    remoteTokenActive: remoteConfiguredSurface || remoteTokenFallbackActive,
    remotePasswordFallbackActive,
    remotePasswordActive: remoteConfiguredSurface || remotePasswordFallbackActive,
  };
}
