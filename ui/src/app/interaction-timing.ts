import { routeIdFromPath } from "../app-route-paths.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { ApplicationGateway } from "./gateway.ts";

export const CONTROL_UI_INTERACTIONS_METHOD = "diagnostics.prometheus.controlUi.interactions";

type ControlUiInteractionName =
  | "app_open"
  | "reconnect"
  | "switch_session"
  | "send"
  | "stop"
  | "create_session"
  | "search_palette"
  | "search_session"
  | "sidebar_update"
  | "settings_open"
  | "approval_resolve"
  | "other";

type ControlUiInteractionOutcome = "ok" | "error" | "timeout";

type ControlUiInteractionSample = {
  interaction: ControlUiInteractionName;
  outcome: ControlUiInteractionOutcome;
  durationMs: number;
};

export type ControlUiInteractionHandle = {
  finish: (outcome: ControlUiInteractionOutcome) => void;
  cancel: () => void;
};

type GatewaySnapshot = ApplicationGateway["snapshot"];

type TimingRouter = {
  getState: () => { location?: { pathname?: string } | null };
  subscribe: (listener: () => void) => () => void;
};

const FLUSH_INTERVAL_MS = 10_000;
const MAX_QUEUED_SAMPLES = 256;
const FLUSH_BATCH_THRESHOLD = 64;
const MAX_PENDING_SENDS = 64;

type ActiveCollector = {
  begin: (
    interaction: ControlUiInteractionName,
    startedAtMs?: number,
  ) => ControlUiInteractionHandle | null;
  registerSend: (runId: string, startedAtMs: number) => void;
  claimSend: (runId: string) => ControlUiInteractionHandle | null;
  claimAppOpen: () => ControlUiInteractionHandle | null;
  claimSessionSwitch: () => ControlUiInteractionHandle | null;
  onPaletteOpen: () => void;
  onPaletteCancel: () => void;
  onPaletteVisible: () => void;
};

let activeCollector: ActiveCollector | null = null;
let onAppOpenClaimAttempt: (() => void) | null = null;

export function beginControlUiInteraction(
  interaction: ControlUiInteractionName,
): ControlUiInteractionHandle | null {
  return activeCollector?.begin(interaction) ?? null;
}

export function registerControlUiSendTiming(runId: string, startedAtMs: number): void {
  activeCollector?.registerSend(runId, startedAtMs);
}

export function claimControlUiSendTiming(runId: string): ControlUiInteractionHandle | null {
  return activeCollector?.claimSend(runId) ?? null;
}

export function claimControlUiAppOpen(): ControlUiInteractionHandle | null {
  onAppOpenClaimAttempt?.();
  return activeCollector?.claimAppOpen() ?? null;
}

export function claimControlUiSessionSwitch(): ControlUiInteractionHandle | null {
  return activeCollector?.claimSessionSwitch() ?? null;
}

export function notifyControlUiPaletteOpen(): void {
  activeCollector?.onPaletteOpen();
}

export function cancelControlUiPaletteOpen(): void {
  activeCollector?.onPaletteCancel();
}

export function notifyControlUiPaletteVisible(): void {
  activeCollector?.onPaletteVisible();
}

export function classifyControlUiErrorOutcome(error: unknown): ControlUiInteractionOutcome | null {
  if (typeof error === "object" && error !== null) {
    if ("name" in error && error.name === "AbortError") {
      return null;
    }
    const code =
      "code" in error && typeof error.code === "string"
        ? error.code
        : "gatewayCode" in error && typeof error.gatewayCode === "string"
          ? error.gatewayCode
          : undefined;
    if (code === "CLIENT_ABORTED") {
      return null;
    }
    if (code === "CLIENT_TIMEOUT" || code === "TIMEOUT" || code === "GATEWAY_TIMEOUT") {
      return "timeout";
    }
  }
  return "error";
}

function isDiagnosticsDisabledError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  if (error.code !== "UNAVAILABLE" || !("details" in error)) {
    return false;
  }
  const details = error.details;
  return (
    typeof details === "object" &&
    details !== null &&
    "reason" in details &&
    details.reason === "diagnostics-disabled"
  );
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function readRouterPathname(router: TimingRouter): string {
  return router.getState().location?.pathname ?? "";
}

function resolveChatSessionRouteKey(pathname: string, basePath: string): string | null {
  if (!pathname || routeIdFromPath(pathname, basePath) !== "chat") {
    return null;
  }
  const normalizedBase = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  const rel =
    normalizedBase && pathname.startsWith(normalizedBase)
      ? pathname.slice(normalizedBase.length)
      : pathname;
  const trimmed = rel.replace(/^\/+|\/+$/gu, "");
  if (!trimmed.startsWith("chat/")) {
    return null;
  }
  const slug = trimmed.slice("chat/".length);
  return slug || null;
}

export function startControlUiInteractionTiming(
  gateway: ApplicationGateway,
  router: TimingRouter,
  basePath: string,
  isDocumentGateway: () => boolean,
): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  let disposed = false;
  let active = false;
  let serverDisabled = false;
  let detachActive: (() => void) | null = null;

  const bootStartedAtMs = performance.now();
  let appOpenConsumed = isDocumentHidden();
  let appOpenPending = false;
  let initialPresentationSeen = false;
  let hadConnected = false;
  let reconnectStartedAtMs: number | null = null;
  let lastRevision = gateway.connectionRevision;

  const queue: ControlUiInteractionSample[] = [];
  const pendingRafs = new Set<number>();
  const pendingSends = new Map<string, { startedAtMs: number; epoch: number }>();
  let visibilityEpoch = 0;
  let pendingSwitch: { startedAtMs: number; epoch: number } | null = null;
  let paletteStartedAtMs: number | null = null;
  let flushInFlight = false;

  const isEligible = (snapshot: GatewaySnapshot): boolean =>
    !serverDisabled &&
    isDocumentGateway() &&
    canCallGatewayMethod(snapshot, CONTROL_UI_INTERACTIONS_METHOD, "operator.write");

  const cancelPendingRafs = (): void => {
    for (const id of pendingRafs) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(id);
      }
    }
    pendingRafs.clear();
  };

  const schedulePaint = (epoch: number, callback: () => void): void => {
    if (disposed || !active || epoch !== visibilityEpoch || isDocumentHidden()) {
      return;
    }
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(() => {
        pendingRafs.delete(id);
        if (disposed || !active || epoch !== visibilityEpoch || isDocumentHidden()) {
          return;
        }
        callback();
      });
      pendingRafs.add(id);
      return;
    }
    callback();
  };

  const detachCollection = (): void => {
    if (!detachActive) {
      return;
    }
    const cleanup = detachActive;
    detachActive = null;
    cleanup();
  };

  const flush = (): void => {
    if (disposed || !active || flushInFlight || queue.length === 0) {
      return;
    }
    const snapshot = gateway.snapshot;
    if (!isEligible(snapshot) || !snapshot.client) {
      return;
    }
    const samples = queue.splice(0);
    flushInFlight = true;
    void snapshot.client
      .request(CONTROL_UI_INTERACTIONS_METHOD, { samples })
      .catch((error: unknown) => {
        if (isDiagnosticsDisabledError(error)) {
          serverDisabled = true;
          detachCollection();
        }
      })
      .finally(() => {
        flushInFlight = false;
      });
  };

  const recordSample = (
    interaction: ControlUiInteractionName,
    outcome: ControlUiInteractionOutcome,
    durationMs: number,
  ): void => {
    if (disposed || !active || !Number.isFinite(durationMs)) {
      return;
    }
    const normalized = Math.max(0, Math.round(durationMs * 100) / 100);
    if (queue.length >= MAX_QUEUED_SAMPLES) {
      queue.shift();
    }
    queue.push({ interaction, outcome, durationMs: normalized });
    if (queue.length >= FLUSH_BATCH_THRESHOLD) {
      flush();
    }
  };

  const createHandle = (
    interaction: ControlUiInteractionName,
    startedAtMs: number,
    epoch = visibilityEpoch,
  ): ControlUiInteractionHandle | null => {
    if (disposed || !active || epoch !== visibilityEpoch || isDocumentHidden()) {
      return null;
    }
    let settled = false;
    return {
      finish: (outcome: ControlUiInteractionOutcome) => {
        if (settled || disposed || !active || epoch !== visibilityEpoch || isDocumentHidden()) {
          return;
        }
        settled = true;
        schedulePaint(epoch, () => {
          recordSample(interaction, outcome, Math.max(0, performance.now() - startedAtMs));
        });
      },
      cancel: () => {
        settled = true;
      },
    };
  };

  const markInitialPresentation = (): void => {
    initialPresentationSeen = true;
  };
  onAppOpenClaimAttempt = markInitialPresentation;

  const onDocumentVisibilityChange = (): void => {
    if (isDocumentHidden()) {
      visibilityEpoch += 1;
      appOpenConsumed = true;
      appOpenPending = false;
      reconnectStartedAtMs = null;
      cancelPendingRafs();
      pendingSwitch = null;
      pendingSends.clear();
      paletteStartedAtMs = null;
      flush();
    }
  };
  const stopDocumentVisibility = listen(document, "visibilitychange", onDocumentVisibilityChange);

  const attachCollection = (): void => {
    if (active || disposed) {
      return;
    }
    active = true;

    let lastSessionRouteKey = resolveChatSessionRouteKey(readRouterPathname(router), basePath);

    const collector: ActiveCollector = {
      begin: (interaction, startedAtMs = performance.now()) =>
        createHandle(interaction, startedAtMs),
      registerSend: (runId, startedAtMs) => {
        if (!active || isDocumentHidden() || !runId) {
          return;
        }
        if (pendingSends.size >= MAX_PENDING_SENDS) {
          const oldest = pendingSends.keys().next().value;
          if (oldest !== undefined) {
            pendingSends.delete(oldest);
          }
        }
        pendingSends.set(runId, { startedAtMs, epoch: visibilityEpoch });
      },
      claimSend: (runId) => {
        const entry = pendingSends.get(runId);
        if (!entry) {
          return null;
        }
        pendingSends.delete(runId);
        return createHandle("send", entry.startedAtMs, entry.epoch);
      },
      claimAppOpen: () => {
        if (!appOpenPending || appOpenConsumed) {
          return null;
        }
        appOpenPending = false;
        appOpenConsumed = true;
        return createHandle("app_open", bootStartedAtMs);
      },
      claimSessionSwitch: () => {
        if (!pendingSwitch) {
          return null;
        }
        const entry = pendingSwitch;
        pendingSwitch = null;
        return createHandle("switch_session", entry.startedAtMs, entry.epoch);
      },
      onPaletteOpen: () => {
        if (!active || isDocumentHidden() || paletteStartedAtMs !== null) {
          return;
        }
        paletteStartedAtMs = performance.now();
      },
      onPaletteCancel: () => {
        paletteStartedAtMs = null;
      },
      onPaletteVisible: () => {
        if (!active || paletteStartedAtMs === null || isDocumentHidden()) {
          paletteStartedAtMs = null;
          return;
        }
        const startedAtMs = paletteStartedAtMs;
        paletteStartedAtMs = null;
        const epoch = visibilityEpoch;
        schedulePaint(epoch, () => {
          recordSample("search_palette", "ok", Math.max(0, performance.now() - startedAtMs));
        });
      },
    };
    activeCollector = collector;

    const unsubscribeRouter = router.subscribe(() => {
      const nextSessionRouteKey = resolveChatSessionRouteKey(readRouterPathname(router), basePath);
      const prevSessionRouteKey = lastSessionRouteKey;
      lastSessionRouteKey = nextSessionRouteKey;
      if (nextSessionRouteKey === prevSessionRouteKey) {
        return;
      }
      pendingSwitch = null;
      if (prevSessionRouteKey && nextSessionRouteKey && !isDocumentHidden()) {
        pendingSwitch = { startedAtMs: performance.now(), epoch: visibilityEpoch };
      }
    });

    const flushTimer = setInterval(() => {
      flush();
    }, FLUSH_INTERVAL_MS);

    detachActive = () => {
      active = false;
      visibilityEpoch += 1;
      if (activeCollector === collector) {
        activeCollector = null;
      }
      unsubscribeRouter();
      clearInterval(flushTimer);
      cancelPendingRafs();
      pendingSwitch = null;
      pendingSends.clear();
      paletteStartedAtMs = null;
      appOpenPending = false;
      queue.length = 0;
    };
  };

  const syncGatewayState = (): void => {
    if (disposed) {
      return;
    }
    const snapshot = gateway.snapshot;
    if (gateway.connectionRevision !== lastRevision) {
      lastRevision = gateway.connectionRevision;
      serverDisabled = false;
      detachCollection();
      hadConnected = false;
      reconnectStartedAtMs = null;
    }

    const eligible = isEligible(snapshot);
    if (!eligible) {
      if (active) {
        detachCollection();
      }
      if (
        hadConnected &&
        !isDocumentHidden() &&
        (snapshot.phase === "reconnecting" ||
          snapshot.phase === "offline" ||
          snapshot.phase === "connecting")
      ) {
        reconnectStartedAtMs ??= performance.now();
      }
      return;
    }

    if (!active) {
      attachCollection();
    }

    if (snapshot.phase === "connected") {
      if (!appOpenConsumed) {
        hadConnected = true;
        if (initialPresentationSeen) {
          appOpenConsumed = true;
        } else {
          const currentPath = readRouterPathname(router);
          const currentRouteId = currentPath ? routeIdFromPath(currentPath, basePath) : null;
          if (!currentPath || currentRouteId === "chat") {
            appOpenPending = true;
          } else {
            appOpenConsumed = true;
            if (!isDocumentHidden()) {
              const epoch = visibilityEpoch;
              schedulePaint(epoch, () => {
                recordSample("app_open", "ok", Math.max(0, performance.now() - bootStartedAtMs));
              });
            }
          }
        }
      } else if (reconnectStartedAtMs !== null) {
        const started = reconnectStartedAtMs;
        reconnectStartedAtMs = null;
        if (!isDocumentHidden()) {
          const epoch = visibilityEpoch;
          schedulePaint(epoch, () => {
            recordSample("reconnect", "ok", Math.max(0, performance.now() - started));
          });
        }
      } else {
        hadConnected = true;
      }
    }
  };

  const unsubscribeGateway = gateway.subscribe(syncGatewayState);
  syncGatewayState();

  return () => {
    disposed = true;
    if (onAppOpenClaimAttempt === markInitialPresentation) {
      onAppOpenClaimAttempt = null;
    }
    stopDocumentVisibility();
    unsubscribeGateway();
    detachCollection();
  };
}
