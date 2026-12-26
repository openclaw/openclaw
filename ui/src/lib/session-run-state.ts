import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isSessionRunStateActive } from "../../../src/shared/session-run-state.js";
import type { GatewaySessionRow } from "../api/types.ts";

export { isSessionRunStateActive };
export { isSessionWorking, isUnfinishedSubagent } from "../../../src/shared/session-run-state.js";

export function isSessionRunVisuallyActive(active: boolean, phase?: string): boolean {
  return active && phase !== "finishing" && phase !== "answer";
}

export function sessionRunStartedAt(
  row: GatewaySessionRow | undefined,
  runId: string | null,
): number | null {
  if (!row || !isSessionRunStateActive(row)) {
    return null;
  }
  const active = row.activeRunIds;
  const soleRun = active?.length === 1 ? active[0] : undefined;
  const target = runId ?? soleRun;
  if (!target || (active && !active.includes(target)) || (row.lastRunId ?? soleRun) !== target) {
    return null;
  }
  const startedAt = asFiniteNumber(row.startedAt);
  return startedAt != null && startedAt > 0 ? startedAt : null;
}
