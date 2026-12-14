import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { SessionCapability } from "./index.ts";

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
  const { sessions, isCurrent, initialResult } = params;
  const readWindow = (empty = false) => {
    const { error, result, pagination } = sessions.listSnapshot(query);
    if (error) {
      throw new Error(error);
    }
    if (!result) {
      if (empty) {
        return [];
      }
      throw new Error("child session list returned no result");
    }
    const total = pagination?.totalCount ?? result.totalCount;
    const count = pagination?.count ?? result.sessions.length;
    const more = pagination?.hasMore ?? result.hasMore ?? (total !== undefined && count < total);
    if (more) {
      return pagination?.nextOffset ?? result.nextOffset ?? count;
    }
    const rows = new Map(result.sessions.map((row) => [row.key, row]));
    return total !== undefined && (pagination?.count ?? rows.size) < total ? 0 : [...rows.values()];
  };
  if (!initialResult) {
    await sessions.refreshList(query);
  }
  if (!isCurrent()) {
    return null;
  }
  const first = readWindow(Boolean(initialResult));
  if (typeof first !== "number") {
    return first;
  }
  const [{ continueChildSessionRows }] = await Promise.all([
    retryControlUiImport(() => import("./paged-session-rows.ts")),
    initialResult && sessions.refreshList(query),
  ]);
  return continueChildSessionRows(sessions, query, readWindow, isCurrent);
}
