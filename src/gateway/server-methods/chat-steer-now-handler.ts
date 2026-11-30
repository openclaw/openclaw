import {
  ErrorCodes,
  errorShape,
  validateChatSteerNowParams,
  type ChatSteerNowResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import { sendSessionControllerSteerNow } from "../../sessions/session-controller.steer.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { isRpcSourceInChat } from "./chat-pending-inputs.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

const METHOD = "chat.steerNow";

export const chatSteerNowHandlers: GatewayRequestHandlers = {
  [METHOD]: async ({ params, respond, context, signal, sessionAccessAuthority }) => {
    if (!assertValidParams(params, validateChatSteerNowParams, METHOD, respond)) {
      return;
    }
    if (!sessionAccessAuthority) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.FORBIDDEN,
          "Sending a pending steer now requires session write access.",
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
      const source = getRpcSourceForGateway(params.runId, context.resolveGatewayContext);
      let result: ChatSteerNowResult = { status: "settled", tools: [] };
      if (source) {
        result = isRpcSourceInChat(source, sessionAccessAuthority.target)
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
  },
};
