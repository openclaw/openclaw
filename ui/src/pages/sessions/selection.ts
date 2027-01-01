import { isSubagentSessionRow } from "../../../../src/shared/session-list-visibility.ts";
import type { GatewaySessionRow } from "../../api/types.ts";

export type SessionDeleteRow = Pick<
  GatewaySessionRow,
  "key" | "archived" | "sessionId" | "label" | "displayName" | "hasAutomation" | "incognito"
>;

export function settleSelectedSession(
  selection: Map<string, SessionDeleteRow>,
  key: string,
  sessionId: string,
): Map<string, SessionDeleteRow> {
  if (!sessionId.trim() || selection.get(key)?.sessionId !== sessionId) {
    return selection;
  }
  const selected = new Map(selection);
  selected.delete(key);
  return selected;
}

export function reconcileSelectedSessions(
  selection: Map<string, SessionDeleteRow>,
  rows: readonly GatewaySessionRow[],
  isPending: (row: SessionDeleteRow) => boolean,
): Map<string, SessionDeleteRow> {
  const currentRows = new Map(rows.map((row) => [row.key, row]));
  let selected = selection;
  for (const [key, captured] of selection) {
    const current = currentRows.get(key);
    const retained = current
      ? Boolean(captured.sessionId?.trim()) &&
        current.sessionId === captured.sessionId &&
        !isSubagentSessionRow(key, current)
      : isPending(captured);
    if (!retained) {
      if (selected === selection) {
        selected = new Map(selection);
      }
      selected.delete(key);
    }
  }
  return selected;
}

export function updateSelectedSessions(
  selection: ReadonlyMap<string, SessionDeleteRow>,
  rows: readonly GatewaySessionRow[],
  keys: readonly string[],
  mode: "select" | "toggle" | "deselect",
): Map<string, SessionDeleteRow> {
  const selected = new Map(selection);
  for (const key of keys) {
    if (mode === "deselect" || (mode === "toggle" && selected.has(key))) {
      selected.delete(key);
    } else {
      const row = rows.find((entry) => entry.key === key);
      if (row && !isSubagentSessionRow(key, row)) {
        selected.set(key, { ...row });
      }
    }
  }
  return selected;
}
