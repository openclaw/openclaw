import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { captureGatewayScopeMatcher } from "../gateway/session-runtime-scope.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveGlobalSet } from "../shared/global-singleton.js";

export type WaitingRestartTurn = Readonly<{
  agentId: string;
  sessionKey: string;
  runId?: string;
  stop: () => Promise<void>;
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
    acceptsRun?: (runId: string | undefined) => boolean;
  },
  resolveGatewayContext: GatewayContextResolver | undefined,
) {
  const matchesGateway = captureGatewayScopeMatcher(resolveGatewayContext);
  const turns = [...waitingTurns].filter(
    (turn) =>
      matchesGateway(turn) &&
      target.sessionKeys.includes(turn.sessionKey) &&
      (!target.agentId || normalizeAgentId(target.agentId) === normalizeAgentId(turn.agentId)) &&
      (!target.acceptsRun || target.acceptsRun(turn.runId)),
  );
  let settled: Promise<void> | undefined;
  return {
    turns,
    runIds: turns.flatMap((turn) => turn.runId ?? []),
    stop(): boolean {
      if (settled || turns.length === 0) {
        return false;
      }
      settled = Promise.all(turns.map((turn) => turn.stop())).then(() => undefined);
      void settled.catch(() => {});
      return true;
    },
    settle: () => settled ?? Promise.resolve(),
  };
}
