import { matchesRestartTurnFilter } from "../config/sessions/session-restart-resume-scope.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { captureGatewayScopeMatcher } from "../gateway/session-runtime-scope.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveGlobalSet } from "../shared/global-singleton.js";

// A run-only abort leaves the session's pending helper deliveries intact.
export type RestartStopPolicy = "run" | "session" | "clear";

export type WaitingRestartTurn = Readonly<{
  agentId: string;
  storePath: string;
  sessionKey: string;
  sessionId: string;
  runId?: string;
  stop: (policy: RestartStopPolicy) => Promise<void>;
}>;

const waitingTurns = resolveGlobalSet<WaitingRestartTurn>(
  Symbol.for("openclaw.sessionRestartWaitingTurns"),
  "close-and-restart",
);

export function registerWaitingRestartTurn(
  turn: WaitingRestartTurn,
  resolveGatewayContext: GatewayContextResolver | undefined,
): () => void {
  bindGatewayContextResolver(turn, resolveGatewayContext);
  waitingTurns.add(turn);
  return () => {
    waitingTurns.delete(turn);
  };
}

export function captureWaitingRestartTurns(
  target: {
    sessionKeys: readonly (string | undefined)[];
    agentId?: string;
    storePath?: string;
    sessionId?: string;
    runId?: string;
  },
  resolveGatewayContext: GatewayContextResolver | undefined,
) {
  const matchesGateway = captureGatewayScopeMatcher(resolveGatewayContext);
  const turns = [...waitingTurns].filter(
    (turn) =>
      matchesGateway(turn) &&
      target.sessionKeys.includes(turn.sessionKey) &&
      matchesRestartTurnFilter(turn, target) &&
      (target.storePath === undefined ||
        sameSessionTranscriptStorePath(turn.storePath, target.storePath)) &&
      (!target.agentId || normalizeAgentId(target.agentId) === normalizeAgentId(turn.agentId)),
  );
  let settled: Promise<void> | undefined;
  return {
    turns,
    runIds: turns.flatMap((turn) => turn.runId ?? []),
    stop(policy: RestartStopPolicy = "session"): boolean {
      const active = turns.filter((turn) => waitingTurns.has(turn));
      if (settled || active.length === 0) {
        return false;
      }
      settled = Promise.all(active.map((turn) => turn.stop(policy))).then(() => undefined);
      void settled.catch(() => {});
      return true;
    },
    settle: () => settled ?? Promise.resolve(),
  };
}
