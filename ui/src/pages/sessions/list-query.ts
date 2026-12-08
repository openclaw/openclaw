import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import type { SessionArchivedFilter, SessionListOptions } from "../../lib/sessions/index.ts";
import { parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import { SESSIONS_PAGE_DEFAULT_LIMIT } from "../../lib/sessions/session-requests.ts";

export function buildSessionsListQuery(
  scopeId: string | null,
  filters: {
    activeMinutes?: string;
    limit?: string;
    includeGlobal: boolean;
    includeUnknown: boolean;
    statusFilter: SessionArchivedFilter;
    searchQuery?: string;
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
    rowMode: "compact",
    // Invalid form input uses the page default, not the shared roster's page size.
    limit: deepLinkSessionKey
      ? SESSIONS_PAGE_DEFAULT_LIMIT
      : (parseStrictPositiveInteger(filters.limit) ?? SESSIONS_PAGE_DEFAULT_LIMIT),
    ...(activeMinutes ? { activeMinutes } : {}),
    ...(querySearch ? { search: querySearch } : {}),
    includeGlobal: deepLinkSessionKey ? true : filters.includeGlobal,
    includeUnknown: deepLinkSessionKey ? true : filters.includeUnknown,
    // Titles are already materialized for the selected rows; keep previews out of the roster.
    includeDerivedTitles: true,
    includeLastMessage: false,
    archivedFilter: filters.statusFilter,
    ...(scopeAgentId ? { agentId: scopeAgentId } : {}),
    // A deep link must find its session whatever the person or group filter says.
    ...(!deepLinkSessionKey && filters.groupFilter ? { group: filters.groupFilter } : {}),
    ...(!deepLinkSessionKey && filters.ownerFilter ? { ownerId: filters.ownerFilter } : {}),
  };
}
