import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { sessionActivityTimestamp } from "../../../../src/shared/session-activity-timestamp.js";
import {
  isCronSessionDisplayKey,
  isSubagentSessionRow,
  isSystemCreatedSessionRow,
} from "../../../../src/shared/session-list-visibility.ts";
import type { GatewayHelloOk } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { parseCatalogSessionKey } from "./catalog-key.ts";
import {
  createUiSessionRowMatcher,
  isUiGlobalSessionKey,
  isDashboardSessionKey,
  isSessionKeyTiedToAgent,
  isSubagentSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
  readSessionDefaults,
  resolveUiDefaultAgentId,
  resolveUiConversationIdentity,
  resolveUiKnownSelectedGlobalAgentId,
  resolveUiSelectedGlobalAgentId,
  uiConversationMatches,
  storedUiConversationMatches,
  type UiSessionDefaultsHost,
} from "./session-key.ts";
export type SessionArchivedFilter = "active" | "snoozed" | "archived" | "all";

export function rosterReply(row: GatewaySessionRow) {
  return row.lastAssistantMessage &&
    !isSubagentSessionRow(row.key, row) &&
    !isSystemCreatedSessionRow(row)
    ? row.lastAssistantMessage
    : undefined;
}

type SessionNavigationInput = {
  result: SessionsListResult | null;
  activeSession?: GatewaySessionRow | null;
  resultAgentId?: string | null;
  sessionKey: string;
  assistantAgentId?: string | null;
  hello?: GatewayHelloOk | null;
  showCron?: boolean;
  showSystem?: boolean;
  archivedFilter?: SessionArchivedFilter;
  compareSessions?: (a: GatewaySessionRow, b: GatewaySessionRow) => number;
  projectRows?: (
    rows: readonly GatewaySessionRow[],
    options: VisibleSessionRowOptions,
  ) => GatewaySessionRow[];
};

export type SessionScopeHost = {
  assistantAgentId?: string | null;
  agentsList?: {
    defaultId?: string | null;
    mainKey?: string | null;
    scope?: string | null;
    agents?: Array<{ id: string }>;
  } | null;
  hello: GatewayHelloOk | null;
};

export type SessionScopeHostWithKey = SessionScopeHost & {
  sessionKey: string;
};

export type SessionSelectionHost = UiSessionDefaultsHost & { sessionKey: string };

export type SessionRefreshTarget = { sessionKey: string; agentId?: string };

export function resolveSessionKey(
  sessionKey: string | undefined | null,
  hello: GatewayHelloOk | null | undefined,
): string {
  const raw = normalizeOptionalString(sessionKey) ?? "";
  const defaults = readSessionDefaults({ hello });
  const mainSessionKey = normalizeOptionalString(defaults?.mainSessionKey);
  if (!mainSessionKey) {
    return raw;
  }
  if (!raw) {
    return mainSessionKey;
  }
  const mainKey = normalizeOptionalLowercaseString(defaults?.mainKey) ?? "main";
  const defaultAgentId = normalizeOptionalString(defaults?.defaultAgentId);
  const isAlias =
    raw === "main" ||
    raw === mainKey ||
    (defaultAgentId &&
      (raw === `agent:${defaultAgentId}:main` || raw === `agent:${defaultAgentId}:${mainKey}`));
  return isAlias ? mainSessionKey : raw;
}

export function scopedAgentIdForSession(
  host: SessionScopeHost,
  sessionKey: string | undefined | null,
): string | undefined {
  const identity = resolveUiConversationIdentity(host, normalizeOptionalString(sessionKey) ?? "");
  return identity.sessionKey === "global" ? identity.agentId : undefined;
}

export function scopedAgentParamsForSession(
  host: SessionScopeHost,
  sessionKey: string,
): { agentId?: string } {
  const agentId = scopedAgentIdForSession(host, sessionKey);
  return agentId ? { agentId } : {};
}

export function scopedAgentListParamsForSession(
  host: SessionScopeHost,
  sessionKey: string,
): { agentId?: string } {
  const parsed = parseAgentSessionKey(sessionKey);
  const normalizedSessionKey = normalizeLowercaseStringOrEmpty(sessionKey);
  const agentId =
    parsed?.agentId ??
    (normalizedSessionKey === "global"
      ? resolveUiKnownSelectedGlobalAgentId(host)
      : normalizedSessionKey === "unknown"
        ? undefined
        : resolveUiDefaultAgentId(host));
  return agentId ? { agentId: normalizeAgentId(agentId) } : {};
}

export function scopedAgentListParamsForRefreshTarget(
  host: SessionScopeHost,
  target: SessionRefreshTarget,
): { agentId?: string } {
  const agentId =
    normalizeOptionalString(target.agentId) ??
    scopedAgentListParamsForSession(host, target.sessionKey).agentId;
  return agentId ? { agentId } : {};
}

export function visibleSessionMatches(
  host: SessionSelectionHost,
  sessionKey: string,
  agentId: string | undefined,
): boolean {
  return uiConversationMatches(host, host.sessionKey, sessionKey, agentId);
}

export function visibleStoredSessionMatches(
  host: SessionSelectionHost,
  sessionKey: string,
  agentId: string | undefined,
): boolean {
  return storedUiConversationMatches(host, host.sessionKey, sessionKey, agentId);
}

// A legacy stored address may match several live routes; a captured UI hint
// fences presentation only and never supplies a new wire destination.
export function visibleDeliverySessionMatches(
  host: SessionSelectionHost,
  scope: SessionRefreshTarget,
  routingSessionKey?: string,
  requestingSessionKey?: string,
): boolean {
  const matches =
    routingSessionKey === undefined ? visibleStoredSessionMatches : visibleSessionMatches;
  return (
    matches(host, routingSessionKey ?? scope.sessionKey, scope.agentId) &&
    (requestingSessionKey === undefined ||
      visibleSessionMatches(host, requestingSessionKey, scope.agentId))
  );
}

export function filterSessionRows(
  result: SessionsListResult,
  options: {
    archivedFilter: SessionArchivedFilter;
    isHidden?: (row: GatewaySessionRow) => boolean;
  },
): SessionsListResult {
  const sessions = result.sessions.filter(
    (row) =>
      row.key &&
      sessionMatchesArchivedFilter(row, options.archivedFilter) &&
      !options.isHidden?.(row),
  );
  return {
    ...result,
    count: sessions.length,
    sessions,
  };
}

type VisibleSessionRowOptions = {
  currentSessionKey?: string;
  agentId: string;
  defaultAgentId: string;
  filterByAgent?: boolean;
  showCron?: boolean;
  showSystem?: boolean;
  archivedFilter?: SessionArchivedFilter;
};

export function sessionMatchesArchivedFilter(
  row: GatewaySessionRow,
  archivedFilter: SessionArchivedFilter = "active",
): boolean {
  if (archivedFilter === "all") {
    return true;
  }
  return (row.archived === true) === (archivedFilter === "archived");
}

export function sessionMatchesVisibleSessionScope(
  row: GatewaySessionRow,
  options: VisibleSessionRowOptions,
): boolean {
  return (
    sessionMatchesArchivedFilter(row, options.archivedFilter) &&
    row.kind !== "global" &&
    row.kind !== "unknown" &&
    row.isDock !== true &&
    (options.showCron === true || !isCronSessionDisplayKey(row.key)) &&
    (options.showSystem === true || !isSystemCreatedSessionRow(row)) &&
    (!options.filterByAgent ||
      isSessionKeyTiedToAgent(row.key, options.agentId, options.defaultAgentId))
  );
}

export function filterVisibleSessionRows(
  rows: readonly GatewaySessionRow[],
  options: VisibleSessionRowOptions,
): GatewaySessionRow[] {
  return rows.filter((row) => {
    if (
      row.key === options.currentSessionKey &&
      row.isDock !== true &&
      ((options.archivedFilter ?? "active") === "active" ||
        sessionMatchesArchivedFilter(row, options.archivedFilter))
    ) {
      return true;
    }
    return !isSubagentSessionKey(row.key) && sessionMatchesVisibleSessionScope(row, options);
  });
}

function compareSessionRowsByTimestamp(
  a: GatewaySessionRow,
  b: GatewaySessionRow,
  timestamp: (row: GatewaySessionRow) => number,
): number {
  const timeDiff = timestamp(b) - timestamp(a);
  return timeDiff !== 0 ? timeDiff : a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

export function compareSessionRowsByUpdatedAt(a: GatewaySessionRow, b: GatewaySessionRow): number {
  const pinnedStateDiff = Number(b.pinned === true) - Number(a.pinned === true);
  if (pinnedStateDiff !== 0) {
    return pinnedStateDiff;
  }
  const pinnedDiff = (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
  if (pinnedDiff !== 0) {
    return pinnedDiff;
  }
  return compareSessionRowsByTimestamp(a, b, (row) => row.updatedAt ?? 0);
}

export function compareSessionRowsByActivity(a: GatewaySessionRow, b: GatewaySessionRow): number {
  return compareSessionRowsByTimestamp(a, b, sessionActivityTimestamp);
}

function sessionNavigationScope(
  input: Pick<
    SessionNavigationInput,
    "sessionKey" | "assistantAgentId" | "hello" | "showCron" | "showSystem" | "archivedFilter"
  >,
) {
  const currentSessionKey = resolveSessionKey(input.sessionKey, input.hello);
  const defaultAgentId = resolveUiSelectedGlobalAgentId({
    assistantAgentId: input.assistantAgentId,
    hello: input.hello,
  });
  const selectedAgentId = parseAgentSessionKey(currentSessionKey)?.agentId ?? defaultAgentId;
  const visibilityOptions: VisibleSessionRowOptions = {
    currentSessionKey: currentSessionKey || undefined,
    agentId: selectedAgentId,
    defaultAgentId,
    filterByAgent: currentSessionKey.toLowerCase() !== "unknown",
    showCron: input.showCron,
    showSystem: input.showSystem,
    archivedFilter: input.archivedFilter,
  };
  return { currentSessionKey, selectedAgentId, defaultAgentId, visibilityOptions };
}

function listsCurrentSession(
  row: GatewaySessionRow | undefined,
  currentSessionKey: string,
  options: VisibleSessionRowOptions,
): row is GatewaySessionRow {
  return (
    row?.key === currentSessionKey &&
    !isSubagentSessionKey(currentSessionKey) &&
    sessionMatchesVisibleSessionScope(row, options)
  );
}

/**
 * The route's agent, and whether the route changes the visible list at all. It does not when
 * the current session is a row that passes the filters on its own: the list then holds the
 * same rows, in the same order, for every such route of that agent.
 */
export function resolveSessionNavigationRoute(
  input: Pick<
    SessionNavigationInput,
    | "result"
    | "sessionKey"
    | "assistantAgentId"
    | "hello"
    | "showCron"
    | "showSystem"
    | "archivedFilter"
  >,
) {
  const { currentSessionKey, selectedAgentId, visibilityOptions } = sessionNavigationScope(input);
  const row = input.result?.sessions.find((candidate) => candidate.key === currentSessionKey);
  return {
    currentSessionKey,
    selectedAgentId,
    listed: listsCurrentSession(row, currentSessionKey, visibilityOptions),
  };
}

/**
 * The row standing for the current session: its own row when the matcher accepts it (so a
 * switch between listed sessions resolves no other key), otherwise the first equivalent row.
 */
export function findCurrentSessionRow<Row extends Pick<GatewaySessionRow, "key">>(
  rows: readonly Row[],
  currentSessionKey: string,
  matches: (row: Row) => boolean,
): Row | undefined {
  const exact = currentSessionKey ? rows.find((row) => row.key === currentSessionKey) : undefined;
  return exact && matches(exact) ? exact : rows.find(matches);
}

export function resolveSessionNavigation(input: SessionNavigationInput) {
  const { currentSessionKey, selectedAgentId, defaultAgentId, visibilityOptions } =
    sessionNavigationScope(input);
  let matches: ReturnType<typeof createUiSessionRowMatcher> | undefined;
  const matchesCurrentSession = (row: GatewaySessionRow) => {
    matches ??= createUiSessionRowMatcher(input, currentSessionKey);
    return matches(
      row.key,
      row.agentId ?? (isUiGlobalSessionKey(row.key) ? input.resultAgentId : undefined),
    );
  };
  const selectedSession =
    findCurrentSessionRow(input.result?.sessions ?? [], currentSessionKey, matchesCurrentSession) ??
    (input.activeSession && matchesCurrentSession(input.activeSession)
      ? input.activeSession
      : undefined);
  const activeSession =
    currentSessionKey &&
    currentSessionKey.toLowerCase() !== "unknown" &&
    !parseCatalogSessionKey(currentSessionKey)
      ? {
          ...(selectedSession ?? {
            kind: "direct",
            updatedAt: null,
            titlePending: isDashboardSessionKey(currentSessionKey),
          }),
          key: currentSessionKey,
        }
      : undefined;
  if (listsCurrentSession(selectedSession, currentSessionKey, visibilityOptions)) {
    visibilityOptions.currentSessionKey = undefined;
  }
  const sortedSessions = (input.projectRows ?? filterVisibleSessionRows)(
    input.result?.sessions ?? [],
    visibilityOptions,
  ).toSorted(input.compareSessions ?? compareSessionRowsByUpdatedAt);
  let visibleSessions = sortedSessions;
  let activeRow = findCurrentSessionRow(visibleSessions, currentSessionKey, matchesCurrentSession);
  if (
    !activeRow &&
    activeSession &&
    activeSession.isDock !== true &&
    input.archivedFilter !== "archived"
  ) {
    activeRow = activeSession;
    visibleSessions = [activeRow, ...visibleSessions];
  }
  return {
    currentSessionKey,
    selectedAgentId,
    defaultAgentId,
    selectedSession: activeSession,
    routeOnlyRow: selectedSession ? undefined : activeSession,
    visibleSessions,
    activeRowKey: activeRow?.key ?? null,
  };
}
