import { isRecord } from "@openclaw/normalization-core/record-coerce";

export type ToolUsageRankingSnapshot = {
  version: 1;
  at: number;
  orderedToolIds: string[];
  newcomers?: Record<string, number>;
};

export function readToolUsageRankingSnapshot(value: unknown): ToolUsageRankingSnapshot | undefined {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.at !== "number" ||
    !Number.isFinite(value.at) ||
    !Array.isArray(value.orderedToolIds) ||
    !value.orderedToolIds.every((id) => typeof id === "string")
  ) {
    return undefined;
  }
  const newcomers: Record<string, number> = {};
  if (isRecord(value.newcomers)) {
    for (const [id, at] of Object.entries(value.newcomers)) {
      if (typeof at === "number" && Number.isFinite(at)) {
        newcomers[id] = at;
      }
    }
  }
  return { version: 1, at: value.at, orderedToolIds: value.orderedToolIds, newcomers };
}

const NEWCOMER_WINDOW_MS = 14 * 24 * 60 * 60 * 1_000;
const NEWCOMER_BUDGET_SHARE = 0.2;

export function hasToolUsageRanking(
  snapshot: ToolUsageRankingSnapshot | undefined,
): snapshot is ToolUsageRankingSnapshot {
  return Boolean(snapshot && snapshot.orderedToolIds.length > 0);
}

type ToolUsageRankingRow = { id: string; line: string; pinned: boolean; minLineChars?: number };

function compareRowIds(left: ToolUsageRankingRow, right: ToolUsageRankingRow): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function selectUsageRankedToolRows<T extends ToolUsageRankingRow>(
  rows: readonly T[],
  snapshot: ToolUsageRankingSnapshot,
  maxChars: number,
  overheadChars: (included: number) => number,
): T[] {
  let included = 0;
  let lineChars = 0;
  const selected = visitUsageRankedToolRows(rows, snapshot, maxChars, (row) => {
    const remaining = maxChars - lineChars - overheadChars(included + 1);
    if (row.minLineChars !== undefined && row.minLineChars + 1 > remaining) {
      return false;
    }
    const chars = row.line.length + 1;
    if (chars > remaining) {
      return false;
    }
    included += 1;
    lineChars += chars;
    return true;
  });
  return rows.filter((row) => selected.has(row.id));
}

export function visitUsageRankedToolRows<T extends ToolUsageRankingRow>(
  rows: readonly T[],
  snapshot: ToolUsageRankingSnapshot,
  budget: number,
  tryInclude: (row: T) => boolean,
  compareUnranked: (left: T, right: T) => number = compareRowIds,
): Set<string> {
  const rank = new Map(snapshot.orderedToolIds.map((id, index) => [id, index]));
  const selected = new Set<string>();
  const include = (row: T): boolean => {
    if (selected.has(row.id) || !tryInclude(row)) {
      return false;
    }
    selected.add(row.id);
    return true;
  };
  for (const row of rows) {
    if (row.pinned) {
      include(row);
    }
  }
  const newcomers = rows
    .filter((row) => {
      const firstSeen = snapshot.newcomers?.[row.id];
      return (
        !row.pinned &&
        !rank.has(row.id) &&
        firstSeen !== undefined &&
        snapshot.at - firstSeen <= NEWCOMER_WINDOW_MS
      );
    })
    .toSorted(compareUnranked);
  let newcomerChars = 0;
  const newcomerBudget = Math.floor(budget * NEWCOMER_BUDGET_SHARE);
  for (const row of newcomers) {
    const chars = row.line.length + 1;
    if (newcomerChars + chars <= newcomerBudget && include(row)) {
      newcomerChars += chars;
    }
  }
  for (const row of rows.toSorted((left, right) => {
    const leftRank = rank.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightRank = rank.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    return leftRank - rightRank || compareUnranked(left, right);
  })) {
    include(row);
  }
  return selected;
}
