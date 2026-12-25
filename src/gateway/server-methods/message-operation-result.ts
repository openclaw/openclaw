import {
  ErrorCodes,
  GatewayErrorDetailCodes,
  errorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { applyProgressPostMutation } from "../../agents/embedded-agent-messaging-evidence.js";
import type { AgentToolResult } from "../../agents/runtime/index.js";
import { isChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import { OutboundHandoffRejectedError } from "../../infra/outbound/deliver-handoff.js";
import {
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
} from "../../infra/outbound/deliver-types.js";
import {
  mirrorDeliveredSourceReplyToTranscript,
  shouldMirrorDeliveredSourceReplyToTranscript,
} from "../../infra/outbound/source-reply-mirror.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { readSourceReplyProgress } from "../../sessions/session-controller.contracts.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayInflightResult } from "./inflight.js";
import type { GatewayRequestContext } from "./types.js";

export function captureProgressPostMutation(runId: string | undefined, action: string) {
  if (!runId || (action !== "edit" && action !== "delete")) {
    return undefined;
  }
  const posts = readSourceReplyProgress(findSessionControllerOperationByRunId(runId));
  if (!posts) {
    return undefined;
  }
  return (channel: string, accountId: string | undefined, result?: AgentToolResult<unknown>) => {
    applyProgressPostMutation(posts, action, channel, accountId, result);
  };
}

export function buildGatewayDeliveryPayload(params: {
  runId: string;
  channel: string;
  result: Record<string, unknown>;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    runId: params.runId,
    messageId: params.result.messageId,
    channel: params.channel,
  };
  const optionalKeys = ["chatId", "channelId", "toJid", "conversationId", "pollId"] as const;
  for (const key of optionalKeys) {
    if (key in params.result) {
      payload[key] = params.result[key];
    }
  }
  return payload;
}

export function createGatewayInflightResult(params: {
  context: GatewayRequestContext;
  dedupeKey: string | undefined;
  channel: string;
  result: Pick<GatewayInflightResult, "ok" | "payload" | "error">;
  meta?: Record<string, unknown>;
}): GatewayInflightResult {
  if (params.dedupeKey !== undefined) {
    params.context.dedupe.set(params.dedupeKey, { ts: Date.now(), ...params.result });
  }
  return {
    ...params.result,
    meta: { channel: params.channel, ...params.meta },
  };
}

export function createGatewayInflightSuccess(params: {
  context: GatewayRequestContext;
  dedupeKey: string | undefined;
  payload: unknown;
  channel: string;
}): GatewayInflightResult {
  return createGatewayInflightResult({ ...params, result: { ok: true, payload: params.payload } });
}

export function createGatewayInflightFailure(
  params: {
    context: GatewayRequestContext;
    dedupeKey: string | undefined;
    channel: string;
    err: unknown;
  },
  isAuthorized: () => boolean,
): GatewayInflightResult {
  const unsentError =
    params.err instanceof OutboundDeliveryError &&
    !params.err.sentBeforeError &&
    params.err.queueCustody !== "held"
      ? params.err.cause
      : params.err;
  let authorizationError =
    unsentError instanceof OutboundHandoffRejectedError ? unsentError.cause : unsentError;
  if (
    !(authorizationError instanceof SessionMutationAuthorizationChangedError) &&
    !isChannelPartialDeliveryError(params.err)
  ) {
    try {
      if (!isAuthorized()) {
        return createGatewayInflightAuthorityFailure(params);
      }
    } catch (error) {
      if (!(error instanceof SessionMutationAuthorizationChangedError)) {
        throw error;
      }
      authorizationError = error;
    }
  }
  if (authorizationError instanceof SessionMutationAuthorizationChangedError) {
    return createGatewayInflightResult({
      ...params,
      result: { ok: false, error: authorizationError.error },
    });
  }
  const partialDelivery = isChannelPartialDeliveryError(params.err)
    ? params.err.deliveryResult
    : undefined;
  const queuedDelivery =
    !partialDelivery &&
    params.err instanceof OutboundDeliveryError &&
    params.err.queueCustody === "held"
      ? params.err
      : undefined;
  const pendingReview =
    params.err instanceof OutboundDeliveryError &&
    !params.err.sentBeforeError &&
    params.err.cause instanceof PlatformMessageNotDispatchedError &&
    params.err.cause.pendingReview;
  const error = errorShape(
    ErrorCodes.UNAVAILABLE,
    queuedDelivery?.message ?? String(params.err),
    partialDelivery
      ? { details: { partialDelivery }, retryable: false }
      : pendingReview
        ? { details: { reason: "REVIEW_PENDING", reviewId: pendingReview }, retryable: false }
        : queuedDelivery
          ? { details: { code: GatewayErrorDetailCodes.OUTBOUND_DELIVERY_QUEUED } }
          : undefined,
  );
  return createGatewayInflightResult({
    ...params,
    result: { ok: false, error },
    meta: { error: formatForLog(params.err) },
  });
}

export function createGatewayInflightAuthorityFailure(params: {
  context: GatewayRequestContext;
  dedupeKey: string | undefined;
  channel: string;
}): GatewayInflightResult {
  return createGatewayInflightResult({
    ...params,
    result: {
      ok: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        "The message turn has ended. Start a new turn to retry.",
      ),
    },
  });
}

const sourceReplyTranscriptMirrorQueue = new KeyedAsyncQueue();

export function scheduleDeliveredSourceReplyTranscriptMirror(params: {
  context: GatewayRequestContext;
  mirror: Parameters<typeof mirrorDeliveredSourceReplyToTranscript>[0];
}): Promise<void> {
  const queueKey = params.mirror.sessionKey?.trim() || "__global__";
  return sourceReplyTranscriptMirrorQueue.enqueue(queueKey, async () => {
    try {
      const mirrored = await mirrorDeliveredSourceReplyToTranscript(params.mirror);
      if (
        !mirrored &&
        params.mirror.sourceReplyFinal === true &&
        shouldMirrorDeliveredSourceReplyToTranscript(params.mirror)
      ) {
        params.context.logGateway?.warn?.(
          "Final source reply was delivered but could not be mirrored to the chat history.",
          {
            channel: params.mirror.channel,
            sessionKey: params.mirror.sessionKey,
          },
        );
      }
    } catch (err) {
      params.context.logGateway?.warn?.("Source reply transcript mirror failed after delivery.", {
        error: formatForLog(err),
        channel: params.mirror.channel,
        sessionKey: params.mirror.sessionKey,
      });
    }
  });
}
