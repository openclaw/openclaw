import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionsCreateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { runWithoutSessionActorStorage } from "../../config/sessions/session-actor-storage-binding.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import type { CreatedGatewaySession } from "../session-create-service.types.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import {
  hasIncompleteRecording,
  normalizeRpcAttachmentsToChatAttachments,
  type RpcAttachmentInput,
} from "./attachment-normalize.js";
import { normalizeChatSendRequest, type NormalizedChatSendRequest } from "./chat-send-request.js";
import {
  bindGatewayRequestHandlerMutationAuthority,
  readGatewayRequestMutationAuthority,
} from "./session-mutation-guards.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
} from "./types.js";

const loadChatSendInternalEntry = createLazyRuntimeModule(() => import("./chat-send-handler.js"));
const loadChatSendExternalEntry = createLazyRuntimeModule(
  () => import("./chat-send-external-entry.js"),
);

export function resolveSessionCreateInitialTurn(params: {
  attachments?: unknown[];
  message?: unknown;
  task?: unknown;
  widgetPrompt?: unknown;
}) {
  const message = readNonBlankString(params.task) ?? readNonBlankString(params.message);
  const normalizedAttachments = normalizeRpcAttachmentsToChatAttachments(
    params.attachments as RpcAttachmentInput[] | undefined,
  );
  if (
    hasIncompleteRecording(normalizedAttachments) ||
    (params.attachments?.length && !message && normalizedAttachments.length === 0)
  ) {
    return null;
  }
  const attachments = normalizedAttachments.length ? normalizedAttachments : undefined;
  return {
    attachments,
    hasInitialTurn: message !== undefined || attachments !== undefined,
    message,
    widgetPrompt: params.widgetPrompt === true ? (true as const) : undefined,
  };
}

export async function dispatchSessionCreateInitialTurn(
  options: GatewayRequestHandlerOptions,
  params: {
    opening: {
      client: GatewayClient | null;
      internalInput?: Pick<
        NormalizedChatSendRequest,
        "systemInputProvenance" | "suppressCommandInterpretation"
      >;
    };
    session: Pick<CreatedGatewaySession, "key" | "agentId" | "isNew">;
    resolvedWorktreeBase?: string;
    initialTurn: NonNullable<ReturnType<typeof resolveSessionCreateInitialTurn>>;
    request: Pick<SessionsCreateParams, "timeoutMs" | "mentions">;
    runId: string;
    assertCurrent: () => void;
    onDispatch?: () => () => void;
    respond: GatewayRequestHandlerOptions["respond"];
  },
): Promise<void> {
  const { opening, session, initialTurn, request } = params;
  if (!session.isNew) {
    const admission = await resolveSessionMutationAuthorizationAsync({
      client: options.client,
      context: options.context,
      method: "chat.send",
      requestParams: { sessionKey: session.key, agentId: session.agentId },
      sessionScope: readGatewayRequestMutationAuthority(options).sessionScope,
    });
    admission.authorization?.release?.();
    if (admission.error) {
      params.respond(false, undefined, admission.error);
      return;
    }
  }
  let rejectFirstAttempt: (() => void) | undefined;
  const respond: GatewayRequestHandlerOptions["respond"] = (ok, payload, error, meta) => {
    const reject = rejectFirstAttempt;
    rejectFirstAttempt = undefined;
    if (
      !ok &&
      error &&
      !meta?.cached &&
      (payload === undefined ||
        (isRecord(payload) && payload.status === "error" && payload.runId === params.runId))
    ) {
      reject?.();
    }
    params.respond(ok, payload, error, meta);
  };
  const sendOptions = bindGatewayRequestHandlerMutationAuthority(
    options,
    {
      ...options,
      client: opening.client,
      resolvedWorktreeBase: session.isNew ? params.resolvedWorktreeBase : undefined,
      params: {
        sessionKey: session.key,
        agentId: session.agentId,
        message: initialTurn.message ?? "",
        idempotencyKey: params.runId,
        ...opening.internalInput,
        ...(initialTurn.widgetPrompt ? { widgetPrompt: true } : {}),
        ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        ...(request.mentions ? { mentions: request.mentions } : {}),
        ...(initialTurn.attachments ? { attachments: initialTurn.attachments } : {}),
      },
      respond: params.onDispatch ? respond : params.respond,
    },
    undefined,
  );
  params.assertCurrent();
  await runWithoutOwnedSessionTranscriptWrites(() =>
    runWithoutSessionActorStorage(async () => {
      if (opening.internalInput) {
        const { handleTrustedInternalChatSend } = await loadChatSendInternalEntry();
        rejectFirstAttempt = params.onDispatch?.();
        await handleTrustedInternalChatSend(sendOptions, undefined, { stageCreatedInput: true });
      } else {
        const { handleDirectExternalChatSend } = await loadChatSendExternalEntry();
        rejectFirstAttempt = params.onDispatch?.();
        await handleDirectExternalChatSend(sendOptions);
      }
    }),
  );
}

export function isFreshChatSendStarted(params: { cached?: boolean; payload: unknown }): boolean {
  if (params.cached) {
    return false;
  }
  const status =
    params.payload && typeof params.payload === "object"
      ? (params.payload as { status?: unknown }).status
      : undefined;
  return status === "started";
}

export async function validateSessionCreateInitialMentions(params: {
  client: GatewayClient | null;
  context: GatewayRequestContext;
  agentId: string;
  sessionKey: string;
  message?: string;
  mentions: NonNullable<SessionsCreateParams["mentions"]>;
  visibility: SessionsCreateParams["visibility"];
  runId: string;
}): Promise<ErrorShape | undefined> {
  const { client, context, agentId, sessionKey, message, mentions, visibility, runId } = params;
  const normalization = normalizeChatSendRequest({
    params: {
      sessionKey,
      message: message ?? "",
      mentions,
      idempotencyKey: runId,
    },
    client,
  });
  const normalized = normalization instanceof Promise ? await normalization : normalization;
  if (!normalized.ok) {
    return errorShape(ErrorCodes.INVALID_REQUEST, normalized.error);
  }
  const eligible = await context.mentionInbox?.validateRecipientsAsync(
    client,
    { agentId, ...(visibility ? { visibility } : {}) },
    mentions.map((mention) => mention.profileId),
  );
  if (!eligible?.ok) {
    return (
      eligible?.error ??
      errorShape(ErrorCodes.UNAVAILABLE, "Human mentions are unavailable; reconnect and retry.")
    );
  }
  return undefined;
}
