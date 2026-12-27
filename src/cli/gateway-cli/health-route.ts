import { type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";

export async function runGatewayHealthJsonRoute(
  args: {
    rpc: Parameters<typeof import("../gateway-rpc.js").callGatewayFromCliWithTransport>[1];
    localPortOverride?: number;
    signal?: AbortSignal;
  },
  runtime: RuntimeEnv,
): Promise<void> {
  let rpc = args.rpc;
  if (args.localPortOverride !== undefined) {
    const { readNonObservingHealthConfig } = await import("../../commands/health.js");
    const config = await readNonObservingHealthConfig();
    rpc = {
      ...args.rpc,
      localPortOverride: args.localPortOverride,
      config: {
        ...config,
        gateway: {
          ...config.gateway,
          mode: "local",
          port: args.localPortOverride,
        },
      },
    };
  }
  try {
    const { callGatewayFromCliWithTransport } = await import("../gateway-rpc.js");
    const result = await callGatewayFromCliWithTransport("health", rpc, undefined, {
      defaultTimeoutMs: "gateway",
      sharedStateMode: "read-only",
      signal: args.signal,
    });
    if (!args.signal?.aborted) {
      writeRuntimeJson(runtime, result);
    }
  } catch (error) {
    if (args.signal?.aborted) {
      return;
    }
    const {
      emitReachableGatewayAuthDiagnostic,
      emitGatewayHealthErrorJson,
      readNonObservingHealthConfig,
    } = await import("../../commands/health.js");
    const config = rpc.config ?? (await readNonObservingHealthConfig());
    const handled = await emitReachableGatewayAuthDiagnostic({
      error,
      config,
      runtime,
      timeoutMs: Number(rpc.timeout ?? config.gateway?.callTimeoutMs ?? 10_000),
      ...(rpc.url ? { url: rpc.url } : {}),
      token: rpc.token,
      password: rpc.password,
      localPortOverride: rpc.localPortOverride,
      json: true,
      signal: args.signal,
    });
    if (handled) {
      return;
    }
    if (emitGatewayHealthErrorJson(error, runtime)) {
      return;
    }
    throw error;
  }
}
