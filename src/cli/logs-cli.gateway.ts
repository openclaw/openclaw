import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { GatewayRequestFunction } from "../gateway/call-options.js";
import { callGatewayFromCliWithTransport } from "./gateway-rpc.js";
import { parseTimeoutMsWithFallback } from "./parse-timeout.js";

type LogsTailCall = Parameters<typeof callGatewayFromCliWithTransport>;

export type LogsFollowConnection = {
  request?: GatewayRequestFunction;
  close?: () => void;
  closed?: Promise<unknown>;
};

export function parseLogsTimeoutMs(timeout: unknown): number {
  return parseTimeoutMsWithFallback(
    timeout,
    resolveTimeoutMs("cli.logs-cli-gateway.parse-logs-timeout", 30_000),
    { invalidType: "error" },
  );
}

export async function requestLogsTail(
  opts: LogsTailCall[1],
  params: LogsTailCall[2],
  extra: NonNullable<LogsTailCall[3]>,
  follow?: LogsFollowConnection,
): Promise<unknown> {
  if (!follow) {
    return await callGatewayFromCliWithTransport("logs.tail", opts, params, extra);
  }
  const timeoutMs = parseLogsTimeoutMs(opts.timeout);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = extra.signal ? AbortSignal.any([extra.signal, deadline]) : deadline;
  try {
    if (follow.request) {
      return await follow.request("logs.tail", params, { timeoutMs: null, signal });
    }
    const firstResult = Promise.withResolvers<unknown>();
    const connectionAbort = new AbortController();
    signal.addEventListener("abort", () => follow.request ?? connectionAbort.abort(), {
      once: true,
    });
    const call = callGatewayFromCliWithTransport("logs.tail", opts, params, {
      ...extra,
      signal: extra.signal
        ? AbortSignal.any([extra.signal, connectionAbort.signal])
        : connectionAbort.signal,
      timeoutMs: null,
      onResponse: (request, connectionSignal, result) => {
        const connection = Promise.withResolvers<void>();
        const drop = () => {
          follow.request = undefined;
          connection.resolve();
        };
        follow.request = request;
        follow.close = drop;
        connectionSignal.addEventListener("abort", drop, { once: true });
        firstResult.resolve(result);
        return connection.promise;
      },
    });
    follow.closed = call.then(
      () => undefined,
      (error: unknown) => error,
    );
    return await Promise.race([firstResult.promise, call]);
  } catch (error) {
    follow.close?.();
    const closeError = await follow.closed;
    throw deadline.aborted && !extra.signal?.aborted
      ? new Error(`gateway timeout after ${timeoutMs}ms`)
      : (closeError ?? error);
  }
}
