import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isSessionRunStateActive } from "../../../src/shared/session-run-state.js";
import type { GatewaySessionRow } from "../api/types.ts";

export { isSessionRunStateActive };
export { isSessionWorking, isUnfinishedSubagent } from "../../../src/shared/session-run-state.js";

export function isSessionRunVisuallyActive(active: boolean, phase?: string): boolean {
  return active && phase !== "finishing" && phase !== "answer";
}

export function positiveRunStart(value: unknown): number | null {
  const startedAt = asFiniteNumber(value);
  return startedAt != null && startedAt > 0 ? startedAt : null;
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
  return positiveRunStart(row.startedAt);
}

export function gatewayRunStart(
  sessionKey: string,
  runId: string | null,
  row: GatewaySessionRow | undefined,
  snapshot?: { sessionKey: string; runId: string; startedAt: number },
) {
  const active = row && isSessionRunStateActive(row) ? row.activeRunIds : undefined;
  const target = runId ?? (active?.length === 1 ? active[0] : undefined);
  if (!target) {
    return undefined;
  }
  const startedAt =
    snapshot?.sessionKey === sessionKey && snapshot.runId === target
      ? snapshot.startedAt
      : sessionRunStartedAt(row, target);
  return startedAt == null ? undefined : { runId: target, startedAt };
}
