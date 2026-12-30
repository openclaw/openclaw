import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isSessionRunStateActive } from "../../../src/shared/session-run-state.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";

export { isSessionRunStateActive };
export {
  isSessionAwaitingResult,
  isSessionTurnOpen,
  isSessionWorking,
  isUnfinishedSubagent,
} from "../../../src/shared/session-run-state.js";

export function isSessionRunVisuallyActive(active: boolean, phase?: string): boolean {
  return active && phase !== "finishing" && phase !== "answer";
}

function positiveRunStart(value: unknown): number | null {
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
  if (!target || !active?.includes(target)) {
    return null;
  }
  return row.activeRunStart?.runId === target
    ? positiveRunStart(row.activeRunStart.startedAt)
    : null;
}

export type ChatRunStart = {
  runId: string;
  startedAt: number;
  gatewayStartedAt?: number;
  source: "local" | "snapshot" | "row";
};

export function gatewayRunStart(
  sessionKey: string,
  runId: string | null,
  row: GatewaySessionRow | undefined,
  state?: {
    chatSnapshotStart?: ChatRunStart & { sessionKey: string };
    client?: GatewayBrowserClient | null;
  },
  snapshotStartedAt?: number,
): ChatRunStart | undefined {
  const active = row && isSessionRunStateActive(row) ? row.activeRunIds : undefined;
  const target = runId ?? (active?.length === 1 ? active[0] : undefined);
  if (!target) {
    return undefined;
  }
  const saved = state?.chatSnapshotStart;
  const exact = positiveRunStart(snapshotStartedAt);
  if (
    saved?.sessionKey === sessionKey &&
    saved.runId === target &&
    (saved.source === "local" ||
      (saved.source === "snapshot" && (exact == null || saved.gatewayStartedAt === exact)))
  ) {
    return saved;
  }
  const startedAt = exact ?? sessionRunStartedAt(row, target);
  if (startedAt == null) {
    return undefined;
  }
  return {
    runId: target,
    gatewayStartedAt: startedAt,
    startedAt: state?.client?.toBrowserTimestamp?.(startedAt) ?? startedAt,
    source: exact == null ? "row" : "snapshot",
  };
}
