import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { SessionCapability } from "./index.ts";
import type { SessionArchivedFilter } from "./navigation.ts";
import { fetchPagedSessionRows } from "./paged-session-rows.ts";
import type { SessionListSnapshot } from "./session-capability.ts";

const CHILD_SESSION_LIST_PAGE_SIZE = 100;
export const CHILD_SESSION_ROSTER_PAGE_SIZE = 10_000;

export function childSessionArchiveFilter(filter: SessionArchivedFilter) {
  return filter === "active" ? undefined : filter;
}

export function childSessionListQuery(parentKey: string, pageSize = CHILD_SESSION_LIST_PAGE_SIZE) {
  return {
    spawnedBy: parentKey,
    limit: pageSize,
    includeGlobal: false,
    includeUnknown: false,
    configuredAgentsOnly: true,
  };
}

export async function fetchChildSessionRows(params: {
  sessions: Pick<SessionCapability, "refreshList" | "listSnapshot">;
  parentKey: string;
  sidebarChildren?: true;
  archivedFilter?: SessionArchivedFilter;
  agentId?: string;
  involvingMe?: true;
  pageSize?: number;
  isCurrent: () => boolean;
  initialResult?: SessionsListResult;
}): Promise<GatewaySessionRow[] | null> {
  const query = {
    ...childSessionListQuery(params.parentKey, params.pageSize),
    ...(params.archivedFilter ? { archivedFilter: params.archivedFilter } : {}),
    ...(params.sidebarChildren ? { sidebarChildren: true } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.involvingMe ? { involvingMe: params.involvingMe } : {}),
  };
  let pagination: SessionListSnapshot["pagination"];
  const readResult = () => {
    const snapshot = params.sessions.listSnapshot(query);
    if (snapshot.error) {
      throw new Error(snapshot.error);
    }
    pagination = snapshot.pagination;
    return snapshot.result;
  };
  let initialResult = params.initialResult ? readResult() : undefined;
  if (
    initialResult &&
    (pagination?.hasMore !== false ||
      (pagination.totalCount !== undefined && pagination.count < pagination.totalCount))
  ) {
    await params.sessions.refreshList(query);
    if (!params.isCurrent()) {
      return null;
    }
    initialResult = readResult();
  }
  return fetchPagedSessionRows({
    list: async (offset) => {
      await params.sessions.refreshList({
        ...query,
        ...(offset > 0 ? { offset, append: true } : {}),
      });
      return readResult();
    },
    initialResult,
    resultKind: "window",
    windowPagination: () => pagination,
    isCurrent: params.isCurrent,
    missingResultError: "child session list returned no result",
    incompletePaginationError: "The child session list kept changing. Try again.",
  });
}
