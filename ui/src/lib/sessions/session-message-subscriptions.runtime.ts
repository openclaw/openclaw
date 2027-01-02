import {
  GatewayProtocolRequestTimeoutError,
  type GatewaySessionMessageSubscriptionOptions,
  getGatewaySessionMessageSubscriptionCoordinator,
} from "@openclaw/gateway-client/browser";
import { sleepWithAbort } from "@openclaw/retry";
import { takeEarlyGatewaySubscription } from "../../api/gateway-boot.ts";
import { GatewayRequestError as GatewayError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { isGatewayAvailable as available } from "../gateway-availability.ts";
import { areUiSessionKeysEquivalent, normalizeAgentId } from "./session-key.ts";
import type { SessionGateway } from "./session-types.ts";

export { getGatewaySessionMessageSubscriptionCoordinator };
export {
  releaseGatewaySessionMessageSubscription,
  resetGatewaySessionMessageSubscriptionCoordinator,
} from "@openclaw/gateway-client/browser";

type RetainCleanup = (retry: () => Promise<void>) => () => void;

export function releaseWithRecovery(
  gateway: SessionGateway,
  retainFailedCleanup: RetainCleanup,
  isCurrent: () => boolean,
) {
  const drop = (run: () => Promise<void>, retry = true): Promise<void> =>
    run().catch(async (error: unknown) => {
      const busy = error instanceof GatewayError && error.code === "UNAVAILABLE";
      if (!busy || !error.retryable) {
        if (error instanceof GatewayProtocolRequestTimeoutError && error.requestSent) {
          retainFailedCleanup(run);
        }
        throw error;
      }
      const forget = retainFailedCleanup(run);
      if (!retry && available(gateway.snapshot)) {
        throw error;
      }
      await sleepWithAbort(error.retryAfterMs ?? 300);
      if (isCurrent() && !available(gateway.snapshot)) {
        const { promise, resolve } = Promise.withResolvers<void>();
        const cancel = retainFailedCleanup(async () => resolve());
        const off = gateway.subscribe((s) => (available(s) || !isCurrent()) && resolve());
        await promise.finally(off).finally(cancel);
      }
      forget();
      return isCurrent() ? drop(run, false) : Promise.reject(error);
    });
  return drop;
}

export async function acquireSessionMessages(
  gateway: SessionGateway,
  client: GatewayBrowserClient,
  key: string,
  options: GatewaySessionMessageSubscriptionOptions,
  isCurrent: () => boolean,
  retainFailedCleanup: RetainCleanup,
) {
  const normalizedKey = key.trim();
  const agentId = options.agentId?.trim() ? normalizeAgentId(options.agentId) : null;
  const { mode, includeApprovals, includeLiveToolOutput, initialHistory, signal } = options;
  const drop = releaseWithRecovery(gateway, retainFailedCleanup, isCurrent);
  const early = takeEarlyGatewaySubscription(client, normalizedKey, options, isCurrent, drop);
  return (
    (early ? await early : null) ??
    getGatewaySessionMessageSubscriptionCoordinator(client, {
      keysEquivalent: areUiSessionKeysEquivalent,
    }).acquire(normalizedKey, {
      agentId,
      includeApprovals,
      includeLiveToolOutput,
      mode,
      initialHistory,
      signal,
      retainFailedCleanup,
      releaseOnTimeout: initialHistory || mode === "narration" ? drop : undefined,
    })
  );
}
