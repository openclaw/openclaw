import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { mapSessionResultRows } from "./reconcile.ts";
import { isShallowEqualSessionRow } from "./session-row-equality.ts";
import type { createSessionRowProvenance } from "./session-row-provenance.ts";

type HeldSessionRows = {
  state: { resultCached?: boolean };
  primaryRows: ReadonlyMap<string, GatewaySessionRow>;
  observedRows: ReadonlyMap<string, readonly GatewaySessionRow[]>;
};

export function createSessionRosterProjection(
  provenance: ReturnType<typeof createSessionRowProvenance>,
  captureHeldRows: (
    sessionIds?: ReadonlySet<string | undefined>,
    keys?: ReadonlySet<string>,
  ) => HeldSessionRows,
) {
  const { identity, inheritRow, mergeRow, rowRevision } = provenance;
  const indexRows = (
    rows: readonly GatewaySessionRow[],
    agentId?: string | null,
    sessionIds?: ReadonlySet<string | undefined>,
  ) => {
    const indexed = new Map<string, GatewaySessionRow>();
    for (const row of rows) {
      if (sessionIds && !sessionIds.has(row.sessionId)) {
        continue;
      }
      const key = identity(row, agentId);
      if (key) {
        indexed.set(key, row);
      }
    }
    return indexed;
  };
  const merge = (
    result: SessionsListResult | null,
    rows: readonly GatewaySessionRow[],
    agentId?: string | null,
    sourceAgentId?: string | null,
  ) => {
    if (!result || rows.length === 0) {
      return result;
    }
    const offered = indexRows(rows, sourceAgentId);
    const sessionIds = new Set(rows.map((row) => row.sessionId));
    return mapSessionResultRows(result, (current) => {
      if (!sessionIds.has(current.sessionId)) {
        return current;
      }
      const key = identity(current, agentId);
      const row = key && offered.get(key);
      if (!row) {
        return current;
      }
      return mergeRow(current, row, agentId);
    });
  };
  const prepareProjection = (
    requestedRows?: readonly GatewaySessionRow[],
    keys?: ReadonlySet<string>,
  ) => {
    let sessionIds: Set<string> | undefined;
    if (requestedRows) {
      sessionIds = new Set();
      for (const { sessionId } of requestedRows) {
        if (sessionId?.trim()) {
          sessionIds.add(sessionId);
        }
      }
    }
    const { state, primaryRows, observedRows } = captureHeldRows(sessionIds, keys);
    const projectFields = (
      row: GatewaySessionRow,
      agentId?: string | null,
      publishToPrimary = false,
    ) => {
      const key = identity(row, agentId);
      if (!key) {
        return row;
      }
      let current = row;
      const primary = primaryRows.get(key);
      const observed = observedRows.get(key);
      if (
        primary &&
        (publishToPrimary || observed?.[0] !== primary) &&
        (!state.resultCached || rowRevision(primary) > 0)
      ) {
        current = publishToPrimary
          ? mergeRow(primary, current, agentId)
          : mergeRow(current, primary, agentId);
      }
      for (const offered of observed ?? []) {
        current = mergeRow(current, offered, agentId);
      }
      return current.key === row.key ? current : inheritRow({ ...current, key: row.key }, current);
    };
    return {
      projectFields,
      currentRow: (row: GatewaySessionRow, agentId?: string | null) => {
        const key = identity(row, agentId);
        const held = key && (primaryRows.get(key) ?? observedRows.get(key)?.[0]);
        return held ? projectFields(held, agentId) : undefined;
      },
      projectRows: (
        rows: readonly GatewaySessionRow[],
        onDivergence?: (row: GatewaySessionRow) => void,
      ): GatewaySessionRow[] =>
        rows.map((row) => {
          const projected = projectFields(row);
          const key = onDivergence && identity(projected);
          if (key && onDivergence) {
            const differs = (held: GatewaySessionRow) =>
              held !== projected &&
              (held.snapshotAt !== projected.snapshotAt ||
                !isShallowEqualSessionRow(held, projected));
            const primary = primaryRows.get(key);
            if ((primary && differs(primary)) || observedRows.get(key)?.some(differs)) {
              onDivergence(projected);
            }
          }
          return projected;
        }),
    };
  };
  const projectFields = (
    row: GatewaySessionRow,
    agentId?: string | null,
    publishToPrimary = false,
  ) => prepareProjection([row]).projectFields(row, agentId, publishToPrimary);
  const currentRow = (row: GatewaySessionRow, agentId?: string | null) =>
    prepareProjection([row]).currentRow(row, agentId);
  return {
    indexRows,
    merge,
    prepareProjection,
    projectFields,
    currentRow,
  };
}
