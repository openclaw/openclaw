import { matchesRestartTurnFilter } from "../config/sessions/session-restart-resume-scope.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { captureGatewayScopeMatcher } from "../gateway/session-runtime-scope.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveGlobalSet } from "../shared/global-singleton.js";

type RestartStopPolicy = "preserve" | "clear";

export type WaitingRestartTurn = Readonly<{
  agentId: string;
  storePath: string;
  sessionKey: string;
  sessionId: string;
  runId?: string;
  queueOnly?: boolean;
  stop: (policy: RestartStopPolicy, namedRunId?: string) => Promise<void>;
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
    clearQueued?: boolean;
  },
  resolveGatewayContext: GatewayContextResolver | undefined,
) {
  const matchesGateway = captureGatewayScopeMatcher(resolveGatewayContext);
  const turns = [...waitingTurns].filter(
    (turn) =>
      (!turn.queueOnly || target.clearQueued === true) &&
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
    stop(policy: RestartStopPolicy = "preserve", namedRunId?: string): boolean {
      const active = turns.filter((turn) => waitingTurns.has(turn));
      if (settled || active.length === 0) {
        return false;
      }
      settled = Promise.all(
        active.map((turn) =>
          namedRunId && matchesRestartTurnFilter(turn, { runId: namedRunId })
            ? turn.stop(policy, namedRunId)
            : turn.stop(policy),
        ),
      ).then(() => undefined);
      void settled.catch(() => {});
      return true;
    },
    settle: () => settled ?? Promise.resolve(),
  };
}
