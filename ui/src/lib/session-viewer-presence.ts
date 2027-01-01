import { SESSION_VIEWER_PRESENCE_MAX_KEYS } from "../../../packages/gateway-protocol/src/session-limits.js";
import { pendingReconnectReply } from "../app/connection-bootstrap.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { isGatewayMethodAdvertised } from "./gateway-methods.ts";
import { createGatewaySetSyncLifecycle } from "./gateway-set-sync-lifecycle.ts";
import { resolveSessionKey } from "./sessions/navigation.ts";

const SESSION_VIEWERS_SET_METHOD = "sessions.viewers.set";

type SessionViewerPresenceStore = {
  watch: (owner: object, sessionKeys: readonly string[]) => void;
  unwatch: (owner: object) => void;
};

const stores = new WeakMap<ApplicationGateway, SessionViewerPresenceStore>();

export function sessionViewerPresenceForGateway(
  gateway: ApplicationGateway,
): SessionViewerPresenceStore {
  const existing = stores.get(gateway);
  if (existing) {
    return existing;
  }
  const watchedByOwner = new Map<object, Set<string>>();
  let knownClient = gateway.snapshot.client;
  let pending: Promise<boolean> | undefined;
  const isActive = () => watchedByOwner.size > 0;

  const visibleSessionKeys = (): string[] => {
    const hello = gateway.snapshot.hello;
    const keys = new Set<string>();
    for (const watched of watchedByOwner.values()) {
      for (const rawKey of watched) {
        const key = resolveSessionKey(rawKey, hello).trim();
        if (key) {
          keys.add(key);
        }
      }
    }
    return [...keys].toSorted().slice(0, SESSION_VIEWER_PRESENCE_MAX_KEYS);
  };

  const lifecycle = createGatewaySetSyncLifecycle(gateway, {
    sync,
    onAttach: () => {
      knownClient = gateway.snapshot.client;
      lifecycle.clearRequest();
    },
  });

  function sync() {
    const snapshot = gateway.snapshot;
    const client = snapshot.client;
    if (client !== knownClient) {
      lifecycle.resetRetry();
      knownClient = client;
      lifecycle.clearRequest();
    }
    const available =
      snapshot.phase === "connected" &&
      client !== null &&
      snapshot.hello !== null &&
      isGatewayMethodAdvertised(snapshot, SESSION_VIEWERS_SET_METHOD) === true;
    if (!available) {
      lifecycle.clearRequest();
      if (!isActive()) {
        lifecycle.detach();
      }
      return;
    }
    const reply = pendingReconnectReply(client);
    if (reply && isActive() && lifecycle.requestHello !== snapshot.hello) {
      if (pending !== reply) {
        pending = reply;
        void reply.then((resume) => {
          if (pending === reply) {
            pending = undefined;
            if (resume && gateway.snapshot.hello === snapshot.hello) {
              lifecycle.schedule();
            }
          }
        });
      }
      return;
    }
    const sessionKeys =
      typeof document !== "undefined" && document.visibilityState === "hidden"
        ? []
        : visibleSessionKeys();
    const agentId = sessionKeys.some((key) => !key.startsWith("agent:"))
      ? snapshot.assistantAgentId
      : undefined;
    const signature = JSON.stringify({ agentId, sessionKeys });
    if (lifecycle.matchesRequest(signature)) {
      if (!isActive() && lifecycle.requestAcknowledged) {
        lifecycle.detach();
      }
      return;
    }
    lifecycle.send(
      client,
      SESSION_VIEWERS_SET_METHOD,
      { ...(agentId ? { agentId } : {}), sessionKeys },
      signature,
      {
        onSuccess: () => {
          if (!isActive() && sessionKeys.length === 0) {
            lifecycle.detach();
          }
        },
        onError: () => lifecycle.scheduleRetry(lifecycle.schedule),
      },
    );
  }

  const watch = (owner: object, sessionKeys: readonly string[]) => {
    const next = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
    const current = watchedByOwner.get(owner);
    const unchanged =
      current === undefined
        ? next.size === 0
        : current.size === next.size && [...next].every((key) => current.has(key));
    if (unchanged) {
      return;
    }
    if (next.size === 0) {
      watchedByOwner.delete(owner);
    } else {
      watchedByOwner.set(owner, next);
    }
    lifecycle.resetRetry();
    if (isActive()) {
      lifecycle.attach();
    }
    lifecycle.schedule();
  };

  const store: SessionViewerPresenceStore = { watch, unwatch: (owner) => watch(owner, []) };
  stores.set(gateway, store);
  return store;
}
