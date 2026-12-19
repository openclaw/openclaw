import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { ConversationDeliveryRecord } from "../../config/sessions/conversation-delivery-store.js";
import { readSessionSubmittedInput } from "../../config/sessions/session-pending-input-source.js";
import { isAcceptedAgentDedupePayload } from "../../gateway/agent-turn/agent-dedupe.js";
import { cacheGatewayDedupeResult } from "../../gateway/server-methods/inflight.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";

export type RoomHandoffReceipt = {
  requestId?: string;
  post: "not_attempted" | "confirmed" | "rejected" | "unknown";
  turn: "not_started" | "accepted" | "unknown";
  final:
    | "not_started"
    | "pending"
    | "delivered"
    | "not_delivered"
    | "silent"
    | "partial"
    | "unknown";
  reason?: string;
  nextStep?: string;
};

export const rejectedPostNextStep =
  "The post was rejected or interrupted before delivery. No turn started. Check the destination first. If needed, check the message format and ask the operator to verify that the bot can post there.";
export const uncertainPostNextStep =
  "Inspect the destination or observe the same request ID, target and text. Do not create a new ID to force a resend.";

export function refusedRoomInput(requestId: string): RoomHandoffReceipt {
  return {
    requestId,
    post: "confirmed",
    turn: "not_started",
    final: "not_started",
    reason: "admission_refused",
    nextStep:
      "The request is visible, but the destination refused the turn. Check the room before taking further action.",
  };
}

function refusalKey(runId: string) {
  return "room-handoff-refusal:" + runId;
}

export function rememberRoomInputRefusal(context: GatewayRequestContext, runId: string) {
  cacheGatewayDedupeResult({
    context,
    dedupeKey: refusalKey(runId),
    result: { ok: true, payload: "admission_refused" },
  });
}

function recordedPost(record: ConversationDeliveryRecord): RoomHandoffReceipt["post"] {
  switch (record.status) {
    case "sent":
    case "replied":
      return "confirmed";
    case "suppressed":
    case "rejected":
      return "rejected";
    default:
      return "unknown";
  }
}

function finalDeliveryFact(payload: unknown): RoomHandoffReceipt["final"] {
  const result = asOptionalRecord(asOptionalRecord(payload)?.result);
  const delivery = asOptionalRecord(result?.deliveryStatus);
  if (delivery?.status === "partial_failed") {
    return "partial";
  }
  if (delivery?.status === "sent" || result?.sourceReplyDelivered === true) {
    return "delivered";
  }
  if (
    asOptionalRecord(asOptionalRecord(result?.meta)?.terminalReply)?.disposition === "silent" &&
    delivery?.attempted !== true
  ) {
    return "silent";
  }
  if (delivery?.status === "failed" || delivery?.status === "suppressed") {
    return "not_delivered";
  }
  return "unknown";
}

export async function observeRoomHandoff(params: {
  record: ConversationDeliveryRecord;
  scope: { agentId: string; storePath: string; sessionKey: string; sessionId: string };
  context: GatewayRequestContext;
  runId: string;
  requestId: string;
}): Promise<RoomHandoffReceipt> {
  const post = recordedPost(params.record);
  const base = { requestId: params.requestId, post };
  if (post !== "confirmed") {
    return {
      ...base,
      turn: "not_started",
      final: "not_started",
      reason: post === "rejected" ? "post_rejected" : "post_not_confirmed",
      ...(post === "rejected" ? { nextStep: rejectedPostNextStep } : {}),
      ...(post === "unknown" ? { nextStep: uncertainPostNextStep } : {}),
    };
  }
  const input = await readSessionSubmittedInput(
    params.scope,
    buildRunUserTurnIdempotencyKey(params.runId),
    {
      includeSource: true,
      includeCompletion: true,
    },
  );
  const result = params.context.dedupe.get(`agent:${params.runId}`);
  const payload = result?.payload;
  const accepted =
    result?.ok &&
    isAcceptedAgentDedupePayload(payload) &&
    payload.runId === params.runId &&
    payload.sessionKey === params.scope.sessionKey &&
    payload.reservationId === undefined;
  const committed = input?.source === "transcript" || input?.messageSeq !== undefined;
  const terminal = input?.completion !== undefined && input.state === undefined;
  if (!input || (!committed && !terminal && !accepted)) {
    if (params.context.dedupe.get(refusalKey(params.runId))?.payload === "admission_refused") {
      return refusedRoomInput(params.requestId);
    }
    return {
      ...base,
      turn: "unknown",
      final: "unknown",
      reason: "admission_unconfirmed",
      nextStep: uncertainPostNextStep,
    };
  }
  const final = accepted && !input.completion ? "pending" : finalDeliveryFact(payload);
  return {
    ...base,
    turn: "accepted",
    final,
    ...(final === "unknown"
      ? {
          reason: "final_unconfirmed",
          nextStep:
            "Inspect the destination. Final delivery evidence may have expired; do not resend the request.",
        }
      : {}),
  };
}
