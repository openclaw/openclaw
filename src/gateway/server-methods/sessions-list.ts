import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateSessionsListParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveConfiguredAgentIdSelector } from "../../agents/agent-scope.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import { listProjectedSessions } from "../session-utils.js";
import { createPreparedReadHandler } from "./prepared-read.js";
import { PERSONAL_PIN_PROFILE_REQUIRED, prepareSessionPinRead } from "./session-pin-requester.js";
import { startSessionListDiagnostics } from "./sessions-list-diagnostics.js";
import { assertValidParams } from "./validation.js";

export const sessionsListHandler = createPreparedReadHandler((args) => {
  const { params, client, context } = args;
  const diagnostics = startSessionListDiagnostics(
    args.respond,
    args.req.method === "sessions.subscribe" ? "sessions.subscribe" : "sessions.list",
    params,
  );
  const respondToCaller = diagnostics?.respond ?? args.respond;
  try {
    if (!assertValidParams(params, validateSessionsListParams, "sessions.list", respondToCaller)) {
      diagnostics?.finish("returned");
      return undefined;
    }
    if (
      params.agentId?.trim() &&
      resolveConfiguredAgentIdSelector(context.getRuntimeConfig(), params.agentId) === undefined
    ) {
      respondToCaller(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `Unknown agent id "${params.agentId}"`),
      );
      diagnostics?.finish("returned");
      return undefined;
    }
    const projection = requireSessionRowProjection(context);
    const pins = prepareSessionPinRead(args, params);
    if (!pins.canFilter && params.pinned !== undefined) {
      respondToCaller(
        false,
        undefined,
        errorShape(ErrorCodes.FORBIDDEN, PERSONAL_PIN_PROFILE_REQUIRED),
      );
      diagnostics?.finish("returned");
      return undefined;
    }
    const assertCurrent = () => {
      args.sessionMutationAuthorization?.assertCurrent();
      pins.assertCurrent?.();
    };
    return {
      shareable: pins.shareable,
      respond: respondToCaller,
      assertCurrent,
      beforeRespond: () => {
        if (
          client?.connId &&
          !hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.SESSION_ROW_DELTAS)
        ) {
          context.forgetConnectionAncestors(client.connId);
        }
      },
      release: (outcome) => diagnostics?.finish(outcome),
      run: async (respond) => {
        await listProjectedSessions({
          personalPins: await pins.read(),
          projection,
          opts: params,
          context,
          client,
          acceptsSerializedJson: args.acceptsSerializedJson,
          diagnostics,
          onResult: (result) => {
            assertCurrent();
            respond(true, result);
          },
        });
      },
    };
  } catch (error) {
    diagnostics?.finish("threw");
    throw error;
  }
});
