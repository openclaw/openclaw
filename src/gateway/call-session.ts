import type { CallGatewayOptions, GatewayRequestFunction } from "./call-options.js";
import { callGateway, isGatewayClientRequestError } from "./call.js";
import {
  GatewayTransportError,
  isGatewayTransportError,
  isGatewayTransportTimeoutError,
} from "./transport-error.js";

const MAX_TIMER_TIMEOUT_MS = 2_147_483_647;

type PlainGatewayTransportDisconnect = {
  message: string;
  code?: number;
  reason: string;
  requestDispatched: boolean;
};

function parsePlainGatewayTransportDisconnectError(
  error: unknown,
): PlainGatewayTransportDisconnect | undefined {
  if (!(error instanceof Error) || error.name !== "Error") {
    return undefined;
  }
  if (error.message === "gateway not connected") {
    return {
      message: error.message,
      reason: error.message,
      requestDispatched: false,
    };
  }
  if (error.message === "gateway client stopped") {
    // protocol-client.ts flushes queued requests on stop without exposing requestSent; treat conservatively as dispatched.
    return {
      message: error.message,
      reason: error.message,
      requestDispatched: true,
    };
  }
  const closedMatch = /^gateway closed \((\d+)\): ([\s\S]*)$/u.exec(error.message);
  if (closedMatch) {
    // Same conservative assumption as "gateway client stopped" for queued requests flushed on close.
    return {
      message: error.message,
      code: Number(closedMatch[1]),
      reason: closedMatch[2] ?? "",
      requestDispatched: true,
    };
  }
  return undefined;
}

function normalizeTimeoutDelayMs(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return undefined;
  }
  return Math.min(MAX_TIMER_TIMEOUT_MS, Math.max(0, Math.ceil(timeoutMs)));
}

export type GatewayRequestSessionOptions = Omit<
  CallGatewayOptions,
  "method" | "params" | "timeoutMs" | "onResponse"
>;

export type GatewayRequestSession = {
  request: <T = Record<string, unknown>>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<T>;
  close: () => Promise<unknown>;
};

type ActiveGatewayConnection = {
  request: GatewayRequestFunction;
  drop: () => void;
  closed: Promise<unknown>;
  signal: AbortSignal;
};

/**
 * Reuses a single Gateway WebSocket connection across sequential RPC requests,
 * dropping and reconnecting after transport failures, timeouts, or idle closes.
 */
export function createGatewayRequestSession(
  baseOpts: GatewayRequestSessionOptions,
): GatewayRequestSession {
  let active: ActiveGatewayConnection | undefined;
  let pendingClose: Promise<unknown> | undefined;
  let inFlightConnect: AbortController | undefined;
  let closed = false;

  const close = async (): Promise<unknown> => {
    closed = true;
    const current = active;
    if (current) {
      current.drop();
      return await current.closed;
    }
    inFlightConnect?.abort();
    return await pendingClose;
  };

  const request = async <T = Record<string, unknown>>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> => {
    if (baseOpts.signal?.aborted) {
      throw baseOpts.signal.reason;
    }
    if (opts?.signal?.aborted) {
      throw opts.signal.reason;
    }
    if (closed) {
      throw new Error("gateway client stopped");
    }
    baseOpts.assertDispatchCurrent?.();

    const current = active;
    const requestAbort = new AbortController();
    const onBaseAbort = () => requestAbort.abort(baseOpts.signal?.reason);
    const onCallerAbort = () => requestAbort.abort(opts?.signal?.reason);
    baseOpts.signal?.addEventListener("abort", onBaseAbort, { once: true });
    opts?.signal?.addEventListener("abort", onCallerAbort, { once: true });

    const timeoutDelayMs = normalizeTimeoutDelayMs(opts?.timeoutMs);
    const timeoutError =
      timeoutDelayMs !== undefined
        ? new Error(`gateway timeout after ${timeoutDelayMs}ms`)
        : undefined;
    const timer =
      timeoutDelayMs !== undefined && timeoutError
        ? setTimeout(() => requestAbort.abort(timeoutError), timeoutDelayMs)
        : undefined;
    let forwardRequestAbort: (() => void) | undefined;

    try {
      if (current) {
        return await current.request<T>(method, params, {
          timeoutMs: null,
          signal: requestAbort.signal,
        });
      }

      const closedDeferred = Promise.withResolvers<unknown>();
      const firstResult = Promise.withResolvers<T>();
      const connectionAbort = new AbortController();
      const forwardBaseAbort = () => connectionAbort.abort(baseOpts.signal?.reason);
      forwardRequestAbort = () => connectionAbort.abort(requestAbort.signal.reason);
      baseOpts.signal?.addEventListener("abort", forwardBaseAbort, { once: true });
      requestAbort.signal.addEventListener("abort", forwardRequestAbort, { once: true });
      inFlightConnect = connectionAbort;
      pendingClose = closedDeferred.promise;
      let refsCleared = false;
      const clearConnectionRefs = () => {
        if (refsCleared) {
          return;
        }
        refsCleared = true;
        baseOpts.signal?.removeEventListener("abort", forwardBaseAbort);
        if (inFlightConnect === connectionAbort) {
          inFlightConnect = undefined;
        }
        if (pendingClose === closedDeferred.promise) {
          pendingClose = undefined;
        }
      };
      void closedDeferred.promise.finally(clearConnectionRefs);

      let call: Promise<T>;
      try {
        call = callGateway<T>({
          ...baseOpts,
          method,
          params,
          timeoutMs: null,
          signal: connectionAbort.signal,
          onResponse: (sessionRequest, connectionSignal, result) => {
            clearTimeout(timer);
            if (forwardRequestAbort) {
              requestAbort.signal.removeEventListener("abort", forwardRequestAbort);
              forwardRequestAbort = undefined;
            }
            if (inFlightConnect === connectionAbort) {
              inFlightConnect = undefined;
            }
            // SAFETY: callGateway resolves the primary request with T before invoking onResponse.
            firstResult.resolve(result as T);
            // Avoid a deadlock when close fires in the same tick as the response: call.ts awaits onResponse before closing.
            if (connectionSignal.aborted || closed) {
              return Promise.resolve();
            }
            const hold = Promise.withResolvers<void>();
            const entry: ActiveGatewayConnection = {
              request: sessionRequest,
              drop: () => {
                if (active === entry) {
                  active = undefined;
                }
                connectionSignal.removeEventListener("abort", entry.drop);
                hold.resolve();
              },
              closed: closedDeferred.promise,
              signal: connectionSignal,
            };
            active = entry;
            connectionSignal.addEventListener("abort", entry.drop, { once: true });
            return hold.promise;
          },
        });
      } catch (syncError) {
        closedDeferred.resolve(undefined);
        clearConnectionRefs();
        throw syncError;
      }
      call.then(
        () => closedDeferred.resolve(undefined),
        (error: unknown) => closedDeferred.resolve(error),
      );
      return await Promise.race([firstResult.promise, call]);
    } catch (error) {
      if (baseOpts.signal?.aborted) {
        if (current) {
          current.drop();
          await current.closed;
        }
        throw baseOpts.signal.reason;
      }
      if (opts?.signal?.aborted) {
        if (current) {
          current.drop();
          await current.closed;
        }
        throw opts.signal.reason;
      }
      if (
        timeoutError &&
        requestAbort.signal.aborted &&
        requestAbort.signal.reason === timeoutError
      ) {
        if (current) {
          current.drop();
          await current.closed;
        }
        throw timeoutError;
      }
      if (isGatewayClientRequestError(error)) {
        if (current?.signal.aborted) {
          current.drop();
          await current.closed;
        }
        throw error;
      }
      if (current) {
        const plainDisconnect = parsePlainGatewayTransportDisconnectError(error);
        const isTransportFailure =
          isGatewayTransportError(error) ||
          isGatewayTransportTimeoutError(error) ||
          plainDisconnect !== undefined;
        if (!isTransportFailure) {
          if (current.signal.aborted) {
            current.drop();
            await current.closed;
          }
          throw error;
        }
        current.drop();
        const closeError = await current.closed;
        if (closeError !== undefined) {
          throw closeError;
        }
        // If drop() won the race against onClose (e.g. ws already CLOSING), preserve transport error semantics.
        if (plainDisconnect) {
          throw new GatewayTransportError({
            kind: "closed",
            message: plainDisconnect.message,
            ...(plainDisconnect.code !== undefined ? { code: plainDisconnect.code } : {}),
            reason: plainDisconnect.reason,
            requestDispatched: plainDisconnect.requestDispatched,
            connectionDetails: {
              url:
                baseOpts.url ??
                (baseOpts.localPortOverride !== undefined
                  ? `ws://127.0.0.1:${baseOpts.localPortOverride}`
                  : ""),
              urlSource: "session",
              message: plainDisconnect.message,
            },
          });
        }
        throw error;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (forwardRequestAbort) {
        requestAbort.signal.removeEventListener("abort", forwardRequestAbort);
      }
      baseOpts.signal?.removeEventListener("abort", onBaseAbort);
      opts?.signal?.removeEventListener("abort", onCallerAbort);
    }
  };

  return { request, close };
}
