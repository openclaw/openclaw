import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { CHILD_SESSION_ROSTER_PAGE_SIZE, childSessionListQuery } from "./child-session-query.ts";
import type { SessionCapability } from "./index.ts";
import type { SessionListSnapshot } from "./session-capability.ts";
export { childSessionListQuery, CHILD_SESSION_ROSTER_PAGE_SIZE } from "./child-session-query.ts";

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
  if (!params.initialResult || params.sessions.listSnapshot(query).loading) {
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
  const { fetchPagedSessionRows } = await retryControlUiImport(
    () => import("./paged-session-rows.ts"),
  );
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

export async function hydrateSwarmSessionRows(params: {
  sessions: Pick<SessionCapability, "refreshList" | "listSnapshot" | "inheritRow">;
  parentKey: string;
  isCurrent: () => boolean;
  initialResult?: SessionsListResult;
}): Promise<GatewaySessionRow[] | null> {
  const rows = await fetchChildSessionRows({ ...params, pageSize: CHILD_SESSION_ROSTER_PAGE_SIZE });
  const runtimeSampledAt = Date.now();
  return rows?.map((row) => params.sessions.inheritRow({ ...row, runtimeSampledAt }, row)) ?? null;
}

export function needsParentRefresh(
  observedParent: GatewaySessionRow,
  result: SessionsListResult,
  childRows: readonly GatewaySessionRow[],
  childrenRead: boolean,
): boolean {
  const previousChildren = new Map(childRows.map((row) => [row.key, row]));
  const described = new Map(
    observedParent.swarm?.groups.flatMap((group) =>
      (group.children ?? []).map(
        (child) => [child.sessionKey, { ...child, groupId: group.groupId }] as const,
      ),
    ),
  );
  const changedMembers = result.sessions.filter((row) => {
    const previous = previousChildren.get(row.key);
    return previous?.swarmGroupId !== row.swarmGroupId;
  });
  const initialGroupSizes = new Map<string, number>();
  const initialUnlistedActiveGroups = new Set<string>();
  if (!childrenRead) {
    for (const row of result.sessions) {
      if (row.swarmGroupId) {
        initialGroupSizes.set(row.swarmGroupId, (initialGroupSizes.get(row.swarmGroupId) ?? 0) + 1);
        if (
          (row.status === "running" || row.status === "queued") &&
          !observedParent.swarm?.groups.some((group) => group.groupId === row.swarmGroupId)
        ) {
          initialUnlistedActiveGroups.add(row.swarmGroupId);
        }
      }
    }
  }
  const currentKeys = new Set(result.sessions.map((row) => row.key));
  const removedMember = [...described.keys()].some(
    (key) => previousChildren.has(key) && !currentKeys.has(key),
  );
  const initialGroupGrowth = observedParent.swarm?.groups.some(
    (group) =>
      (initialGroupSizes.get(group.groupId) ?? 0) >
      group.queued + group.running + group.done + group.failed,
  );
  const missingDetail = changedMembers.some((row) => {
    const member = described.get(row.key);
    if (!member && !childrenRead) {
      const group = observedParent.swarm?.groups.find(
        (candidate) => candidate.groupId === row.swarmGroupId,
      );
      if (
        !group ||
        group.children?.length !== group.queued + group.running + group.done + group.failed
      ) {
        return false;
      }
    }
    return row.swarmGroupId && member?.groupId !== row.swarmGroupId;
  });
  return Boolean(
    removedMember ||
    missingDetail ||
    initialGroupGrowth ||
    initialUnlistedActiveGroups.size > (observedParent.swarm?.otherActiveGroups ?? 0),
  );
}
