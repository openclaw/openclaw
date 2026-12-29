import { createConfigRuntimeEnv } from "../config/config-env-vars.js";
import { resolveFutureConfigActionBlock } from "../config/future-version-guard.js";
import { formatConfigIssueLine } from "../config/issue-format.js";
import { resolveGatewayPort } from "../config/paths.js";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.js";
import type { GatewayServiceRuntime } from "../daemon/service-runtime.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import { hasAmbiguousGatewayAuthModeConfig } from "../gateway/auth-mode-policy.js";
import { resolveGatewayAuthForConfig } from "../gateway/auth-resolve.js";
import { assertGatewayAuthNotKnownWeak } from "../gateway/known-weak-gateway-secrets.js";
import { defaultGatewayBindMode } from "../gateway/net.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import {
  formatExternalSupervisorActionRequired,
  isGatewayExternallySupervised,
} from "../infra/gateway-supervision.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { parseTcpPortFromArgs } from "../infra/tcp-port.js";
import { isBuiltInDefaultSecretProviderRef } from "../secrets/ref-contract.js";
import { isUnsafeGatewayTailscaleNoAuth } from "../shared/gateway-tailscale-auth-policy.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import { VERSION } from "../version.js";
import { formatRecoveryCommand } from "./command-format.js";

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

export type GatewayStartupCheck = boolean | { recovery: string };

async function readLaunchConfig(
  env: NodeJS.ProcessEnv,
  configPath: string,
): Promise<{ cfg: OpenClawConfig } | { recovery: string }> {
  const { readDaemonStatusConfig } = await import("./daemon-cli/status.config.js");
  const { cfg, summary } = await readDaemonStatusConfig({
    env: { ...env },
    configPath,
    deep: true,
  });
  if (!summary.valid) {
    const issue = summary.issues?.[0];
    const detail = issue ? " " + formatConfigIssueLine(issue, "", { normalizeRoot: true }) : "";
    const validate = formatRecoveryCommand("openclaw config validate");
    return {
      recovery: "Invalid Gateway configuration." + detail + " Run `" + validate + "` for details.",
    };
  }
  return { cfg };
}

export async function checkGatewayForegroundStartup(params: {
  env: NodeJS.ProcessEnv;
  configPath: string;
}): Promise<GatewayStartupCheck> {
  const result = await readLaunchConfig(params.env, params.configPath);
  if ("recovery" in result) {
    return result;
  }
  return isLoopbackGatewayStartupEligible(
    result.cfg,
    createConfigRuntimeEnv(result.cfg, params.env),
  );
}

export async function checkGatewayServiceStartup(params: {
  command: GatewayServiceCommandConfig;
  configPath: string;
  port: number;
  serviceVersion?: string;
}): Promise<GatewayStartupCheck> {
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
  const result = await readLaunchConfig(command.environment ?? {}, configPath);
  if ("recovery" in result) {
    return result;
  }
  const { cfg } = result;
  if (cfg.meta?.lastTouchedVersion) {
    let serviceVersion = params.serviceVersion;
    if (!serviceVersion) {
      const { summarizeGatewayServiceLayout } = await import("../daemon/service-layout.js");
      serviceVersion = (await summarizeGatewayServiceLayout(command))?.packageVersion;
    }
    if (serviceVersion && serviceVersion !== VERSION) {
      const block = resolveFutureConfigActionBlock({
        currentVersion: serviceVersion,
        config: cfg,
        action: "start the gateway service",
        env: {},
        serviceMode: true,
      });
      if (block) {
        return {
          recovery: `The installed Gateway (${block.currentVersion}) is older than the config written by OpenClaw ${block.touchedVersion}. ${block.hints[0]}`,
        };
      }
    }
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

export async function canSuggestGatewayStartup(params: {
  deadlineMs: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<boolean> {
  const { deadlineMs, env = process.env } = params;
  const remainingMs = () => Math.ceil(deadlineMs - performance.now());
  if (params.signal?.aborted || remainingMs() <= 0) {
    return false;
  }
  const controller = new AbortController();
  const signal = params.signal
    ? AbortSignal.any([params.signal, controller.signal])
    : controller.signal;
  const cancel = scheduleAbsoluteDeadline(
    deadlineMs,
    () => controller.abort(),
    () => performance.now(),
  );
  try {
    const { readGatewayOwnerLease } = await import("../infra/gateway-owner-lease.js");
    if (signal.aborted || remainingMs() <= 0) {
      return false;
    }
    const owner = readGatewayOwnerLease({ env });
    if (owner && owner.state !== "dead") {
      return false;
    }
    const { readActiveGatewayLockIdentity } = await import("../infra/gateway-lock.js");
    const timeoutMs = remainingMs();
    if (signal.aborted || timeoutMs <= 0) {
      return false;
    }
    const lock = await racePromiseWithAbortSignal(
      readActiveGatewayLockIdentity({
        env,
        timeoutMs,
        signal,
        requireInspection: true,
        includeEmbedded: true,
        includeMaintenance: true,
      }),
      signal,
    );
    return lock === undefined && !signal.aborted && remainingMs() > 0;
  } catch {
    return false;
  } finally {
    cancel();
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
  return "Start it with `" + formatRecoveryCommand(command) + "`.";
}
