import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import type { DashboardGalleryFilters } from "./gallery-filters.ts";

export type DashboardReturnEntry = {
  key: string;
  top: number;
  focus: boolean;
};

type GalleryReturn = {
  agentScope: string | null;
  gatewayScope: number;
  filters: Pick<DashboardGalleryFilters, "query" | "ownerIds">;
  entry?: DashboardReturnEntry;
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
): void {
  const viewport = link.closest(".content");
  const window = link.ownerDocument.defaultView;
  if (!viewport || !window) {
    return;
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
      return;
    }
  }
  let receipts = returns.get(context);
  if (!receipts) {
    receipts = new Map();
    returns.set(context, receipts);
  }
  receipts.delete(marker);
  receipts.set(marker, {
    agentScope: context.agentSelection.state.scopeId,
    gatewayScope: gatewayPresentationScope(context.gateway).key,
    filters: { query: filters.query, ownerIds: [...filters.ownerIds] },
    entry: {
      key,
      top: link.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
      focus: link === link.ownerDocument.activeElement,
    },
  });
  if (receipts.size > maxSavedReturns) {
    const oldest = receipts.keys().next();
    if (!oldest.done) {
      receipts.delete(oldest.value);
    }
  }
}

export function readDashboardReturn(context: ApplicationContext): GalleryReturn | undefined {
  const marker = returnMarker(globalThis.history?.state);
  const receipt = marker ? returns.get(context)?.get(marker) : undefined;
  return receipt &&
    receipt.agentScope === context.agentSelection.state.scopeId &&
    receipt.gatewayScope === gatewayPresentationScope(context.gateway).key
    ? receipt
    : undefined;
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
  if (saved?.entry === entry) {
    delete saved.entry;
  }
}
