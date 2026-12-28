import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { captureRequesterOrigin } from "../../agents/requester-origin.js";
import { conversationIdentityFromMsgContext } from "../../config/sessions/conversation-identity-inbound.js";
import { matchesSessionTranscriptRef } from "../../config/sessions/transcript-store-identity.js";
import { resolveReportedTimeZone } from "../../infra/format-time/format-datetime.js";
import { readDirectChannelInputProvenance } from "../../sessions/channel-input-origin.js";
import {
  trackSessionControllerSourceWork,
  type SessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import { isPersonInput } from "../../sessions/session-participant-input.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import {
  buildPersistedUserTurnMessage,
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
  resolvePersistedUserTurnText,
} from "../../sessions/user-turn-transcript.js";
import { buildChannelUserTurnSender } from "../../sessions/user-turn-transcript.metadata.js";
import type {
  UserTurnTranscriptTarget,
  VoiceTranscriptRedelivery,
} from "../../sessions/user-turn-transcript.types.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { resolveCommandAuthorizationAsync } from "../command-auth.js";
import { getRequesterProfile, transferRequesterProfile } from "../requester-profile.js";
import type { RuntimeMsgContext } from "../templating.js";
import type { DispatchReplyOperationCoordinatorParams } from "./dispatch-from-config.types.js";
import { normalizeMessageTimestampMs } from "./message-timestamp.js";
import { resolveInboundReplyToolAuthorityOverlay } from "./reply-tool-authority-inbound.js";
import { readChannelSourceTurnId } from "./source-turn-id.js";

export function channelTranscriptMetadata({
  ctx,
  sessionCtx,
  chatType,
  messageId,
  internal,
  inputProvenance,
}: {
  ctx: RuntimeMsgContext;
  sessionCtx: RuntimeMsgContext;
  chatType?: string;
  messageId?: string;
  internal?: boolean;
  inputProvenance?: RuntimeMsgContext["InputProvenance"];
}) {
  const persistChannelSender =
    chatType === "group" ||
    chatType === "channel" ||
    (chatType === "direct" && ctx.InboundAccessAuthorized === true && ctx.SenderIsSelf !== true);
  const userTurnTimestamp = normalizeMessageTimestampMs(ctx.Timestamp);
  const conversationIdentity = conversationIdentityFromMsgContext({ ctx: sessionCtx });
  const conversationRef = conversationIdentity?.conversationRef;
  const transportReplyToId =
    normalizeOptionalString(sessionCtx.ReplyToIdFull) ??
    normalizeOptionalString(sessionCtx.ReplyToId);
  const transportThreadId =
    sessionCtx.MessageThreadId === undefined
      ? undefined
      : normalizeOptionalString(String(sessionCtx.MessageThreadId));
  const transportChannel =
    normalizeOptionalString(conversationIdentity?.channel) ??
    normalizeOptionalString(sessionCtx.OriginatingChannel) ??
    normalizeOptionalString(sessionCtx.Provider);
  const senderTimeZone =
    !internal && !ctx.SenderIsBot && (!inputProvenance || inputProvenance.kind === "external_user")
      ? resolveReportedTimeZone(ctx.SenderTimeZone)
      : undefined;
  const transport = {
    ...(senderTimeZone ? { senderTimeZone } : {}),
    ...(transportChannel ? { channel: transportChannel } : {}),
    ...(conversationRef ? { conversationRef } : {}),
    ...(messageId ? { messageId } : {}),
    ...(!internal && sessionCtx.MessageSids && sessionCtx.MessageSids.length > 1
      ? { messageIds: sessionCtx.MessageSids }
      : {}),
    ...(transportReplyToId ? { replyToId: transportReplyToId } : {}),
    ...(transportThreadId ? { threadId: transportThreadId } : {}),
  };
  return {
    ...(Object.keys(transport).length > 0 ? { transport } : {}),
    ...(userTurnTimestamp ? { timestamp: userTurnTimestamp } : {}),
    sender: persistChannelSender ? buildChannelUserTurnSender(sessionCtx) : undefined,
  };
}

export function isChannelQueueInput(ctx: RuntimeMsgContext) {
  const provider = ctx.Provider ?? ctx.Surface;
  const source = readChannelSourceTurnId(ctx);
  return (
    Boolean(provider) &&
    !isInternalMessageChannel(provider) &&
    isPersonInput(ctx) &&
    !ctx.SenderIsBot &&
    (!source || source.startsWith("channel-user:v1:"))
  );
}

export async function stageChannelQueueInput(
  input: SessionControllerInput,
  recorder: UserTurnTranscriptRecorder,
  runId: string,
  assertCurrent: () => void,
  options: { voiceRedelivery?: VoiceTranscriptRedelivery; mailbox?: true },
) {
  if (recorder.getPendingInputMessage?.() || recorder.hasPersisted()) {
    return !recorder.isPendingInputConsumed?.();
  }
  const adapter = (input.sourceAdapter ??= {});
  const previous = adapter.onSettled?.bind(adapter);
  adapter.onSettled = async () => {
    try {
      await settleUserTurnPendingInput(recorder, input.abortSignal, input.custody.failure);
    } finally {
      await previous?.();
    }
  };
  const check = () => {
    input.abortSignal.throwIfAborted();
    input.sourceAdapter?.authority?.assertCurrent?.();
    assertCurrent();
  };
  check();
  let deferred = false;
  const work = recorder.stageApproved?.({
    runId,
    assertCurrent: check,
    voiceRedelivery: options.voiceRedelivery,
    onCancelledSourceMismatch: options.mailbox
      ? () => {
          deferred = true;
        }
      : undefined,
  });
  if (work) {
    trackSessionControllerSourceWork(input, work);
  }
  const staged = await work;
  check();
  if (recorder.isPendingInputConsumed?.()) {
    await recorder.validateCommittedReplay?.();
    return false;
  }
  if (deferred || (options.mailbox && staged === false)) {
    return "deferred";
  }
  if (staged === false) {
    throw new Error("Channel input could not acquire durable custody");
  }
  return true;
}

type MailboxChannelInput = {
  source: SessionControllerInput;
  recorder: UserTurnTranscriptRecorder;
  target: UserTurnTranscriptTarget;
};
const mailboxInputs = new WeakMap<SessionControllerInput, MailboxChannelInput>();

type RecorderOptions = { userTurnTranscriptRecorder?: UserTurnTranscriptRecorder };

export async function clearMailboxChannelInput(
  { source, recorder }: MailboxChannelInput,
  options: RecorderOptions | undefined,
  cause: "reset" | "failed" = "reset",
) {
  recorder.finishPendingInput?.("cancelled", cause);
  await recorder.waitForPendingInputSettlement?.();
  if (mailboxInputs.get(source)?.recorder === recorder) {
    mailboxInputs.delete(source);
  }
  if (options?.userTurnTranscriptRecorder === recorder) {
    delete options.userTurnTranscriptRecorder;
  }
}

export function readMailboxChannelInput(source: SessionControllerInput | undefined) {
  return source && mailboxInputs.get(source);
}

export async function finalizeMailboxChannelInput(
  waiting: MailboxChannelInput,
  input: UserTurnInput | undefined,
  admitted: UserTurnTranscriptTarget,
  options: RecorderOptions,
) {
  const { recorder, target } = waiting;
  if (!input || !matchesSessionTranscriptRef(target, admitted.sessionKey, admitted.sessionId)) {
    await clearMailboxChannelInput(waiting, options, input ? "reset" : "failed");
    return undefined;
  }
  Object.assign(target, admitted);
  const receipt = getUserTurnTranscriptAdmissionOwner(recorder)?.pendingInput();
  if (!receipt?.refreshChannelMessage) {
    throw new Error("Missing queued channel input at admission");
  }
  await receipt.refreshChannelMessage(
    buildPersistedUserTurnMessage({
      ...input,
      idempotencyKey: receipt.message.idempotencyKey,
      timestamp: input.timestamp ?? receipt.message.timestamp,
    }),
    admitted.cwd,
  );
  return recorder;
}

type OriginalChannelInput = {
  ctx: RuntimeMsgContext;
  options: NonNullable<DispatchReplyOperationCoordinatorParams["replyOptions"]>;
};
const originalChannelInputs = new WeakMap<SessionControllerInput, OriginalChannelInput>();

export function captureOriginalChannelInput(
  source: SessionControllerInput | undefined,
  ctx: RuntimeMsgContext,
  options: DispatchReplyOperationCoordinatorParams["replyOptions"],
) {
  if (!source || originalChannelInputs.has(source) || !isChannelQueueInput(ctx)) {
    return;
  }
  const original = { ...ctx, media: ctx.media?.map((fact) => ({ ...fact })) };
  transferRequesterProfile(ctx, original);
  originalChannelInputs.set(source, {
    ctx: original,
    options: { ...options, media: options?.media?.map((fact) => ({ ...fact })) },
  });
}

export async function resolveOriginalChannelInput(
  source: SessionControllerInput | undefined,
  target: UserTurnTranscriptTarget,
  idempotencyKey: string | undefined,
) {
  const original = source && originalChannelInputs.get(source);
  if (!original || !target.config) {
    return undefined;
  }
  const input = await buildMailboxChannelInput(
    original.ctx,
    original.options,
    target.config,
    target.sessionKey,
    target.sessionEntry,
  );
  return input && { ...input, idempotencyKey };
}

async function buildMailboxChannelInput(
  ctx: RuntimeMsgContext,
  replyOptions: OriginalChannelInput["options"],
  cfg: NonNullable<UserTurnTranscriptTarget["config"]>,
  sessionKey: string,
  entry: UserTurnTranscriptTarget["sessionEntry"],
): Promise<UserTurnInput | undefined> {
  const text =
    resolvePersistedUserTurnText(ctx.RawBody) ??
    resolvePersistedUserTurnText(ctx.BodyForAgent) ??
    resolvePersistedUserTurnText(ctx.Body);
  const media = [...(ctx.media ?? []), ...(replyOptions.media ?? [])];
  if (!text && !media.length) {
    return undefined;
  }
  const { senderIsOwner } = await resolveCommandAuthorizationAsync({
    ctx,
    cfg,
    commandAuthorized: ctx.CommandAuthorized === true,
  });
  replyOptions.abortSignal?.throwIfAborted();
  const requesterOrigin = captureRequesterOrigin({
    ...resolveInboundReplyToolAuthorityOverlay({
      ctx,
      sessionEntry: entry,
      senderIsOwner,
      operatorAuthority: replyOptions.operatorAuthority,
      disableTools: false,
    }),
    sessionKey,
    operatorProfileId: replyOptions.operatorAuthority?.profileId,
    delegatedCreatorProfileId: getRequesterProfile(ctx)?.id,
  });
  return {
    text,
    externalReply: ctx.ExternalReply,
    senderIsOwner,
    requesterOrigin,
    idempotencyKey: readChannelSourceTurnId(ctx),
    provenance: ctx.InputProvenance ?? readDirectChannelInputProvenance(ctx),
    ...(media.length ? { media } : {}),
    ...channelTranscriptMetadata({
      ctx,
      sessionCtx: ctx,
      chatType: ctx.ChatType,
      messageId:
        normalizeOptionalString(ctx.MessageSidFull) ?? normalizeOptionalString(ctx.MessageSid),
      inputProvenance: ctx.InputProvenance,
    }),
  };
}

export async function stageMailboxChannelInput(
  params: DispatchReplyOperationCoordinatorParams,
  input: SessionControllerInput,
  assertCurrent: () => void,
  admittedEntry?: UserTurnTranscriptTarget["sessionEntry"],
) {
  const {
    ctx,
    cfg,
    replyOptions,
    agentId,
    dispatchOperationSessionKey: sessionKey,
    operationSessionStoreEntry: { storePath },
  } = params;
  const entry = admittedEntry ?? params.operationSessionStoreEntry.entry;
  const previous = mailboxInputs.get(input);
  if (
    !replyOptions ||
    (replyOptions.userTurnTranscriptRecorder &&
      replyOptions.userTurnTranscriptRecorder !== previous?.recorder)
  ) {
    return true;
  }
  if (previous) {
    if (
      sessionKey &&
      entry &&
      matchesSessionTranscriptRef(previous.target, sessionKey, entry.sessionId)
    ) {
      replyOptions.userTurnTranscriptRecorder = previous.recorder;
      return true;
    }
    await clearMailboxChannelInput(previous, replyOptions);
  }
  if (
    replyOptions.internalEventExecution ||
    !sessionKey ||
    !entry?.sessionId ||
    !storePath ||
    !readChannelSourceTurnId(ctx) ||
    !isChannelQueueInput(ctx)
  ) {
    return true;
  }
  const target = {
    agentId,
    sessionKey,
    sessionId: entry.sessionId,
    sessionEntry: entry,
    storePath,
    config: cfg,
  };
  const original = await buildMailboxChannelInput(ctx, replyOptions, cfg, sessionKey, entry);
  if (!original) {
    return true;
  }
  const recorder = createUserTurnTranscriptRecorder({
    input: original,
    reclaimCancelledSourceTurn: true,
    target,
    errorContext: "reply user turn transcript",
    beforeMessageWrite: runAgentHarnessBeforeMessageWriteHook,
  });
  const staged = await stageChannelQueueInput(
    input,
    recorder,
    replyOptions.runId ?? input.instance.id,
    assertCurrent,
    { mailbox: true },
  );
  if (staged === "deferred") {
    return true;
  }
  if (staged) {
    mailboxInputs.set(input, { source: input, recorder, target });
    replyOptions.userTurnTranscriptRecorder = recorder;
  }
  return staged;
}
