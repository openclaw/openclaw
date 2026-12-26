import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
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
  const { query, sessions, isCurrent } = params;
  if (!params.initialResult || sessions.listSnapshot(query).loading) {
    await sessions.refreshList(query);
  }
  const readWindow = () => {
    const { result, pagination, error } = sessions.listSnapshot(query);
    if (error || !result) {
      throw new Error(error || "child session list returned no result");
    }
    if (pagination?.hasMore) {
      return pagination.nextOffset ?? 0;
    }
    return pagination && pagination.count < (pagination.totalCount ?? 0) ? 0 : result.sessions;
  };
  if (!isCurrent()) {
    return null;
  }
  const first = readWindow();
  if (typeof first !== "number") {
    return first;
  }
  const { continueChildSessionRows } = await retryControlUiImport(
    () => import("./paged-session-rows.ts"),
  );
  return continueChildSessionRows(sessions, query, readWindow, isCurrent);
}
