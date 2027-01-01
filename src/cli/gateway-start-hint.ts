import {
  cloneEnvWithPlatformSemantics,
  createConfigRuntimeEnv,
} from "../config/config-env-vars.js";
import { resolveFutureConfigActionBlock } from "../config/future-version-guard.js";
import { resolveGatewayConfigSelectionSignature } from "../config/gateway-env-selection.js";
import { formatConfigIssueLine } from "../config/issue-format.js";
import { normalizeStateDirEnv, resolveGatewayPort } from "../config/paths.js";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.js";
import type { GatewayServiceRuntime } from "../daemon/service-runtime.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import { hasAmbiguousGatewayAuthModeConfig } from "../gateway/auth-mode-policy.js";
import { resolveGatewayAuthForConfig } from "../gateway/auth-resolve.js";
import { assertGatewayAuthNotKnownWeak } from "../gateway/known-weak-gateway-secrets.js";
import { defaultGatewayBindMode } from "../gateway/net.js";
import type { GatewayProbeAuth } from "../gateway/probe.js";
import {
  formatExternalSupervisorActionRequired,
  isGatewayExternallySupervised,
} from "../infra/gateway-supervision.js";
import { resolveEnvironmentValue } from "../infra/process-env.js";
import { parseTcpPortFromArgs } from "../infra/tcp-port.js";
import { isBuiltInDefaultSecretProviderRef } from "../secrets/ref-contract.js";
import { isUnsafeGatewayTailscaleNoAuth } from "../shared/gateway-tailscale-auth-policy.js";
import { formatRecoveryCommand } from "./command-format.js";
import { createGatewayRestartDeadline } from "./daemon-cli/restart-health-deadline.js";

export function hasGatewayReadinessAuth(config: OpenClawConfig, auth?: GatewayProbeAuth) {
  return Boolean(auth?.token || auth?.password || config.gateway?.auth?.mode === "none");
}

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
  signal?: AbortSignal,
  source: "caller" | "service" = "caller",
): Promise<{ cfg: OpenClawConfig } | { recovery: string }> {
  const { readDaemonStatusConfig } = await import("./daemon-cli/status.config.js");
  signal?.throwIfAborted();
  const { cfg, summary } = await readDaemonStatusConfig({
    env: cloneEnvWithPlatformSemantics(env),
    configPath,
    deep: true,
  });
  signal?.throwIfAborted();
  if (!summary.valid) {
    const issue = summary.issues?.[0];
    const detail = issue
      ? " (" + formatConfigIssueLine(issue, "", { normalizeRoot: true }) + ")"
      : "";
    if (source === "service") {
      return {
        recovery:
          "Invalid Gateway configuration" +
          detail +
          ". Check this setting and its environment variables in the installed Gateway service definition.",
      };
    }
    const validate = formatRecoveryCommand("openclaw config validate");
    return {
      recovery: "Invalid Gateway configuration" + detail + ". Run `" + validate + "` for details.",
    };
  }
  return { cfg };
}

export async function checkGatewayForegroundStartup(params: {
  env: NodeJS.ProcessEnv;
  configPath: string;
  signal?: AbortSignal;
}): Promise<GatewayStartupCheck> {
  const result = await readLaunchConfig(params.env, params.configPath, params.signal);
  if ("recovery" in result) {
    return result;
  }
  return checkLoopbackGatewayStartup(
    result.cfg,
    createConfigRuntimeEnv(result.cfg, params.env),
    params.signal,
  );
}

export async function checkGatewayServiceStartup(params: {
  command: GatewayServiceCommandConfig;
  configPath: string;
  port: number;
  serviceVersion?: string;
  callerConfig?: OpenClawConfig;
  signal?: AbortSignal;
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
  // The CLI validates its own config before the service manager launches the installed binary.
  const caller = params.callerConfig
    ? { cfg: params.callerConfig }
    : await readLaunchConfig(process.env, configPath, params.signal);
  if ("recovery" in caller) {
    return caller;
  }
  const action = "start the gateway service";
  const callerBlock = resolveFutureConfigActionBlock({ config: caller.cfg, action });
  if (callerBlock) {
    return { recovery: [callerBlock.message, callerBlock.hints[0]].join(" ") };
  }
  // Match the launcher's trusted files and precedence without inheriting the caller's secrets.
  const [
    { loadGlobalRuntimeDotEnvFilesAsyncCore },
    { resolveTrustedGatewayDotEnvOptions, reconcileManagedGatewayEnv },
  ] = await Promise.all([
    import("../infra/dotenv-global-core.js"),
    import("./gateway-cli/trusted-env.js"),
  ]);
  params.signal?.throwIfAborted();
  const serviceEnv = cloneEnvWithPlatformSemantics(command.environment ?? {});
  normalizeStateDirEnv(serviceEnv);
  const selection = resolveGatewayConfigSelectionSignature(serviceEnv);
  const { dotenvPresentKeys } = await loadGlobalRuntimeDotEnvFilesAsyncCore({
    env: serviceEnv,
    ...resolveTrustedGatewayDotEnvOptions(serviceEnv),
  });
  params.signal?.throwIfAborted();
  normalizeStateDirEnv(serviceEnv);
  // A newly selected target is not the one we just inspected.
  if (resolveGatewayConfigSelectionSignature(serviceEnv) !== selection) {
    return false;
  }
  const result = await readLaunchConfig(serviceEnv, configPath, params.signal, "service");
  if ("recovery" in result) {
    return result;
  }
  const { cfg } = result;
  if (cfg.meta?.lastTouchedVersion) {
    let serviceVersion = params.serviceVersion;
    if (!serviceVersion) {
      const { summarizeGatewayServiceLayout } = await import("../daemon/service-layout.js");
      params.signal?.throwIfAborted();
      serviceVersion = (await summarizeGatewayServiceLayout(command))?.packageVersion;
    }
    const block = resolveFutureConfigActionBlock({
      currentVersion: serviceVersion,
      config: cfg,
      action,
      env: {},
      serviceMode: true,
    });
    if (block) {
      const message = serviceVersion
        ? `The installed Gateway (${block.currentVersion}) is older than the config last written by OpenClaw ${block.touchedVersion}.`
        : block.message;
      return { recovery: [message, block.hints[0]].join(" ") };
    }
  }
  reconcileManagedGatewayEnv(serviceEnv, dotenvPresentKeys, cfg);
  const env = createConfigRuntimeEnv(cfg, serviceEnv);
  normalizeStateDirEnv(env);
  if (resolveGatewayConfigSelectionSignature(env) !== selection) {
    return false;
  }
  const launchPort = parseTcpPortFromArgs(command.programArguments) ?? resolveGatewayPort(cfg, env);
  return launchPort === port && checkLoopbackGatewayStartup(cfg, env, params.signal);
}

export async function checkLoopbackGatewayStartup(
  cfg: OpenClawConfig,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<GatewayStartupCheck> {
  return isLoopbackGatewayStartupEligible(cfg, env) && checkGatewayTlsStartup(cfg, signal);
}

export async function checkGatewayTlsStartup(
  cfg: OpenClawConfig,
  signal?: AbortSignal,
  certificateOk?: boolean,
): Promise<GatewayStartupCheck> {
  const tls = cfg.gateway?.tls;
  if (!tls?.enabled) {
    return true;
  }
  const { getGatewayTlsStartupError } = await import("../infra/tls/gateway.js");
  signal?.throwIfAborted();
  const recovery = await getGatewayTlsStartupError(tls, certificateOk);
  return recovery ? { recovery } : true;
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

export async function checkGatewayStartup(params: {
  deadlineMs: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  checkLaunch?: (signal: AbortSignal) => Promise<GatewayStartupCheck>;
}): Promise<GatewayStartupCheck> {
  const env = params.env ?? process.env;
  const timeoutMs = params.deadlineMs - performance.now();
  if (params.signal?.aborted || timeoutMs <= 0) {
    return false;
  }
  const deadline = createGatewayRestartDeadline({ timeoutMs, signal: params.signal });
  try {
    return await deadline.read("diagnostic:startup-advice", async () => {
      const { signal } = deadline;
      const { readGatewayOwnerLeaseAsync } = await import("../infra/gateway-owner-lease.js");
      signal.throwIfAborted();
      const owner = await readGatewayOwnerLeaseAsync({ env, signal });
      if ((owner && owner.state !== "dead") || deadline.remainingMs() <= 0) {
        return false;
      }
      const { readActiveGatewayLockIdentity } = await import("../infra/gateway-lock.js");
      const remainingMs = deadline.remainingMs();
      if (signal.aborted || remainingMs <= 0) {
        return false;
      }
      const lock = await readActiveGatewayLockIdentity({
        env,
        timeoutMs: remainingMs,
        signal,
        requireInspection: true,
        includeEmbedded: true,
        includeMaintenance: true,
      });
      if (lock || signal.aborted || deadline.remainingMs() <= 0) {
        return false;
      }
      return params.checkLaunch ? params.checkLaunch(signal) : true;
    });
  } catch {
    return false;
  } finally {
    deadline.dispose();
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
  if (!stoppedService && lastTouchedVersion) {
    const serviceMode = Boolean(process.env.OPENCLAW_SERVICE_MARKER?.trim());
    const block = resolveFutureConfigActionBlock({
      action: serviceMode ? "start the gateway service" : "run gateway state preparation",
      config: { meta: { lastTouchedVersion } },
      env: serviceMode ? {} : process.env,
      serviceMode,
    });
    if (block) {
      return [block.message, block.hints[0]].join(" ");
    }
  }
  const command = stoppedService
    ? "openclaw gateway start"
    : port === undefined
      ? "openclaw gateway run"
      : `openclaw gateway run --port ${port}`;
  return "Start it with `" + formatRecoveryCommand(command) + "`.";
}
