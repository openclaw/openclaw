import { createConfigRuntimeEnv } from "../config/config-env-vars.js";
import { resolveFutureConfigActionBlock } from "../config/future-version-guard.js";
import { resolveGatewayPort } from "../config/paths.js";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.js";
import type { GatewayServiceRuntime } from "../daemon/service-runtime.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import { hasAmbiguousGatewayAuthModeConfig } from "../gateway/auth-mode-policy.js";
import { resolveGatewayAuthForConfig } from "../gateway/auth-resolve.js";
import { assertGatewayAuthNotKnownWeak } from "../gateway/known-weak-gateway-secrets.js";
import { defaultGatewayBindMode } from "../gateway/net.js";
import {
  formatExternalSupervisorActionRequired,
  isGatewayExternallySupervised,
} from "../infra/gateway-supervision.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { parseTcpPortFromArgs } from "../infra/tcp-port.js";
import { isBuiltInDefaultSecretProviderRef } from "../secrets/ref-contract.js";
import { isUnsafeGatewayTailscaleNoAuth } from "../shared/gateway-tailscale-auth-policy.js";
import { formatCliCommand } from "./command-format.js";

export function isStoppedGatewayServiceTarget(params: {
  target: boolean;
  loaded: boolean;
  runtime?: GatewayServiceRuntime;
  portSource?: string;
}) {
  return (
    params.target &&
    params.loaded &&
    params.runtime?.status === "stopped" &&
    !params.runtime.missingUnit &&
    params.portSource !== "cli"
  );
}

export async function isGatewayServiceStartupEligible(params: {
  command: GatewayServiceCommandConfig;
  configPath: string;
  port: number;
  staticConfig?: OpenClawConfig;
}): Promise<boolean> {
  const { command, configPath, port } = params;
  if (
    command.foreignServiceAccount !== undefined ||
    command.stateIdentityUnverified ||
    command.reloadPending ||
    command.programArguments.some((arg) =>
      /^--(?:bind|tailscale|auth|token|password|password-file|profile|dev)(?:=|$)/u.test(arg),
    )
  ) {
    return false;
  }
  let cfg = params.staticConfig;
  if (!cfg) {
    const { readDaemonStatusConfig } = await import("./daemon-cli/status.config.js");
    const resolved = await readDaemonStatusConfig({ env: { ...command.environment }, configPath });
    if (!resolved.summary.valid) {
      return false;
    }
    cfg = resolved.cfg;
  }
  const env = createConfigRuntimeEnv(cfg, command.environment ?? {});
  const launchPort = parseTcpPortFromArgs(command.programArguments) ?? resolveGatewayPort(cfg, env);
  return launchPort === port && isLoopbackGatewayStartupEligible(cfg, env);
}

export function isLoopbackGatewayStartupEligible(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = cfg.env ? createConfigRuntimeEnv(cfg) : process.env,
) {
  const gateway = cfg.gateway;
  if (
    gateway?.mode !== "local" ||
    (gateway.bind ?? defaultGatewayBindMode(gateway.tailscale?.mode, env)) !== "loopback"
  ) {
    return false;
  }
  const { auth, tailscale } = gateway;
  const mode = auth?.mode ?? (auth?.password === undefined ? "token" : "password");
  if (mode === "trusted-proxy" || hasAmbiguousGatewayAuthModeConfig(cfg)) {
    return false;
  }
  if (mode === "none") {
    return !isUnsafeGatewayTailscaleNoAuth({ authMode: mode, tailscaleMode: tailscale?.mode });
  }
  const ref = resolveConfigSecretRef({
    config: cfg,
    path: `gateway.auth.${mode}`,
    value: auth?.[mode],
    defaults: cfg.secrets?.defaults,
    includeResolved: true,
  });
  let credential: string | undefined;
  if (ref) {
    const provider = cfg.secrets?.providers?.[ref.provider];
    if (
      ref.source !== "env" ||
      (!isBuiltInDefaultSecretProviderRef(cfg, ref) &&
        (provider?.source !== "env" ||
          (provider.allowlist && !provider.allowlist.includes(ref.id))))
    ) {
      return false;
    }
    credential = resolveEnvironmentValue(env, ref.id)?.trim();
    if (!credential) {
      return false;
    }
  }
  const resolved = resolveGatewayAuthForConfig({
    config: cfg,
    env,
    authOverride: credential ? { [mode]: credential } : undefined,
  });
  try {
    assertGatewayAuthNotKnownWeak(resolved, auth?.token, auth?.password);
  } catch {
    return false;
  }
  return resolved.mode === "password"
    ? Boolean(resolved.password?.trim())
    : tailscale?.mode !== "funnel";
}

export async function canSuggestGatewayStartup(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  try {
    const { readGatewayOwnerLease } = await import("../infra/gateway-owner-lease.js");
    const owner = readGatewayOwnerLease({ env });
    if (owner && owner.state !== "dead") {
      return false;
    }
    const { readActiveGatewayLockIdentity } = await import("../infra/gateway-lock.js");
    const lock = await readActiveGatewayLockIdentity({
      env,
      requireInspection: true,
      includeEmbedded: true,
      includeMaintenance: true,
    });
    return lock === undefined;
  } catch {
    return false;
  }
}

export function formatLocalGatewayStartHint(params: {
  port?: number;
  stoppedService?: boolean;
  lastTouchedVersion?: string;
}): string {
  const { port, stoppedService, lastTouchedVersion } = params;
  if (isGatewayExternallySupervised()) {
    return formatExternalSupervisorActionRequired("start the Gateway");
  }
  const serviceMode = Boolean(stoppedService || process.env.OPENCLAW_SERVICE_MARKER?.trim());
  const block = resolveFutureConfigActionBlock({
    action: serviceMode ? "start the gateway service" : "run gateway state preparation",
    config: { meta: { lastTouchedVersion } },
    env: serviceMode ? {} : process.env,
    serviceMode,
  });
  if (block) {
    return [block.message, block.hints[0]].join(" ");
  }
  const command = stoppedService
    ? "openclaw gateway start"
    : port === undefined
      ? "openclaw gateway run"
      : `openclaw gateway run --port ${port}`;
  return "Start it with `" + formatCliCommand(command) + "`.";
}
