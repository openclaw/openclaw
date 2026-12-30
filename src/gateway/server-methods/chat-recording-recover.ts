import {
  ErrorCodes,
  errorShape,
  validateChatRecordingRecoverParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { recordingRunId } from "../../config/sessions/recording-attempt.js";
import { matchesSessionGeneration } from "../../config/sessions/session-delivery-generation.types.js";
import { resolveRecordingDelivery } from "../../config/sessions/session-pending-input-withdrawal.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { prepareChatHistorySessionRead } from "./chat-history-session-read.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { assertValidParams } from "./validation.js";

export async function recoverRecording(options: GatewayRequestHandlerOptions) {
  const {
    params,
    client,
    respond,
    context,
    signal,
    sessionMutationAuthorization,
    sessionAccessAuthority: authority,
  } = options;
  const method = "chat.recording.recover";
  if (!assertValidParams(params, validateChatRecordingRecoverParams, method, respond)) {
    return;
  }
  const profile = client?.authenticatedUserProfile?.profileId;
  if (!authority || !profile || client.internal?.syntheticClient) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.FORBIDDEN, "Recording recovery requires session write access."),
    );
    return;
  }
  const { sessionKey, sessionId, agentId, idempotencyKey } = params;
  const local = () => respond(true, { status: "local-only" });
  if (
    isIncognitoSessionKey(sessionKey) ||
    recordingRunId(params, profile) !== idempotencyKey ||
    authority.target.agentId !== agentId ||
    authority.target.sessionKey !== sessionKey
  ) {
    return local();
  }
  const selection = await prepareChatHistorySessionRead({
    context,
    client,
    respond,
    signal,
    sessionMutationAuthorization,
    method,
    sessionKey,
    agentIdOverride: agentId,
    requestedSessionId: sessionId,
  });
  if (!selection) {
    return;
  }
  try {
    const selected = selection.selectedSession;
    if (
      selected.agentId !== agentId ||
      selected.canonicalKey !== sessionKey ||
      !matchesSessionGeneration({ ...authority.target, exact: "transcript" }, selection.entry)
    ) {
      return local();
    }
    const current = matchesSessionGeneration(
      { ...authority.target, exact: "transcript" },
      { sessionId, lifecycleRevision: params.recordingAttempt.lifecycleRevision ?? undefined },
    );
    const assertCurrent = () => {
      signal?.throwIfAborted();
      authority.assertCurrent();
    };
    const status = await resolveRecordingDelivery(
      chatRef({ sessionKey, agentId, storePath: selected.storePath }),
      sessionId,
      idempotencyKey,
      current ? true : "retained",
      assertCurrent,
    );
    assertCurrent();
    respond(true, { status: status === "fresh" ? "local-only" : status });
  } finally {
    selection.release();
  }
}
