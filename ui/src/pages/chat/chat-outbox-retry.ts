import { computeBackoff } from "@openclaw/retry";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { ChatHost } from "./chat-send-contract.ts";

export type RetryGuard = {
  resolveOwner?: () => ChatHost | undefined;
  awaitingIdle?: boolean;
  matchesSession?: (sessionKey: string) => boolean;
};

type RetryTimer = {
  timer: ReturnType<typeof setTimeout>;
  publish: () => void;
  connectionEpoch: number | undefined;
  host: ChatHost;
  guard?: RetryGuard;
};

type RetryState = {
  attempts: Map<string, number>;
  timers: Map<string, RetryTimer>;
};

export const CHAT_OUTBOX_RETRY_DEFAULT_MS = 500;
const RETRY_MAX_MS = 30_000;
const retryStates = new WeakMap<GatewayBrowserClient, RetryState>();

function retryState(client: GatewayBrowserClient): RetryState {
  const state = retryStates.get(client) ?? { attempts: new Map(), timers: new Map() };
  retryStates.set(client, state);
  return state;
}

function retryOwnerStale(client: GatewayBrowserClient, retry: RetryTimer): boolean {
  return (
    !retry.host.connected ||
    retry.host.client !== client ||
    retry.connectionEpoch !== retry.host.connectionEpoch
  );
}

export function retryableGatewayDelayMs(err: unknown): number | null {
  if (!(err instanceof GatewayRequestError) || !err.retryable) {
    return null;
  }
  return Math.min(Math.max(err.retryAfterMs ?? CHAT_OUTBOX_RETRY_DEFAULT_MS, 100), RETRY_MAX_MS);
}

export function scheduleChatOutboxRetry(
  host: ChatHost,
  key: string,
  delayMs: number,
  wake: (host: ChatHost) => void,
  guard?: RetryGuard,
): void {
  const client = host.client;
  if (!host.connected || !client) {
    return;
  }
  const state = retryState(client);
  if (state.timers.has(key)) {
    return;
  }
  const attempt = (state.attempts.get(key) ?? 0) + 1;
  const retryDelayMs = computeBackoff(
    { initialMs: delayMs, maxMs: RETRY_MAX_MS, factor: 2, jitter: 0 },
    attempt,
  );
  state.attempts.set(key, attempt);
  const outbox = chatOutboxOwner(host);
  const retry: RetryTimer = {
    publish: () => outbox.publishEligibility(client, key),
    timer: setTimeout(() => {
      state.timers.delete(key);
      retry.publish();
      if (guard?.resolveOwner) {
        const owner = guard.resolveOwner();
        if (owner) {
          wake(owner);
        } else {
          state.attempts.delete(key);
        }
      } else if (!retryOwnerStale(client, retry)) {
        wake(retry.host);
      }
    }, retryDelayMs),
    connectionEpoch: host.connectionEpoch,
    host,
    guard,
  };
  state.timers.set(key, retry);
  retry.publish();
}

export function hasPendingChatOutboxRetry(client: GatewayBrowserClient, key: string): boolean {
  const retry = retryStates.get(client)?.timers.get(key);
  return Boolean(retry && (retry.guard?.resolveOwner || !retryOwnerStale(client, retry)));
}

export function consumeChatOutboxRetry(
  host: ChatHost,
  key: string,
  candidateOwnsScope: boolean,
  itemId?: string,
): boolean {
  const client = host.client;
  if (!client) {
    return false;
  }
  const state = retryState(client);
  const retry = state.timers.get(key);
  if (!retry) {
    return false;
  }
  if (!itemId && hasPendingChatOutboxRetry(client, key)) {
    if (candidateOwnsScope && !retry.guard?.resolveOwner) {
      retry.connectionEpoch = host.connectionEpoch;
      retry.host = host;
    }
    return true;
  }
  clearTimeout(retry.timer);
  state.timers.delete(key);
  state.attempts.delete(key);
  retry.publish();
  return false;
}

export function releaseIdleChatOutboxRetry(
  client: GatewayBrowserClient,
  key: string,
  sessionKey: string,
): ChatHost | undefined {
  const state = retryState(client);
  const retry = state.timers.get(key);
  if (!retry?.guard?.awaitingIdle || !retry.guard.matchesSession?.(sessionKey)) {
    return undefined;
  }
  const owner = retry.guard.resolveOwner
    ? retry.guard.resolveOwner()
    : retryOwnerStale(client, retry)
      ? undefined
      : retry.host;
  if (owner) {
    clearTimeout(retry.timer);
    state.timers.delete(key);
    retry.publish();
  }
  return owner;
}

export function settleChatOutboxRetry(client: GatewayBrowserClient, key: string): void {
  const state = retryState(client);
  if (!state.timers.has(key)) {
    state.attempts.delete(key);
  }
}
