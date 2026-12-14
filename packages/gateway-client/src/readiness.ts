import type { GatewayClientOptions } from "./client.js";
import {
  waitForEventLoopReady,
  type EventLoopReadyOptions,
  type EventLoopReadyResult,
} from "./event-loop-ready.js";
import { resolveConnectChallengeTimeoutMs } from "./timeouts.js";

export type GatewayClientStartable = {
  start(): void;
};

export type EventLoopReadyWaiter = (
  options?: EventLoopReadyOptions,
) => Promise<EventLoopReadyResult>;

export type GatewayClientStartReadinessOptions = {
  timeoutMs?: number;
  clientOptions?: Pick<
    GatewayClientOptions,
    "connectChallengeTimeoutMs" | "env" | "preauthHandshakeTimeoutMs"
  >;
  signal?: AbortSignal;
};

export async function startGatewayClientWithReadinessWait(
  waitForReady: EventLoopReadyWaiter,
  client: GatewayClientStartable,
  options: GatewayClientStartReadinessOptions = {},
): Promise<EventLoopReadyResult> {
  let maxWaitMs: number;
  if (typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)) {
    maxWaitMs = options.timeoutMs;
  } else {
    const clientOptions = options.clientOptions ?? {};
    maxWaitMs = resolveConnectChallengeTimeoutMs(clientOptions.connectChallengeTimeoutMs, {
      env: clientOptions.env,
      configuredTimeoutMs: clientOptions.preauthHandshakeTimeoutMs,
    });
  }
  const readiness = await waitForReady({
    maxWaitMs,
    signal: options.signal,
  });
  if (readiness.ready && !readiness.aborted && options.signal?.aborted !== true) {
    client.start();
  }
  return readiness;
}

export async function startGatewayClientWhenEventLoopReady(
  client: GatewayClientStartable,
  options: GatewayClientStartReadinessOptions = {},
): Promise<EventLoopReadyResult> {
  return startGatewayClientWithReadinessWait(waitForEventLoopReady, client, options);
}
