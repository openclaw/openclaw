import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { CHAT_INPUT_RECEIPT_MAX_RUN_IDS } from "../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { pruneMapToMaxSize } from "../../../src/infra/map-size.ts";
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

type RetainedRunStart = {
  sessionKey: string;
  runId: string;
  startedAt: number;
};

export type ChatRunStartState = {
  chatSnapshotStart?: ChatRunStart & { sessionKey: string };
  chatRetainedRunStarts?: Map<string, RetainedRunStart>;
};

export function retainedRunStartKey(sessionKey: string, runId: string): string {
  return JSON.stringify([sessionKey, runId]);
}

export function retainChatRunStart(
  state: ChatRunStartState & { sessionKey: string },
  runId: string,
  startedAt: number,
  maxAt: number,
  activeRunId?: string | null,
) {
  if (!Number.isFinite(startedAt) || startedAt <= 0 || startedAt > maxAt) {
    return;
  }
  const { sessionKey } = state;
  const retained = (state.chatRetainedRunStarts ??= new Map());
  retained.set(retainedRunStartKey(sessionKey, runId), { sessionKey, runId, startedAt });
  if (activeRunId === runId) {
    promoteRetainedRunStart(state, runId);
  }
  pruneMapToMaxSize(retained, CHAT_INPUT_RECEIPT_MAX_RUN_IDS);
}

export function promoteRetainedRunStart(
  state: ChatRunStartState & { sessionKey: string },
  runId: string,
) {
  const retained = state.chatRetainedRunStarts;
  if (!retained?.size) {
    return;
  }
  const key = retainedRunStartKey(state.sessionKey, runId);
  const start = retained.get(key);
  if (start) {
    state.chatSnapshotStart = {
      sessionKey: state.sessionKey,
      runId,
      startedAt: start.startedAt,
      source: "local",
    };
    retained.delete(key);
  }
}

export function clearChatRunStarts(state: ChatRunStartState, sessionKey: string, runId?: string) {
  const saved = state.chatSnapshotStart;
  if (saved?.sessionKey === sessionKey && (!runId || saved.runId === runId)) {
    delete state.chatSnapshotStart;
  }
  const retained = state.chatRetainedRunStarts;
  if (!retained) {
    return;
  }
  for (const [key, start] of retained) {
    if (start.sessionKey === sessionKey && (!runId || start.runId === runId)) {
      retained.delete(key);
    }
  }
}

export function gatewayRunStart(
  sessionKey: string,
  runId: string | null,
  row: GatewaySessionRow | undefined,
  state?: ChatRunStartState & {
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
  const retained = state?.chatRetainedRunStarts?.get(retainedRunStartKey(sessionKey, target));
  if (retained) {
    return { runId: target, startedAt: retained.startedAt, source: "local" };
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
