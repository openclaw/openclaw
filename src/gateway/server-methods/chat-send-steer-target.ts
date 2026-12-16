import { GATEWAY_CLIENT_IDS } from "../../../packages/gateway-protocol/src/client-info.js";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { captureSessionActiveSteerTarget } from "../../config/sessions/session-active-steer.js";
import type { ReplyMessageInjectionTarget } from "../../sessions/session-controller.js";
import { captureCurrentReplyMessageInjectionTarget } from "../../sessions/session-controller.message-injection.js";
import type { RpcSourceRef } from "../../sessions/session-controller.rpc-sources.js";
import { captureInterruptibleSteerTarget } from "../../sessions/session-controller.steer.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import type { RespondFn } from "./response-types.js";

export function captureChatSendReplyTargets(
  request: NormalizedChatSendRequest,
  steer: ReplyMessageInjectionTarget | undefined,
  entry: RpcSourceRef | undefined,
) {
  const input = entry?.input;
  const expectedActiveReplyOperation = input?.mailbox.owner.active;
  let target = request.activeSteer ? steer : undefined;
  if (!request.activeSteer && input && !request.humanAddressed && !request.participating) {
    if (input.policy.mode === "steer") {
      target = captureCurrentReplyMessageInjectionTarget(input.mailbox.owner.id);
    } else if (
      request.p.queueMode === "interrupt" &&
      request.clientInfo?.id === GATEWAY_CLIENT_IDS.CONTROL_UI &&
      request.p.deliver === false
    ) {
      target = captureInterruptibleSteerTarget(input)?.target;
    }
  }
  return { expectedActiveReplyOperation, target };
}

export function prepareActiveSteerInput(
  request: { activeSteer?: { runId: string } },
  session: Omit<Parameters<typeof captureSessionActiveSteerTarget>[0], "runId" | "sessionId"> & {
    requestedSessionId?: string;
  },
  respond: RespondFn,
) {
  const target = request.activeSteer
    ? captureSessionActiveSteerTarget({
        ...session,
        sessionId: session.requestedSessionId,
        runId: request.activeSteer.runId,
      })
    : undefined;
  if (request.activeSteer && !target) {
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "The requested run is not active or does not support steering.",
        { details: { reason: "active-steer-unavailable" } },
      ),
    );
    return { ok: false as const };
  }
  return { ok: true as const, target };
}
