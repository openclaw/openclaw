import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { SessionCapability, SessionListOptions } from "./index.ts";

const MAX_SESSION_LIST_PASSES = 4;

export async function continueChildSessionRows(
  sessions: Pick<SessionCapability, "refreshList">,
  query: SessionListOptions,
  readWindow: () => GatewaySessionRow[] | number,
  isCurrent: () => boolean,
): Promise<GatewaySessionRow[] | null> {
  let offset = 0;
  let pass = 1;
  while (isCurrent()) {
    const next = readWindow();
    if (typeof next !== "number") {
      return next;
    }
    if (next > offset) {
      offset = next;
    } else {
      if (++pass > MAX_SESSION_LIST_PASSES) {
        throw new Error("The child session list kept changing. Try again.");
      }
      offset = 0;
    }
    await sessions.refreshList(offset ? { ...query, offset, append: true } : query);
  }
  return null;
}

export async function fetchPagedSessionRows(params: {
  list: (offset: number) => Promise<SessionsListResult | null>;
  initialResult?: SessionsListResult | null;
  isCurrent?: () => boolean;
  mapPageRows?: (rows: GatewaySessionRow[]) => GatewaySessionRow[];
  missingResultError: string;
  stalledPaginationError?: string;
  incompletePaginationError?: string;
}): Promise<GatewaySessionRow[] | null> {
  if (params.initialResult === null) {
    return [];
  }
  const rowsByKey = new Map<string, GatewaySessionRow>();
  let expectedTotal: number | undefined;
  let receivedCount = 0;
  for (let pass = 0; pass < MAX_SESSION_LIST_PASSES; pass += 1) {
    const rowsBeforePass = rowsByKey.size;
    const seenOffsets = new Set<number>();
    let offset = 0;
    let prefetched = pass === 0 ? params.initialResult : undefined;
    while (!seenOffsets.has(offset)) {
      seenOffsets.add(offset);
      const result = prefetched ?? (await params.list(offset));
      prefetched = undefined;
      if (params.isCurrent && !params.isCurrent()) {
        return null;
      }
      if (!result) {
        throw new Error(params.missingResultError);
      }
      const totalCount = result.totalCount;
      if (totalCount !== undefined) {
        expectedTotal = Math.max(expectedTotal ?? 0, totalCount);
      }
      const rows = params.mapPageRows?.(result.sessions) ?? result.sessions;
      for (const row of rows) {
        rowsByKey.set(row.key, row);
      }
      receivedCount = rowsByKey.size;
      const hasMore =
        result.hasMore ??
        (result.totalCount !== undefined && offset + result.sessions.length < result.totalCount);
      if (!hasMore) {
        break;
      }
      const nextOffset = result.nextOffset ?? (result.offset ?? offset) + result.sessions.length;
      if (nextOffset <= offset) {
        if (params.stalledPaginationError) {
          throw new Error(params.stalledPaginationError);
        }
        break;
      }
      offset = nextOffset;
    }
    if (
      rowsByKey.size === rowsBeforePass ||
      expectedTotal === undefined ||
      receivedCount >= expectedTotal
    ) {
      break;
    }
  }
  if (
    params.incompletePaginationError &&
    expectedTotal !== undefined &&
    receivedCount < expectedTotal
  ) {
    throw new Error(params.incompletePaginationError);
  }
  return [...rowsByKey.values()];
}
