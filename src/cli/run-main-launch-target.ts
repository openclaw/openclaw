import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveGatewayPort } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isLoopbackHost, isSecureWebSocketUrl } from "../gateway/net.js";
import { normalizeWebSocketProtocol } from "../gateway/websocket-protocol.js";
import { shouldStartLocalOnboarding } from "./fresh-install-config.js";
import type {
  BareRootLaunchTarget,
  GatewayLaunchTarget,
  GatewayProbeAuth,
  GatewayProbeTarget,
  GatewayResolution,
  ReachableGateway,
} from "./run-main.gateway-types.js";

export async function resolveBareRootLaunchTarget(): Promise<BareRootLaunchTarget> {
  const { readConfigSnapshotForEngineSelection } =
    await import("../commands/config-preflight-snapshot.js");
  await readConfigSnapshotForEngineSelection();
  const { readConfigFileSnapshot } = await import("../config/config.js");
  const snapshot = await readConfigFileSnapshot();
  if (await shouldStartLocalOnboarding(snapshot)) {
    return { kind: "onboarding" };
  }
  if (!snapshot.valid) {
    return { kind: "onboarding", classic: true };
  }
  return resolveConfiguredTuiLaunchTarget(snapshot.config ?? snapshot.sourceConfig, {
    hasConfiguredGateway: snapshot.sourceConfig.gateway !== undefined,
  });
}

async function resolveConfiguredTuiLaunchTarget(
  config: OpenClawConfig,
  options: { hasConfiguredGateway: boolean },
): Promise<BareRootLaunchTarget> {
  const gatewayResolution = await resolveReachableGateway(config, options);
  if (gatewayResolution.kind !== "unreachable") {
    const { url, remote, ...auth } = gatewayResolution.gateway;
    const target: GatewayLaunchTarget = {
      config,
      gatewayUrl: url,
      ...(remote ? { configuredRemote: true } : {}),
      ...auth,
    };
    if (gatewayResolution.kind !== "missing-configured-model") {
      return {
        kind: "tui",
        local: false,
        ...target,
        ...(gatewayResolution.kind === "configured-unreachable" ? { unreachable: true } : {}),
      };
    }
    return remote ? { kind: "remote-gateway-inference", target } : { kind: "onboarding" };
  }
  const { listAgentIds, resolveAgentEffectiveModelPrimary } =
    await import("../agents/agent-scope.js");
  if (!listAgentIds(config).some((agentId) => resolveAgentEffectiveModelPrimary(config, agentId))) {
    return { kind: "onboarding" };
  }
  return { kind: "tui", local: true };
}

function toReachableGateway(target: GatewayProbeTarget, auth: GatewayProbeAuth): ReachableGateway {
  return {
    url: target.url,
    remote: target.scope === "remote",
    ...(auth.token ? { token: auth.token } : {}),
    ...(auth.password ? { password: auth.password } : {}),
    ...(target.tlsFingerprint ? { tlsFingerprint: target.tlsFingerprint } : {}),
  };
}

async function resolveReachableGateway(
  config: OpenClawConfig,
  options: { hasConfiguredGateway: boolean },
): Promise<GatewayResolution> {
  const { targets, auth } = await resolveGatewayProbePlan(config);
  if (targets.length === 0) {
    return { kind: "unreachable" };
  }
  const { probeGatewayConfiguredModel } = await import("../commands/onboard-helpers.js");
  let missingModelGateway: ReachableGateway | undefined;
  let reachableUnverifiedGateway: ReachableGateway | undefined;
  let configuredGateway: ReachableGateway | undefined;
  for (const target of targets) {
    if (!isSafeGatewayProbeTarget(target)) {
      continue;
    }
    const gateway = toReachableGateway(target, auth);
    if (options.hasConfiguredGateway && !configuredGateway) {
      configuredGateway = gateway;
    }
    const { remote, ...connection } = gateway;
    const probe = await probeGatewayConfiguredModel({
      ...connection,
      ...(remote ? { config, originScopedDeviceAuth: true, configuredRemote: true } : {}),
      ...(config.gateway?.remote?.edgeAuth ? { config } : {}),
      ...(target.preauthHandshakeTimeoutMs
        ? { preauthHandshakeTimeoutMs: target.preauthHandshakeTimeoutMs }
        : {}),
    });
    if (probe === "configured") {
      return { kind: "configured", gateway };
    }
    if (probe === "missing-configured-model") {
      missingModelGateway ??= gateway;
      continue;
    }
    if (probe === "reachable-unverified" && !reachableUnverifiedGateway) {
      reachableUnverifiedGateway = gateway;
    }
  }
  if (missingModelGateway) {
    return { kind: "missing-configured-model", gateway: missingModelGateway };
  }
  if (reachableUnverifiedGateway) {
    return { kind: "reachable-unverified", gateway: reachableUnverifiedGateway };
  }
  if (configuredGateway) {
    return { kind: "configured-unreachable", gateway: configuredGateway };
  }
  return { kind: "unreachable" };
}

async function resolveGatewayProbePlan(
  config: OpenClawConfig,
): Promise<{ targets: GatewayProbeTarget[]; auth: GatewayProbeAuth }> {
  const remoteUrl = normalizeOptionalString(config.gateway?.remote?.url);
  if (normalizeOptionalString(config.gateway?.mode) === "remote" && remoteUrl) {
    try {
      const { resolveGatewayClientBootstrap } = await import("../gateway/client-bootstrap.js");
      const bootstrap = await resolveGatewayClientBootstrap({
        config,
        authPolicy: "probe",
        modeOverride: "remote",
        ignoreEnvUrlOverride: true,
      });
      return {
        targets: [
          {
            url: bootstrap.url,
            scope: "remote",
            ...(bootstrap.tlsFingerprint ? { tlsFingerprint: bootstrap.tlsFingerprint } : {}),
          },
        ],
        auth: bootstrap.auth,
      };
    } catch {
      return { targets: [], auth: {} };
    }
  }
  return resolveLocalGatewayProbeTargets(config);
}

function isSafeGatewayProbeTarget(target: GatewayProbeTarget): boolean {
  if (target.scope === "remote") {
    return isSafeRemoteGatewayProbeUrl(target.url);
  }
  return isSecureWebSocketUrl(target.url, {
    allowPrivateWs: process.env.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS === "1",
  });
}

function isSafeRemoteGatewayProbeUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const protocol = normalizeWebSocketProtocol(parsed.protocol);
  if (protocol === "wss:") {
    return true;
  }
  if (protocol !== "ws:") {
    return false;
  }
  if (isLoopbackHost(parsed.hostname.replace(/\.+$/, ""))) {
    return true;
  }
  return (
    process.env.OPENCLAW_ALLOW_INSECURE_PRIVATE_WS === "1" &&
    isSecureWebSocketUrl(url, { allowPrivateWs: true })
  );
}

async function resolveLocalGatewayProbeTargets(
  config: OpenClawConfig,
): Promise<{ targets: GatewayProbeTarget[]; auth: GatewayProbeAuth }> {
  const [
    { resolveControlUiLinks },
    { resolveGatewayClientBootstrap },
    { readActiveGatewayLockPort },
  ] = await Promise.all([
    import("../gateway/control-ui-links.js"),
    import("../gateway/client-bootstrap.js"),
    import("../infra/gateway-lock.js"),
  ]);
  const gateway = config.gateway;
  const configuredPort = resolveGatewayPort(config);
  const hasExplicitPort = Boolean(normalizeOptionalString(process.env.OPENCLAW_GATEWAY_PORT));
  const activePort = hasExplicitPort ? undefined : await readActiveGatewayLockPort();
  const port = activePort ?? configuredPort;
  const connection = await resolveGatewayClientBootstrap({
    config,
    authPolicy: "probe",
    modeOverride: "local",
    ignoreEnvUrlOverride: true,
    localPortOverride: port,
  });
  const baseParams = {
    port,
    basePath: gateway?.controlUi?.basePath,
    tlsEnabled: gateway?.tls?.enabled === true,
  };
  const sharedTarget = {
    ...(connection.tlsFingerprint ? { tlsFingerprint: connection.tlsFingerprint } : {}),
    ...(connection.preauthHandshakeTimeoutMs
      ? { preauthHandshakeTimeoutMs: connection.preauthHandshakeTimeoutMs }
      : {}),
  };
  const loopbackTarget: GatewayProbeTarget = {
    ...sharedTarget,
    url: connection.url,
    scope: "local-loopback",
  };
  const bind = gateway?.bind;
  if (bind !== "tailnet" && bind !== "custom") {
    return { targets: [loopbackTarget], auth: connection.auth };
  }
  const configuredLinks = resolveControlUiLinks({
    ...baseParams,
    bind,
    customBindHost: gateway?.customBindHost,
  });
  const targets =
    configuredLinks.wsUrl === connection.url
      ? [loopbackTarget]
      : [
          loopbackTarget,
          {
            ...sharedTarget,
            url: configuredLinks.wsUrl,
            scope: "local-configured" as const,
          },
        ];
  return { targets, auth: connection.auth };
}

/** Opens the TUI on a resolved launch target, locally or through the reachable Gateway. */
export async function launchTui(
  target: Extract<BareRootLaunchTarget, { kind: "tui" }>,
  session?: { session: string; message?: string },
): Promise<void> {
  const { runTui } = await import("../tui/tui.js");
  await runTui({
    deliver: false,
    ...session,
    ...(target.local
      ? { local: true }
      : {
          config: target.config,
          boundGateway: {
            url: target.gatewayUrl,
            ...(target.configuredRemote ? { configuredRemote: true } : {}),
            ...(target.token ? { token: target.token } : {}),
            ...(target.password ? { password: target.password } : {}),
            ...(target.tlsFingerprint ? { tlsFingerprint: target.tlsFingerprint } : {}),
          },
        }),
  });
}
