import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import { resolveGatewayAuth } from "../gateway/auth-resolve.js";
import { defaultGatewayBindMode } from "../gateway/net.js";
import {
  formatExternalSupervisorActionRequired,
  isGatewayExternallySupervised,
} from "../infra/gateway-supervision.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { formatCliCommand } from "./command-format.js";

export function isLoopbackGatewayStartupEligible(
  cfg: OpenClawConfig,
  service?: GatewayServiceCommandConfig | null,
) {
  if (
    service?.stateIdentityUnverified ||
    service?.reloadPending ||
    service?.programArguments.some((arg) =>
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
  const env: NodeJS.ProcessEnv = service ? (service.environment ?? {}) : process.env;
  if (!gateway.bind && env.FLY_APP_NAME?.trim() && env.FLY_MACHINE_ID?.trim()) {
    return false;
  }
  const auth = gateway.auth;
  if (auth?.mode !== "password") {
    return auth?.mode !== "trusted-proxy";
  }
  const ref = resolveConfigSecretRef({
    config: cfg,
    path: "gateway.auth.password",
    value: auth.password,
    defaults: cfg.secrets?.defaults,
    includeResolved: true,
  });
  if (ref) {
    return ref.source === "env" && Boolean(resolveEnvironmentValue(env, ref.id)?.trim());
  }
  return Boolean(resolveGatewayAuth({ authConfig: auth, env }).password?.trim());
}

export async function canSuggestGatewayStartup(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  try {
    const { readGatewayOwnerLease } = await import("../infra/gateway-owner-lease.js");
    const owner = readGatewayOwnerLease({ env });
    return owner === undefined || owner.state === "dead";
  } catch {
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
