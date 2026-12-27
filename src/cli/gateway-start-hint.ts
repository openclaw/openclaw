import type { OpenClawConfig } from "../config/types.js";
import { hasConfiguredSecretInput } from "../config/types.secrets.js";
import { resolveGatewayAuth } from "../gateway/auth-resolve.js";
import { defaultGatewayBindMode } from "../gateway/net.js";
import {
  formatExternalSupervisorActionRequired,
  isGatewayExternallySupervised,
} from "../infra/gateway-supervision.js";
import { formatCliCommand } from "./command-format.js";

export function isLoopbackGatewayStartupEligible(
  cfg: OpenClawConfig,
  serviceArgs?: readonly string[],
  serviceEnv?: NodeJS.ProcessEnv,
) {
  // Limit advice to loopback launches whose bind and auth follow the inspected config.
  if (
    serviceArgs?.some((arg) =>
      /^--(?:bind|tailscale|auth|token|password|password-file|profile|dev)(?:=|$)/u.test(arg),
    )
  ) {
    return false;
  }
  const gateway = cfg.gateway;
  if (
    gateway?.mode !== "local" ||
    (gateway.bind ?? defaultGatewayBindMode(gateway.tailscale?.mode)) !== "loopback"
  ) {
    return false;
  }
  if (!gateway.bind && serviceEnv?.FLY_APP_NAME?.trim() && serviceEnv.FLY_MACHINE_ID?.trim()) {
    return false;
  }
  const auth = gateway.auth;
  return (
    auth?.mode !== "trusted-proxy" &&
    (auth?.mode !== "password" ||
      hasConfiguredSecretInput(auth.password, cfg.secrets?.defaults) ||
      Boolean(
        resolveGatewayAuth({ authConfig: auth, env: serviceEnv ?? process.env }).password?.trim(),
      ))
  );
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
