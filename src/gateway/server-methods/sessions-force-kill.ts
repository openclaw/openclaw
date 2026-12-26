import {
  ErrorCodes,
  validateSessionsForceKillParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { forceKillSession } from "../session-force-kill.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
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
    requestAuthority.assertCurrent();
    const { receipt: result } = forceKillSession({
      cfg,
      sessionKey: params.key,
      agentId: requestedAgent.agentId,
    });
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
