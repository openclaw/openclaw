import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { captureSessionActiveSteerTarget } from "../../config/sessions/session-active-steer.js";
import type { ReplyMessageInjectionTarget } from "../../sessions/session-controller.js";
import { captureCurrentReplyMessageInjectionTarget } from "../../sessions/session-controller.message-injection.js";
import type { RpcSourceRef } from "../../sessions/session-controller.rpc-sources.js";
import { hasScheduledReplyOwner } from "../../sessions/session-controller.steer.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import type { RespondFn } from "./response-types.js";

export function captureChatSendReplyTargets(
  request: NormalizedChatSendRequest,
  steer: ReplyMessageInjectionTarget | undefined,
  entry: RpcSourceRef | undefined,
) {
  if (
    entry &&
    request.p.queueMode === "steer" &&
    hasScheduledReplyOwner(entry.input.mailbox.owner.active)
  ) {
    entry.input.scheduledAtAdmission = true;
  }
  return {
    expectedActiveReplyOperation: entry?.input.mailbox.owner.active,
    target: request.activeSteer
      ? steer
      : entry?.input.policy.mode === "steer" && !request.humanAddressed && !request.participating
        ? captureCurrentReplyMessageInjectionTarget(entry.input.mailbox.owner.id)
        : undefined,
  };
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
