import type { AcpSessionStore } from "@openclaw/acp-core/session";
import { recoverTerminalReply } from "../../packages/gateway-client/src/run-recovery-text.js";
import type { GatewayClient } from "../gateway/client.js";
import type { AcpAgentWaitResult, AcpPendingPrompt } from "./translator.prompt-state.js";

export function readCommittedReply(
  gateway: GatewayClient,
  sessionStore: AcpSessionStore,
  pending: AcpPendingPrompt,
  result?: AcpAgentWaitResult,
) {
  const signal =
    sessionStore.getSession(pending.sessionId)?.abortController?.signal ??
    new AbortController().signal;
  return recoverTerminalReply({
    runId: pending.idempotencyKey,
    scope: { sessionKey: pending.sessionKey },
    result,
    request: (method, params, requestSignal) =>
      gateway.request(method, params, { signal: requestSignal }),
    signal,
  }).catch(() => ({ outputText: undefined, unavailable: "recovery-cancelled" }));
}
