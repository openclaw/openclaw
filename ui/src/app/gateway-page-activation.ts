import { probeGatewayReachability } from "../api/gateway-browser-socket.ts";
import { recordGatewayRecovery } from "../api/gateway-recovery-trace.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { ApplicationGatewayConnectOptions, ApplicationGatewaySnapshot } from "./gateway.ts";
import { refreshControlUiServiceWorker } from "./sw-refresh.ts";

/** Revalidates suspended tabs and lost transports through the application owner. */
export function startGatewayPageActivation(
  gateway: {
    readonly snapshot: Pick<
      ApplicationGatewaySnapshot,
      "phase" | "restartPending" | "suspensionPhase" | "lastErrorCode" | "reconnectAt"
    > & {
      readonly client:
        | (Pick<
            GatewayBrowserClient,
            | "needsWakeReconnect"
            | "needsReachabilityReconnect"
            | "checkInboundSilence"
            | "gatewayUrl"
          > &
            Partial<Pick<GatewayBrowserClient, "connectionGeneration" | "needsOverdueRetry">>)
        | null;
    };
    connect: (options?: ApplicationGatewayConnectOptions) => void;
    subscribe: (listener: () => void) => () => void;
  },
  documentTarget: Document,
  windowTarget: Window,
): () => void {
  let disposed = false;
  let queued = false;
  let forceRecovery = false;
  let refreshWorker = false;
  let recoveryEdge = false;
  let blurred = false;
  let wasHidden = documentTarget.visibilityState === "hidden";
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let probe: AbortController | null = null;
  let failedProbes = 0;

  const recoveryAllowed = () => {
    const { phase, restartPending, suspensionPhase } = gateway.snapshot;
    return (
      !disposed &&
      documentTarget.visibilityState === "visible" &&
      !["stopped", "offline", "reload-required", "starting"].includes(phase) &&
      !restartPending &&
      (!suspensionPhase || suspensionPhase === "accepting")
    );
  };
  const shouldProbe = () =>
    recoveryAllowed() &&
    ["connecting", "reconnecting"].includes(gateway.snapshot.phase) &&
    // A failed upgrade's health probe can straddle link restoration and infer
    // busy from the now-live endpoint. Prior unreachable evidence allows one retry.
    (gateway.snapshot.lastErrorCode !== "GATEWAY_BUSY" || failedProbes > 0) &&
    gateway.snapshot.client !== null;
  const clearProbe = () => {
    clearTimeout(probeTimer);
    probeTimer = undefined;
    probe?.abort();
    probe = null;
  };
  // Short interruptions get a fast recovery window. Sustained failures back off
  // to one health check per 4–5 seconds without resetting transport backoff.
  const probeDelay = () =>
    failedProbes < 8
      ? 750 + Math.random() * 250
      : (failedProbes === 8 ? 2_000 : 4_000) + Math.random() * 1_000;
  const syncProbe = (delayMs = probeDelay(), edge = false) => {
    if (gateway.snapshot.phase === "connected") {
      failedProbes = 0;
    }
    if (!shouldProbe()) {
      clearProbe();
    } else if (probeTimer === undefined && !probe) {
      // Independent tabs and each retry draw a new interval; no shared restore edge.
      probeTimer = setTimeout(() => void checkReachability(edge), delayMs);
    }
  };
  const checkReachability = async (edge: boolean) => {
    probeTimer = undefined;
    const client = gateway.snapshot.client;
    if (!shouldProbe() || !client) {
      return;
    }
    const checkedAtMs = Date.now();
    if (client.needsReachabilityReconnect) {
      const generation = client.connectionGeneration;
      const controller = new AbortController();
      probe = controller;
      const timeout = setTimeout(() => controller.abort(), 5_000);
      try {
        const reachable =
          (await probeGatewayReachability(client.gatewayUrl, controller.signal)) === "live";
        if (!reachable && probe === controller) {
          failedProbes = Math.min(9, failedProbes + 1);
        }
        if (
          reachable &&
          (edge || failedProbes > 0 || gateway.snapshot.reconnectAt === undefined) &&
          !controller.signal.aborted &&
          shouldProbe() &&
          gateway.snapshot.client === client &&
          client.connectionGeneration === generation &&
          client.needsReachabilityReconnect
        ) {
          // A stale opening can recover; only restored reachability may cut short backoff.
          failedProbes = 0;
          gateway.connect({ closeInitiator: "stale-replace" });
        }
      } finally {
        clearTimeout(timeout);
        if (probe === controller) {
          probe = null;
        }
      }
    }
    // Fetch time belongs inside the interval, including an outage's abort timeout.
    syncProbe(Math.max(0, probeDelay() - (Date.now() - checkedAtMs)));
  };

  let retryWatchdog: ReturnType<typeof setTimeout> | undefined;
  const syncRetryWatchdog = () => {
    clearTimeout(retryWatchdog);
    const { client, phase, reconnectAt } = gateway.snapshot;
    if (
      !recoveryAllowed() ||
      !client ||
      !["connecting", "reconnecting"].includes(phase) ||
      reconnectAt === undefined
    ) {
      return;
    }
    const generation = client.connectionGeneration;
    retryWatchdog = setTimeout(
      () => {
        if (
          recoveryAllowed() &&
          gateway.snapshot.client === client &&
          gateway.snapshot.reconnectAt === reconnectAt &&
          client.connectionGeneration === generation &&
          client.needsOverdueRetry
        ) {
          recordGatewayRecovery("retry-overdue");
          gateway.connect({ closeInitiator: "retry-overdue" });
        }
      },
      Math.max(0, reconnectAt - Date.now() + 1_000),
    );
  };

  const schedule = (force: boolean, refreshesWorker = true, edge = false) => {
    if (documentTarget.visibilityState === "hidden") {
      return;
    }
    recoveryEdge ||= edge;
    forceRecovery ||= force;
    refreshWorker ||= refreshesWorker;
    if (queued) {
      return;
    }
    const queuedClient = gateway.snapshot.client;
    const queuedGeneration = queuedClient?.connectionGeneration;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      const edgeQueued = recoveryEdge;
      recoveryEdge = false;
      const forceQueuedRecovery = forceRecovery;
      forceRecovery = false;
      const refreshQueuedWorker = refreshWorker;
      refreshWorker = false;
      if (disposed || documentTarget.visibilityState === "hidden") {
        return;
      }
      const { client } = gateway.snapshot;
      failedProbes = Math.min(failedProbes, 1);
      if (edgeQueued) {
        clearProbe();
      } else {
        clearTimeout(probeTimer);
        probeTimer = undefined;
      }
      if (
        client &&
        client === queuedClient &&
        client.connectionGeneration === queuedGeneration &&
        recoveryAllowed()
      ) {
        if (forceQueuedRecovery || client.needsWakeReconnect) {
          // Replacing the client retires Safari's ghost socket synchronously. A
          // socket close would depend on the suspended transport firing `close`.
          gateway.connect({ closeInitiator: "page-lifecycle" });
        } else {
          // A socket that died while the app was away still looks open until it fails to answer.
          client.checkInboundSilence(true);
        }
      }
      syncProbe(
        0,
        edgeQueued && client === queuedClient && client?.connectionGeneration === queuedGeneration,
      );
      if (!refreshQueuedWorker) {
        return;
      }
      void refreshControlUiServiceWorker().catch((error: unknown) => {
        console.warn("OpenClaw service worker refresh failed after page activation.", error);
      });
    });
  };
  const onVisibilityChange = () => {
    recordGatewayRecovery(documentTarget.visibilityState === "hidden" ? "hidden" : "visible");
    syncProbe();
    syncRetryWatchdog();
    if (documentTarget.visibilityState === "hidden") {
      wasHidden = true;
      return;
    }
    if (wasHidden) {
      wasHidden = false;
      schedule(false, true, true);
    }
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      schedule(true, true, true);
    }
  };
  const onOnline = () => {
    recordGatewayRecovery("online");
    schedule(false, true, true);
  };
  // Returning from another app leaves the window "visible", so focus is the
  // only return signal. Skip the service-worker update fetch on app switches.
  const onFocus = () => {
    const returning = blurred;
    blurred = false;
    if (returning && documentTarget.visibilityState === "visible") {
      recordGatewayRecovery("visible");
    }
    schedule(false, false, returning);
  };

  const stops = [
    listen(documentTarget, "visibilitychange", onVisibilityChange),
    listen(windowTarget, "pageshow", onPageShow),
    listen(windowTarget, "online", onOnline),
    listen(windowTarget, "offline", () => schedule(false, true, true)),
    listen(windowTarget, "blur", () => {
      blurred = true;
    }),
    listen(windowTarget, "focus", onFocus),
    gateway.subscribe(() => {
      syncProbe();
      syncRetryWatchdog();
    }),
  ];
  syncProbe();
  syncRetryWatchdog();
  return () => {
    disposed = true;
    clearProbe();
    clearTimeout(retryWatchdog);
    stops.forEach((stop) => stop());
  };
}
