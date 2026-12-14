import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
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
  const missingResultError = "child session list returned no result";
  const list = async (offset: number) => {
    await params.sessions.refreshList({
      ...query,
      ...(offset > 0 ? { offset, append: true } : {}),
    });
    return readResult();
  };
  const first = params.initialResult ? readResult() : await list(0);
  if (!params.isCurrent()) {
    return null;
  }
  if (!first) {
    if (params.initialResult) {
      return [];
    }
    throw new Error(missingResultError);
  }
  const readWindow = (result: SessionsListResult) => {
    const total = pagination?.totalCount ?? result.totalCount;
    const count = pagination?.count ?? result.sessions.length;
    const more = pagination?.hasMore ?? result.hasMore ?? (total !== undefined && count < total);
    if (!more && (total === undefined || count >= total)) {
      return { rows: [...new Map(result.sessions.map((row) => [row.key, row])).values()] };
    }
    return { nextOffset: more ? (pagination?.nextOffset ?? result.nextOffset ?? count) : 0 };
  };
  const initial = readWindow(first);
  if (initial.rows) {
    return initial.rows;
  }
  const [{ fetchPagedSessionRows }] = await Promise.all([
    import("./paged-session-rows.ts"),
    params.initialResult && params.sessions.refreshList(query),
  ]);
  if (!params.isCurrent()) {
    return null;
  }
  return fetchPagedSessionRows({
    list,
    initialResult: readResult(),
    window: readWindow,
    isCurrent: params.isCurrent,
    missingResultError,
    incompletePaginationError: "The child session list kept changing. Try again.",
  });
}
