import { routeIdFromPath } from "../app-route-paths.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { listen } from "../lib/reactive/listener.ts";
import { peekSessionNavigationKey } from "../lib/sessions/navigation-handoff.ts";
import { CONFIG_PAGE_IDS } from "../pages/config/config-sections.ts";
import type { ApplicationGateway } from "./gateway.ts";

export const CONTROL_UI_INTERACTIONS_METHOD = "diagnostics.prometheus.controlUi.interactions";

const SETTINGS_TIMED_ROUTE_IDS = new Set<string>(["profile", ...CONFIG_PAGE_IDS]);

type ControlUiInteractionName =
  | "app_open"
  | "reconnect"
  | "switch_session"
  | "send"
  | "stop"
  | "create_session"
  | "search_palette"
  | "search_session"
  | "session_edit"
  | "sidebar_update"
  | "settings_open"
  | "approval_resolve"
  | "other";

type ControlUiInteractionOutcome = "ok" | "error" | "timeout" | "abandoned";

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
  getState: () => {
    location?: { pathname?: string } | null;
    matches?: readonly { location: { pathname: string }; data?: unknown }[];
  };
  subscribe: (listener: () => void) => () => void;
};

type InFlightEntry = {
  interaction: ControlUiInteractionName;
  startedAtMs: number;
  cancel: () => void;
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
  getSend: (runId: string) => ControlUiInteractionHandle | null;
  rekeySend: (oldRunId: string, newRunId: string) => void;
  claimAppOpen: () => ControlUiInteractionHandle | null;
  claimSessionSwitch: () => ControlUiInteractionHandle | null;
  claimSettingsOpen: () => ControlUiInteractionHandle | null;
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

export function getControlUiSendTiming(runId: string): ControlUiInteractionHandle | null {
  return activeCollector?.getSend(runId) ?? null;
}

export function rekeyControlUiSendTiming(oldRunId: string, newRunId: string): void {
  activeCollector?.rekeySend(oldRunId, newRunId);
}

export function claimControlUiAppOpen(): ControlUiInteractionHandle | null {
  onAppOpenClaimAttempt?.();
  return activeCollector?.claimAppOpen() ?? null;
}

export function claimControlUiSessionSwitch(): ControlUiInteractionHandle | null {
  return activeCollector?.claimSessionSwitch() ?? null;
}

export function claimControlUiSettingsOpen(): ControlUiInteractionHandle | null {
  return activeCollector?.claimSettingsOpen() ?? null;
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

export function classifyControlUiErrorOutcome(
  error: unknown,
): Exclude<ControlUiInteractionOutcome, "abandoned"> | null {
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

function isRetryableRefusalError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return (
    error.code === "UNAVAILABLE" &&
    "retryable" in error &&
    error.retryable === true &&
    !isDiagnosticsDisabledError(error)
  );
}

function isPresentationTimedInitialRoute(routeId: string | null): boolean {
  return routeId === "chat" || (routeId !== null && SETTINGS_TIMED_ROUTE_IDS.has(routeId));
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
  const activeInFlight = new Set<InFlightEntry>();
  const pendingSends = new Map<
    string,
    { handle: ControlUiInteractionHandle; setKey: (next: string) => void }
  >();
  let visibilityEpoch = 0;
  // Kept after a claim: leaving the chat cancels a switch that has not settled.
  let pendingSwitch: ControlUiInteractionHandle | null = null;
  let switchClaimed = false;
  let pendingSettingsOpen: ControlUiInteractionHandle | null = null;
  let paletteHandle: ControlUiInteractionHandle | null = null;
  let flushInFlight = false;
  let retryBackoffActive = false;

  // A title change rewrites the address of the chat that is already open.
  const rewritesOpenChat = (prevPath: string, nextPath: string): boolean => {
    const sessionKey = peekSessionNavigationKey(gateway, nextPath);
    const open = router.getState().matches?.find((match) => match.location.pathname === prevPath);
    // SAFETY: Only session routes carry a session key; other route data leaves it undefined.
    const data = open?.data as { sessionKey?: string } | undefined;
    return sessionKey !== undefined && data?.sessionKey === sessionKey;
  };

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

  const detachCollection = (clearQueue: boolean): void => {
    if (!detachActive) {
      if (clearQueue) {
        queue.length = 0;
        retryBackoffActive = false;
      }
      return;
    }
    const cleanup = detachActive;
    detachActive = null;
    cleanup();
    if (clearQueue) {
      queue.length = 0;
      retryBackoffActive = false;
    }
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
    const requestRevision = lastRevision;
    flushInFlight = true;
    void snapshot.client
      .request(CONTROL_UI_INTERACTIONS_METHOD, { samples })
      .then(() => {
        if (requestRevision === lastRevision) {
          retryBackoffActive = false;
        }
      })
      .catch((error: unknown) => {
        if (isDiagnosticsDisabledError(error)) {
          serverDisabled = true;
          detachCollection(true);
          return;
        }
        if (
          isRetryableRefusalError(error) &&
          !disposed &&
          !serverDisabled &&
          requestRevision === lastRevision
        ) {
          retryBackoffActive = true;
          const available = Math.max(0, MAX_QUEUED_SAMPLES - queue.length);
          if (available > 0) {
            queue.unshift(...samples.slice(Math.max(0, samples.length - available)));
          }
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
    if (!retryBackoffActive && queue.length >= FLUSH_BATCH_THRESHOLD) {
      flush();
    }
  };

  const abandonAllInFlight = (): void => {
    const now = performance.now();
    const entries = [...activeInFlight];
    activeInFlight.clear();
    for (const entry of entries) {
      entry.cancel();
      recordSample(entry.interaction, "abandoned", Math.max(0, now - entry.startedAtMs));
    }
    if (appOpenPending) {
      appOpenPending = false;
      appOpenConsumed = true;
      recordSample("app_open", "abandoned", Math.max(0, now - bootStartedAtMs));
    }
    pendingSwitch = null;
    pendingSettingsOpen = null;
    paletteHandle = null;
    pendingSends.clear();
  };

  const createHandle = (
    interaction: ControlUiInteractionName,
    startedAtMs: number,
    onRetire?: () => void,
    epoch = visibilityEpoch,
  ): ControlUiInteractionHandle | null => {
    if (disposed || !active || epoch !== visibilityEpoch || isDocumentHidden()) {
      return null;
    }
    let settled = false;
    const entry: InFlightEntry = {
      interaction,
      startedAtMs,
      cancel: () => {
        settled = true;
        onRetire?.();
      },
    };
    activeInFlight.add(entry);
    return {
      finish: (outcome: ControlUiInteractionOutcome) => {
        if (settled || disposed || !active || epoch !== visibilityEpoch || isDocumentHidden()) {
          return;
        }
        settled = true;
        onRetire?.();
        schedulePaint(epoch, () => {
          activeInFlight.delete(entry);
          recordSample(interaction, outcome, Math.max(0, performance.now() - startedAtMs));
        });
      },
      cancel: () => {
        if (settled) {
          return;
        }
        settled = true;
        activeInFlight.delete(entry);
        onRetire?.();
      },
    };
  };

  const markInitialPresentation = (): void => {
    initialPresentationSeen = true;
  };

  const onDocumentVisibilityChange = (): void => {
    if (isDocumentHidden()) {
      if (active) {
        abandonAllInFlight();
        flush();
      }
      visibilityEpoch += 1;
      appOpenConsumed = true;
      appOpenPending = false;
      reconnectStartedAtMs = null;
      cancelPendingRafs();
    }
  };
  const stopDocumentVisibility = listen(document, "visibilitychange", onDocumentVisibilityChange);

  const attachCollection = (): void => {
    if (active || disposed) {
      return;
    }
    active = true;

    let lastPath = readRouterPathname(router);
    let lastRouteId = lastPath ? routeIdFromPath(lastPath, basePath) : null;
    let lastSessionRouteKey = resolveChatSessionRouteKey(lastPath, basePath);

    const collector: ActiveCollector = {
      begin: (interaction, startedAtMs = performance.now()) =>
        createHandle(interaction, startedAtMs),
      registerSend: (runId, startedAtMs) => {
        if (!active || isDocumentHidden() || !runId) {
          return;
        }
        const existing = pendingSends.get(runId);
        if (existing) {
          existing.handle.cancel();
          pendingSends.delete(runId);
        }
        if (pendingSends.size >= MAX_PENDING_SENDS) {
          const oldestKey = pendingSends.keys().next().value;
          if (oldestKey !== undefined) {
            pendingSends.get(oldestKey)?.handle.cancel();
            pendingSends.delete(oldestKey);
          }
        }
        let currentRunId = runId;
        const handle = createHandle("send", startedAtMs, () => {
          if (pendingSends.get(currentRunId)?.handle === handle) {
            pendingSends.delete(currentRunId);
          }
        });
        if (handle) {
          const record = {
            handle,
            setKey: (next: string) => {
              if (pendingSends.get(currentRunId) === record) {
                pendingSends.delete(currentRunId);
              }
              currentRunId = next;
              pendingSends.set(next, record);
            },
          };
          pendingSends.set(runId, record);
        }
      },
      getSend: (runId) => pendingSends.get(runId)?.handle ?? null,
      rekeySend: (oldRunId, newRunId) => {
        if (!oldRunId || !newRunId || oldRunId === newRunId) {
          return;
        }
        pendingSends.get(oldRunId)?.setKey(newRunId);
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
        if (switchClaimed) {
          return null;
        }
        switchClaimed = true;
        return pendingSwitch;
      },
      claimSettingsOpen: () => {
        const handle = pendingSettingsOpen;
        pendingSettingsOpen = null;
        return handle;
      },
      onPaletteOpen: () => {
        if (!active || isDocumentHidden() || paletteHandle !== null) {
          return;
        }
        paletteHandle = createHandle("search_palette", performance.now(), () => {
          paletteHandle = null;
        });
      },
      onPaletteCancel: () => {
        const handle = paletteHandle;
        paletteHandle = null;
        handle?.cancel();
      },
      onPaletteVisible: () => {
        const handle = paletteHandle;
        paletteHandle = null;
        handle?.finish("ok");
      },
    };
    activeCollector = collector;

    const unsubscribeRouter = router.subscribe(() => {
      const nextPath = readRouterPathname(router);
      const nextRouteId = nextPath ? routeIdFromPath(nextPath, basePath) : null;
      const nextSessionRouteKey = resolveChatSessionRouteKey(nextPath, basePath);
      const prevPath = lastPath;
      const prevRouteId = lastRouteId;
      const prevSessionRouteKey = lastSessionRouteKey;
      lastPath = nextPath;
      lastRouteId = nextRouteId;
      lastSessionRouteKey = nextSessionRouteKey;

      if (nextPath === prevPath) {
        return;
      }

      if (appOpenPending) {
        if (!prevPath && nextPath) {
          if (!isPresentationTimedInitialRoute(nextRouteId)) {
            appOpenPending = false;
            appOpenConsumed = true;
            if (!isDocumentHidden()) {
              createHandle("app_open", bootStartedAtMs)?.finish("ok");
            }
          }
        } else if (prevPath) {
          appOpenPending = false;
          appOpenConsumed = true;
        }
      }

      if (
        nextSessionRouteKey !== prevSessionRouteKey &&
        !(nextSessionRouteKey && rewritesOpenChat(prevPath, nextPath))
      ) {
        pendingSwitch?.cancel();
        pendingSwitch = null;
        switchClaimed = false;
        if (prevSessionRouteKey && nextSessionRouteKey && !isDocumentHidden()) {
          pendingSwitch = createHandle("switch_session", performance.now());
        }
      }

      if (nextRouteId !== prevRouteId) {
        pendingSettingsOpen?.cancel();
        pendingSettingsOpen = null;
        if (
          prevPath &&
          nextRouteId &&
          SETTINGS_TIMED_ROUTE_IDS.has(nextRouteId) &&
          !isDocumentHidden()
        ) {
          pendingSettingsOpen = createHandle("settings_open", performance.now());
        }
      }
    });

    const flushTimer = setInterval(() => {
      flush();
    }, FLUSH_INTERVAL_MS);

    detachActive = () => {
      abandonAllInFlight();
      flush();
      active = false;
      visibilityEpoch += 1;
      if (activeCollector === collector) {
        activeCollector = null;
      }
      unsubscribeRouter();
      clearInterval(flushTimer);
      cancelPendingRafs();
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
      detachCollection(true);
      hadConnected = false;
      reconnectStartedAtMs = null;
    }

    const eligible = isEligible(snapshot);
    if (!eligible) {
      if (active) {
        const transientDisconnect =
          !serverDisabled &&
          isDocumentGateway() &&
          (snapshot.phase === "reconnecting" ||
            snapshot.phase === "offline" ||
            snapshot.phase === "connecting");
        detachCollection(!transientDisconnect);
      }
      if (snapshot.phase === "connected") {
        const currentPath = readRouterPathname(router);
        const currentRouteId = currentPath ? routeIdFromPath(currentPath, basePath) : null;
        if (currentPath && !isPresentationTimedInitialRoute(currentRouteId)) {
          initialPresentationSeen = true;
        }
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
          if (!currentPath || isPresentationTimedInitialRoute(currentRouteId)) {
            appOpenPending = true;
          } else {
            appOpenConsumed = true;
            createHandle("app_open", bootStartedAtMs)?.finish("ok");
          }
        }
      } else if (reconnectStartedAtMs !== null) {
        const started = reconnectStartedAtMs;
        reconnectStartedAtMs = null;
        createHandle("reconnect", started)?.finish("ok");
      } else {
        hadConnected = true;
      }
    }
  };

  const onAppOpenClaim = (): void => {
    syncGatewayState();
    markInitialPresentation();
  };
  onAppOpenClaimAttempt = onAppOpenClaim;

  const unsubscribeGateway = gateway.subscribe(syncGatewayState);
  syncGatewayState();

  return () => {
    if (onAppOpenClaimAttempt === onAppOpenClaim) {
      onAppOpenClaimAttempt = null;
    }
    stopDocumentVisibility();
    unsubscribeGateway();
    detachCollection(true);
    disposed = true;
  };
}
