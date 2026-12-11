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

/** Select the newest visible run in this chat's controller owner, within this Gateway. */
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
    if (
      !matchesGateway(entry.input) ||
      !resolveRpcSourceSessionProgressState(entry) ||
      // A follow-up waiting behind another turn is not that session's in-flight run.
      entry.input.phase === "waiting" ||
      entry.adapter.controlUiVisible === false ||
      entry.input.abortSignal.aborted ||
      entry.adapter.kind === "agent"
    ) {
      continue;
    }
    const startedAtMs = getRpcSourceStartedAt(entry);
    // Timestamp wins over insertion order; runId breaks ties deterministically.
    if (
      best === undefined ||
      (startedAtMs ?? 0) > (best.startedAtMs ?? 0) ||
      ((startedAtMs ?? 0) === (best.startedAtMs ?? 0) && runId > best.runId)
    ) {
      best = { runId, startedAtMs };
    }
  }
  // Accepted preparation must replay before execution starts or any text arrives.
  return best;
}
