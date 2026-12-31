import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionCatalog,
  SessionCatalogHost,
  SessionCatalogProfileRelation,
  SessionsCatalogHostEvent,
  SessionsCatalogListResult,
} from "../../../packages/gateway-protocol/src/index.ts";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../app/gateway.ts";
import { formatUiError } from "../lib/format-error.ts";
import {
  isAgentDatabaseInspectionPendingError,
  isAwaitingGatewayFailure,
  resolveGatewayReadRetryDelayMs,
} from "../lib/gateway-availability.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { createSessionEventRefreshCoordinator } from "../lib/sessions/event-refresh-coordinator.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import { generateUUID } from "../lib/uuid.ts";
import type { SessionCatalogPaging } from "./app-sidebar-session-catalog-runtime.ts";
import {
  CatalogReplayWaiters,
  preserveExpandedCatalogHost,
  refetchExpandedSessionCatalogPages,
  sessionCatalogPageFailed,
} from "./app-sidebar-session-catalog-state.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";

const SESSION_CATALOG_REFRESH_MS = 2 * 60_000;
const SESSION_CATALOG_MAX_RETRIES = 3;

export function sessionCatalogListClient(
  snapshot: ApplicationGatewaySnapshot | undefined,
  connected: boolean,
): GatewayBrowserClient | null {
  if (
    !connected ||
    !snapshot?.client ||
    !canCallGatewayMethod(snapshot, "sessions.catalog.list", "operator.read")
  ) {
    return null;
  }
  return snapshot.client;
}

function isSessionsCatalogHostEvent(value: unknown): value is SessionsCatalogHostEvent {
  const event = asNullableRecord(value);
  const catalog = asNullableRecord(event?.catalog);
  const hosts = Array.isArray(catalog?.hosts) ? catalog.hosts : [];
  const host = asNullableRecord(hosts[0]);
  return Boolean(
    event &&
    catalog &&
    host &&
    typeof event.progressId === "string" &&
    event.progressId.length > 0 &&
    typeof event.agentId === "string" &&
    event.agentId.length > 0 &&
    typeof catalog.id === "string" &&
    typeof catalog.label === "string" &&
    catalog.capabilities !== null &&
    typeof catalog.capabilities === "object" &&
    hosts.length === 1 &&
    typeof host.hostId === "string" &&
    Array.isArray(host.sessions),
  );
}

export class SessionCatalogLiveState {
  refreshScope = {};
  timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  requestGeneration: number | null = null;
  refreshPending = false;
  readonly queuedPages = new Map<string, Set<string>>();
  paging?: SessionCatalogPaging;
  readonly claimed = new Set<string>();
  supportsProfileRelation = false;
  readonly pendingReplays = new CatalogReplayWaiters();
  readonly discoveryPages = new Map<
    string,
    { headCursor: string; nextCursor: string; depth: number; cursors: Set<string> }
  >();

  #activationRefresh: (() => Promise<void> | void) | null = null;
  readonly #eventRefresh = createSessionEventRefreshCoordinator({
    active: true,
    refresh: async () => {
      const refresh = this.#activationRefresh;
      this.#activationRefresh = null;
      await refresh?.();
    },
  });
  readonly #progressIds = new Set<string>();
  #latestProgressId: string | null = null;
  readonly #requestChangedHostKeys = new Set<string>();
  readonly #warnedRequestErrors = new Set<string>();
  #retryAttempts = 0;
  #retryAt = 0;
  startupPending = false;

  get retryDelayMs() {
    return Math.max(0, this.#retryAt - Date.now());
  }

  resetRetry() {
    this.#retryAttempts = 0;
    this.#retryAt = 0;
    this.startupPending = false;
  }

  retryRequest(error: unknown): number | null {
    this.startupPending = isAgentDatabaseInspectionPendingError(error);
    if (this.startupPending) {
      const delay = resolveGatewayReadRetryDelayMs(error, this.#retryAttempts++);
      this.#retryAt = Date.now() + delay;
      return delay;
    }
    if (
      !(error instanceof GatewayRequestError) ||
      !error.retryable ||
      isAwaitingGatewayFailure(error, null) ||
      this.#retryAttempts >= SESSION_CATALOG_MAX_RETRIES
    ) {
      this.resetRetry();
      return null;
    }
    const serverDelay =
      typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs)
        ? error.retryAfterMs
        : 0;
    const delay = Math.max(serverDelay, 1_000 * 2 ** this.#retryAttempts++);
    this.#retryAt = Date.now() + delay;
    return delay;
  }

  cancelTimer() {
    const handle = this.timer;
    if (handle !== null) {
      globalThis.clearTimeout(handle);
      this.timer = null;
    }
  }

  clear() {
    this.refreshScope = {};
    this.cancelScheduledRefreshes();
    this.resetRetry();
    this.requestGeneration = null;
    this.#progressIds.clear();
    this.#latestProgressId = null;
    this.#requestChangedHostKeys.clear();
    this.refreshPending = false;
    this.queuedPages.clear();
    this.paging?.foreground.clear();
    this.claimed.clear();
    this.discoveryPages.clear();
    this.pendingReplays.retireExcept();
  }

  resumeDiscovery(catalogs: SessionCatalog[]): SessionCatalog[] {
    return this.paging?.resumeDiscovery(catalogs, this.discoveryPages) ?? catalogs;
  }

  mergeFinal(catalogs: SessionCatalog[], currentCatalogs: readonly SessionCatalog[]) {
    const currentHosts = new Map(
      currentCatalogs.flatMap((catalog) =>
        catalog.hosts.map(
          (host) => [sessionCatalogHostKey(catalog.id, host.hostId), host] as const,
        ),
      ),
    );
    return catalogs.map((catalog) => ({
      ...catalog,
      hosts: catalog.hosts.map((host) => {
        const hostKey = sessionCatalogHostKey(catalog.id, host.hostId);
        const progressiveHost = currentHosts.get(hostKey);
        if (host.pending) {
          return this.#requestChangedHostKeys.has(hostKey) &&
            progressiveHost &&
            !progressiveHost.pending
            ? progressiveHost
            : preserveExpandedCatalogHost(host, progressiveHost, catalog.requiresFreshList);
        }
        return host.error &&
          this.#requestChangedHostKeys.has(hostKey) &&
          progressiveHost &&
          !progressiveHost.error
          ? progressiveHost
          : host;
      }),
    }));
  }

  get hasRequested() {
    return this.#progressIds.size > 0;
  }

  isCurrentRequest(progressId: string) {
    return this.#latestProgressId === progressId;
  }

  beginRequest(generation: number): { progressId: string } {
    this.pendingReplays.retireExcept();
    this.#eventRefresh.absorb();
    this.#activationRefresh = null;
    this.requestGeneration = generation;
    this.refreshScope = {};
    this.#requestChangedHostKeys.clear();
    const progressId = generateUUID();
    this.#latestProgressId = progressId;
    this.#progressIds.add(progressId);
    if (this.#progressIds.size > 8) {
      this.#progressIds.delete(this.#progressIds.values().next().value!);
    }
    return { progressId };
  }

  warnRequestError(error: unknown) {
    const code = error instanceof GatewayRequestError ? error.gatewayCode : "UNAVAILABLE";
    const message = formatUiError(error);
    const signature = `${code}\u0000${message}`;
    if (this.#warnedRequestErrors.has(signature)) {
      return;
    }
    this.#warnedRequestErrors.add(signature);
    console.warn("Session catalog refresh failed", error);
  }

  applyHost(params: {
    payload: unknown;
    agentId: string;
    catalogs: SessionCatalog[];
    pageDepths: ReadonlyMap<string, number>;
  }): { catalogs: SessionCatalog[]; catalogId: string; replay?: SessionCatalog } | null {
    if (!isSessionsCatalogHostEvent(params.payload)) {
      return null;
    }
    const event = params.payload;
    if (normalizeAgentId(event.agentId) !== normalizeAgentId(params.agentId)) {
      return null;
    }
    const freshHost = event.catalog.hosts[0];
    if (
      !this.#progressIds.has(event.progressId) ||
      (event.catalog.requiresFreshList && !this.isCurrentRequest(event.progressId)) ||
      !freshHost
    ) {
      return null;
    }
    const hostKey = sessionCatalogHostKey(event.catalog.id, freshHost.hostId);
    if (this.requestGeneration !== null) {
      this.#requestChangedHostKeys.add(hostKey);
    }
    const currentCatalog = params.catalogs.find((catalog) => catalog.id === event.catalog.id);
    let catalogs: SessionCatalog[];
    let nextCatalog: SessionCatalog;
    if (!currentCatalog) {
      nextCatalog = { ...event.catalog, hosts: [freshHost] };
      catalogs = [...params.catalogs, nextCatalog].toSorted((left, right) =>
        left.id.localeCompare(right.id),
      );
    } else {
      const currentHost = currentCatalog.hosts.find((host) => host.hostId === freshHost.hostId);
      if (
        this.requestGeneration !== null &&
        !event.catalog.requiresFreshList &&
        this.claimed.has(hostKey) &&
        currentHost
      ) {
        return null;
      }
      const discovery = this.discoveryPages.get(hostKey);
      if (
        discovery &&
        !freshHost.pending &&
        !freshHost.error &&
        (freshHost.sessions.length > 0 || freshHost.nextCursor !== discovery.headCursor)
      ) {
        this.discoveryPages.delete(hostKey);
      }
      const completeHost =
        !freshHost.pending && !sessionCatalogPageFailed(freshHost) && !freshHost.nextCursor;
      const mergedHost = event.catalog.requiresFreshList
        ? freshHost.pending || sessionCatalogPageFailed(freshHost)
          ? preserveExpandedCatalogHost(freshHost, currentHost, true)
          : freshHost
        : !completeHost &&
            (freshHost.pending ||
              sessionCatalogPageFailed(freshHost) ||
              (params.pageDepths.get(hostKey) ?? 0) > 0 ||
              this.discoveryPages.has(hostKey))
          ? preserveExpandedCatalogHost(freshHost, currentHost)
          : freshHost;
      const hosts = currentHost
        ? currentCatalog.hosts.map((host) => (host.hostId === freshHost.hostId ? mergedHost : host))
        : [...currentCatalog.hosts, mergedHost];
      nextCatalog = {
        ...event.catalog,
        ...(event.catalog.pending && !event.catalog.error && currentCatalog.error
          ? { error: currentCatalog.error }
          : {}),
        hosts: hosts.toSorted((left, right) => left.label.localeCompare(right.label)),
      };
      catalogs = params.catalogs.map((catalog) =>
        catalog.id === event.catalog.id ? nextCatalog : catalog,
      );
    }
    const currentHost = currentCatalog?.hosts.find((host) => host.hostId === freshHost.hostId);
    if (
      event.catalog.capabilities.profileRelation === true &&
      this.isCurrentRequest(event.progressId) &&
      (this.requestGeneration !== null || currentCatalog?.pending || currentHost?.pending)
    ) {
      this.supportsProfileRelation = true;
    }
    const nextHost = nextCatalog.hosts.find((host) => host.hostId === freshHost.hostId);
    const sameCatalogMetadata =
      currentCatalog !== undefined &&
      currentCatalog.label === nextCatalog.label &&
      currentCatalog.requiresFreshList === nextCatalog.requiresFreshList &&
      JSON.stringify(currentCatalog.capabilities) === JSON.stringify(nextCatalog.capabilities) &&
      currentCatalog.pending === nextCatalog.pending &&
      JSON.stringify(currentCatalog.error) === JSON.stringify(nextCatalog.error);
    if (sameCatalogMetadata && JSON.stringify(currentHost) === JSON.stringify(nextHost)) {
      return null;
    }
    return {
      catalogs,
      catalogId: event.catalog.id,
      ...(event.catalog.requiresFreshList &&
      this.requestGeneration === null &&
      !freshHost.pending &&
      !sessionCatalogPageFailed(freshHost) &&
      freshHost.nextCursor &&
      (params.pageDepths.get(hostKey) ?? 0) > 0
        ? { replay: event.catalog }
        : {}),
    };
  }

  schedule(delayMs: number, isConnected: boolean, refresh: () => void) {
    if (document.visibilityState === "hidden" || !isConnected) {
      return;
    }
    this.cancelTimer();
    this.timer = globalThis.setTimeout(() => {
      this.timer = null;
      refresh();
    }, delayMs);
  }

  async requestRefresh(params: {
    visible: boolean;
    connected: boolean;
    generation: number;
    refresh: () => Promise<void>;
  }) {
    if (!params.visible || !params.connected) {
      return;
    }
    this.cancelTimer();
    if (this.requestGeneration === params.generation) {
      this.refreshPending = true;
    }
    await params.refresh();
  }

  cancelActivation() {
    this.#eventRefresh.reset();
    this.#activationRefresh = null;
  }

  cancelScheduledRefreshes() {
    this.cancelTimer();
    this.cancelActivation();
  }

  scheduleActivation(refresh: () => Promise<void> | void) {
    this.#activationRefresh = refresh;
    this.#eventRefresh.schedule();
  }
}

export async function refreshSessionCatalogsLive(params: {
  live: SessionCatalogLiveState;
  client: GatewayBrowserClient;
  agentId: string;
  profileRelation?: SessionCatalogProfileRelation;
  generation: number;
  currentGeneration: () => number;
  currentClient: () => GatewayBrowserClient | null;
  catalogs: () => SessionCatalog[];
  pageDepths: Map<string, number>;
  connected: () => boolean;
  withdrawPrevious: () => void;
  applyFinal: (catalogs: SessionCatalog[]) => void;
  continueRefresh: () => Promise<void>;
  applyError: (error: unknown) => void;
  refresh: () => Promise<void>;
}) {
  const { live, client, generation } = params;
  if (live.requestGeneration === generation) {
    return;
  }
  if (live.retryDelayMs > 0) {
    live.schedule(live.retryDelayMs, params.connected(), () => void params.refresh());
    return;
  }
  const { progressId } = live.beginRequest(generation);
  live.claimed.clear();
  live.paging?.beginRefresh(params.pageDepths);
  const scope = live.refreshScope;
  params.withdrawPrevious();
  let retryDelayMs: number | null = null;
  const requestIsCurrent = () =>
    generation === params.currentGeneration() &&
    client === params.currentClient() &&
    scope === live.refreshScope &&
    live.isCurrentRequest(progressId);
  try {
    const result = await client.request<SessionsCatalogListResult>("sessions.catalog.list", {
      agentId: params.agentId,
      ...(params.profileRelation ? { profileRelation: params.profileRelation } : {}),
      limitPerHost: 40,
      progressId,
      allowPartialResults: true,
    });
    if (!requestIsCurrent() || !result?.catalogs) {
      return;
    }
    let catalogs = live.mergeFinal(result.catalogs, params.catalogs());
    let pageDepths = params.pageDepths;
    const deferred: Array<() => Promise<void>> = [];
    do {
      const observed = params.catalogs();
      catalogs = await refetchExpandedSessionCatalogPages({
        catalogs,
        previousCatalogs: observed,
        client,
        agentId: params.agentId,
        profileRelation: params.profileRelation,
        pageDepths,
        isCurrent: requestIsCurrent,
        foreground: live.paging?.foreground,
        claimed: live.claimed,
        waitForPages: (host) => live.pendingReplays.wait(host),
        defer: (pending, replay) => {
          deferred.push(async () => {
            const current = () =>
              requestIsCurrent() &&
              params.catalogs().some((catalog) => catalog.hosts.includes(pending));
            if (!current()) {
              return;
            }
            const host = await replay(current);
            if (!requestIsCurrent()) {
              return;
            }
            const latest = params.catalogs();
            const index = latest.findIndex((catalog) => catalog.hosts.includes(pending));
            if (index >= 0) {
              const catalog = latest[index]!;
              params.applyFinal(
                latest.with(index, {
                  ...catalog,
                  hosts: catalog.hosts.with(catalog.hosts.indexOf(pending), host),
                }),
              );
              await params.continueRefresh();
            }
          });
        },
        canRequestPage: () => requestIsCurrent() && document.visibilityState !== "hidden",
      });
      if (!requestIsCurrent()) {
        return;
      }
      const changedDepths = new Map<string, number>();
      catalogs = catalogs.map((catalog) => {
        const latest = params.catalogs().find((entry) => entry.id === catalog.id);
        if (
          !latest ||
          (!catalog.requiresFreshList && (!live.claimed.size || latest.requiresFreshList))
        ) {
          return catalog;
        }
        const previous = observed.find((entry) => entry.id === catalog.id);
        const previousHosts = new Map<string, SessionCatalogHost>();
        // Identity comparisons must use the first observed host for a duplicate ID.
        for (const host of previous?.hosts ?? []) {
          const id = host.hostId;
          if (!previousHosts.has(id)) {
            previousHosts.set(id, host);
          }
        }
        const hosts = new Map(catalog.hosts.map((host) => [host.hostId, host]));
        let changed = false;
        for (const host of latest.hosts) {
          const key = sessionCatalogHostKey(catalog.id, host.hostId);
          if (!catalog.requiresFreshList) {
            if (hosts.has(host.hostId) && live.claimed.has(key)) {
              hosts.set(host.hostId, host);
              changed = true;
            }
            continue;
          }
          if (
            host === previousHosts.get(host.hostId) ||
            (!hosts.has(host.hostId) && !catalog.pending)
          ) {
            continue;
          }
          hosts.set(host.hostId, host);
          changed = true;
          const depth = params.pageDepths.get(key);
          if (depth && host.nextCursor && !host.pending && !sessionCatalogPageFailed(host)) {
            changedDepths.set(key, depth);
          }
        }
        return changed
          ? {
              ...(catalog.requiresFreshList
                ? latest
                : { ...catalog, error: latest.error ?? catalog.error }),
              hosts: [...hosts.values()],
            }
          : catalog;
      });
      pageDepths = changedDepths;
    } while (pageDepths.size > 0);
    live.resetRetry();
    if (result.catalogs.some((catalog) => catalog.capabilities.profileRelation === true)) {
      live.supportsProfileRelation = true;
    } else if (
      result.catalogs.every(
        (catalog) =>
          !catalog.pending &&
          !catalog.error &&
          catalog.hosts.every((host) => !host.pending && !host.error),
      )
    ) {
      live.supportsProfileRelation = false;
    }
    params.applyFinal(catalogs);
    live.requestGeneration = null;
    if (deferred.length) {
      void Promise.all(deferred.map((resume) => resume())).catch((error: unknown) => {
        if (requestIsCurrent()) {
          live.warnRequestError(error);
        }
      });
    }
    await params.continueRefresh();
  } catch (error) {
    if (requestIsCurrent()) {
      retryDelayMs = live.retryRequest(error);
      if (retryDelayMs !== null) {
        live.paging?.retry();
      }
      if (live.startupPending) {
        params.applyError(error);
      } else if (retryDelayMs === null) {
        live.warnRequestError(error);
        params.applyError(error);
      }
    }
  } finally {
    if (requestIsCurrent()) {
      live.requestGeneration = null;
    }
    if (requestIsCurrent() && params.connected()) {
      const pending = live.refreshPending;
      live.refreshPending = false;
      live.schedule(retryDelayMs ?? SESSION_CATALOG_REFRESH_MS, params.connected(), () => {
        void params.refresh();
      });
      if (pending && retryDelayMs === null) {
        if (live.queuedPages.size) {
          void params.refresh();
        } else {
          live.scheduleActivation(params.refresh);
        }
      }
    }
  }
}
