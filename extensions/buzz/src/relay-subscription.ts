import type { Event, Filter, Relay } from "nostr-tools";
import { createPermitPool } from "openclaw/plugin-sdk/concurrency-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { BUZZ_RELAY_MAX_CONCURRENT_QUERY_SUBSCRIPTIONS } from "./subscription-budget.js";

const snapshotQueries = new WeakMap<Relay, ReturnType<typeof createPermitPool>>();

type BuzzRelaySubscriptionParams = Omit<Parameters<Relay["prepareSubscription"]>[1], "abort">;

export class BuzzRelayRateLimitError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, reason: string) {
    super(message);
    const hint = /(?:retry (?:in|after)|retry-after:?)\s*(\d+(?:\.\d+)?)\s*(ms|s|m)?\b/i.exec(
      reason,
    );
    const unit = hint?.[2]?.toLowerCase();
    const delay = Number(hint?.[1] ?? 2) * (unit === "ms" ? 1 : unit === "m" ? 60_000 : 1_000);
    this.retryAfterMs = Math.min(2_147_483_647, Math.max(1, delay));
  }
}

type BuzzRelaySnapshotParams<TResult> = {
  relay: Relay;
  filters: Filter[];
  signal?: AbortSignal;
  timeoutMs?: number;
  timeoutMessage: string;
  abortMessage: string;
  failureMessage?: string;
  closeReason: string;
  closeMessage: (reason: string) => string;
  onEvent: (event: Event) => void;
  result: () => TResult;
  onTimeout?: (error: Error) => void;
  closeRelayOnTimeout?: boolean;
};

export function openBuzzRelaySubscription(
  relay: Relay,
  filters: Filter[],
  params: BuzzRelaySubscriptionParams,
  requestFilters: Filter[] = filters,
): ReturnType<Relay["prepareSubscription"]> {
  relay.idleSince = undefined;
  relay.ongoingOperations += 1;

  const subscription = relay.prepareSubscription(filters, params);

  const frame = JSON.stringify(["REQ", subscription.id, ...requestFilters]);
  void relay.send(frame).catch((error: unknown) => {
    if (subscription.closed || relay.openSubs.get(subscription.id) !== subscription) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    subscription.close(`Buzz relay subscription request failed: ${message}`);
  });
  return subscription;
}

export async function queryBuzzRelaySnapshot<TResult>(
  params: BuzzRelaySnapshotParams<TResult>,
): Promise<TResult> {
  params.signal?.throwIfAborted();
  const queries =
    snapshotQueries.get(params.relay) ??
    createPermitPool(BUZZ_RELAY_MAX_CONCURRENT_QUERY_SUBSCRIPTIONS);
  snapshotQueries.set(params.relay, queries);
  const release = queries.tryAcquire() ?? (await queries.acquire({ signal: params.signal }));
  if (!release) {
    const reason: unknown = params.signal?.reason ?? new Error(params.abortMessage);
    throw reason instanceof Error ? reason : snapshotFailure(params.failureMessage, reason);
  }
  try {
    params.signal?.throwIfAborted();
    return await queryBuzzRelaySnapshotNow(params);
  } finally {
    release();
  }
}

async function queryBuzzRelaySnapshotNow<TResult>(
  params: BuzzRelaySnapshotParams<TResult>,
): Promise<TResult> {
  return await new Promise<TResult>((resolve, reject) => {
    let settled = false;
    let receivedEose = false;
    let subscriptionClosed = false;
    const timeout = setTimeout(
      () => {
        const error = new Error(params.timeoutMessage);
        finish(error);
        params.onTimeout?.(error);
        if (params.closeRelayOnTimeout !== false) {
          params.relay.close();
        }
      },
      params.timeoutMs ?? resolveTimeoutMs("plugin.buzz.relay-subscription", 10_000),
    );
    const closeAfterRealEose = () => {
      if (receivedEose && subscription && !subscriptionClosed) {
        subscriptionClosed = true;
        subscription.close(params.closeReason);
      }
    };
    const finish = (error?: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      params.signal?.removeEventListener("abort", onAbort);
      closeAfterRealEose();
      if (error === undefined) {
        resolve(params.result());
      } else {
        reject(error instanceof Error ? error : snapshotFailure(params.failureMessage, error));
      }
    };
    const onAbort = () => finish(params.signal?.reason ?? new Error(params.abortMessage));
    params.signal?.addEventListener("abort", onAbort, { once: true });
    const subscription = openBuzzRelaySubscription(params.relay, params.filters, {
      onevent: params.onEvent,
      oneose: () => {
        receivedEose = true;
        if (settled) {
          closeAfterRealEose();
        } else {
          finish();
        }
      },
      onclose: (reason) => {
        if (reason !== params.closeReason) {
          const message = params.closeMessage(reason);
          finish(
            /^rate-limited:/i.test(reason.trim())
              ? new BuzzRelayRateLimitError(message, reason)
              : new Error(message),
          );
        }
      },
    });
  });
}

function snapshotFailure(message: string | undefined, error: unknown): Error {
  return message === undefined ? new Error(String(error)) : new Error(message, { cause: error });
}
