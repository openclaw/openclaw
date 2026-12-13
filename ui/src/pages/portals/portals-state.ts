import type {
  ClosedPermanentPortal,
  EnvironmentSummary,
  PortalCloseResult,
  PortalListResult,
  PortalSummary,
  UiPortalPresentation,
} from "@openclaw/gateway-protocol";
import { onCleanup, onSettled } from "solid-js";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { createGatewayConnectionLifecycle } from "../../lib/gateway-connection-lifecycle.ts";
import { isLocalPortalHostname } from "../../lib/gateway-locality.ts";
import { canCallGatewayMethod, isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import {
  findClosedPermanentPortal,
  findPortal,
  portalPinKey,
  portalSidebarEntry,
} from "../../lib/portals/portal-directory.ts";
import { projectMutableSource } from "../../lib/reactive/projection.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { rememberSectionLocation, sectionLocation } from "../../lib/section-navigation.ts";
import { probePortalReachable, type PortalReachability } from "./portal-reachability.ts";
import { portalsRouteSearch, readPortalsRoute } from "./portals-route-search.ts";

export type PortalsPresentation = {
  embedded: boolean;
  presented: boolean;
  requestedPortalId: string | null;
  requestedEnvironmentId: string | null;
  /** Portals page route selection (`?portal=`); the side panel uses `requestedPortalId`. */
  routePortalId: string | null;
  /** Portals page route asks to fill the content area with `routePortalId` (`&view=expanded`). */
  expanded: boolean;
};
type PortalProbeState = {
  key: string;
  status: "probing" | "ingress-required" | "new-tab-required" | PortalReachability;
  result: Promise<void>;
};

export function createPortals(
  context: ApplicationContext,
  presentation: () => PortalsPresentation,
) {
  let active = true;
  let presentationPending = false;
  let restoreLanding = true;
  let presentationLifetime = Promise.withResolvers<void>();
  let listLifetime = Promise.withResolvers<void>();
  function retirePresentation() {
    presentationLifetime.resolve();
    presentationLifetime = Promise.withResolvers<void>();
  }
  const snapshotPresentation = (): PortalsPresentation => {
    const current = presentation();
    return {
      embedded: current.embedded,
      presented: current.presented,
      requestedPortalId: current.requestedPortalId,
      requestedEnvironmentId: current.requestedEnvironmentId,
      routePortalId: current.routePortalId,
      expanded: current.expanded,
    };
  };
  let previousPresentation = snapshotPresentation();
  // Selection and pending facts are synchronous admission state; Solid only projects them.
  const state: {
    portals: PortalSummary[];
    /** Config-declared portals an operator closed; each offers Reopen. */
    closedPermanent: ClosedPermanentPortal[];
    /** The closed permanent portal being reopened, by config name. */
    reopeningName: string | null;
    reopenFailure: string | null;
    selectedPortalId: string | null;
    loading: boolean;
    loaded: boolean;
    previewEpoch: number;
    listReady: boolean;
    listRead: { result: Promise<void> };
    error: string | null;
    closeFailures: Map<string, string>;
    closingPortalIds: Set<string>;
    portalProbeState: PortalProbeState | null;
    pendingEnvironment: EnvironmentSummary | null;
    environmentRead: { result: Promise<void> };
    environmentFailure: { environmentId: string; message: string } | null;
    connected: boolean;
    pendingEnvironmentId: string | null;
    portalListSupported: boolean;
    canReadPortalState: boolean;
    canClosePortal: boolean;
    canOpenPortal: boolean;
    /** The rail's pins; a portal pin is one of these entries. */
    sidebarEntries: readonly string[];
  } = {
    portals: [],
    closedPermanent: [],
    reopeningName: null,
    reopenFailure: null,
    selectedPortalId: null,
    loading: false,
    loaded: false,
    previewEpoch: 1,
    listReady: false,
    listRead: { result: Promise.resolve() },
    error: null,
    closeFailures: new Map(),
    closingPortalIds: new Set(),
    portalProbeState: null,
    pendingEnvironment: null,
    environmentRead: { result: Promise.resolve() },
    environmentFailure: null,
    sidebarEntries: context.navigation.snapshot.sidebarEntries,
    get connected() {
      return context.gateway.snapshot.phase === "connected";
    },
    get pendingEnvironmentId() {
      return presentation().requestedPortalId ? null : presentation().requestedEnvironmentId;
    },
    get portalListSupported() {
      return isGatewayMethodAdvertised(context.gateway.snapshot ?? {}, "portal.list") !== false;
    },
    get canReadPortalState() {
      return canCallGatewayMethod(
        context.gateway.snapshot,
        state.pendingEnvironmentId ? "environments.status" : "portal.list",
        "operator.read",
        { requireAdvertisement: false },
      );
    },
    get canClosePortal() {
      return canCallGatewayMethod(context.gateway.snapshot, "portal.close", "operator.write");
    },
    get canOpenPortal() {
      return canCallGatewayMethod(context.gateway.snapshot, "portal.open", "operator.write");
    },
  };
  let presentationRequest: { requestId: string; portalId?: string } | null = null;
  let environmentLoading = false;
  const environmentPoll = useVisiblePoll(2_000, () => void loadPendingEnvironment());
  let publish = () => {};
  const portalProbeCache = new Map<string, PortalReachability>();
  const lifecycle = createGatewayConnectionLifecycle(context.gateway.snapshot);
  let client = context.gateway.snapshot.client;
  let presentationScope = gatewayPresentationScope(context.gateway);
  const projection = projectMutableSource(state, (value) => value);
  publish = projection.publish;
  // Connection receipts retire portal requests, probes, and presentation acknowledgements before reconnect.
  const stopGateway = context.gateway.subscribe((value) => {
    const nextPresentationScope = gatewayPresentationScope(context.gateway);
    const identityChanged = client !== value.client || presentationScope !== nextPresentationScope;
    client = value.client;
    presentationScope = nextPresentationScope;
    const changed = lifecycle.transition(value);
    if (
      identityChanged ||
      (value.phase === "connected" && (!state.canReadPortalState || !state.portalListSupported))
    ) {
      if (!changed) {
        lifecycle.invalidate();
      }
      resetGatewayState();
    } else if (changed) {
      retireGatewayRequests();
    }
    if ((changed || identityChanged) && value.phase === "connected") {
      void loadPresentation();
    }
    notify();
  });
  const stopNavigation = context.navigation.subscribe((snapshot) => {
    state.sidebarEntries = snapshot.sidebarEntries;
    notify();
  });
  const stopEvents = context.gateway.subscribeEvents((event) => {
    if (state.connected && event.event === "portal.changed") {
      void loadPresentation();
    }
  });
  onCleanup(() => {
    active = false;
    stopGateway();
    stopEvents();
    stopNavigation();
    lifecycle.dispose();
    resetGatewayState();
  });
  onSettled(() => {
    if (state.connected) {
      void loadPresentation();
    }
  });
  function pollEnvironment(enabled: boolean) {
    if (enabled) {
      environmentPoll.start();
    } else {
      environmentPoll.stop();
    }
  }

  function notify() {
    // Consume presentation receipts synchronously, before rendering observes the transition.
    reportPresentation();
    publish();
  }

  function reportPresentation() {
    const request = presentationRequest;
    if (!request || !state.connected || !presentation().presented) {
      return;
    }
    const portalId = request.portalId ?? state.selectedPortalId ?? undefined;
    let outcome: Pick<UiPortalPresentation, "status" | "reason"> | undefined;
    if (!state.canReadPortalState) {
      outcome = { status: "blocked", reason: "access-required" };
    } else if (state.pendingEnvironmentId && !request.portalId) {
      outcome = { status: "unverified", reason: "waiting-for-app" };
    } else if (
      !state.loaded ||
      state.loading ||
      (request.portalId && presentation().requestedPortalId !== request.portalId)
    ) {
      return;
    } else {
      const portal = state.portals.find((entry) => entry.id === portalId);
      if (!portal || state.error) {
        outcome = { status: "blocked", reason: "portal-unavailable" };
      } else if (!portal.url || !portal.tokenQuery) {
        outcome = { status: "blocked", reason: "access-required" };
      } else if (state.portalProbeState?.key === `${portal.id}\u0000${portal.url}`) {
        switch (state.portalProbeState.status) {
          case "probing":
            return;
          case "ingress-required":
            outcome = { status: "blocked", reason: "remote-ingress-required" };
            break;
          case "new-tab-required":
            outcome = {
              status: "new-tab-required",
              reason: "new-tab-required",
            };
            break;
          case "unreachable":
            outcome = { status: "blocked", reason: "network-unreachable" };
            break;
          // An opaque fetch can reach a proxy waiting/error page. Neither this
          // nor iframe load proves the application rendered or is usable.
          case "reachable":
            outcome = { status: "unverified", reason: "network-reachable" };
            break;
          case "blocked":
            outcome = { status: "unverified", reason: "probe-blocked" };
            break;
        }
      }
    }
    if (!outcome) {
      return;
    }
    presentationRequest = null;
    void context.gateway.snapshot.client
      ?.request("ui.command.result", {
        requestId: request.requestId,
        presentation: { ...(portalId ? { portalId } : {}), ...outcome },
      })
      .catch(() => {
        // Disconnects or expired requests leave the caller unverified; never
        // replay an old browser observation onto a replacement connection.
      });
  }

  function loadPresentation(): Promise<void> {
    return state.pendingEnvironmentId ? loadPendingEnvironment() : loadPortals();
  }

  async function loadPendingEnvironment(): Promise<void> {
    const environmentId = state.pendingEnvironmentId;
    const scope = lifecycle.capture();
    if (
      !environmentId ||
      !scope ||
      !state.canReadPortalState ||
      environmentLoading ||
      (presentation().embedded && !presentation().presented)
    ) {
      return;
    }
    const completion = Promise.withResolvers<void>();
    const read = {
      result: Promise.race([completion.promise, presentationLifetime.promise]),
    };
    state.environmentRead = read;
    const isCurrent = () =>
      lifecycle.isCurrent(scope) &&
      state.pendingEnvironmentId === environmentId &&
      state.environmentRead === read;
    environmentLoading = true;
    state.environmentFailure = null;
    notify();
    try {
      const environment = await scope.client.request<EnvironmentSummary>("environments.status", {
        environmentId,
      });
      if (!isCurrent()) {
        return;
      }
      if (environment.id !== environmentId) {
        throw new Error("Environment status returned a different target");
      }
      state.pendingEnvironment = environment;
      pollEnvironment(environment.status === "starting");
    } catch (error) {
      if (isCurrent()) {
        state.environmentFailure = {
          environmentId,
          message: formatUiError(error),
        };
        pollEnvironment(false);
      }
    } finally {
      if (isCurrent()) {
        environmentLoading = false;
      }
      completion.resolve();
      notify();
    }
  }

  function resetPendingEnvironment() {
    environmentLoading = false;
    state.environmentRead = { result: Promise.resolve() };
    state.pendingEnvironment = null;
    state.environmentFailure = null;
    pollEnvironment(false);
  }

  function resetGatewayState() {
    retireGatewayRequests();
    resetPendingEnvironment();
    state.previewEpoch += 1;
    state.portals = [];
    state.closedPermanent = [];
    state.reopenFailure = null;
    state.selectedPortalId = null;
    state.loaded = false;
    state.listReady = false;
    state.error = null;
    portalProbeCache.clear();
    state.closeFailures.clear();
    state.portalProbeState = null;
  }

  function retireGatewayRequests() {
    retirePresentation();
    listLifetime.resolve();
    listLifetime = Promise.withResolvers<void>();
    state.listRead = { result: Promise.resolve() };
    state.environmentRead = { result: Promise.resolve() };
    presentationRequest = null;
    environmentLoading = false;
    pollEnvironment(false);
    state.loading = false;
    state.closingPortalIds.clear();
    state.reopeningName = null;
    if (state.portalProbeState?.status === "probing") {
      state.portalProbeState = null;
    }
  }

  function applyPortalSet(
    portals: readonly PortalSummary[],
    closedPermanent: readonly ClosedPermanentPortal[] = state.closedPermanent,
  ) {
    const { embedded, routePortalId: previousAddress, requestedPortalId } = presentation();
    // Only a fresh landing restores the last choice. Wait for the list so an app removed
    // while this page was away cannot take over a bare /portals visit.
    let restoredAddress: string | null = null;
    if (restoreLanding && !embedded && !previousAddress) {
      const remembered = sectionLocation(context.gateway, "portals")?.options.search;
      const key = remembered ? readPortalsRoute({ search: remembered }).portalId : null;
      if (findPortal(portals, key) || findClosedPermanentPortal(closedPermanent, key)) {
        restoredAddress = key;
      }
    }
    restoreLanding = false;
    const previouslyOpen = findPortal(state.portals, previousAddress ?? state.selectedPortalId);
    const closedCurrent =
      !embedded &&
      previouslyOpen &&
      !previouslyOpen.permanent &&
      state.closingPortalIds.has(previouslyOpen.id) &&
      !findPortal(portals, previouslyOpen.id);
    state.portals = [...portals];
    state.closedPermanent = [...closedPermanent];
    const previousPortalId = state.selectedPortalId;
    const routePortalId = closedCurrent ? null : (previousAddress ?? restoredAddress);
    // A deep link selects exactly one app, including when that app is closed or gone.
    const selectedPortalId = state.pendingEnvironmentId
      ? null
      : (requestedPortalId ??
        (routePortalId
          ? findPortal(portals, routePortalId)?.id
          : (portals.find((portal) => portal.id === previousPortalId)?.id ?? portals[0]?.id)) ??
        null);
    state.selectedPortalId = selectedPortalId;
    state.loaded = true;
    state.error = null;
    const selectedPortal = portals.find((portal) => portal.id === selectedPortalId);
    if (!embedded) {
      const closed = findClosedPermanentPortal(closedPermanent, routePortalId);
      const key = selectedPortal ? portalPinKey(selectedPortal) : closed ? routePortalId : null;
      const search = portalsRouteSearch({ portalId: key, expanded: false });
      if (key || !routePortalId) {
        rememberSectionLocation(
          context.gateway,
          "portals",
          key ? { route: "portals", options: { search } } : null,
        );
      }
      if (closedCurrent || restoredAddress) {
        context.replace("portals", { search });
      }
    }
    for (const id of state.closeFailures.keys()) {
      if (!portals.some((portal) => portal.id === id)) {
        state.closeFailures.delete(id);
      }
    }
    if (selectedPortal) {
      ensurePortalProbe(selectedPortal, selectedPortalId !== previousPortalId);
    } else {
      state.portalProbeState = null;
    }
    notify();
  }

  function ensurePortalProbe(portal: PortalSummary, force = false) {
    if (!portal.tokenQuery || !portal.url) {
      state.portalProbeState = null;
      notify();
      return;
    }
    const url = portal.url;
    const key = `${portal.id}\u0000${url}`;
    if (!force && state.portalProbeState?.key === key) {
      notify();
      return;
    }
    const portalAddress = new URL(url);
    // A remote Gateway's loopback endpoint points at the browser, not the Gateway.
    if (
      isLocalPortalHostname(portalAddress.hostname) &&
      !isLocalPortalHostname(new URL(context.gateway.connection.gatewayUrl).hostname)
    ) {
      state.portalProbeState = {
        key,
        status: "ingress-required",
        result: Promise.resolve(),
      };
      notify();
      return;
    }
    const controlUiAddress = new URL(location.href);
    // Without secure partitioned cookies, HTTP previews need the same scheme and host.
    if (
      portalAddress.protocol === "http:" &&
      (controlUiAddress.protocol !== portalAddress.protocol ||
        controlUiAddress.hostname !== portalAddress.hostname)
    ) {
      state.portalProbeState = {
        key,
        status: "new-tab-required",
        result: Promise.resolve(),
      };
      notify();
      return;
    }
    const cached = force ? undefined : portalProbeCache.get(key);
    if (cached !== undefined) {
      state.portalProbeState = {
        key,
        status: cached,
        result: Promise.resolve(),
      };
      notify();
      return;
    }

    const scope = lifecycle.capture();
    if (!scope) {
      return;
    }
    const completion = Promise.withResolvers<void>();
    const probe: PortalProbeState = {
      key,
      status: "probing",
      result: Promise.race([completion.promise, listLifetime.promise]),
    };
    state.portalProbeState = probe;
    notify();
    void probePortalReachable(url).then((reachability) => {
      if (lifecycle.isCurrent(scope) && state.portalProbeState === probe) {
        portalProbeCache.set(key, reachability);
        probe.status = reachability;
        notify();
      }
      completion.resolve();
    });
  }

  async function loadPortals(afterClose = false): Promise<void> {
    if (
      state.pendingEnvironmentId ||
      !state.canReadPortalState ||
      !state.portalListSupported ||
      (state.loading && !afterClose) ||
      (presentation().embedded && !presentation().presented)
    ) {
      return;
    }
    const scope = lifecycle.capture();
    if (!scope) {
      return;
    }
    // A successful close needs a list sampled after it, even if an older list is in flight.
    const completion = Promise.withResolvers<void>();
    const read = {
      result: Promise.race([completion.promise, listLifetime.promise]),
    };
    state.listRead = read;
    const isCurrent = () => lifecycle.isCurrent(scope) && state.listRead === read;
    state.loading = true;
    state.error = null;
    notify();
    try {
      const result = await scope.client.request<PortalListResult>("portal.list", {});
      if (isCurrent()) {
        state.listReady = true;
        applyPortalSet(result.portals, result.closedPermanent ?? []);
      }
    } catch (error) {
      if (isCurrent() && state.portalListSupported) {
        state.error = t("portalsPage.loadFailed", {
          error: formatUiError(error),
        });
        state.loaded = true;
      }
    } finally {
      if (isCurrent()) {
        state.loading = false;
      }
      completion.resolve();
      notify();
    }
  }

  return {
    state: projection.read,
    presentation: () => {
      projection.revision();
      return presentation();
    },
    observePresentation(requestId: string, portalId?: string) {
      presentationRequest = { requestId, portalId };
      // Report this view's diagnosis without re-probing and discarding its live
      // iframe document. The explicit Retry action owns a fresh network check.
      reportPresentation();
    },
    presentationChanged() {
      const incoming = snapshotPresentation();
      if (
        incoming.requestedPortalId !== previousPresentation.requestedPortalId ||
        incoming.requestedEnvironmentId !== previousPresentation.requestedEnvironmentId ||
        (!incoming.presented && previousPresentation.presented)
      ) {
        // Release the previous environment read before Solid commits the new view.
        retirePresentation();
      }
      if (presentationPending) {
        return;
      }
      presentationPending = true;
      // Paired native target writes must load and report only the final presentation.
      queueMicrotask(() => {
        presentationPending = false;
        if (!active) {
          return;
        }
        const previous = previousPresentation;
        const current = (previousPresentation = snapshotPresentation());
        const targetChanged =
          previous.requestedPortalId !== current.requestedPortalId ||
          previous.requestedEnvironmentId !== current.requestedEnvironmentId;
        if (targetChanged) {
          resetPendingEnvironment();
          state.loading = false;
          state.portalProbeState = null;
          applyPortalSet(state.portals);
          void loadPresentation();
        } else if (previous.routePortalId !== current.routePortalId && state.loaded) {
          // Route selection reuses the held list; an unchanged selection keeps its live frame.
          applyPortalSet(state.portals);
        } else if (current.presented && !previous.presented) {
          void loadPresentation();
        } else if (!current.presented) {
          pollEnvironment(false);
          environmentLoading = false;
        }
        notify();
      });
    },
    selectPortal(portal: PortalSummary) {
      if (portal.id === state.selectedPortalId) {
        return;
      }
      state.selectedPortalId = portal.id;
      ensurePortalProbe(portal, true);
    },
    /** Asks first, like other destructive actions; a reconnect while asking drops the request. */
    async closePortal(portal: PortalSummary) {
      if (!state.canClosePortal || state.closingPortalIds.has(portal.id)) {
        return;
      }
      const scope = lifecycle.capture();
      if (!scope) {
        return;
      }
      const confirmed = await showConfirmDialog({
        title: t("portalsPage.closePromptTitle", { title: portal.title }),
        message: t(
          portal.permanent ? "portalsPage.closePermanentPromptBody" : "portalsPage.closePromptBody",
        ),
        confirmLabel: t("portalsPage.closeConfirm"),
        danger: true,
        canConfirm: () => state.canClosePortal,
      });
      if (
        !confirmed ||
        !lifecycle.isCurrent(scope) ||
        !state.canClosePortal ||
        state.closingPortalIds.has(portal.id)
      ) {
        return;
      }
      state.closingPortalIds.add(portal.id);
      state.error = null;
      state.closeFailures.delete(portal.id);
      notify();
      try {
        await scope.client.request<PortalCloseResult>("portal.close", {
          id: portal.id,
        });
        if (lifecycle.isCurrent(scope)) {
          await loadPortals(true);
        }
      } catch (error) {
        if (lifecycle.isCurrent(scope)) {
          state.closeFailures.set(
            portal.id,
            t("portalsPage.closeFailed", { error: formatUiError(error) }),
          );
        }
      } finally {
        if (lifecycle.isCurrent(scope)) {
          state.closingPortalIds.delete(portal.id);
        }
        notify();
      }
    },
    /** Reopens a closed permanent portal on its declared port; no Gateway restart needed. */
    async reopenPortal(entry: ClosedPermanentPortal) {
      const scope = lifecycle.capture();
      if (!scope || !state.canOpenPortal || state.reopeningName) {
        return;
      }
      state.reopeningName = entry.name;
      state.reopenFailure = null;
      notify();
      try {
        await scope.client.request("portal.open", { port: entry.port });
        if (lifecycle.isCurrent(scope)) {
          await loadPortals(true);
        }
      } catch (error) {
        if (lifecycle.isCurrent(scope)) {
          state.reopenFailure = t("portalsPage.reopenFailed", {
            error: formatUiError(error),
          });
        }
      } finally {
        if (lifecycle.isCurrent(scope)) {
          state.reopeningName = null;
        }
        notify();
      }
    },
    /** Pins and unpins through the same rail preference as every other page. */
    togglePin(portal: PortalSummary) {
      const entry = portalSidebarEntry(portalPinKey(portal));
      const entries = context.navigation.snapshot.sidebarEntries;
      context.navigation.update({
        sidebarEntries: entries.includes(entry)
          ? entries.filter((value) => value !== entry)
          : [...entries, entry],
      });
    },
    loadPresentation,
    loadPendingEnvironment,
    ensurePortalProbe,
  };
}

export type PortalsModel = ReturnType<typeof createPortals>;
