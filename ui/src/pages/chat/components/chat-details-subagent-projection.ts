import type { DetailsSubagent, DetailsSubagents } from "../chat-details-snapshot.ts";
import { countSubagents, subagentStates } from "../chat-subagent-wait.ts";

export const DETAILS_SUBAGENT_ACTIVITY_PREVIEW_ROWS = 3;

export function detailsSubagentCollection(value: DetailsSubagents): DetailsSubagents {
  return {
    total:
      value.total -
      value.counts.reduce((sum, entry) => sum + (entry.listed === false ? entry.count : 0), 0),
    rows: value.rows.filter((row) => row.listed !== false),
    counts: value.counts.filter((entry) => entry.listed !== false),
  };
}

export function projectDetailsSubagents(rows: readonly DetailsSubagent[], mobile = false) {
  return {
    total: rows.length,
    rows: rows
      .toSorted((a, b) => subagentStates.indexOf(a.status) - subagentStates.indexOf(b.status))
      .slice(0, rows.length > (mobile ? 3 : 5) ? 4 : 5)
      .map(({ key, label, status, session }): DetailsSubagent => ({
        key,
        label,
        status,
        session: session && { startedAt: session.startedAt, endedAt: session.endedAt },
      })),
    counts: countSubagents(rows),
  };
}
