import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { CHILD_SESSION_ROSTER_PAGE_SIZE, childSessionListQuery } from "./child-session-query.ts";
import type { SessionCapability, SessionListOptions } from "./index.ts";
export { childSessionListQuery, CHILD_SESSION_ROSTER_PAGE_SIZE } from "./child-session-query.ts";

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

export async function hydrateSwarmSessionRows(params: {
  sessions: Pick<SessionCapability, "refreshList" | "listSnapshot" | "inheritRow">;
  parentKey: string;
  isCurrent: () => boolean;
  initialResult?: SessionsListResult;
}): Promise<GatewaySessionRow[] | null> {
  const rows = await fetchChildSessionRows({
    ...params,
    query: childSessionListQuery(params.parentKey, CHILD_SESSION_ROSTER_PAGE_SIZE),
  });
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
  return (
    removedMember ||
    missingDetail ||
    initialGroupGrowth ||
    initialUnlistedActiveGroups.size > (observedParent.swarm?.otherActiveGroups ?? 0)
  );
}
