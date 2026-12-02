import {
  GatewayProtocolRequestError,
  GatewayProtocolRequestTimeoutError,
  resolveSafeTimeoutDelayMs,
} from "@openclaw/gateway-client/browser";
import { listen } from "../lib/reactive/listener.ts";
import type { SessionCapability } from "../lib/sessions/index.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  normalizeAgentId,
} from "../lib/sessions/session-key.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";

const SIDEBAR_NARRATION_SUBSCRIPTION_LIMIT = 6;
const SIDEBAR_NARRATION_RETRY_INITIAL_MS = 500;
const SIDEBAR_NARRATION_RETRY_MAX_MS = 30_000;

type NarrationSource = Pick<SessionCapability, "subscribeMessages" | "unsubscribeMessages">;

type NarrationSubscription = {
  source: NarrationSource;
  subscription: Awaited<ReturnType<SessionCapability["subscribeMessages"]>>;
};

type NarrationRetry = {
  retryWindowMs: number;
  retryAt: number;
  timer: ReturnType<typeof globalThis.setTimeout> | null;
};

function createNarrationRetry(): NarrationRetry {
  return { retryWindowMs: SIDEBAR_NARRATION_RETRY_INITIAL_MS, retryAt: 0, timer: null };
}

export type SidebarNarrationSyncInput = {
  enabled: boolean;
  connected: boolean;
  connectionIdentity: object | null;
  source: NarrationSource | null;
  rows: readonly Pick<
    SidebarRecentSession,
    "key" | "hasActiveRun" | "activeRunIds" | "startedAt" | "updatedAt"
  >[];
  openSessionKey: string;
  agentId: string;
};

function rowRecency(row: Pick<SidebarRecentSession, "startedAt" | "updatedAt">): number {
  return row.startedAt ?? row.updatedAt ?? 0;
}

function eventAgentMatches(targetAgentId: string, payloadAgentId: unknown): boolean {
  return (
    typeof payloadAgentId !== "string" ||
    !payloadAgentId.trim() ||
    normalizeAgentId(payloadAgentId) === normalizeAgentId(targetAgentId)
  );
}

export function createSidebarNarrationSubscriptions(onRelease: (key: string) => void) {
  let stopVisibility: (() => void) | undefined;
  let currentSource: NarrationSource | null = null;
  let currentInput: SidebarNarrationSyncInput | null = null;
  let visibilityDocument: Document | null = null;
  const handleVisibilityChange = () => {
    if (currentInput) {
      sync(currentInput);
    }
  };
  let currentConnectionIdentity: object | null = null;
  let connected = false;
  let enabled = false;
  let currentAgentId = "main";
  let desiredKeys = new Set<string>();
  const subscriptions = new Map<string, NarrationSubscription>();
  const pendingSubscriptions = new Map<string, NarrationRetry & { agentId: string | null }>();

  function sync(input: SidebarNarrationSyncInput): void {
    if (!currentInput) {
      visibilityDocument = globalThis.document ?? null;
      if (visibilityDocument) {
        stopVisibility = listen(visibilityDocument, "visibilitychange", handleVisibilityChange);
      }
    }
    currentInput = input;
    const connectionChanged = currentConnectionIdentity !== input.connectionIdentity;
    const sourceChanged = currentSource !== input.source;
    const disconnected = !input.connected || !input.connectionIdentity || !input.source;
    if (connectionChanged || sourceChanged || disconnected) {
      resetSubscriptions();
    }

    currentSource = input.source;
    currentConnectionIdentity = input.connectionIdentity;
    connected = input.connected;
    enabled = input.enabled && visibilityDocument?.visibilityState !== "hidden";
    currentAgentId = normalizeAgentId(input.agentId);

    if (disconnected || !enabled) {
      desiredKeys = new Set();
      resetSubscriptions();
      return;
    }

    const openSessionKey = input.openSessionKey.trim();
    const nextDesired = new Set<string>();
    let backgroundSubscriptions = 0;
    for (const row of input.rows
      .filter((candidate) => candidate.hasActiveRun)
      .toSorted(
        (left, right) =>
          Number(subscriptions.has(right.key) || pendingSubscriptions.has(right.key)) -
            Number(subscriptions.has(left.key) || pendingSubscriptions.has(left.key)) ||
          rowRecency(right) - rowRecency(left),
      )) {
      const open = areUiSessionKeysEquivalent(row.key, openSessionKey);
      if (!open && backgroundSubscriptions >= SIDEBAR_NARRATION_SUBSCRIPTION_LIMIT) {
        continue;
      }
      nextDesired.add(row.key);
      if (!open) {
        backgroundSubscriptions += 1;
      }
    }

    for (const key of desiredKeys) {
      if (nextDesired.has(key)) {
        continue;
      }
      releaseKey(key);
    }

    desiredKeys = nextDesired;
    for (const key of nextDesired) {
      const targetAgentId = subscriptionAgentId(key);
      const ownedAgentId = subscriptions.get(key)?.subscription.agentId ?? null;
      const pendingAgentId = pendingSubscriptions.get(key)?.agentId ?? null;
      if (
        (subscriptions.has(key) && ownedAgentId !== targetAgentId) ||
        (pendingSubscriptions.has(key) && pendingAgentId !== targetAgentId)
      ) {
        releaseKey(key);
      }
      if (subscriptions.has(key) || (pendingSubscriptions.get(key)?.retryAt ?? 0) > Date.now()) {
        continue;
      }
      void subscribeKey(key);
    }
  }

  function disconnect(): void {
    stopVisibility?.();
    stopVisibility = undefined;
    visibilityDocument = null;
    currentInput = null;
    desiredKeys = new Set();
    resetSubscriptions();
    connected = false;
  }

  async function subscribeKey(key: string): Promise<void> {
    const source = currentSource;
    const connectionIdentity = currentConnectionIdentity;
    if (!source || !connectionIdentity || !connected || !enabled || !desiredKeys.has(key)) {
      return;
    }
    const pending = pendingSubscriptions.get(key) ?? {
      agentId: subscriptionAgentId(key),
      ...createNarrationRetry(),
    };
    cancelRetry(pending);
    // Both in-flight and non-retryable failures hold their slot until intent changes.
    pending.retryAt = Infinity;
    pendingSubscriptions.set(key, pending);
    try {
      const subscription = await source.subscribeMessages(key, {
        agentId: pending.agentId ?? undefined,
        mode: "narration",
      });
      const owned = { source, subscription };
      const current = pendingSubscriptions.get(key) === pending;
      if (current) {
        pendingSubscriptions.delete(key);
      }
      if (!current || source !== currentSource || !connected || !enabled || !desiredKeys.has(key)) {
        releaseSubscription(owned);
        return;
      }
      subscriptions.set(key, owned);
    } catch (error) {
      if (pendingSubscriptions.get(key) === pending) {
        scheduleRetry(pending, error);
      }
    }
  }

  function scheduleRetry(retry: NarrationRetry, error: unknown): void {
    retry.retryAt = Infinity;
    if (
      !(error instanceof GatewayProtocolRequestTimeoutError) &&
      (!(error instanceof GatewayProtocolRequestError) || !error.retryable)
    ) {
      return;
    }
    const hint = error instanceof GatewayProtocolRequestError ? error.retryAfterMs : undefined;
    const floor = typeof hint === "number" && Number.isFinite(hint) ? Math.max(0, hint) : 0;
    const delay = resolveSafeTimeoutDelayMs(floor + Math.random() * retry.retryWindowMs);
    retry.retryWindowMs = Math.min(retry.retryWindowMs * 2, SIDEBAR_NARRATION_RETRY_MAX_MS);
    retry.retryAt = Date.now() + delay;
    retry.timer = globalThis.setTimeout(() => {
      retry.timer = null;
      retry.retryAt = 0;
      if (currentInput) {
        sync(currentInput);
      }
    }, delay);
  }

  function cancelRetry(retry: NarrationRetry): void {
    if (retry.timer !== null) {
      globalThis.clearTimeout(retry.timer);
      retry.timer = null;
    }
  }

  function subscriptionAgentId(key: string): string | null {
    return isUiGlobalSessionKey(key) ? currentAgentId : null;
  }

  function releaseKey(key: string): void {
    const pending = pendingSubscriptions.get(key);
    if (pending) {
      cancelRetry(pending);
    }
    pendingSubscriptions.delete(key);
    const owned = subscriptions.get(key);
    subscriptions.delete(key);
    if (owned) {
      releaseSubscription(owned);
    }
    onRelease(key);
  }

  function releaseSubscription(owned: NarrationSubscription): void {
    // A failed unsubscribe may leave narration traffic until the next reconnect.
    void owned.source.unsubscribeMessages(owned.subscription).catch((error: unknown) => {
      console.warn("Failed to release sidebar narration subscription", error);
    });
  }

  function resetSubscriptions(): void {
    const keys = new Set([...subscriptions.keys(), ...pendingSubscriptions.keys()]);
    for (const key of keys) {
      releaseKey(key);
    }
  }

  function matchingDesiredKey(sessionKey: unknown, payloadAgentId: unknown): string | null {
    if (!enabled || !connected || typeof sessionKey !== "string" || !sessionKey.trim()) {
      return null;
    }
    for (const key of desiredKeys) {
      if (
        areUiSessionKeysEquivalent(key, sessionKey) &&
        (!isUiGlobalSessionKey(key) || eventAgentMatches(currentAgentId, payloadAgentId))
      ) {
        return key;
      }
    }
    return null;
  }

  return {
    sync,
    disconnect,
    matchingDesiredKey,
    hasKey: (key: string) => desiredKeys.has(key),
    matchesInput: (input: SidebarNarrationSyncInput) =>
      currentSource === input.source &&
      currentConnectionIdentity === input.connectionIdentity &&
      currentAgentId === normalizeAgentId(input.agentId),
  };
}

export type SidebarNarrationSubscriptions = ReturnType<typeof createSidebarNarrationSubscriptions>;
