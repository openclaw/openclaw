import { getBackgroundSessionOperation } from "../sessions/session-controller.background.js";
import {
  canMoveChatRunToBackground,
  getRpcSourceStartedAt,
  resolveRpcSourceSessionProgressState,
  listRpcSourceEntriesForTarget,
  type RpcSourceRef,
} from "../sessions/session-controller.rpc-sources.js";
import { canShowChatBackgroundAction } from "./server-methods/chat-abort-authorization.js";
import type { GatewayClient } from "./server-methods/types.js";
import {
  captureGatewayScopeMatcher,
  captureRuntimeSessionTarget,
  type SessionRuntimeScope,
} from "./session-runtime-scope.js";

export function selectInFlightRun(
  params: SessionRuntimeScope & {
    client?: GatewayClient | null;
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
  return selectForegroundChatRun(
    listRpcSourceEntriesForTarget(chat).filter(
      ([, entry]) => entry.adapter.kind !== "agent" && matchesGateway(entry.input),
    ),
    params.client,
  );
}

export function selectForegroundChatRun(
  entries: Iterable<readonly [string, RpcSourceRef]>,
  client?: GatewayClient | null,
) {
  let best:
    | { runId: string; startedAtMs: number | undefined; canMoveToBackground?: true }
    | undefined;
  for (const [runId, entry] of entries) {
    if (
      getBackgroundSessionOperation(entry.input.claim?.operation) ||
      !resolveRpcSourceSessionProgressState(entry) ||
      entry.input.phase === "waiting" ||
      entry.adapter.controlUiVisible === false ||
      entry.input.abortSignal.aborted
    ) {
      continue;
    }
    const startedAtMs = getRpcSourceStartedAt(entry);
    if (
      best === undefined ||
      (startedAtMs ?? 0) > (best.startedAtMs ?? 0) ||
      ((startedAtMs ?? 0) === (best.startedAtMs ?? 0) && runId > best.runId)
    ) {
      best = {
        runId,
        startedAtMs,
        ...(canMoveChatRunToBackground(entry) && canShowChatBackgroundAction(entry, client ?? null)
          ? { canMoveToBackground: true }
          : {}),
      };
    }
  }
  return best;
}
