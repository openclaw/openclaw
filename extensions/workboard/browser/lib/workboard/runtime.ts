import type { WorkboardChange } from "@openclaw/workboard-contract";
import type { GatewayBrowserClient, WorkboardReadAccess } from "../../api/gateway.ts";
import { WORKBOARD_DRAFT_DEFAULTS } from "./card-state.ts";
import { normalizeWorkboardChange } from "./change-payload.ts";
import type { WorkboardReadRetry } from "./read-retry.ts";
import { WORKBOARD_STATUSES, type WorkboardRefreshSource, type WorkboardUiState } from "./types.ts";

export type WorkboardHost = object;

export type WorkboardClientContext = {
  host: WorkboardHost;
  client: GatewayBrowserClient | null;
};

type WorkboardLiveRefreshEntry = {
  client: GatewayBrowserClient | null;
  refresh?: () => Promise<boolean>;
  readRefused?: () => boolean;
  shouldDefer?: () => boolean;
};

type WorkboardRuntime = {
  listeners?: Set<(deletedBoardId?: string) => void>;
  state?: WorkboardUiState;
  cardsRevision?: WorkboardChange | null;
  /** Optional exact card presented in addition to the paged window. */
  outsideWindowCardId?: string;
  loadPromise?: Promise<boolean>;
  loadClient?: GatewayBrowserClient;
  readAccess?: WorkboardReadAccess;
  refusedClient?: GatewayBrowserClient;
  loadError?: string;
  loadSource?: WorkboardRefreshSource;
  liveLastChange?: WorkboardChange;
  liveRefreshPending?: boolean;
  liveRefreshPromise?: Promise<void>;
  liveRefreshRetry?: WorkboardReadRetry;
  liveRefreshEntry?: WorkboardLiveRefreshEntry;
};

const workboardRuntimes = new WeakMap<WorkboardHost, WorkboardRuntime>();
export function subscribeWorkboard(
  host: WorkboardHost,
  listener: (deletedBoardId?: string) => void,
) {
  const runtime = getWorkboardRuntime(host);
  const listeners = (runtime.listeners ??= new Set());
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyWorkboard(host: WorkboardHost, deletedBoardId?: string) {
  for (const listener of getWorkboardRuntime(host).listeners ?? []) {
    listener(deletedBoardId);
  }
}

export function invalidateWorkboardLoads(host: WorkboardHost) {
  const runtime = getWorkboardRuntime(host);
  const state = runtime.state;
  if (state) {
    if (runtime.loadPromise) {
      if (!state.draftSaving) {
        state.loading = false;
      }
      if (!state.loaded) {
        state.loadAttempted = false;
      }
    }
  }
  delete runtime.cardsRevision;
  delete runtime.loadPromise;
  delete runtime.loadClient;
}

export function syncWorkboardReadAccess(host: WorkboardHost, access: WorkboardReadAccess): void {
  const runtime = getWorkboardRuntime(host);
  if (runtime.readAccess !== access) {
    runtime.readAccess = access;
    delete runtime.refusedClient;
  }
}

export function stopWorkboardLiveRefresh(host: WorkboardHost): void {
  const runtime = getWorkboardRuntime(host);
  const loadInFlight = Boolean(runtime.loadPromise);
  runtime.liveRefreshRetry?.reset();
  delete runtime.liveRefreshEntry;
  delete runtime.liveRefreshPromise;
  delete runtime.liveLastChange;
  delete runtime.liveRefreshPending;
  if (loadInFlight) {
    invalidateWorkboardLoads(host);
  }
}

export function resetWorkboardConnectionState(host: WorkboardHost) {
  const runtime = getWorkboardRuntime(host);
  const state = runtime.state;
  if (state) {
    // Detach stale loads so reconnecting can start fresh without letting the
    // old request clear a concurrent draft-save loading state.
    if (!state.draftSaving) {
      state.loading = false;
    }
    // Keep cached cards visible across disconnects, but require a canonical
    // reload before accepting writes against data that may now be stale.
    state.mutationReadiness = "canonical_reload_required";
    state.inlinePreviews.clear();
    state.loaded = false;
    state.loadAttempted = false;
  }
  invalidateWorkboardLoads(host);
}

function createDefaultState(): WorkboardUiState {
  return {
    loading: false,
    loaded: false,
    loadAttempted: false,
    mutationReadiness: "ready",
    error: null,
    cards: [],
    inlinePreviews: new Map(),
    pendingDrops: new Map(),
    nextCursor: null,
    boards: [],
    statuses: WORKBOARD_STATUSES,
    lastDispatchSummary: null,
    dispatching: false,
    query: "",
    searchOpen: false,
    priorityFilter: new Set(),
    statusFilter: new Set(),
    attentionFilter: new Set(),
    donePeriod: "all",
    agentFilter: "all",
    boardFilter: "__all__",
    showArchived: false,
    layout: "comfortable",
    viewMode: "board",
    emptyColumnMode: "show",
    collapsedStatuses: new Set(),
    expandedEmptyStatuses: new Set(),
    lastRefreshAt: null,
    lastRefreshError: null,
    ...WORKBOARD_DRAFT_DEFAULTS,
    draftSaving: false,
    detailCardId: null,
    detailTab: "overview",
    detailCommentBody: "",
    detailCommentDrafts: new Map(),
    pendingArchives: new Map(),
    busyCardIds: new Set(),
    selectedCardIds: new Set(),
    bulkDialog: null,
    bulkSaving: false,
    bulkResult: null,
    draggedCardId: null,
    dragOverStatus: null,
    dragBeforeCardId: null,
  };
}

export function getWorkboardRuntime(host: WorkboardHost): WorkboardRuntime {
  let runtime = workboardRuntimes.get(host);
  if (!runtime) {
    runtime = {};
    workboardRuntimes.set(host, runtime);
  }
  return runtime;
}

export function getWorkboardState(host: WorkboardHost): WorkboardUiState {
  const runtime = getWorkboardRuntime(host);
  runtime.state ??= createDefaultState();
  return runtime.state;
}

export function workboardMutationsReady(state: WorkboardUiState): boolean {
  return state.mutationReadiness === "ready";
}

export function workboardHasActiveWrites(state: WorkboardUiState): boolean {
  return Boolean(state.bulkSaving || state.draftSaving || state.busyCardIds.size);
}

export function hasCurrentWorkboardCards(host: WorkboardHost, payload: unknown): boolean {
  const change = normalizeWorkboardChange(payload);
  const held = getWorkboardRuntime(host).cardsRevision;
  return Boolean(
    change && held && change.epoch === held.epoch && change.cardsRevision === held.revision,
  );
}
