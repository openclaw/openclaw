import type { Event, Filter, Relay } from "nostr-tools";
import { createPermitPool } from "openclaw/plugin-sdk/concurrency-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { BUZZ_RELAY_MAX_CONCURRENT_QUERY_SUBSCRIPTIONS } from "./subscription-budget.js";

const snapshotQueries = new WeakMap<Relay, ReturnType<typeof createPermitPool>>();

type BuzzRelaySubscriptionParams = Omit<Parameters<Relay["prepareSubscription"]>[1], "abort">;

/** NIP-01 rejects this subscription while leaving the relay connection usable. */
export class BuzzRelayRateLimitError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, reason: string) {
    super(message);
    const hint = /(?:retry (?:in|after)|retry-after:?)\s*(\d+(?:\.\d+)?)\s*(ms|s|m)?\b/i.exec(
      reason,
    );
    const unit = hint?.[2]?.toLowerCase();
    const delay = Number(hint?.[1] ?? 2) * (unit === "ms" ? 1 : unit === "m" ? 60_000 : 1_000);
    // Stay within Node's timer range; ordinary relay hints are honored without a short cap.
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
  // Relay.subscribe() synthesizes EOSE after 4.4 seconds. Snapshot queries need
  // real EOSE before cleanup, otherwise an async REQ
  // can register after CLOSE and remain orphaned on the server.
  relay.idleSince = undefined;
  relay.ongoingOperations += 1;

  const subscription = relay.prepareSubscription(filters, params);

  // Buzz can route on stored channel metadata absent from signed event tags.
  // Gateway owns reconnects; nostr-tools automatic refires must stay disabled
  // so fresh sessions keep these wire filters separate from client validation.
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
  // Thread lookups share the reserved slots with membership, history, and directory queries.
  const release = queries.tryAcquire() ?? (await queries.acquire({ signal: params.signal }));
  const abortError = () => {
    const reason: unknown = params.signal?.reason ?? new Error(params.abortMessage);
    return reason instanceof Error ? reason : snapshotFailure(params.failureMessage, reason);
  };
  if (!release) {
    throw abortError();
  }
  const pending = queryBuzzRelaySnapshotNow(params).finally(release);
  await racePromiseWithAbortSignal(pending, params.signal, abortError);
  return params.result();
}

async function queryBuzzRelaySnapshotNow<TResult>(
  params: BuzzRelaySnapshotParams<TResult>,
): Promise<void> {
  params.signal?.throwIfAborted();
  const completed = Promise.withResolvers<void>();
  const subscription = openBuzzRelaySubscription(params.relay, params.filters, {
    onevent: (event) => {
      if (!params.signal?.aborted) {
        params.onEvent(event);
      }
    },
    oneose: () => {
      subscription.close(params.closeReason);
      completed.resolve();
    },
    onclose: (reason) => {
      if (reason === params.closeReason && subscription.eosed) {
        return;
      }
      const message = params.closeMessage(reason);
      completed.reject(
        /^rate-limited:/i.test(reason.trim())
          ? new BuzzRelayRateLimitError(message, reason)
          : new Error(message),
      );
    },
  });
  const timeout = setTimeout(() => {
    const error = new Error(params.timeoutMessage);
    completed.reject(error);
    params.onTimeout?.(error);
    if (params.closeRelayOnTimeout !== false) {
      params.relay.close();
    }
  }, params.timeoutMs ?? 10_000);
  try {
    await completed.promise;
  } finally {
    clearTimeout(timeout);
  }
}

function snapshotFailure(message: string | undefined, error: unknown): Error {
  return message === undefined ? new Error(String(error)) : new Error(message, { cause: error });
}
