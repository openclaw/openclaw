import {
  ErrorCodes,
  errorShape,
  validateChatSteerNowParams,
  type ChatSteerNowResult,
  type ChatSteerResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import {
  sendSessionControllerSteer,
  sendSessionControllerSteerNow,
} from "../../sessions/session-controller.steer.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { captureRuntimeSessionTarget } from "../session-runtime-scope.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

function createChatSteerHandler(method: "chat.steer" | "chat.steerNow"): GatewayRequestHandler {
  return async ({ params, respond, context, signal, sessionAccessAuthority }) => {
    if (!assertValidParams(params, validateChatSteerNowParams, method, respond)) {
      return;
    }
    if (!sessionAccessAuthority) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.FORBIDDEN,
          "Steering a pending message requires session write access.",
        ),
      );
      return;
    }
    try {
      const assertCurrent = () => {
        signal?.throwIfAborted();
        sessionAccessAuthority.assertCurrent();
      };
      assertCurrent();
      // A reset stops the run and cancels waiting input, so an old steer is already settled.
      const target = sessionAccessAuthority.target;
      const projection = getSessionRowProjection(context);
      const chat = projection?.sharingTarget({ agentId: target.agentId, key: target.sessionKey });
      const source = getRpcSourceForGateway(params.runId, context.resolveGatewayContext);
      let result: ChatSteerResult | ChatSteerNowResult =
        method === "chat.steer" ? { status: "settled" } : { status: "settled", tools: [] };
      if (source) {
        // The run's controller entry is the chat; its captured session id goes stale.
        const inChat =
          chat &&
          getRpcSourceForGateway(
            params.runId,
            context.resolveGatewayContext,
            captureRuntimeSessionTarget(
              { storePath: chat.storePath, physicalPaths: projection?.physicalPaths },
              target,
            ),
          ) === source;
        result =
          method === "chat.steer"
            ? inChat
              ? await sendSessionControllerSteer(source.input, assertCurrent)
              : { status: "queued", reason: "unavailable" }
            : inChat
              ? await sendSessionControllerSteerNow(source.input, assertCurrent)
              : { status: "unavailable", tools: [] };
      }
      respond(true, result);
    } catch (error) {
      if (error instanceof SessionMutationAuthorizationChangedError) {
        respond(false, undefined, error.error);
        return;
      }
      throw error;
    }
  };
}

export const chatSteerNowHandlers: GatewayRequestHandlers = {
  "chat.steer": createChatSteerHandler("chat.steer"),
  "chat.steerNow": createChatSteerHandler("chat.steerNow"),
};
