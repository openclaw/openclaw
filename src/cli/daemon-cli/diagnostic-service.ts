import {
  isDefaultInstallIdentity,
  resolveConfigPath,
  resolveGatewayPort,
  resolveStateDir,
} from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import type { GatewayServiceCommandConfig } from "../../daemon/service-types.js";
import { resolveGatewayService } from "../../daemon/service.js";
import { isGatewayExternallySupervised } from "../../infra/gateway-supervision.js";
import { parseTcpPortFromArgs } from "../../infra/tcp-port.js";
import { withCommandProcessScope } from "../../process/exec-spawn.js";
import type { GatewayStartupCheck } from "../gateway-start-hint.js";

export function matchesGatewayServiceTarget(
  env: NodeJS.ProcessEnv,
  command: GatewayServiceCommandConfig,
  config: OpenClawConfig,
  port: number,
): boolean {
  const serviceEnv = mergeGatewayServiceEnv(env, command);
  const servicePort =
    parseTcpPortFromArgs(command.programArguments) ?? resolveGatewayPort(config, serviceEnv);
  return (
    servicePort === port &&
    resolveStateDir(serviceEnv) === resolveStateDir(env) &&
    resolveConfigPath(serviceEnv) === resolveConfigPath(env)
  );
}

// Probe has already tried the socket and any SSH tunnel. Do not wait for readiness again.
export async function checkGatewayProbeService(params: {
  config: OpenClawConfig;
  port: number;
  remainingMs: () => number;
  signal: AbortSignal;
}): Promise<GatewayStartupCheck> {
  const { signal, remainingMs } = params;
  const env = process.env;
  signal.throwIfAborted();
  if (isGatewayExternallySupervised(env) || !isDefaultInstallIdentity(env)) {
    return true;
  }
  const service = resolveGatewayService();
  return withCommandProcessScope(async () => {
    signal.throwIfAborted();
    const runtime = await service.readRuntime(env, { timeoutMs: Math.max(1, remainingMs()) });
    const refusal = runtime.systemd?.startRefusal;
    if (!refusal && runtime.status !== "running") {
      return true;
    }
    signal.throwIfAborted();
    const command = await service.readCommand(env, {
      requireEffective: true,
      timeoutMs: Math.max(1, remainingMs()),
    });
    if (!command || command.stateIdentityUnverified) {
      return false;
    }
    if (
      command.foreignServiceAccount !== undefined ||
      !matchesGatewayServiceTarget(env, command, params.config, params.port)
    ) {
      return true;
    }
    return runtime.status !== "running" && refusal ? { recovery: refusal.message } : false;
  }, signal);
}
