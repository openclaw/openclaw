import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OperatorScope } from "../gateway/method-scopes.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { callGatewayFromCliWithTransport } from "./gateway-rpc.js";

const DEFAULT_DEVICES_TIMEOUT_MS = 10_000;

type DeviceRpcOptions = Parameters<typeof callGatewayFromCliWithTransport>[1];

async function defaultDeviceTimeoutMs(opts: DeviceRpcOptions) {
  if (opts.timeout !== undefined) {
    return undefined;
  }
  const { readSourceConfigBestEffort } =
    await import("../config/read-best-effort-config.runtime.js");
  return resolveTimeoutMs(
    "cli.devices-cli-gateway.devices",
    DEFAULT_DEVICES_TIMEOUT_MS,
    opts.config ?? (await readSourceConfigBestEffort()),
  );
}

export const callDevicesGateway = async <T = Record<string, unknown>>(
  method: string,
  opts: DeviceRpcOptions,
  params?: unknown,
  callOpts?: { scopes?: OperatorScope[]; signal?: AbortSignal },
) =>
  callGatewayFromCliWithTransport<T>(method, opts, params, {
    label: `Devices ${method}`,
    defaultTimeoutMs: await defaultDeviceTimeoutMs(opts),
    scopes: callOpts?.scopes,
    signal: callOpts?.signal,
    sharedStateMode: "read-only",
  });

export async function readUnlessAborted<T>(
  read: (signal?: AbortSignal) => Promise<T>,
): Promise<T | null> {
  const signal = getAsyncWorkSignal();
  try {
    const value = await read(signal);
    return signal?.aborted ? null : value;
  } catch (error) {
    if (!signal?.aborted) {
      throw error;
    }
  }
  return null;
}
