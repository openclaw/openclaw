import { diag } from "@opentelemetry/api";

// Keep shutdown flush well inside Gateway's 5s close/replacement grace window
// while still giving healthy local or remote collectors time to receive final telemetry.
const OTLP_SHUTDOWN_TIMEOUT_MS = 2_000;
const MAX_RETRY_ATTEMPTS = 5;
const INITIAL_RETRY_BACKOFF_MS = 1_000;
const MAX_RETRY_BACKOFF_MS = 5_000;
const RETRY_BACKOFF_MULTIPLIER = 1.5;
const RETRY_BACKOFF_JITTER = 0.2;

type RetryableOtlpExportResponse = {
  status: "retryable";
  error?: Error;
  retryInMillis?: number;
};

type OtlpExportResponse =
  | { status: "success"; data?: Uint8Array }
  | { status: "failure"; error: Error }
  | RetryableOtlpExportResponse;

type OtlpExporterTransport = {
  send(data: Uint8Array, timeoutMillis: number): Promise<OtlpExportResponse>;
  shutdown(): void;
};

type OtlpDestroyableAgent = {
  destroy?: () => void;
};

type OtlpHttpExporterTransport = OtlpExporterTransport & {
  _utils?: { agent?: OtlpDestroyableAgent } | null;
};

type OtlpRetryingTransport = OtlpExporterTransport & {
  _transport?: unknown;
};

type OtlpExportDelegate = {
  _transport?: unknown;
};

type PendingRetry = {
  result: RetryableOtlpExportResponse;
  wakeAt: number;
  cancel: () => void;
};

export type OtlpShutdownController = {
  attach<TExporter extends object>(exporter: TExporter): TExporter;
  beginShutdown(): void;
  dispose(): void;
};

function getJitter(): number {
  return Math.random() * (2 * RETRY_BACKOFF_JITTER) - RETRY_BACKOFF_JITTER;
}

function isOtlpExporterTransport(value: unknown): value is OtlpExporterTransport {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<OtlpExporterTransport>;
  return typeof candidate.send === "function" && typeof candidate.shutdown === "function";
}

function resolveRetryingDelegate(exporter: object): {
  delegate: OtlpExportDelegate;
  innerTransport: OtlpHttpExporterTransport;
} | null {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- @opentelemetry/otlp-exporter-base@0.223.0 exposes the export delegate on _delegate.
  const delegate = (exporter as { _delegate?: unknown })._delegate;
  if (!delegate || typeof delegate !== "object") {
    return null;
  }
  // oxlint-disable-next-line eslint/no-underscore-dangle -- @opentelemetry/otlp-exporter-base@0.223.0 stores RetryingTransport on delegate._transport.
  const retryingTransport = (delegate as OtlpExportDelegate)._transport;
  if (!isOtlpExporterTransport(retryingTransport)) {
    return null;
  }
  // oxlint-disable-next-line eslint/no-underscore-dangle -- @opentelemetry/otlp-exporter-base@0.223.0 wraps HttpExporterTransport on RetryingTransport._transport.
  const innerTransport = (retryingTransport as OtlpRetryingTransport)._transport;
  if (!isOtlpExporterTransport(innerTransport)) {
    return null;
  }
  return {
    delegate: delegate as OtlpExportDelegate,
    innerTransport: innerTransport as OtlpHttpExporterTransport,
  };
}

function destroyTransportAgent(transport: OtlpHttpExporterTransport): void {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- @opentelemetry/otlp-exporter-base@0.223.0 holds the HTTP Agent on HttpExporterTransport._utils.agent.
  const agent = transport._utils?.agent;
  if (!agent || typeof agent.destroy !== "function") {
    return;
  }
  try {
    agent.destroy();
  } catch {
    // Agent cleanup is best effort during exporter teardown.
  }
}

function isImmediateShutdownRetryable(
  result: RetryableOtlpExportResponse,
  remainingTimeoutMillis: number,
): boolean {
  // During shutdown, skip backoff retries on transport errors (such as ECONNREFUSED
  // or timeouts) and headers without an explicit Retry-After that fits inside the
  // remaining shutdown budget.
  return (
    result.error === undefined &&
    typeof result.retryInMillis === "number" &&
    Number.isFinite(result.retryInMillis) &&
    remainingTimeoutMillis > 0 &&
    result.retryInMillis < remainingTimeoutMillis
  );
}

/**
 * Owns OTLP HTTP transport retry and socket teardown during service shutdown.
 *
 * Replacing the delegate's RetryingTransport (instead of racing provider.shutdown()
 * with an external timeout) cancels retry backoff timers and tears down stalled HTTP
 * sockets so processors clear their export timers and Node does not stay pinned open.
 */
export function createOtlpShutdownController(): OtlpShutdownController {
  const innerTransports = new Set<OtlpHttpExporterTransport>();
  const pendingRetries = new Set<PendingRetry>();
  let shuttingDown = false;
  let shutdownExpired = false;
  let disposed = false;
  let shutdownDeadline: number | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelRetries = (entries: Iterable<PendingRetry>) => {
    for (const entry of entries) {
      entry.cancel();
    }
  };

  const destroyAllAgents = () => {
    for (const transport of innerTransports) {
      destroyTransportAgent(transport);
    }
  };

  const wrapTransport = (innerTransport: OtlpHttpExporterTransport): OtlpExporterTransport => {
    const transportRetries = new Set<PendingRetry>();
    innerTransports.add(innerTransport);

    const waitForRetry = (
      delayMs: number,
      result: RetryableOtlpExportResponse,
    ): Promise<"ready" | "cancelled"> =>
      new Promise((resolve) => {
        let settled = false;
        const entry: PendingRetry = {
          result,
          wakeAt: Date.now() + delayMs,
          cancel: () => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            pendingRetries.delete(entry);
            transportRetries.delete(entry);
            resolve("cancelled");
          },
        };
        const timer = setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          pendingRetries.delete(entry);
          transportRetries.delete(entry);
          resolve("ready");
        }, delayMs);
        pendingRetries.add(entry);
        transportRetries.add(entry);
      });

    const sendOnce = async (
      data: Uint8Array,
      attemptTimeoutMillis: number,
    ): Promise<OtlpExportResponse> => {
      try {
        return await innerTransport.send(data, attemptTimeoutMillis);
      } finally {
        if (disposed) {
          destroyTransportAgent(innerTransport);
        }
      }
    };

    return {
      async send(data: Uint8Array, timeoutMillis: number): Promise<OtlpExportResponse> {
        let attempts = MAX_RETRY_ATTEMPTS;
        let nextBackoff = INITIAL_RETRY_BACKOFF_MS;
        const requestDeadline = Date.now() + timeoutMillis;

        const computeAttemptTimeout = (): number => {
          const now = Date.now();
          const requestRemaining = requestDeadline - now;
          if (!shuttingDown) {
            return requestRemaining;
          }
          if (shutdownExpired || shutdownDeadline === undefined) {
            return 0;
          }
          return Math.min(requestRemaining, shutdownDeadline - now);
        };

        const initialTimeout = computeAttemptTimeout();
        if (initialTimeout <= 0) {
          return { status: "failure", error: new Error("Request timed out") };
        }

        let result = await sendOnce(data, initialTimeout);

        while (result.status === "retryable" && attempts > 0) {
          attempts--;
          const backoff = Math.max(
            Math.min(nextBackoff * (1 + getJitter()), MAX_RETRY_BACKOFF_MS),
            0,
          );
          nextBackoff *= RETRY_BACKOFF_MULTIPLIER;

          const remainingTimeoutMillis = computeAttemptTimeout();
          if (shuttingDown) {
            if (shutdownExpired || !isImmediateShutdownRetryable(result, remainingTimeoutMillis)) {
              diag.info("Skipping OTLP export retry during shutdown.");
              return result;
            }
          }

          const retryInMillis = result.retryInMillis ?? backoff;
          if (retryInMillis > remainingTimeoutMillis) {
            diag.info(
              `Export retry time ${Math.round(retryInMillis)}ms exceeds remaining timeout ${Math.round(remainingTimeoutMillis)}ms, not retrying further.`,
            );
            return result;
          }

          diag.verbose(`Scheduling export retry in ${Math.round(retryInMillis)}ms`);
          const waitOutcome = await waitForRetry(Math.max(0, retryInMillis), result);
          if (waitOutcome === "cancelled") {
            return result;
          }

          const retryAttemptTimeout = computeAttemptTimeout();
          if (retryAttemptTimeout <= 0 || (shuttingDown && shutdownExpired)) {
            return result;
          }
          result = await sendOnce(data, retryAttemptTimeout);
        }

        if (result.status === "success") {
          diag.verbose(`Export succeeded after ${MAX_RETRY_ATTEMPTS - attempts} retry attempts.`);
        } else if (result.status === "retryable") {
          diag.info(`Export failed after maximum retry attempts (${MAX_RETRY_ATTEMPTS}).`);
        } else {
          diag.info(`Export failed with non-retryable error: ${result.error}`);
        }
        return result;
      },

      shutdown() {
        cancelRetries(transportRetries);
        innerTransport.shutdown();
        destroyTransportAgent(innerTransport);
      },
    };
  };

  return {
    attach<TExporter extends object>(exporter: TExporter): TExporter {
      const resolved = resolveRetryingDelegate(exporter);
      if (!resolved) {
        return exporter;
      }
      // oxlint-disable-next-line eslint/no-underscore-dangle -- Replace RetryingTransport on @opentelemetry/otlp-exporter-base@0.223.0's delegate._transport.
      resolved.delegate._transport = wrapTransport(resolved.innerTransport);
      return exporter;
    },

    beginShutdown() {
      if (shuttingDown || disposed) {
        return;
      }
      shuttingDown = true;
      const now = Date.now();
      shutdownDeadline = now + OTLP_SHUTDOWN_TIMEOUT_MS;
      for (const entry of pendingRetries) {
        const remainingShutdownMs = shutdownDeadline - now;
        if (
          entry.wakeAt >= shutdownDeadline ||
          !isImmediateShutdownRetryable(entry.result, remainingShutdownMs)
        ) {
          entry.cancel();
        }
      }
      deadlineTimer = setTimeout(() => {
        deadlineTimer = undefined;
        shutdownExpired = true;
        cancelRetries(pendingRetries);
        destroyAllAgents();
      }, OTLP_SHUTDOWN_TIMEOUT_MS);
      deadlineTimer.unref?.();
    },

    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      shuttingDown = true;
      shutdownExpired = true;
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      cancelRetries(pendingRetries);
      destroyAllAgents();
    },
  };
}
