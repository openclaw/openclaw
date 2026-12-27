import type { Command } from "commander";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createLazyImportLoader } from "../shared/lazy-promise.js";
import { inheritOptionFromParent } from "./command-options.js";
import { resolveGatewayLocalPortOverride } from "./gateway-port-option.js";
import type { GatewayRpcExtraOptions } from "./gateway-rpc.runtime.js";
import type { GatewayRpcOpts } from "./gateway-rpc.types.js";
export type { GatewayRpcOpts } from "./gateway-rpc.types.js";

type GatewayRpcRuntimeModule = typeof import("./gateway-rpc.runtime.js");

const gatewayRpcRuntimeLoader = createLazyImportLoader<GatewayRpcRuntimeModule>(
  () => import("./gateway-rpc.runtime.js"),
);

export function addGatewayClientOptions(
  cmd: Command,
  defaults?: { timeoutMs?: number | "gateway" },
) {
  const inherit = defaults?.timeoutMs === "gateway";
  return cmd
    .option("--url <url>", "Gateway WebSocket URL (gateway.remote.url in remote mode)")
    .option("--port <port>", "Local Gateway port")
    .option("--token <token>", "Gateway token (if required)")
    .option("--password <password>", "Gateway password (if required)")
    .option(
      "--timeout <ms>",
      inherit ? "Timeout in ms (overrides gateway.callTimeoutMs)" : "Timeout in ms",
      inherit
        ? undefined
        : String(
            defaults?.timeoutMs ??
              resolveTimeoutMs("cli.gateway-rpc.add-gateway-client-options", 30_000),
          ),
    )
    .option("--expect-final", "Wait for final response (agent)", false);
}

export function resolveGatewayRpcOptions<T extends { token?: string; password?: string }>(
  opts: T,
  command?: Command,
): T {
  return {
    ...opts,
    token: opts.token ?? inheritOptionFromParent<string>(command, "token"),
    password: opts.password ?? inheritOptionFromParent<string>(command, "password"),
  };
}

export function resolveGatewayRpcOptionsWithLocalPort<
  T extends Pick<GatewayRpcOpts, "url" | "port" | "token" | "password"> & {
    localPortOverride?: number;
  },
>(opts: T, command?: Command) {
  const port = command?.getOptionValueSource("port") === "default" ? undefined : opts.port;
  const rpcOpts = {
    ...resolveGatewayRpcOptions(opts, command),
    port: port ?? inheritOptionFromParent<string>(command, "port"),
  };
  return {
    ...rpcOpts,
    localPortOverride: resolveGatewayLocalPortOverride(rpcOpts),
  };
}

export async function callGatewayFromCli(
  method: string,
  opts: GatewayRpcOpts,
  params?: unknown,
  extra?: GatewayRpcExtraOptions,
) {
  return await callGatewayFromCliWithTransport(method, opts, params, extra);
}

export async function isImplicitLocalGatewayTargetFromCli(opts: GatewayRpcOpts): Promise<boolean> {
  const runtime = await gatewayRpcRuntimeLoader.load();
  return await runtime.isImplicitLocalGatewayTargetFromCliRuntime(opts);
}

export async function canFallbackToImplicitLocalGateway(params: {
  config: OpenClawConfig;
  error: unknown;
  legacyMethod?: string;
  legacyAgentId?: boolean;
}): Promise<boolean> {
  const gateway = await import("../gateway/call.js");
  const { isGatewayRpcUnavailableError } = await import("../gateway/transport-error.js");
  const { config, error, legacyMethod, legacyAgentId } = params;
  const isLegacyError =
    legacyMethod !== undefined &&
    gateway.isGatewayClientRequestError(error) &&
    error.gatewayCode === "INVALID_REQUEST" &&
    (error.message === `unknown method: ${legacyMethod}` ||
      (legacyAgentId === true &&
        (error.message === `invalid ${legacyMethod} params: unexpected property agentId` ||
          error.message ===
            `invalid ${legacyMethod} params: at root: unexpected property 'agentId'`)));
  return (
    (gateway.isGatewayCredentialsRequiredError(error) ||
      isGatewayRpcUnavailableError(error) ||
      isLegacyError) &&
    (await gateway.isImplicitLocalGatewayTarget({ config }))
  );
}

export async function callGatewayFromCliWithTransport<T = Record<string, unknown>>(
  method: string,
  opts: Parameters<GatewayRpcRuntimeModule["callGatewayFromCliRuntime"]>[1],
  params?: unknown,
  extra?: Parameters<GatewayRpcRuntimeModule["callGatewayFromCliRuntime"]>[3],
) {
  const runtime = await gatewayRpcRuntimeLoader.load();
  return await runtime.callGatewayFromCliRuntime<T>(method, opts, params, extra);
}
