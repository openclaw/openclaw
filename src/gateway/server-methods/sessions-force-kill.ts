import {
  ErrorCodes,
  validateSessionsForceKillParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  forceKillAdmittedSession,
  SessionForceKillReadError,
  type SessionForceKillReceipt,
} from "../session-force-kill.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { prepareChatAbortSessionSnapshot } from "./chat-aborted-partial.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const sessionForceKillHandlers: GatewayRequestHandlers = {
  "sessions.forceKill": async (options) => {
    const { params, respond, context } = options;
    const requestAuthority = readGatewayRequestMutationAuthority(options);
    if (
      !assertValidParams(params, validateSessionsForceKillParams, "sessions.forceKill", respond)
    ) {
      return;
    }
    const cfg = context.getRuntimeConfig();
    const requestedAgent = resolveRequestedSessionAgentId(cfg, params.key, params.agentId, "read");
    if (!requestedAgent.ok) {
      respond(false, undefined, requestedAgent.error);
      return;
    }
    const snapshot = await prepareChatAbortSessionSnapshot({
      cfg,
      key: params.key,
      agentId: requestedAgent.agentId,
    });
    requestAuthority.assertCurrent();
    let result: SessionForceKillReceipt;
    try {
      ({ receipt: result } = forceKillAdmittedSession({
        context,
        sessionKey: params.key,
        snapshot,
      }));
    } catch (error) {
      if (error instanceof SessionForceKillReadError) {
        respondError(respond, ErrorCodes.UNAVAILABLE, error.message);
        return;
      }
      throw error;
    }
    if (!result.found) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        `No session ${result.sessionKey} is running on this Gateway.`,
      );
      return;
    }
    respond(true, { ok: true, ...result });
  },
};
