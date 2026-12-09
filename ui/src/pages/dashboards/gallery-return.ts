import { routeIdFromPath } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import type { DashboardGalleryFilters } from "./gallery-filters.ts";

export type DashboardReturnEntry = {
  key: string;
  top: number;
  focus: boolean;
};

export type DashboardReturnRequest = DashboardReturnEntry | null;

type GalleryReturn = {
  agentScope: string | null;
  gatewayScope: number;
  filters: Pick<DashboardGalleryFilters, "query" | "ownerIds">;
  entry?: { anchor: DashboardReturnEntry; dashboardHistoryKey: string };
};

const historyKey = "openclawDashboardReturn";
const maxSavedReturns = 32;
const returns = new WeakMap<ApplicationContext, Map<string, GalleryReturn>>();
let sequence = 0;

function returnMarker(state: unknown): string | undefined {
  return state &&
    typeof state === "object" &&
    historyKey in state &&
    typeof state[historyKey] === "string"
    ? state[historyKey]
    : undefined;
}

export function rememberDashboardReturn(
  context: ApplicationContext,
  filters: DashboardGalleryFilters,
  key: string,
  link: HTMLAnchorElement,
): (() => void) | undefined {
  const viewport = link.closest(".content");
  const window = link.ownerDocument.defaultView;
  if (!viewport || !window) {
    return undefined;
  }
  const state: unknown = window.history.state;
  const previous = returnMarker(state);
  const marker = previous ?? `${window.performance.timeOrigin}:${++sequence}`;
  if (!previous) {
    try {
      window.history.replaceState(
        { ...(typeof state === "object" && state), [historyKey]: marker },
        "",
      );
    } catch {
      return undefined;
    }
  }
  let receipts = returns.get(context);
  if (!receipts) {
    receipts = new Map();
    returns.set(context, receipts);
  }
  receipts.delete(marker);
  const anchor: DashboardReturnEntry = {
    key,
    top: link.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
    focus: link === link.ownerDocument.activeElement,
  };
  const receipt: GalleryReturn = {
    agentScope: context.agentSelection.state.scopeId,
    gatewayScope: gatewayPresentationScope(context.gateway).key,
    filters: { query: filters.query, ownerIds: [...filters.ownerIds] },
  };
  receipts.set(marker, receipt);
  if (receipts.size > maxSavedReturns) {
    const oldest = receipts.keys().next();
    if (!oldest.done) {
      receipts.delete(oldest.value);
    }
  }
  const navigation = window.navigation;
  const gallery = navigation?.currentEntry;
  return () => {
    const destination = navigation?.currentEntry;
    if (gallery && destination?.index === gallery.index + 1) {
      receipt.entry = { anchor, dashboardHistoryKey: destination.key };
    }
  };
}

export function readDashboardReturn(
  context: ApplicationContext,
): { filters: GalleryReturn["filters"]; entry?: DashboardReturnEntry } | undefined {
  const marker = returnMarker(globalThis.history?.state);
  const receipt = marker ? returns.get(context)?.get(marker) : undefined;
  if (
    !receipt ||
    receipt.agentScope !== context.agentSelection.state.scopeId ||
    receipt.gatewayScope !== gatewayPresentationScope(context.gateway).key
  ) {
    return undefined;
  }
  const entry = receipt.entry;
  if (!entry) {
    return { filters: receipt.filters };
  }
  const navigation = globalThis.navigation;
  const current = navigation?.currentEntry;
  const forward = current ? navigation.entries()[current.index + 1] : undefined;
  const returnsFromDashboard =
    forward?.sameDocument &&
    forward.key === entry.dashboardHistoryKey &&
    forward.url &&
    routeIdFromPath(new URL(forward.url).pathname, context.basePath) === "dashboard";
  return { filters: receipt.filters, entry: returnsFromDashboard ? entry.anchor : undefined };
}

export function forgetDashboardReturn(
  context: ApplicationContext,
  entry?: DashboardReturnEntry,
): void {
  const marker = returnMarker(globalThis.history?.state);
  if (!marker) {
    return;
  }
  const receipts = returns.get(context);
  if (!entry) {
    receipts?.delete(marker);
    return;
  }
  const saved = receipts?.get(marker);
  if (saved?.entry?.anchor === entry) {
    delete saved.entry;
  }
}
