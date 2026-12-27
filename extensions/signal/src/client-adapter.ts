import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { SignalTransportConfig } from "./account-types.js";
import { containerCheck, containerRpcRequest, streamContainerEvents } from "./client-container.js";
import type { SignalRpcOptions, SignalSseEvent } from "./client-types.js";
import {
  signalCheck as nativeCheck,
  signalRpcRequest as nativeRpcRequest,
  streamSignalEvents as nativeStreamEvents,
} from "./client.js";

const DEFAULT_TIMEOUT_MS = 10_000;

export type { SignalSseEvent } from "./client-types.js";

export type SignalTransportKind = SignalTransportConfig["kind"];

export async function signalRpcRequest<T = unknown>(
  method: string,
  params: Record<string, unknown> | undefined,
  opts: SignalRpcOptions & {
    transportKind?: SignalTransportKind;
    maxAttachmentBytes?: number;
  },
): Promise<T> {
  return opts.transportKind === "container"
    ? containerRpcRequest<T>(method, params, opts)
    : nativeRpcRequest<T>(method, params, opts);
}

export async function signalCheck(
  baseUrl: string,
  timeoutMs?: number,
  options: {
    cfg?: SignalRpcOptions["cfg"];
    transportKind?: SignalTransportKind;
    account?: string;
  } = {},
): Promise<{ ok: boolean; status?: number | null; error?: string | null }> {
  try {
    const budget =
      timeoutMs ?? resolveTimeoutMs("plugin.signal.probe", DEFAULT_TIMEOUT_MS, options.cfg);
    return options.transportKind === "container"
      ? await containerCheck(baseUrl, budget, options.account)
      : await nativeCheck(baseUrl, budget);
  } catch (error) {
    return { ok: false, status: null, error: formatErrorMessage(error) };
  }
}

export async function streamSignalEvents(params: {
  cfg?: SignalRpcOptions["cfg"];
  baseUrl: string;
  account?: string;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
  lastEventId?: string;
  onEvent: (event: SignalSseEvent) => unknown;
  onStreamOpen?: () => void;
  logger?: { log?: (msg: string) => void; error?: (msg: string) => void };
  transportKind?: SignalTransportKind;
}): Promise<void> {
  if (params.transportKind === "container") {
    return streamContainerEvents({
      ...params,
      onEvent: (event) => params.onEvent({ event: "receive", data: JSON.stringify(event) }),
    });
  }

  return nativeStreamEvents(params);
}
