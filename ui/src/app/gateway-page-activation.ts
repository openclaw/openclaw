import { probeGatewayReachability } from "../api/gateway-browser-socket.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { listen } from "../lib/reactive/listener.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";
import { refreshControlUiServiceWorker } from "./sw-refresh.ts";

export function startGatewayPageActivation(
  gateway: {
    readonly snapshot: Pick<
      ApplicationGatewaySnapshot,
      "phase" | "restartPending" | "suspensionPhase" | "lastErrorCode" | "reconnectAt"
    > & {
      readonly client: Pick<
        GatewayBrowserClient,
        "needsWakeReconnect" | "needsReachabilityReconnect" | "checkInboundSilence" | "gatewayUrl"
      > | null;
    };
    connect: () => void;
    subscribe: (listener: () => void) => () => void;
  },
  documentTarget: Document,
  windowTarget: Window,
): () => void {
  let disposed = false;
  let queued = false;
  let forceRecovery = false;
  let refreshWorker = false;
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
    (gateway.snapshot.lastErrorCode !== "GATEWAY_BUSY" || failedProbes > 0) &&
    gateway.snapshot.client !== null;
  const clearProbe = () => {
    clearTimeout(probeTimer);
    probeTimer = undefined;
    probe?.abort();
    probe = null;
  };
  const probeDelay = () =>
    failedProbes < 8
      ? 750 + Math.random() * 250
      : (failedProbes === 8 ? 2_000 : 4_000) + Math.random() * 1_000;
  const syncProbe = (delayMs = probeDelay()) => {
    if (gateway.snapshot.phase === "connected") {
      failedProbes = 0;
    }
    if (!shouldProbe()) {
      clearProbe();
    } else if (probeTimer === undefined && !probe) {
      probeTimer = setTimeout(() => void checkReachability(), delayMs);
    }
  };
  const checkReachability = async () => {
    probeTimer = undefined;
    const client = gateway.snapshot.client;
    if (!shouldProbe() || !client) {
      return;
    }
    const checkedAtMs = Date.now();
    if (client.needsReachabilityReconnect) {
      const controller = new AbortController();
      probe = controller;
      const timeout = setTimeout(() => controller.abort(), 1_500);
      try {
        const reachable =
          (await probeGatewayReachability(client.gatewayUrl, controller.signal)) === "live";
        if (!reachable && probe === controller) {
          failedProbes = Math.min(9, failedProbes + 1);
        }
        if (
          reachable &&
          (failedProbes > 0 || gateway.snapshot.reconnectAt === undefined) &&
          !controller.signal.aborted &&
          shouldProbe() &&
          gateway.snapshot.client === client &&
          client.needsReachabilityReconnect
        ) {
          failedProbes = 0;
          gateway.connect();
        }
      } finally {
        clearTimeout(timeout);
        if (probe === controller) {
          probe = null;
        }
      }
    }
    syncProbe(Math.max(0, probeDelay() - (Date.now() - checkedAtMs)));
  };

  const schedule = (force: boolean, refreshesWorker = true) => {
    if (documentTarget.visibilityState === "hidden") {
      return;
    }
    forceRecovery ||= force;
    refreshWorker ||= refreshesWorker;
    if (queued) {
      return;
    }
    queued = true;
    queueMicrotask(() => {
      queued = false;
      const forceQueuedRecovery = forceRecovery;
      forceRecovery = false;
      const refreshQueuedWorker = refreshWorker;
      refreshWorker = false;
      if (disposed || documentTarget.visibilityState === "hidden") {
        return;
      }
      const { client } = gateway.snapshot;
      failedProbes = Math.min(failedProbes, 1);
      clearTimeout(probeTimer);
      probeTimer = undefined;
      if (client && recoveryAllowed()) {
        if (forceQueuedRecovery || client.needsWakeReconnect) {
          gateway.connect();
        } else {
          client.checkInboundSilence(true);
        }
      }
      syncProbe(0);
      if (!refreshQueuedWorker) {
        return;
      }
      void refreshControlUiServiceWorker().catch((error: unknown) => {
        console.warn("OpenClaw service worker refresh failed after page activation.", error);
      });
    });
  };
  const onVisibilityChange = () => {
    syncProbe();
    if (documentTarget.visibilityState === "hidden") {
      wasHidden = true;
      return;
    }
    if (wasHidden) {
      wasHidden = false;
      schedule(false);
    }
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      schedule(true);
    }
  };
  const onOnline = () => schedule(false);
  const onFocus = () => schedule(false, false);

  const stops = [
    listen(documentTarget, "visibilitychange", onVisibilityChange),
    listen(windowTarget, "pageshow", onPageShow),
    listen(windowTarget, "online", onOnline),
    listen(windowTarget, "focus", onFocus),
    gateway.subscribe(() => syncProbe()),
  ];
  syncProbe();
  return () => {
    disposed = true;
    clearProbe();
    stops.forEach((stop) => stop());
  };
}
