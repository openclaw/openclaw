import { GatewayClient, type GatewayClientOptions } from "../../src/gateway/client.js";

/** A failed stop cannot be treated as a retryable connection failure. */
export class GatewayTestClientCleanupError extends AggregateError {}

/** Own acquisition until hello-ok, without imposing identity or protocol defaults. */
export async function acquireGatewayTestClient(
  options: Omit<GatewayClientOptions, "onConnectError">,
  wait: {
    timeoutMs?: number;
    timeoutMessage: string;
    closeMessage: string;
    unrefTimeout?: boolean;
    signal?: AbortSignal;
    verifyCleanup?: (cleanup: () => Promise<void>) => Promise<void>;
  },
): Promise<GatewayClient> {
  const signal = wait.signal;
  if (!signal && wait.timeoutMs === undefined) {
    throw new Error("Gateway client acquisition requires a deadline or signal");
  }
  signal?.throwIfAborted();
  return await new Promise<GatewayClient>((resolve, reject) => {
    let state: "pending" | "failed" | "handed-off" = "pending";
    const onAbort = () => settle({ error: signal?.reason });
    const settle = (outcome: { client: GatewayClient } | { error: unknown }) => {
      if (state !== "pending") {
        return;
      }
      const result = "client" in outcome && signal?.aborted ? { error: signal.reason } : outcome;
      state = "error" in result ? "failed" : "handed-off";
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if ("error" in result) {
        // Join the client's bounded stop contract before rejecting acquisition.
        // Its 250ms terminate fallback is not a guarantee of a raw WS close event.
        void (async () => {
          try {
            const cleanup = () => client.stopAndWait({ timeoutMs: 1_000 });
            await (wait.verifyCleanup ? wait.verifyCleanup(cleanup) : cleanup());
          } catch (cleanupError) {
            const primary =
              result.error instanceof Error ? result.error.message.slice(0, 512) : "unknown error";
            throw new GatewayTestClientCleanupError(
              [result.error, cleanupError],
              `Gateway client acquisition failed (rollback also failed): ${primary}`,
              { cause: result.error },
            );
          }
          throw result.error;
        })().catch(reject);
      } else {
        resolve(result.client);
      }
    };
    const client = new GatewayClient({
      ...options,
      onHelloOk: (hello) => {
        if (state === "failed") {
          return;
        }
        if (state === "pending" && signal?.aborted) {
          settle({ error: signal.reason });
          return;
        }
        options.onHelloOk?.(hello);
        settle({ client });
      },
      onConnectError: (error) => settle({ error }),
      onClose: (code, reason, info) => {
        // Name the handshake stage: an abnormal close before the connect frame is a peer
        // drop, while one after it is a refused or interrupted handshake.
        const stage = info
          ? ` [${info.phase} socketOpened=${String(info.socketOpened)} connectRequestSent=${String(
              info.connectRequestSent ?? false,
            )}]`
          : "";
        settle({ error: new Error(`${wait.closeMessage} (${code}): ${reason}${stage}`) });
        options.onClose?.(code, reason, info);
      },
    });
    const timer =
      wait.timeoutMs === undefined
        ? undefined
        : setTimeout(() => settle({ error: new Error(wait.timeoutMessage) }), wait.timeoutMs);
    if (wait.unrefTimeout) {
      timer?.unref();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      signal?.throwIfAborted();
      client.start();
    } catch (error) {
      settle({ error });
    }
  });
}
