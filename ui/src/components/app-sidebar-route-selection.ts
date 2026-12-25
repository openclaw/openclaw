import type { GatewaySessionRow } from "../api/types.ts";
import { findCurrentSessionRow } from "../lib/sessions/navigation.ts";
import {
  createUiSessionRowMatcher,
  isUiGlobalSessionKey,
  type UiSessionDefaultsHost,
} from "../lib/sessions/session-key.ts";

/** How the route presents one row. Absent keys read as all false. */
export type SidebarRouteRowFlags = {
  /** The row standing for the current session (aria-current, kept visible past limits). */
  readonly active?: true;
  /** The current session's own row on a session route: the highlighted row. */
  readonly highlighted?: true;
};

/**
 * Which sidebar row the route makes current. Presentation only: projected rows, trees, zones
 * and sections are built without it, so switching between listed sessions leaves them as they
 * are, and rows read their flags at render time from a projection keyed by row key (the
 * sidebar component owns it), so only the rows whose flags changed update.
 */
export type SidebarRouteSelection = {
  readonly activeKey: string | null;
  readonly highlightedKey: string | null;
  /** At most the active and highlighted rows. */
  readonly rows: ReadonlyMap<string, SidebarRouteRowFlags>;
};

export const NO_SIDEBAR_ROUTE_SELECTION: SidebarRouteSelection = {
  activeKey: null,
  highlightedKey: null,
  rows: new Map(),
};

/** Whether a row is the conversation `sessionKey` names, with agent-scoped global rows. */
function sessionRowMatcher(
  defaults: UiSessionDefaultsHost,
  sessionKey: string,
  sessionsAgentId: string | null,
) {
  const matches = createUiSessionRowMatcher(defaults, sessionKey);
  return (row: Pick<GatewaySessionRow, "key" | "agentId">) =>
    matches(row.key, row.agentId ?? (isUiGlobalSessionKey(row.key) ? sessionsAgentId : undefined));
}

/** The active row is the row navigation selects for the current session. */
export function resolveSidebarRouteSelection(input: {
  currentSessionKey: string;
  highlight: boolean;
  visibleSessionRows: readonly GatewaySessionRow[];
  defaults: UiSessionDefaultsHost;
  sessionsAgentId: string | null;
}): SidebarRouteSelection {
  const { currentSessionKey } = input;
  const activeKey = currentSessionKey
    ? (findCurrentSessionRow(
        input.visibleSessionRows,
        currentSessionKey,
        sessionRowMatcher(input.defaults, currentSessionKey, input.sessionsAgentId),
      )?.key ?? null)
    : null;
  const highlightedKey = input.highlight && currentSessionKey ? currentSessionKey : null;
  return markSidebarRoute(activeKey, highlightedKey);
}

/**
 * Whether a row's composer is the open one, so it hides its draft dot: any row for the
 * highlighted conversation, aliases included. Only rows with a draft ask.
 */
export function sidebarRouteOpensDraft(
  selection: SidebarRouteSelection,
  row: Pick<GatewaySessionRow, "key" | "agentId">,
  defaults: UiSessionDefaultsHost,
  sessionsAgentId: string | null,
): boolean {
  const { highlightedKey } = selection;
  return (
    highlightedKey !== null &&
    (row.key === highlightedKey ||
      sessionRowMatcher(defaults, highlightedKey, sessionsAgentId)(row))
  );
}

export function markSidebarRoute(
  activeKey: string | null,
  highlightedKey: string | null,
): SidebarRouteSelection {
  const rows = new Map<string, SidebarRouteRowFlags>();
  if (activeKey !== null) {
    rows.set(activeKey, { active: true });
  }
  if (highlightedKey !== null) {
    rows.set(highlightedKey, { ...rows.get(highlightedKey), highlighted: true });
  }
  return { activeKey, highlightedKey, rows };
}

export function sameSidebarRouteSelection(a: SidebarRouteSelection, b: SidebarRouteSelection) {
  return a.activeKey === b.activeKey && a.highlightedKey === b.highlightedKey;
}

/**
 * The selection for a Solid computation: reading the flag keys subscribes it to the routed
 * rows changing, which the plain selection does not.
 */
export function trackSidebarRouteSelection(host: {
  readonly routeFlags: Readonly<Record<string, SidebarRouteRowFlags | undefined>>;
  sidebarRouteSelection(): SidebarRouteSelection;
}): SidebarRouteSelection {
  Object.keys(host.routeFlags);
  return host.sidebarRouteSelection();
}

/** Whether a descendant of the row is the active or highlighted row. */
type RoutedTreeRow = { readonly key: string; readonly children: readonly RoutedTreeRow[] };

export function sidebarRouteBelow(
  row: { readonly children: readonly RoutedTreeRow[] },
  selection: SidebarRouteSelection,
): boolean {
  if (selection.rows.size === 0) {
    return false;
  }
  const pending = [...row.children];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (selection.rows.has(next.key)) {
      return true;
    }
    pending.push(...next.children);
  }
  return false;
}
