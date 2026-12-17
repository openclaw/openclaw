import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { SessionCapability } from "./index.ts";
import type { SessionArchivedFilter } from "./navigation.ts";

const CHILD_SESSION_LIST_PAGE_SIZE = 100;
export const CHILD_SESSION_ROSTER_PAGE_SIZE = 10_000;
export const childSessionArchiveFilter = (filter: SessionArchivedFilter) =>
  filter === "active" ? undefined : filter;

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
    ...(params.sidebarChildren ? { sidebarChildren: true as const } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.involvingMe ? { involvingMe: params.involvingMe } : {}),
  };
  let snapshot = params.initialResult ? params.sessions.listSnapshot(query) : undefined;
  if (snapshot?.error) {
    throw new Error(snapshot.error);
  }
  for (let pass = 0; pass < 4; pass++) {
    let offset = 0;
    for (;;) {
      if (
        offset ||
        !snapshot?.result ||
        snapshot.pagination?.hasMore !== false ||
        (snapshot.pagination.totalCount ?? 0) > snapshot.pagination.count
      ) {
        await params.sessions.refreshList(offset ? { ...query, offset, append: true } : query);
        snapshot = params.sessions.listSnapshot(query);
      }
      if (!params.isCurrent()) {
        return null;
      }
      const { result, pagination, error } = snapshot;
      if (error || !result) {
        throw new Error(error || "child session list returned no result");
      }
      if (!pagination?.hasMore) {
        if (!pagination || pagination.count >= (pagination.totalCount ?? 0)) {
          return result.sessions;
        }
        break;
      }
      const next = pagination.nextOffset ?? 0;
      if (next <= offset) {
        break;
      }
      offset = next;
    }
    snapshot = undefined;
  }
  throw new Error("The child session list kept changing. Try again.");
}
