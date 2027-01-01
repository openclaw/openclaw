import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import type { RouteLocation } from "@openclaw/uirouter";
import type { SessionArchivedFilter, SessionListOptions } from "../../lib/sessions/index.ts";
import { parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import { SESSIONS_PAGE_DEFAULT_LIMIT } from "../../lib/sessions/session-requests.ts";

export function sessionRouteOptions(location: RouteLocation) {
  const search = new URLSearchParams(location.search);
  const linkedSessionKey = search.get("session")?.trim() || null;
  const requestedStatus = search.get("status");
  const statusFilter: SessionArchivedFilter =
    requestedStatus === "archived" ? "archived" : requestedStatus === "all" ? "all" : "active";
  const deviceFilter = !linkedSessionKey && search.get("device")?.trim();
  return { linkedSessionKey, statusFilter, ...(deviceFilter ? { deviceFilter } : {}) };
}

export function buildSessionsListQuery(
  scopeId: string | null,
  filters: {
    activeMinutes?: string;
    limit?: string;
    includeGlobal: boolean;
    includeUnknown: boolean;
    statusFilter: SessionArchivedFilter;
    searchQuery?: string;
    deviceFilter?: string | null;
    groupFilter?: string | null;
    ownerFilter?: string | null;
  },
  linkedSessionKey?: string | null,
  search = filters.searchQuery,
): SessionListOptions {
  const deepLinkSessionKey = linkedSessionKey?.trim() || null;
  const scopeAgentId = parseAgentSessionKey(deepLinkSessionKey)?.agentId ?? scopeId?.trim();
  const querySearch = deepLinkSessionKey ?? search?.trim();
  const activeMinutes =
    !deepLinkSessionKey && filters.statusFilter === "active"
      ? parseStrictPositiveInteger(filters.activeMinutes)
      : undefined;
  return {
    source: "sessions-page",
    excludeDock: !deepLinkSessionKey,
    ...(querySearch ? {} : { excludeSideChats: true }),
    rowMode: "compact",
    limit: deepLinkSessionKey
      ? SESSIONS_PAGE_DEFAULT_LIMIT
      : (parseStrictPositiveInteger(filters.limit) ?? SESSIONS_PAGE_DEFAULT_LIMIT),
    ...(activeMinutes ? { activeMinutes } : {}),
    ...(querySearch ? { search: querySearch } : {}),
    includeGlobal: deepLinkSessionKey ? true : filters.includeGlobal,
    includeUnknown: deepLinkSessionKey ? true : filters.includeUnknown,
    includeDerivedTitles: true,
    includeLastMessage: false,
    archivedFilter: filters.statusFilter,
    ...(scopeAgentId ? { agentId: scopeAgentId } : {}),
    ...(!deepLinkSessionKey && filters.deviceFilter ? { environmentId: filters.deviceFilter } : {}),
    ...(!deepLinkSessionKey && filters.groupFilter ? { group: filters.groupFilter } : {}),
    ...(!deepLinkSessionKey && filters.ownerFilter ? { ownerId: filters.ownerFilter } : {}),
  };
}
