import { diag } from "@opentelemetry/api";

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
  requestDeadline: number;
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
  // or timeouts) and delayed Retry-After waits so unavailable collectors fail fast
  // without truncating healthy single-attempt flushes.
  return (
    result.error === undefined &&
    typeof result.retryInMillis === "number" &&
    Number.isFinite(result.retryInMillis) &&
    result.retryInMillis <= 0 &&
    remainingTimeoutMillis > 0
  );
}

/**
 * Owns OTLP HTTP transport retry cancellation and socket teardown during service shutdown.
 *
 * Replacing the delegate's RetryingTransport cancels unavailable-collector retry backoff
 * timers on shutdown while preserving the exporter's configured network timeout for healthy
 * single-attempt flushes (including config reload and local CLI cleanup), and tears down
 * idle HTTP agents on dispose so Node does not stay pinned open.
 */
export function createOtlpShutdownController(): OtlpShutdownController {
  const innerTransports = new Set<OtlpHttpExporterTransport>();
  const pendingRetries = new Set<PendingRetry>();
  let shuttingDown = false;
  let disposed = false;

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
      requestDeadline: number,
    ): Promise<"ready" | "cancelled"> =>
      new Promise((resolve) => {
        let settled = false;
        const entry: PendingRetry = {
          result,
          requestDeadline,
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
        if (disposed) {
          return { status: "failure", error: new Error("OTLP exporter transport shut down") };
        }
        let attempts = MAX_RETRY_ATTEMPTS;
        let nextBackoff = INITIAL_RETRY_BACKOFF_MS;
        const requestDeadline = Date.now() + timeoutMillis;

        let result = await sendOnce(data, timeoutMillis);

        while (result.status === "retryable" && attempts > 0) {
          attempts--;
          const backoff = Math.max(
            Math.min(nextBackoff * (1 + getJitter()), MAX_RETRY_BACKOFF_MS),
            0,
          );
          nextBackoff *= RETRY_BACKOFF_MULTIPLIER;

          const remainingTimeoutMillis = requestDeadline - Date.now();
          if (disposed) {
            return result;
          }
          if (shuttingDown && !isImmediateShutdownRetryable(result, remainingTimeoutMillis)) {
            diag.info("Skipping OTLP export retry during shutdown.");
            return result;
          }

          const retryInMillis = result.retryInMillis ?? backoff;
          if (retryInMillis > remainingTimeoutMillis) {
            diag.info(
              `Export retry time ${Math.round(retryInMillis)}ms exceeds remaining timeout ${Math.round(remainingTimeoutMillis)}ms, not retrying further.`,
            );
            return result;
          }

          diag.verbose(`Scheduling export retry in ${Math.round(retryInMillis)}ms`);
          const waitOutcome = await waitForRetry(
            Math.max(0, retryInMillis),
            result,
            requestDeadline,
          );
          if (waitOutcome === "cancelled" || disposed) {
            return result;
          }

          // Match @opentelemetry/otlp-exporter-base's RetryingTransport: pass the pre-wait
          // remainingTimeoutMillis calculated before backoff sleep.
          result = await sendOnce(data, remainingTimeoutMillis);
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
      for (const entry of pendingRetries) {
        if (!isImmediateShutdownRetryable(entry.result, entry.requestDeadline - now)) {
          entry.cancel();
        }
      }
    },

    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      shuttingDown = true;
      cancelRetries(pendingRetries);
      destroyAllAgents();
    },
  };
}
