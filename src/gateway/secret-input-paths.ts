import { copyConfigResolutionFactsExcept } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export const GATEWAY_AUTH_SURFACE_PATHS = [
  "gateway.auth.token",
  "gateway.auth.password",
  "gateway.remote.token",
  "gateway.remote.password",
] as const;

export type SupportedGatewaySecretInputPath = (typeof GATEWAY_AUTH_SURFACE_PATHS)[number];

export const ALL_GATEWAY_SECRET_INPUT_PATHS: SupportedGatewaySecretInputPath[] = [
  ...GATEWAY_AUTH_SURFACE_PATHS,
];

export function isSupportedGatewaySecretInputPath(
  path: string,
): path is SupportedGatewaySecretInputPath {
  return ALL_GATEWAY_SECRET_INPUT_PATHS.includes(path as SupportedGatewaySecretInputPath);
}

export function readGatewaySecretInputValue(
  config: OpenClawConfig,
  path: SupportedGatewaySecretInputPath,
): unknown {
  if (path === "gateway.auth.token") {
    return config.gateway?.auth?.token;
  }
  if (path === "gateway.auth.password") {
    return config.gateway?.auth?.password;
  }
  if (path === "gateway.remote.token") {
    return config.gateway?.remote?.token;
  }
  return config.gateway?.remote?.password;
}

export function assignResolvedGatewaySecretInput(params: {
  config: OpenClawConfig;
  path: SupportedGatewaySecretInputPath;
  value: string | undefined;
}): void {
  const { config, path, value } = params;
  const target =
    path === "gateway.auth.token" || path === "gateway.auth.password"
      ? config.gateway?.auth
      : config.gateway?.remote;
  if (target) {
    target[isTokenGatewaySecretInputPath(path) ? "token" : "password"] = value;
    copyConfigResolutionFactsExcept(config, config, [path]);
  }
}

export function isTokenGatewaySecretInputPath(path: SupportedGatewaySecretInputPath): boolean {
  return path === "gateway.auth.token" || path === "gateway.remote.token";
}
