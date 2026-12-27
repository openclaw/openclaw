import type { OpenClawConfig } from "../config/types.js";
import { hasConfiguredSecretInput } from "../config/types.secrets.js";
import { resolveGatewayAuth } from "../gateway/auth-resolve.js";
import { defaultGatewayBindMode } from "../gateway/net.js";
import {
  formatExternalSupervisorActionRequired,
  isGatewayExternallySupervised,
} from "../infra/gateway-supervision.js";
import { formatCliCommand } from "./command-format.js";

export function gatewayStartupBind(
  cfg: OpenClawConfig,
  serviceArgs?: readonly string[],
  serviceEnv?: NodeJS.ProcessEnv,
) {
  // A launch override makes config-only bind evidence insufficient for startup advice.
  if (serviceArgs?.some((arg) => /^--(?:bind|tailscale)(?:=|$)/u.test(arg))) {
    return undefined;
  }
  // An installed unit can see a container environment absent from the calling shell.
  if (!cfg.gateway?.bind && serviceEnv?.FLY_APP_NAME?.trim() && serviceEnv.FLY_MACHINE_ID?.trim()) {
    return undefined;
  }
  const auth = cfg.gateway?.auth;
  if (
    auth?.mode === "password" &&
    !hasConfiguredSecretInput(auth.password, cfg.secrets?.defaults) &&
    !resolveGatewayAuth({ authConfig: auth, env: serviceEnv ?? process.env }).password?.trim()
  ) {
    return undefined;
  }
  return cfg.gateway?.bind ?? defaultGatewayBindMode(cfg.gateway?.tailscale?.mode);
}

export async function canSuggestGatewayStartup(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  try {
    const { readGatewayOwnerLease } = await import("../infra/gateway-owner-lease.js");
    // The lease is exclusive to the state directory, even across different ports.
    return readGatewayOwnerLease({ env })?.state !== "live";
  } catch {
    // Ownership could not be verified. Preserve the original connection diagnostic.
    return false;
  }
}

export function formatLocalGatewayStartHint(port?: number, stoppedService = false): string {
  if (isGatewayExternallySupervised()) {
    return formatExternalSupervisorActionRequired("start the Gateway");
  }
  const command = stoppedService
    ? "openclaw gateway start"
    : port === undefined
      ? "openclaw gateway run"
      : `openclaw gateway run --port ${port}`;
  return "Start it with `" + formatCliCommand(command) + "`.";
}
