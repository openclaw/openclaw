import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validateChatInjectParams,
  validateChatToolTitlesParams,
  type ChatInjectParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { acquireSessionActorStorage } from "../../config/sessions/session-actor-storage-acquisition.js";
import { runWithSessionActorStorage } from "../../config/sessions/session-actor-storage-binding.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { chatVideoUploadLimit } from "../chat-attachment-policy.js";
import { chatHistoryHandlers } from "./chat-history-handler.js";
import {
  chatInjectSessionChangedError,
  hasChatInjectFence,
  injectGatewayAssistantMessage,
} from "./chat-inject.js";
import { chatMessageGetHandlers } from "./chat-message-get-handler.js";
import { chatPendingInputsDismissHandlers } from "./chat-pending-inputs-dismiss-handler.js";
import { chatPendingInputsOwnHandlers } from "./chat-pending-inputs-own-handler.js";
import { chatPredictionHandlers } from "./chat-prediction-handler.js";
import { chatSteerNowHandlers } from "./chat-steer-now-handler.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const chatHandlers: GatewayRequestHandlers = {
  ...chatHistoryHandlers,
  "chat.imageUpload": async (request) => {
    const { receiveChatImage } = await import("../chat-image-upload.js");
    await receiveChatImage(request);
  },
  "chat.videoUpload": async ({ params, client, context, respond }) => {
    const { sessionKey, agentId, idempotencyKey, size, index } = params;
    if (
      typeof sessionKey !== "string" ||
      !sessionKey.trim() ||
      sessionKey.length > 512 ||
      (agentId !== undefined && typeof agentId !== "string") ||
      typeof idempotencyKey !== "string" ||
      !idempotencyKey ||
      idempotencyKey.length > 128 ||
      typeof size !== "number" ||
      typeof index !== "number"
    ) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Invalid video upload request."),
      );
      return;
    }
    const { reserveChatVideo } = await import("../chat-video-upload.js");
    try {
      respond(
        true,
        reserveChatVideo(
          client,
          { sessionKey, agentId, idempotencyKey },
          size,
          chatVideoUploadLimit(context.getRuntimeConfig()),
          index,
        ),
      );
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          error instanceof Error ? error.message : "Video upload unavailable.",
        ),
      );
    }
  },
  ...chatMessageGetHandlers,
  ...chatPredictionHandlers,
  ...chatPendingInputsDismissHandlers,
  ...chatPendingInputsOwnHandlers,
  ...chatSteerNowHandlers,
  "chat.toolTitles": async ({ params, respond }) => {
    if (!assertValidParams(params, validateChatToolTitlesParams, "chat.toolTitles", respond)) {
      return;
    }
    respond(true, { titles: {}, disabled: true });
  },
  "chat.inject": async (options) => {
    const { params, respond, sessionMutationCommitGuard } = options;
    if (!assertValidParams(params, validateChatInjectParams, "chat.inject", respond)) {
      return;
    }
    if (!isIncognitoSessionKey(params.sessionKey)) {
      return injectChat(options, params);
    }
    const assertCurrent = () => sessionMutationCommitGuard?.();
    const binding = await acquireSessionActorStorage(
      { sessionKey: params.sessionKey, agentId: normalizeOptionalString(params.agentId) },
      {
        lifetime: { assertCurrent, assertReadable: assertCurrent },
        authority: { assertCurrent, authorize: assertCurrent },
      },
    );
    if (!binding) {
      respond(
        false,
        undefined,
        hasChatInjectFence(params)
          ? chatInjectSessionChangedError(params.sessionKey)
          : errorShape(ErrorCodes.INVALID_REQUEST, "session not found"),
      );
      return;
    }
    try {
      await runWithSessionActorStorage(binding, () => injectChat(options, params));
    } finally {
      await binding.actor.release();
    }
  },
};

async function injectChat(
  { respond, context, sessionMutationCommitGuard }: GatewayRequestHandlerOptions,
  params: ChatInjectParams,
): Promise<void> {
  const result = await injectGatewayAssistantMessage(
    context,
    {
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      sessionId: params.sessionId,
      expectedLifecycleRevision: params.expectedLifecycleRevision,
      message: params.message,
      label: params.label,
    },
    sessionMutationCommitGuard,
  );
  if (result.ok) {
    respond(true, { ok: true, messageId: result.value.messageId });
  } else {
    respond(false, undefined, result.error);
  }
}
