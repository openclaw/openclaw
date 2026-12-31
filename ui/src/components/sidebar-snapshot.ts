import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { isSessionRouteId } from "../app-route-paths.ts";
import { finishBootFrame } from "../app/boot-composer.ts";
import type { ApplicationContext } from "../app/context.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { hasOperatorSelfReadAccess } from "../app/operator-access.ts";
import { listen } from "../lib/reactive/listener.ts";
import { CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT } from "../pages/chat/chat-history-events.ts";
import {
  sidebarSnapshotInvalidationMatches,
  sidebarSnapshotDeletedSessionKey,
  subscribeSnapshotInvalidation,
} from "../pages/chat/session-snapshot-invalidation-events.ts";
import {
  consumeSidebarBootScope,
  sidebarSnapshotScopeKey,
  subscribeSidebarBootRetirement,
  type SidebarSnapshotScope,
} from "../pages/chat/session-snapshot-prewarm.ts";
import { SessionSnapshotStore } from "../pages/chat/session-snapshot-store.ts";
import { removeSidebarSnapshotSession } from "./sidebar-snapshot-data.ts";
import { parseSidebarSnapshot, type SidebarSnapshotModel } from "./sidebar-snapshot-model.ts";

export function createSidebarSnapshot(host: {
  readonly hostElement: HTMLElement;
  readonly activeRouteId: string | undefined;
  readonly sessionKey: string;
  readonly isConnected: boolean;
  sidebarSnapshot: SidebarSnapshotModel | null;
  readonly sidebarAgentsMode: "chip" | "roster";
  readonly sessionDataContext?: {
    gateway: ApplicationGateway;
    connectionBootstrap: { readonly foregroundReady: boolean };
    unreadBadge?: ApplicationContext["unreadBadge"];
  };
  expandedAgentId(): string;
  captureSidebarSnapshot(): SidebarSnapshotModel | null;
  sidebarSnapshotSettled(): boolean;
  restoreSidebarSnapshot(model: SidebarSnapshotModel): void;
  releaseSidebarSnapshot(): void;
  clearSidebarSnapshot(): void;
}) {
  let publish: (() => void) | undefined;
  let pending: boolean | SidebarSnapshotModel = false;
  let saved = false;
  let lastCapture = "none";
  const store = new SessionSnapshotStore();
  let gateway: ApplicationGateway | undefined;
  let revision = -1;
  let scope: SidebarSnapshotScope | null = null;
  let generation = 0;
  let captured: { model: SidebarSnapshotModel; serialized: string } | null = null;
  let retirement = Promise.resolve();
  let cleanup: Array<() => void> = [];
  let stopGateway: (() => void) | undefined;
  let retiredHello: ApplicationGateway["snapshot"]["hello"] | undefined;
  let cancelCapture: (() => void) | undefined;
  let handoffIdle: number | undefined;
  let handoffReady = false;
  const interactions = new Set<number | string>();
  let interactionEnd: ReturnType<typeof setTimeout> | undefined;

  function subscribe(listener: () => void): () => void {
    publish = listener;
    return () => {
      publish = undefined;
    };
  }

  function notify(): void {
    publish?.();
    host.sessionDataContext?.unreadBadge?.report(host);
  }

  function connect(): void {
    store.connect();
    cleanup = [
      listen(
        host.hostElement,
        "pointerdown",
        (event) => {
          if (host.sidebarSnapshot && event.isPrimary) {
            interactions.delete(" ");
            interactions.delete("Enter");
            interactions.add(event.pointerId);
          }
        },
        true,
      ),
      listen(
        host.hostElement,
        "keydown",
        (event) => {
          if (host.sidebarSnapshot && (event.key === "Enter" || event.key === " ")) {
            interactions.add(event.key);
          }
        },
        true,
      ),
      listen(document, "pointerup", (event) => finishInteraction(event.pointerId), true),
      listen(document, "pointercancel", (event) => finishInteraction(event.pointerId), true),
      listen(document, "keyup", (event) => finishInteraction(event.key), true),
      listen(window, "blur", () => finishInteraction()),
      listen(window, "pagehide", flushCapture),
      listen(document, CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT, () => {
        queueMicrotask(() => {
          synchronize();
          notify();
        });
      }),
      listen(document, "visibilitychange", () => {
        if (document.visibilityState === "hidden") {
          finishInteraction();
          flushCapture();
        }
      }),
      subscribeSnapshotInvalidation((event) => {
        if (!scope) {
          return;
        }
        const key = sidebarSnapshotScopeKey(scope);
        const deleted = sidebarSnapshotDeletedSessionKey(key, event);
        if (deleted) {
          finishBootFrame();
          generation += 1;
          cancelCapture?.();
          cancelCapture = undefined;
          pending = false;
          if (captured && saved) {
            const model = removeSidebarSnapshotSession(captured.model, deleted);
            if (model !== captured.model) {
              captured = { model, serialized: JSON.stringify(model) };
            }
          } else {
            captured = null;
          }
          if (host.sidebarSnapshot) {
            const model = removeSidebarSnapshotSession(host.sidebarSnapshot, deleted);
            if (model !== host.sidebarSnapshot) {
              host.restoreSidebarSnapshot(model);
              notify();
            }
          }
        } else if (sidebarSnapshotInvalidationMatches(key, event)) {
          clearDisplay();
        }
      }),
      subscribeSidebarBootRetirement(
        () => scope,
        () => {
          retiredHello = gateway?.snapshot.hello;
          replaceScope(null);
        },
      ),
    ];
    synchronize();
  }

  function restore(snapshot: Promise<SidebarSnapshotModel | null>): void {
    pending = true;
    const current = captureScope();
    void snapshot.then((model) => {
      if (!current()) {
        return;
      }
      pending = model ?? false;
      if (!model) {
        finishBootFrame();
      }
      synchronize();
      notify();
    });
  }

  function synchronize(): void {
    if (!cleanup.length) {
      return;
    }
    const nextGateway = host.sessionDataContext?.gateway;
    if (nextGateway !== gateway) {
      stopGateway?.();
      replaceScope(null);
      gateway = nextGateway;
      revision = gateway?.connectionRevision ?? -1;
      retiredHello = undefined;
      if (gateway) {
        const boot = consumeSidebarBootScope(gateway);
        if (boot?.revision === revision) {
          scope = boot.scope;
          restore(boot.snapshot);
        }
        stopGateway = gateway.subscribe(() => {
          synchronize();
          notify();
        });
      }
    }
    if (!gateway) {
      return;
    }
    if (gateway.connectionRevision !== revision) {
      revision = gateway.connectionRevision;
      retiredHello = undefined;
      replaceScope(null);
    }
    const snapshot = gateway.snapshot;
    if (host.sidebarSnapshot && !matchesAgent(host.sidebarSnapshot)) {
      clearDisplay();
    }
    if (pending && host.sidebarSnapshotSettled()) {
      finishBootFrame();
      generation += 1;
      pending = false;
      notify();
    }
    if (snapshot.client?.offlineRecoveryRetired || snapshot.hello === retiredHello) {
      if (scope) {
        replaceScope(null);
      }
    } else if (snapshot.phase === "connected") {
      const auth = snapshot.hello?.auth;
      const recoveryScope =
        snapshot.selfUser !== undefined || scope?.recoveryScope === auth?.recoveryScope
          ? auth?.recoveryScope
          : undefined;
      const next = recoveryScope
        ? {
            gatewayScope: gatewayCredentialScope(gateway.connection.gatewayUrl),
            recoveryScope,
            profileId:
              snapshot.selfUser === undefined
                ? (scope?.profileId ?? null)
                : (snapshot.selfUser?.id ?? null),
          }
        : null;
      if (JSON.stringify(next) !== JSON.stringify(scope)) {
        replaceScope(next);
        if (next && auth && hasOperatorSelfReadAccess(auth) && !host.sidebarSnapshotSettled()) {
          restore(store.readSidebar(sidebarSnapshotScopeKey(next), parseSidebarSnapshot));
        }
      }
    }
    if (typeof pending === "object" && (!isSessionRouteId(host.activeRouteId) || host.sessionKey)) {
      const model = pending;
      pending = false;
      if (matchesAgent(model)) {
        host.restoreSidebarSnapshot(model);
        captured = { model, serialized: JSON.stringify(model) };
        saved = true;
      } else {
        finishBootFrame();
      }
      notify();
    }
    if (snapshot.phase !== "connected") {
      cancelHandoff();
    } else if (host.sidebarSnapshot) {
      if (!host.sidebarSnapshotSettled()) {
        return;
      }
      if (!handoffReady) {
        if (host.sessionDataContext?.connectionBootstrap.foregroundReady) {
          if (typeof requestIdleCallback === "function") {
            handoffIdle ??= requestIdleCallback(releaseWhenReady, { timeout: 1800 });
          } else {
            handoffReady = true;
          }
        }
      }
      if (!handoffReady || interactions.size > 0 || interactionEnd !== undefined) {
        return;
      }
      cancelHandoff();
      host.releaseSidebarSnapshot();
    } else if (!captured) {
      capture();
    }
  }

  function releaseWhenReady(): void {
    handoffReady = true;
    synchronize();
    notify();
  }

  function finishInteraction(key?: number | string): void {
    if (key === undefined) {
      interactions.clear();
    } else if (!interactions.delete(key)) {
      return;
    }
    if (interactions.size > 0 || !host.sidebarSnapshot || interactionEnd !== undefined) {
      return;
    }
    interactionEnd = setTimeout(() => {
      interactionEnd = undefined;
      synchronize();
      notify();
    }, 0);
  }

  function cancelHandoff(): void {
    if (handoffIdle !== undefined) {
      cancelIdleCallback(handoffIdle);
    }
    handoffIdle = undefined;
    handoffReady = false;
  }

  function capture(): void {
    if (!cleanup.length || cancelCapture) {
      return;
    }
    const timer = globalThis.setTimeout(() => {
      if (typeof globalThis.requestIdleCallback === "function") {
        const idle = globalThis.requestIdleCallback(flushCapture, { timeout: 1000 });
        cancelCapture = () => globalThis.cancelIdleCallback(idle);
      } else {
        flushCapture();
      }
    }, 500);
    cancelCapture = () => globalThis.clearTimeout(timer);
  }

  function flushCapture(): void {
    if (!cancelCapture) {
      return;
    }
    cancelCapture();
    cancelCapture = undefined;
    const blocked = !cleanup.length
      ? "disconnected"
      : pending
        ? "boot-read"
        : !scope
          ? "missing-scope"
          : scope.profileId !== null && gateway?.snapshot.selfUser === undefined
            ? "identity"
            : host.sidebarSnapshot
              ? "cached-display"
              : !host.sidebarSnapshotSettled()
                ? "unsettled"
                : null;
    if (blocked || !scope) {
      lastCapture = blocked ?? "missing-scope";
      return;
    }
    const model = host.captureSidebarSnapshot();
    if (!model) {
      lastCapture = "model-unavailable";
      return;
    }
    const next = { model, serialized: JSON.stringify(model) };
    if (next.serialized === captured?.serialized) {
      return;
    }
    captured = next;
    saved = false;
    const current = captureScope();
    const key = sidebarSnapshotScopeKey(scope);
    lastCapture = "retiring";
    void retirement.then(async () => {
      if (!current()) {
        if (next === captured) {
          lastCapture = "superseded";
        }
        return;
      }
      lastCapture = "writing";
      const written = await store.writeSidebar(key, model, parseSidebarSnapshot);
      if (next === captured) {
        lastCapture = !current() ? "superseded" : written ? "saved" : "rejected";
      }
      if (written && current() && next === captured) {
        saved = true;
        notify();
      }
    });
  }

  function disconnect(): void {
    cleanup.splice(0).forEach((stop) => stop());
    stopGateway?.();
    store.disconnect();
    gateway = undefined;
    scope = null;
    clearDisplay();
  }

  function matchesAgent(model: SidebarSnapshotModel): boolean {
    return (
      model.mode === host.sidebarAgentsMode &&
      (model.mode !== "chip" || model.roster?.agentId === host.expandedAgentId())
    );
  }

  function captureScope(): () => boolean {
    const admittedGeneration = generation;
    const admittedGateway = gateway;
    const admittedRevision = revision;
    return () =>
      admittedGeneration === generation &&
      admittedGateway === host.sessionDataContext?.gateway &&
      admittedRevision === admittedGateway?.connectionRevision;
  }

  function replaceScope(next: SidebarSnapshotScope | null): void {
    const previous = scope;
    scope = next;
    clearDisplay();
    if (previous) {
      retirement = Promise.all([retirement, store.delete(sidebarSnapshotScopeKey(previous))]).then(
        () => undefined,
      );
    }
  }

  function clearDisplay(): void {
    if (pending || host.sidebarSnapshot) {
      finishBootFrame();
    }
    cancelHandoff();
    clearTimeout(interactionEnd);
    interactionEnd = undefined;
    interactions.clear();
    cancelCapture?.();
    cancelCapture = undefined;
    generation += 1;
    pending = saved = false;
    lastCapture = "none";
    captured = null;
    host.clearSidebarSnapshot();
    notify();
  }

  return {
    read: () => ({
      pending: pending === true,
      saved,
      model: host.sidebarSnapshot,
      captureStatus: lastCapture,
    }),
    subscribe,
    connect,
    disconnect,
    synchronize,
    capture,
  };
}
