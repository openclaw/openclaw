import type { OperatorScope } from "../gateway/method-scopes.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { callGatewayFromCliWithTransport } from "./gateway-rpc.js";

const DEFAULT_DEVICES_TIMEOUT_MS = 10_000;

export const callDevicesGateway = async (
  method: string,
  opts: Parameters<typeof callGatewayFromCliWithTransport>[1],
  params?: unknown,
  callOpts?: {
    scopes?: OperatorScope[];
    grantCeiling?: boolean;
    deviceTokenSession?: boolean;
    signal?: AbortSignal;
    onHelloOk?: NonNullable<Parameters<typeof callGatewayFromCliWithTransport>[3]>["onHelloOk"];
  },
) =>
  callGatewayFromCliWithTransport(method, opts, params, {
    label: `Devices ${method}`,
    defaultTimeoutMs: DEFAULT_DEVICES_TIMEOUT_MS,
    scopes: callOpts?.scopes,
    grantCeiling: callOpts?.grantCeiling,
    deviceTokenSession: callOpts?.deviceTokenSession,
    signal: callOpts?.signal,
    onHelloOk: callOpts?.onHelloOk,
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
