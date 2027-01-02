import type { SystemsHistoryResult } from "@openclaw/gateway-protocol";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createChangeListeners } from "../../../../src/shared/listeners.js";
import type { NodeListNode } from "../../../../src/shared/node-list-types.js";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorAdminAccess, hasOperatorReadAccess } from "../../app/operator-access.ts";
import { isDesktopPanelAvailable } from "../../app/panel-availability.ts";
import { enableHostDesktop as enableHostDesktopConfig } from "../../components/desktop/host-desktop-setup.ts";
import { resolveEditableSnapshotConfig } from "../../lib/config/config-state-model.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { createGatewayConnectionLifecycle } from "../../lib/gateway-connection-lifecycle.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { createPageRequest } from "../../lib/page-request.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { readSystemInfo } from "../../lib/system-info.ts";
import {
  loadSystemsInventory,
  projectSystemsInventory,
  projectSystemsTelemetry,
  type SystemsInventory,
  type SystemsInventoryRow,
} from "./systems-data.ts";
import {
  mergeTelemetry,
  sampleFromHistory,
  SYSTEMS_RANGES,
  systemMeasurements,
  type SystemsRangeId,
  type SystemsTelemetrySample,
} from "./systems-telemetry.ts";

export const SYSTEMS_OVERVIEW_ID = "overview";

type NodeHostStats = NonNullable<NodeListNode["hostStats"]>;

// `node.hostStats` payloads were validated by the Gateway; this only narrows the event shape.
function isHostStatsEvent(value: unknown): value is NodeHostStats {
  return (
    isRecord(value) &&
    typeof value.updatedAtMs === "number" &&
    typeof value.cpuCount === "number" &&
    typeof value.memoryTotalBytes === "number" &&
    typeof value.memoryFreeBytes === "number"
  );
}

const UNPLACED = JSON.stringify([null, null]);

function placementFact(payload: unknown): [sessionKey: string, fact: string] | undefined {
  if (!isRecord(payload) || typeof payload.sessionKey !== "string" || !("placement" in payload)) {
    return undefined;
  }
  const placement = isRecord(payload.placement) ? payload.placement : undefined;
  return [
    payload.sessionKey,
    JSON.stringify([placement?.state ?? null, placement?.environmentId ?? null]),
  ];
}

export type SystemsSortMode = "name" | "online-first" | "offline-first";
export type SystemsStatusFilter = "all" | "online" | "offline";

type SystemsState = {
  inventory: SystemsInventory | null;
  rows: SystemsInventoryRow[];
  selectedId: string | null;
  query: string;
  sortMode: SystemsSortMode;
  statusFilter: SystemsStatusFilter;
  range: SystemsRangeId;
  screenOpen: boolean;
  desktopSetupError: string | null;
  historyError: string | null;
};

export type Systems = ReturnType<typeof createSystems>;

export function createSystems(context: ApplicationContext) {
  const state: SystemsState = {
    inventory: null,
    rows: [],
    selectedId: SYSTEMS_OVERVIEW_ID,
    query: "",
    sortMode: "online-first",
    statusFilter: "all",
    range: "1h",
    screenOpen: false,
    desktopSetupError: null,
    historyError: null,
  };
  let presentationScope = gatewayPresentationScope(context.gateway);
  const lifecycle = createGatewayConnectionLifecycle(context.gateway.snapshot);
  const telemetry = new Map<string, readonly SystemsTelemetrySample[]>();
  const listeners = createChangeListeners();
  const notify = listeners.publish;

  let desktopSetupRequest: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let historyRequest: { controller: AbortController; windowMs: number } | undefined;
  let historyWindowMs = 0;
  // Gateway clock reading of the last history response; polls ask only for samples after it.
  let historySyncedAtMs: number | undefined;
  let subscriptions: Array<() => void> = [];

  type TelemetrySource = "systemInfo" | "nodes";
  const telemetryRequests = new Map<
    TelemetrySource,
    { controller: AbortController; selection: string | null | undefined; initial: boolean }
  >();
  let active = false;
  let refreshQueued: "automatic" | "manual" | undefined;
  const current = () => presentationScope === gatewayPresentationScope(context.gateway);
  // The route outlives sign-in and Gateway switches: adopt the new scope instead of going dark.
  const adoptPresentationScope = (): boolean => {
    const next = gatewayPresentationScope(context.gateway);
    if (next === presentationScope) {
      return false;
    }
    presentationScope = next;
    return true;
  };

  const connected = () => current() && context.gateway.snapshot.phase === "connected";

  const connecting = () =>
    current() &&
    context.gateway.snapshot.phase === "connecting" &&
    context.gateway.snapshot.lastError === null;

  const needsInventoryRefresh = () =>
    state.inventory === null ||
    refreshQueued !== undefined ||
    state.inventory.environments.some(
      (environment) =>
        environment.type === "worker" &&
        (environment.status === "starting" || environment.status === "stopping"),
    );

  const sampledAtMs = () => state.inventory?.gatewaySampledAtMs ?? null;

  const loading = () => inventoryRequest.pending;

  const desktopAvailable = () => current() && isDesktopPanelAvailable(context.gateway.snapshot);
  // The one viewing decision shared by the header action and the machine page's viewer.
  const canViewScreen = (row: SystemsInventoryRow | undefined) =>
    Boolean(row?.environment.desktop && row.environment.status === "available") &&
    connected() &&
    desktopAvailable();

  const selected = () =>
    current() ? state.rows.find((row) => row.environment.id === state.selectedId) : undefined;
  const overviewSelected = () => state.selectedId === SYSTEMS_OVERVIEW_ID;

  function hostDesktopEnabled(): boolean {
    const config = resolveEditableSnapshotConfig(context.runtimeConfig.state.configSnapshot);
    const desktop = config?.desktop;
    return isRecord(desktop) && isRecord(desktop.host) && desktop.host.enabled === true;
  }

  const desktopSetupBusy = () => desktopSetupRequest !== undefined;

  function resetDesktopSetup(): void {
    desktopSetupRequest?.resolve();
    desktopSetupRequest = undefined;
    state.desktopSetupError = null;
  }

  function canEnableHostDesktop(): boolean {
    const setup = selected()?.environment.desktopSetup;
    return (
      active &&
      connected() &&
      state.selectedId === "gateway" &&
      (setup?.state === "ready" || setup?.state === "managed") &&
      !hostDesktopEnabled() &&
      context.runtimeConfig.canPatch === true
    );
  }

  function enableHostDesktop() {
    const scope = lifecycle.capture();
    const runtimeConfig = context.runtimeConfig;
    if (!scope || !canEnableHostDesktop() || desktopSetupBusy()) {
      return undefined;
    }
    const request = Promise.withResolvers<void>();
    const isCurrent = () =>
      desktopSetupRequest === request &&
      active &&
      current() &&
      lifecycle.isCurrent(scope) &&
      context.runtimeConfig === runtimeConfig;
    desktopSetupRequest = request;
    state.desktopSetupError = null;
    notify();
    const completion = (async () => {
      try {
        const failure = await enableHostDesktopConfig(
          runtimeConfig,
          "systems: enable host desktop",
          () => isCurrent() && canEnableHostDesktop(),
        );
        if (isCurrent() && failure === null) {
          await refresh();
        } else if (isCurrent() && failure !== undefined) {
          state.desktopSetupError = failure;
        }
      } catch (error) {
        if (isCurrent()) {
          state.desktopSetupError = formatUiError(error);
        }
      } finally {
        if (isCurrent()) {
          desktopSetupRequest = undefined;
          request.resolve();
          notify();
        }
      }
    })();
    return { completion, retired: request.promise };
  }

  const telemetryHistory = (id: string) => (current() ? (telemetry.get(id) ?? []) : []);

  function appendTelemetry(id: string, samples: readonly SystemsTelemetrySample[]): void {
    telemetry.set(id, mergeTelemetry(telemetry.get(id) ?? [], samples, Date.now()));
  }

  function recordTelemetry(gatewaySampled: boolean): void {
    const currentIds = new Set(state.rows.map((row) => row.environment.id));
    for (const id of telemetry.keys()) {
      if (!currentIds.has(id)) {
        telemetry.delete(id);
      }
    }
    for (const row of state.rows) {
      const id = row.environment.id;
      const stats = systemMeasurements(row);
      if (!stats || (id === "gateway" && !gatewaySampled)) {
        continue;
      }
      const at = row.node?.hostStats?.updatedAtMs ?? sampledAtMs();
      if (at !== null) {
        appendTelemetry(id, [{ at, stats }]);
      }
    }
  }

  function applyHistory(history: SystemsHistoryResult): void {
    const cpuCount = (id: string) =>
      state.rows.find((row) => row.environment.id === id)?.node?.hostStats?.cpuCount ??
      (id === "gateway" ? state.inventory?.gatewaySystemInfo?.cpuCount : undefined) ??
      1;
    appendTelemetry(
      "gateway",
      history.gateway.map((sample) => sampleFromHistory(sample, cpuCount("gateway"))),
    );
    for (const { nodeId, samples } of history.nodes) {
      const id = `node:${nodeId}`;
      appendTelemetry(
        id,
        samples.map((sample) => sampleFromHistory(sample, cpuCount(id))),
      );
    }
  }

  function noteUnsupportedHistory(widen: boolean): boolean {
    if (
      canCallGatewayMethod(context.gateway.snapshot, "systems.history", "operator.read", {
        requireAdvertisement: true,
      })
    ) {
      return false;
    }
    // Live samples still draw the charts; say why earlier readings are missing.
    if (widen && state.historyError === null) {
      state.historyError = t("systems.historyUnsupported");
      notify();
    }
    return true;
  }

  /** Widens the loaded window when the range needs it; otherwise, if `poll`, reads newer samples. */
  async function loadHistory(poll = true): Promise<void> {
    const windowMs = Math.max(
      SYSTEMS_RANGES.find((range) => range.id === state.range)!.ms,
      SYSTEMS_RANGES[1].ms,
    );
    const widen = windowMs > historyWindowMs;
    const scope = lifecycle.capture();
    if (
      !active ||
      !current() ||
      !scope ||
      (historyRequest && (!widen || historyRequest.windowMs >= windowMs)) ||
      (!widen && (!poll || historySyncedAtMs === undefined))
    ) {
      return;
    }
    if (noteUnsupportedHistory(widen)) {
      return;
    }
    historyRequest?.controller.abort();
    const request = { controller: new AbortController(), windowMs: widen ? windowMs : 0 };
    historyRequest = request;
    try {
      const history = await scope.client.request<SystemsHistoryResult>(
        "systems.history",
        widen ? { windowMs } : { windowMs: historyWindowMs, sinceMs: historySyncedAtMs },
        { signal: request.controller.signal },
      );
      if (historyRequest === request && lifecycle.isCurrent(scope) && current()) {
        historyWindowMs = Math.max(historyWindowMs, windowMs);
        historySyncedAtMs = history.sampledAtMs;
        state.historyError = null;
        applyHistory(history);
        notify();
      }
    } catch (error) {
      if (
        !(error instanceof DOMException && error.name === "AbortError") &&
        historyRequest === request &&
        lifecycle.isCurrent(scope) &&
        current()
      ) {
        state.historyError = formatUiError(error);
        notify();
      }
    } finally {
      if (historyRequest === request) {
        historyRequest = undefined;
      }
    }
  }

  function applyNodeHostStats(payload: unknown): void {
    if (
      !isRecord(payload) ||
      typeof payload.nodeId !== "string" ||
      !isHostStatsEvent(payload.hostStats) ||
      !state.inventory
    ) {
      return;
    }
    const nodeId = payload.nodeId;
    const hostStats = payload.hostStats;
    const nodes = state.inventory.nodes.map((node) =>
      node.nodeId === nodeId ? { ...node, hostStats } : node,
    );
    if (!nodes.some((node) => node.nodeId === nodeId)) {
      return;
    }
    state.inventory = { ...state.inventory, nodes };
    state.rows = projectSystemsTelemetry(state.rows, { nodes });
    appendTelemetry(`node:${nodeId}`, [{ at: hostStats.updatedAtMs, stats: hostStats }]);
    notify();
  }

  function cancelRefresh(): void {
    inventoryRequest.cancel();
    for (const request of telemetryRequests.values()) {
      request.controller.abort();
    }
    telemetryRequests.clear();
    historyRequest?.controller.abort();
    historyRequest = undefined;
    refreshQueued = undefined;
  }

  function resetTelemetry(): void {
    telemetry.clear();
    historyWindowMs = 0;
    historySyncedAtMs = undefined;
    state.historyError = null;
  }

  function clear(): void {
    cancelRefresh();
    state.inventory = null;
    state.rows = [];
    state.selectedId = SYSTEMS_OVERVIEW_ID;
    resetTelemetry();
    resetDesktopSetup();
    state.query = "";
  }

  const inventoryRequest = createPageRequest<
    "automatic" | "manual",
    { inventory: SystemsInventory | undefined; intent: "automatic" | "manual" }
  >(notify, {
    task: async (intent, { signal }) => ({
      inventory: await loadSystemsInventory(context.gateway, {
        signal,
      }),
      intent,
    }),
    onComplete: ({ inventory, intent }) => {
      if (!inventory) {
        refreshQueued = refreshQueued === "manual" ? "manual" : intent;
        return;
      }
      state.inventory = state.inventory
        ? { ...state.inventory, environments: inventory.environments }
        : inventory;
      state.rows = projectSystemsInventory(state.inventory);
      recordTelemetry(true);
    },
    onError: () => {},
  });

  async function refresh(intent: "automatic" | "manual" = "automatic"): Promise<void> {
    const snapshot = context.gateway.snapshot;
    if (lifecycle.transition(snapshot)) {
      resetTelemetry();
    }
    const scope = lifecycle.capture();
    if (!active || !current() || !scope || !hasOperatorReadAccess(snapshot.hello?.auth ?? null)) {
      return;
    }
    const refreshIntent = refreshQueued === "manual" ? "manual" : intent;
    if (loading() || document.visibilityState === "hidden") {
      refreshQueued = refreshIntent;
      return;
    }
    cancelRefresh();
    const pending = inventoryRequest.run(refreshIntent);
    const receipt = inventoryRequest.read;
    void refreshTelemetry({ inventory: true, fresh: refreshIntent === "manual" });
    await pending;
    if (inventoryRequest.read === receipt && refreshQueued) {
      void refresh();
    }
  }

  async function refreshTelemetry(
    options: { inventory?: boolean; fresh?: boolean } = {},
  ): Promise<void> {
    const selectedRow = selected();
    const inventory = state.inventory;
    const scope = lifecycle.capture();
    if (
      !active ||
      !current() ||
      !scope ||
      (!options.inventory && ((!selectedRow && !overviewSelected()) || !inventory || loading()))
    ) {
      return;
    }
    const gatewayHost = overviewSelected() || selectedRow?.environment.id === "gateway";
    if (!options.inventory && !gatewayHost && selectedRow?.environment.type !== "node") {
      return;
    }
    const sources: readonly TelemetrySource[] = options.inventory
      ? ["systemInfo", "nodes"]
      : overviewSelected()
        ? ["systemInfo", "nodes"]
        : gatewayHost
          ? ["systemInfo"]
          : ["nodes"];
    const inventoryReady = options.inventory ? inventoryRequest.read : null;
    if (options.inventory) {
      noteUnsupportedHistory(historyWindowMs === 0);
    }
    const sample = async (source: TelemetrySource) => {
      if (telemetryRequests.has(source)) {
        return;
      }
      const request = {
        controller: new AbortController(),
        selection: options.inventory ? undefined : state.selectedId,
        initial: !inventory,
      };
      telemetryRequests.set(source, request);
      const isCurrent = () =>
        active &&
        current() &&
        lifecycle.isCurrent(scope) &&
        telemetryRequests.get(source) === request;
      try {
        const patch = await (source === "systemInfo"
          ? readSystemInfo(context.gateway, request.controller.signal, {
              fresh: options.fresh,
            }).then((result) => ({
              gatewaySystemInfo: result.value,
              gatewaySampledAtMs: result.at,
            }))
          : scope.client.request<{ nodes: NodeListNode[] }>(
              "node.list",
              {},
              { signal: request.controller.signal },
            ));
        const inventoryFailure = await inventoryReady;
        if (inventoryFailure || !isCurrent() || !state.inventory) {
          return;
        }
        const errors = { ...state.inventory.errors };
        delete errors[source];
        state.inventory = { ...state.inventory, ...patch, errors };
        state.rows = projectSystemsTelemetry(state.rows, patch);
        recordTelemetry(source === "systemInfo");
      } catch (error) {
        const inventoryFailure = await inventoryReady;
        if (
          (error instanceof DOMException && error.name === "AbortError") ||
          inventoryFailure ||
          !isCurrent() ||
          !state.inventory
        ) {
          return;
        }
        if (options.inventory) {
          const patch =
            source === "systemInfo"
              ? { gatewaySystemInfo: null, gatewaySampledAtMs: null }
              : { nodes: [] };
          state.inventory = { ...state.inventory, ...patch };
          state.rows = projectSystemsTelemetry(state.rows, patch);
        }
        state.inventory = {
          ...state.inventory,
          errors: { ...state.inventory.errors, [source]: formatUiError(error) },
        };
      } finally {
        if (isCurrent()) {
          telemetryRequests.delete(source);
          notify();
        }
      }
    };
    await Promise.all(sources.map(sample));
    // Gateway-held history carries what live polls do not (Gateway network counters, gaps).
    await loadHistory();
  }
  return {
    context,
    state,
    sampledAtMs,
    current,
    connected,
    connecting,
    needsInventoryRefresh,
    loading,
    telemetryLoading: (row: SystemsInventoryRow) =>
      row.environment.id === "gateway"
        ? telemetryRequests.get("systemInfo")?.initial === true
        : row.environment.type === "node" && telemetryRequests.get("nodes")?.initial === true,
    get inventoryRead() {
      return inventoryRequest.read;
    },
    desktopAvailable,
    canViewScreen,
    desktopAccessDenied: () =>
      !hasOperatorAdminAccess(context.gateway.snapshot.hello?.auth ?? null),
    selected,
    hostDesktopEnabled,
    desktopSetupBusy,
    canEnableHostDesktop,
    telemetryHistory,
    overviewSelected,
    select(id: string): void {
      if (!current() || !id.trim()) {
        return;
      }
      for (const [source, request] of telemetryRequests) {
        if (request.selection !== undefined) {
          request.controller.abort();
          telemetryRequests.delete(source);
        }
      }
      if (id !== state.selectedId) {
        resetDesktopSetup();
        state.screenOpen = false;
      }
      state.selectedId = id;
      notify();
    },
    updatePresentation(
      patch: Partial<Pick<SystemsState, "query" | "sortMode" | "statusFilter" | "screenOpen">>,
    ): void {
      Object.assign(state, patch);
      notify();
    },
    setRange(range: SystemsRangeId): void {
      state.range = range;
      notify();
      void loadHistory(false);
    },
    retryHistory(): void {
      state.historyError = null;
      notify();
      void loadHistory();
    },
    setPresented(presented: boolean): void {
      if (active === presented) {
        return;
      }
      active = presented;
      if (!presented) {
        subscriptions.splice(0).forEach((unsubscribe) => unsubscribe());
        cancelRefresh();
        resetDesktopSetup();
        return;
      }
      let location = context.router.getState().location;
      const placements = new Map<string, string>();
      subscriptions = [
        context.router.subscribe((next) => {
          if (next.location !== location) {
            location = next.location;
            desktopSetupRequest?.resolve();
          }
        }),
        context.gateway.subscribe((snapshot) => {
          const scopeChanged = adoptPresentationScope();
          const changed = lifecycle.transition(snapshot);
          if (scopeChanged) {
            clear();
            if (snapshot.phase === "connected") {
              void refresh();
            }
          } else if (changed) {
            cancelRefresh();
            resetDesktopSetup();
            resetTelemetry();
            if (snapshot.phase === "connected") {
              void refresh();
            }
          }
          notify();
        }),
        context.gateway.subscribeEvents((event) => {
          const placement =
            event.event === "sessions.changed" ? placementFact(event.payload) : undefined;
          const placementChanged =
            placement !== undefined && (placements.get(placement[0]) ?? UNPLACED) !== placement[1];
          if (placementChanged) {
            placements.set(placement[0], placement[1]);
          }
          if (
            placementChanged ||
            event.event === "presence" ||
            event.event === "node.pair.resolved" ||
            event.event === "node.runnerInventory.changed" ||
            event.event === "config.changed"
          ) {
            void refresh();
          } else if (event.event === "node.hostStats") {
            applyNodeHostStats(event.payload);
          }
        }),
      ];
      if (adoptPresentationScope()) {
        clear();
      }
      if (lifecycle.transition(context.gateway.snapshot)) {
        resetTelemetry();
      }
      void refresh();
    },
    refresh,
    refreshTelemetry,
    enableHostDesktop,
    subscribe: listeners.subscribe,
  };
}

export type SystemsRouteData = { controller: Systems };
