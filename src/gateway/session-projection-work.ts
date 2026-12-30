import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { ErrorCodes } from "../../packages/gateway-protocol/src/gateway-error-codes.js";
import { gatewayStartupUnavailableDetails } from "../../packages/gateway-protocol/src/startup-unavailable.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";

const SESSION_PROJECTION_COLD_READ_MS = 10_000;

export function sessionProjectionNotReady() {
  return new GatewayClientRequestError({
    code: ErrorCodes.UNAVAILABLE,
    message: "Sessions are still loading; retry shortly",
    retryable: true,
    retryAfterMs: 1_000,
    details: gatewayStartupUnavailableDetails(),
  });
}

export async function awaitSessionProjectionPreparation(
  pending: Promise<void> | undefined,
  cold: () => boolean,
): Promise<void> {
  if (!pending) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve, reject) => {
        timer = setTimeout(
          () => {
            if (cold()) {
              reject(sessionProjectionNotReady());
            } else {
              pending.then(resolve, reject);
            }
          },
          resolveTimeoutMs("gateway.session-projection.cold-read", SESSION_PROJECTION_COLD_READ_MS),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let pendingYield: Promise<void> | undefined;
let foregroundCount = 0;
let foregroundIdle: Deferred | undefined;

export function yieldSessionListWork(): Promise<void> {
  return (pendingYield ??= yieldToEventLoop().finally(() => {
    pendingYield = undefined;
  }));
}

export function createSessionProjectionDrain(params: {
  beforeEnsure(): void;
  hasWork(): boolean;
  refresh(): Promise<void>;
  needsYield(): boolean;
  idle(): Promise<void>;
  runAsOwner<T>(operation: () => T): T;
}): () => Promise<void> {
  let pending: Promise<void> | undefined;
  async function drain() {
    while (params.hasWork()) {
      await params.refresh();
      if (params.needsYield()) {
        await yieldSessionListWork();
      }
    }
  }
  function ensure(): Promise<void> {
    params.beforeEnsure();
    if (!params.hasWork()) {
      return pending ?? params.idle();
    }
    return (pending ??= yieldSessionListWork()
      .then(() => params.runAsOwner(drain))
      .then(
        () => {
          pending = undefined;
          if (params.hasWork()) {
            return ensure();
          }
          return undefined;
        },
        (error: unknown) => {
          pending = undefined;
          throw error;
        },
      ));
  }
  return ensure;
}

export function retainSessionListForegroundWork(): () => void {
  foregroundCount++;
  let retained = true;
  return () => {
    if (!retained) {
      return;
    }
    retained = false;
    if (--foregroundCount === 0) {
      const idle = foregroundIdle;
      foregroundIdle = undefined;
      idle?.resolve();
    }
  };
}

export async function yieldSessionListBackgroundWork(): Promise<void> {
  for (;;) {
    await yieldSessionListWork();
    if (foregroundCount === 0) {
      return;
    }
    foregroundIdle ??= createDeferredCore();
    await foregroundIdle.promise;
  }
}
