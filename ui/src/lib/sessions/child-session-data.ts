import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { SessionCapability } from "./index.ts";
import type { SessionListSnapshot } from "./session-capability.ts";

const CHILD_SESSION_LIST_PAGE_SIZE = 100;
export const CHILD_SESSION_ROSTER_PAGE_SIZE = 10_000;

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
  agentId?: string;
  involvingMe?: true;
  pageSize?: number;
  isCurrent: () => boolean;
  initialResult?: SessionsListResult;
}): Promise<GatewaySessionRow[] | null> {
  const query = {
    ...childSessionListQuery(params.parentKey, params.pageSize),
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
  if (!params.initialResult) {
    await params.sessions.refreshList(query);
  }
  if (!params.isCurrent()) {
    return null;
  }
  const first = readResult();
  const missingResultError = "child session list returned no result";
  if (!first) {
    if (params.initialResult) {
      return [];
    }
    throw new Error(missingResultError);
  }
  if (!(pagination?.hasMore ?? first.hasMore)) {
    const rows = new Map(first.sessions.map((row) => [row.key, row]));
    if ((pagination?.count ?? rows.size) >= (pagination?.totalCount ?? first.totalCount ?? 0)) {
      return [...rows.values()];
    }
  }
  const [{ fetchPagedSessionRows }] = await Promise.all([
    retryControlUiImport(() => import("./paged-session-rows.ts")),
    params.initialResult && params.sessions.refreshList(query),
  ]);
  if (!params.isCurrent()) {
    return null;
  }
  return fetchPagedSessionRows({
    list: async (offset) => {
      await params.sessions.refreshList({
        ...query,
        ...(offset > 0 ? { offset, append: true } : {}),
      });
      return readResult();
    },
    initialResult: readResult(),
    resultKind: "window",
    windowPagination: () => pagination,
    isCurrent: params.isCurrent,
    missingResultError,
    incompletePaginationError: "The child session list kept changing. Try again.",
  });
}
