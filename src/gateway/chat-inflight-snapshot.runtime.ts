import {
  getRpcSourceStartedAt,
  resolveRpcSourceSessionProgressState,
  listRpcSourceEntriesForTarget,
} from "../sessions/session-controller.rpc-sources.js";
import {
  captureGatewayScopeMatcher,
  captureRuntimeSessionTarget,
  type SessionRuntimeScope,
} from "./session-runtime-scope.js";

export function selectInFlightRun(
  params: SessionRuntimeScope & {
    requestedSessionKey: string;
    canonicalSessionKey: string;
    agentId?: string;
    defaultAgentId?: string;
  },
) {
  const matchesGateway = captureGatewayScopeMatcher(params.resolveGatewayContext);
  const chat = captureRuntimeSessionTarget(params, {
    sessionKey: params.canonicalSessionKey,
    aliases: [params.requestedSessionKey],
    agentId: params.agentId ?? params.defaultAgentId,
  });
  let best: { runId: string; startedAtMs: number | undefined } | undefined;
  for (const [runId, entry] of listRpcSourceEntriesForTarget(chat)) {
    const active = entry.input.mailbox.owner.active;
    if (
      !matchesGateway(entry.input) ||
      !resolveRpcSourceSessionProgressState(entry) ||
      entry.input.phase === "waiting" ||
      entry.input.phase === "injecting" ||
      (entry.input.phase === "preparing" && active && !active.result) ||
      entry.adapter.controlUiVisible === false ||
      entry.input.abortSignal.aborted ||
      entry.adapter.kind === "agent"
    ) {
      continue;
    }
    const startedAtMs = getRpcSourceStartedAt(entry);
    if (
      best === undefined ||
      (startedAtMs ?? 0) > (best.startedAtMs ?? 0) ||
      ((startedAtMs ?? 0) === (best.startedAtMs ?? 0) && runId > best.runId)
    ) {
      best = { runId, startedAtMs };
    }
  }
  return best;
}
