import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { SessionCapability, SessionListOptions } from "./index.ts";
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
  query: SessionListOptions & { spawnedBy: string };
  isCurrent: () => boolean;
  initialResult?: SessionsListResult;
}): Promise<GatewaySessionRow[] | null> {
  const { query, sessions } = params;
  let snapshot = params.initialResult ? sessions.listSnapshot(query) : undefined;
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
        await sessions.refreshList(offset ? { ...query, offset, append: true } : query);
        snapshot = sessions.listSnapshot(query);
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
