import { ConnectErrorDetailCodes } from "@openclaw/gateway-client/browser";
import { startGatewayProbe } from "../api/gateway-browser-socket.ts";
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
        | "needsWakeReconnect"
        | "needsReachabilityReconnect"
        | "awaitingControlUiUpgrade"
        | "checkInboundSilence"
        | "gatewayUrl"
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
  const visible = () => documentTarget.visibilityState === "visible";
  let wasVisible = visible();
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let probe: ReturnType<typeof startGatewayProbe> | null = null;
  let failedProbes = 0;
  let owner: typeof gateway.snapshot.client = null;
  let reconnectAt: number | undefined;
  let openingProtected = false;

  const recoveryAllowed = (poll = false) => {
    const { phase, restartPending, suspensionPhase, lastErrorCode } = gateway.snapshot;
    if (
      disposed ||
      !visible() ||
      restartPending ||
      (suspensionPhase && suspensionPhase !== "accepting")
    ) {
      return false;
    }
    if (phase !== "connecting" && phase !== "reconnecting") {
      return !poll && phase === "connected";
    }
    // A reachable host says nothing about an access policy refresh. Leave this
    // retry to the protocol even if the page adopted the client after scheduling.
    if (lastErrorCode === ConnectErrorDetailCodes.OPERATOR_ACCESS_DENIED) {
      return false;
    }
    return (
      !poll ||
      (!openingProtected &&
        owner !== null &&
        (lastErrorCode !== "GATEWAY_BUSY" || failedProbes > 0))
    );
  };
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
    const { client, phase, reconnectAt: nextRetry } = gateway.snapshot;
    const reset = owner !== client || phase === "connected";
    if (reset) {
      failedProbes = 0;
    }
    if (reset || reconnectAt !== nextRetry) {
      owner = client;
      reconnectAt = nextRetry;
      openingProtected = false;
      clearProbe();
    }
    if (!recoveryAllowed(true)) {
      clearProbe();
    } else if (probeTimer === undefined && !probe) {
      probeTimer = setTimeout(() => void checkReachability(), delayMs);
    }
  };
  const checkReachability = async () => {
    probeTimer = undefined;
    const client = owner;
    const checkedAtMs = Date.now();
    if (recoveryAllowed(true) && client?.needsReachabilityReconnect) {
      const check = startGatewayProbe(client.gatewayUrl, 1_500);
      probe = check;
      const reachable = (await check.result) === "live";
      if (probe !== check) {
        return;
      }
      probe = null;
      if (
        client === gateway.snapshot.client &&
        recoveryAllowed(true) &&
        client.needsReachabilityReconnect
      ) {
        if (reachable && (failedProbes > 0 || reconnectAt === undefined)) {
          if (client.awaitingControlUiUpgrade && failedProbes === 0) {
            return syncProbe(30_000);
          }
          gateway.connect();
          openingProtected = true;
        } else if (!reachable) {
          failedProbes = Math.min(9, failedProbes + 1);
        }
      }
    }
    syncProbe(Math.max(0, probeDelay() - (Date.now() - checkedAtMs)));
  };

  const schedule = (force: boolean, refreshesWorker = true) => {
    if (!visible()) {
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
      if (disposed || !visible()) {
        return;
      }
      const { client } = gateway.snapshot;
      failedProbes = Math.min(failedProbes, 1);
      clearTimeout(probeTimer);
      probeTimer = undefined;
      if (client && recoveryAllowed()) {
        if (forceQueuedRecovery || (client.needsWakeReconnect && reconnectAt === undefined)) {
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
    const previous = wasVisible;
    wasVisible = visible();
    if (!previous && wasVisible) {
      schedule(false);
    } else if (previous && !wasVisible) {
      gateway.snapshot.client?.checkInboundSilence();
    }
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      schedule(true);
    }
  };
  const stops = [
    listen(documentTarget, "visibilitychange", onVisibilityChange),
    listen(windowTarget, "pageshow", onPageShow),
    listen(windowTarget, "offline", () => {
      if (owner?.awaitingControlUiUpgrade) {
        clearProbe();
        openingProtected = false;
        failedProbes = 1;
        syncProbe();
      }
    }),
    listen(windowTarget, "online", () => schedule(false)),
    listen(windowTarget, "focus", () => schedule(false, false)),
    gateway.subscribe(() => syncProbe()),
  ];
  syncProbe();
  return () => {
    disposed = true;
    clearProbe();
    stops.forEach((stop) => stop());
  };
}
