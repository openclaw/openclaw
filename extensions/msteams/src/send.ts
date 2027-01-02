import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
  type MessageReceiptPartKind,
} from "openclaw/plugin-sdk/channel-outbound";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import type { OutboundMediaLoadOptions } from "openclaw/plugin-sdk/outbound-media";
import { loadOutboundMediaFromUrl, type OpenClawConfig } from "../runtime-api.js";
import { resolveMSTeamsAccountConfig } from "./accounts.js";
import {
  classifyMSTeamsSendError,
  formatMSTeamsSendErrorHint,
  formatUnknownError,
} from "./errors.js";
import { prepareFileConsentActivity, requiresFileConsent } from "./file-consent-helpers.js";
import { formatMSTeamsMarkdown } from "./format.js";
import { buildTeamsFileInfoCard } from "./graph-chat.js";
import {
  getDriveItemProperties,
  resolveMSTeamsSharePointSiteId,
  uploadAndShareSharePoint,
} from "./graph-upload.js";
import { extractFilename, extractMessageId, MSTEAMS_MAX_MEDIA_BYTES } from "./media-helpers.js";
import {
  buildMSTeamsAdaptiveCardActivity,
  buildMSTeamsMessageActivity,
} from "./message-activity.js";
import { buildConversationReference, sendMSTeamsMessages } from "./messenger.js";
import { setPendingUploadActivityIdFs } from "./pending-uploads-fs.js";
import { buildMSTeamsPollCard, createMSTeamsPollStoreState } from "./polls.js";
import {
  deleteMSTeamsActivityWithReference,
  sendMSTeamsActivityWithReference,
  updateMSTeamsActivityWithReference,
} from "./sdk-proactive.js";
import { resolveMSTeamsSendContext, type MSTeamsProactiveContext } from "./send-context.js";
import { assertMSTeamsSendHandoff, type MSTeamsSendHandoff } from "./send-handoff.js";

type MSTeamsSendOptions = MSTeamsSendHandoff & {
  onDeliveryResult?: (result: SendMSTeamsMessageResult) => Promise<void> | void;
};

type SendMSTeamsMessageParams = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  to: string;
  text: string;
  mediaUrl?: string;
  filename?: string;
  mediaAccess?: OutboundMediaLoadOptions["mediaAccess"];
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
} & MSTeamsSendOptions;

type SendMSTeamsMessageResult = {
  messageId: string;
  conversationId: string;
  receipt: MessageReceipt;
  pendingUploadId?: string;
};

function createMSTeamsSendError(errorPrefix: string, error: unknown): Error {
  if (
    error instanceof Error &&
    (error instanceof PlatformMessageNotDispatchedError || isChannelPartialDeliveryError(error))
  ) {
    return error;
  }
  const classification = classifyMSTeamsSendError(error);
  const hint = formatMSTeamsSendErrorHint(classification);
  const status = classification.statusCode ? ` (HTTP ${classification.statusCode})` : "";
  const message = `${errorPrefix} failed${status}: ${formatUnknownError(error)}${hint ? ` (${hint})` : ""}`;
  if (classification.kind === "auth" || classification.kind === "permanent") {
    return new PlatformMessageNotDispatchedError(message, { cause: error, retryable: false });
  }
  return new Error(message, { cause: error });
}

function createMSTeamsPartialSendError(error: unknown, receipt: MessageReceipt) {
  return createChannelPartialDeliveryError(error, {
    visibleReplySent: true,
    messageIds: receipt.platformMessageIds,
    receipt,
  });
}

async function finishMSTeamsSend(
  result: SendMSTeamsMessageResult,
  settle: () => Promise<void>,
): Promise<SendMSTeamsMessageResult> {
  try {
    await settle();
  } catch (error) {
    throw createMSTeamsPartialSendError(error, result.receipt);
  }
  return result;
}

function createMSTeamsSendReceipt(params: {
  ctx: MSTeamsProactiveContext;
  platformMessageIds: readonly string[];
  kind: MessageReceiptPartKind;
  kinds?: readonly MessageReceiptPartKind[];
}) {
  const receipt = createMessageReceiptFromOutboundResults({
    kind: params.kind,
    results: params.platformMessageIds.map((messageId) => ({
      channel: "msteams",
      messageId,
      conversationId: params.ctx.conversationId,
      meta: {
        msteamsPreparedRoute: {
          accountId: params.ctx.accountId,
          conversationId: params.ctx.conversationId,
          userId: params.ctx.deliveryUserId,
          threadId: params.ctx.threadActivityId,
        },
      },
    })),
  });
  if (params.kinds) {
    for (const [index, part] of receipt.parts.entries()) {
      part.kind = params.kinds[index] ?? params.kind;
    }
  }
  return receipt;
}

function createMSTeamsSendResult(params: {
  ctx: MSTeamsProactiveContext;
  messageId: string;
  kind: MessageReceiptPartKind;
  pendingUploadId?: string;
}): SendMSTeamsMessageResult {
  const platformMessageId = params.messageId.trim();
  return {
    messageId: params.messageId,
    conversationId: params.ctx.conversationId,
    receipt: createMSTeamsSendReceipt({
      ctx: params.ctx,
      platformMessageIds:
        platformMessageId && platformMessageId !== "unknown" ? [platformMessageId] : [],
      kind: params.kind,
    }),
    ...(params.pendingUploadId ? { pendingUploadId: params.pendingUploadId } : {}),
  };
}

type SendMSTeamsPollParams = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  to: string;
  question: string;
  options: string[];
  maxSelections?: number;
} & MSTeamsSendHandoff;

type SendMSTeamsCardParams = Pick<SendMSTeamsMessageParams, "cfg" | "accountId" | "to"> & {
  card: Record<string, unknown>;
} & MSTeamsSendOptions;

function resolveMSTeamsMarkdownTableMode(cfg: OpenClawConfig, accountId?: string | null) {
  return resolveMarkdownTableMode({
    cfg: {
      ...cfg,
      channels: { ...cfg.channels, msteams: resolveMSTeamsAccountConfig(cfg, accountId) },
    },
    channel: "msteams",
  });
}

export async function sendMessageMSTeams(
  params: SendMSTeamsMessageParams,
): Promise<SendMSTeamsMessageResult> {
  assertMSTeamsSendHandoff(params);
  const {
    cfg,
    accountId,
    to,
    text,
    mediaUrl,
    filename,
    mediaAccess,
    mediaLocalRoots,
    mediaReadFile,
  } = params;
  const tableMode = resolveMSTeamsMarkdownTableMode(cfg, accountId);
  const messageText = formatMSTeamsMarkdown(text ?? "", tableMode);
  const ctx = await resolveMSTeamsSendContext({
    cfg,
    accountId,
    to,
    assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
  });
  const { conversationId, conversationType, tokenProvider, sharePointSiteId } = ctx;

  if (mediaUrl) {
    const mediaMaxBytes = ctx.mediaMaxBytes ?? MSTEAMS_MAX_MEDIA_BYTES;
    const media = await loadOutboundMediaFromUrl(mediaUrl, {
      maxBytes: mediaMaxBytes,
      mediaAccess,
      mediaLocalRoots,
      mediaReadFile,
    });
    const isImage = media.contentType?.startsWith("image/") ?? false;
    const fallbackFileName = await extractFilename(mediaUrl);
    const fileName = filename?.trim() || media.fileName || fallbackFileName;

    if (
      requiresFileConsent({
        conversationType,
        contentType: media.contentType,
        bufferSize: media.buffer.length,
      })
    ) {
      assertMSTeamsSendHandoff(params);
      const { activity, uploadId } = await prepareFileConsentActivity({
        media: { buffer: media.buffer, filename: fileName, contentType: media.contentType },
        conversationId,
        description: messageText || undefined,
      });

      const messageId = await sendProactiveActivity({
        ctx,
        activity,
        errorPrefix: "msteams consent card send",
        assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
        onPlatformSendDispatch: params.onPlatformSendDispatch,
      });

      const result = createMSTeamsSendResult({
        messageId,
        ctx,
        kind: "card",
        pendingUploadId: uploadId,
      });
      return finishMSTeamsSend(result, async () => {
        try {
          await params.onDeliveryResult?.(result);
        } finally {
          await setPendingUploadActivityIdFs(uploadId, messageId);
        }
      });
    }

    if (conversationType === "personal" || (isImage && !sharePointSiteId)) {
      const base64 = media.buffer.toString("base64");
      const finalMediaUrl = `data:${media.contentType};base64,${base64}`;
      return sendTextWithMedia(ctx, messageText, finalMediaUrl, params);
    }

    try {
      const siteId = await resolveMSTeamsSharePointSiteId({
        siteId: sharePointSiteId,
        accountId: ctx.accountId,
        app: ctx.app,
        conversationRef: ctx.ref,
        tokenProvider,
        serviceUrlBoundary: ctx.sdkCloudOptions,
        assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
      });
      const uploaded = await uploadAndShareSharePoint({
        assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
        buffer: media.buffer,
        filename: fileName,
        contentType: media.contentType,
        tokenProvider,
        siteId,
        chatId: conversationId,
        usePerUserSharing: conversationType === "groupChat",
      });

      const driveItem = await getDriveItemProperties({
        assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
        siteId,
        itemId: uploaded.itemId,
        tokenProvider,
      });

      const fileCardAttachment = buildTeamsFileInfoCard(driveItem);
      const activity = {
        ...buildMSTeamsMessageActivity(messageText || undefined),
        attachments: [fileCardAttachment],
      };
      const messageId = await sendProactiveActivityRaw({
        ctx,
        activity,
        assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
        onPlatformSendDispatch: params.onPlatformSendDispatch,
      });

      const result = createMSTeamsSendResult({
        messageId,
        ctx,
        kind: "media",
      });
      return await finishMSTeamsSend(result, async () => {
        await params.onDeliveryResult?.(result);
      });
    } catch (err) {
      throw createMSTeamsSendError("msteams file send", err);
    }
  }

  return sendTextWithMedia(ctx, messageText, undefined, params);
}

async function sendTextWithMedia(
  ctx: MSTeamsProactiveContext,
  text: string,
  mediaUrl: string | undefined,
  options: MSTeamsSendOptions,
): Promise<SendMSTeamsMessageResult> {
  const {
    app,
    conversationId,
    ref,
    log,
    tokenProvider,
    sharePointSiteId,
    mediaMaxBytes,
    replyStyle,
  } = ctx;
  const messages =
    text && mediaUrl ? [{ text }, { mediaUrl }] : [{ text: text || undefined, mediaUrl }];

  let platformMessageIds: string[];
  const acceptedIds: string[] = [];
  const acceptedKinds: MessageReceiptPartKind[] = [];
  try {
    platformMessageIds = await sendMSTeamsMessages({
      accountId: ctx.accountId,
      assertDirectAdapterHandoff: options.assertDirectAdapterHandoff,
      onPlatformSendDispatch: options.onPlatformSendDispatch,
      onMessageSent: async (messageId, messageIndex) => {
        const kind = messages[messageIndex]?.mediaUrl ? "media" : "text";
        acceptedIds.push(messageId);
        acceptedKinds.push(kind);
        await options.onDeliveryResult?.(createMSTeamsSendResult({ ctx, messageId, kind }));
      },
      replyStyle,
      app,
      conversationRef: ref,
      messages,
      onRetry: (event) => {
        log.debug?.("retrying send", { conversationId, ...event });
      },
      tokenProvider,
      sharePointSiteId,
      mediaMaxBytes,
      serviceUrlBoundary: ctx.sdkCloudOptions,
    });
  } catch (err) {
    const error = createMSTeamsSendError("msteams send", err);
    if (acceptedIds.length > 0) {
      throw createMSTeamsPartialSendError(
        error,
        createMSTeamsSendReceipt({
          ctx,
          platformMessageIds: acceptedIds,
          kind: mediaUrl ? "media" : "text",
          kinds: acceptedKinds,
        }),
      );
    }
    throw error;
  }

  const messageId = platformMessageIds[0] ?? "unknown";

  return {
    messageId,
    conversationId,
    receipt: createMSTeamsSendReceipt({
      ctx,
      platformMessageIds,
      kind: mediaUrl ? "media" : "text",
      ...(text && mediaUrl ? { kinds: ["text", "media"] } : {}),
    }),
  };
}

type ProactiveActivityParams = {
  ctx: MSTeamsProactiveContext;
  activity: Record<string, unknown>;
  errorPrefix: string;
} & MSTeamsSendHandoff;

type ProactiveActivityRawParams = Omit<ProactiveActivityParams, "errorPrefix">;

async function sendProactiveActivityRaw({
  ctx,
  activity,
  assertDirectAdapterHandoff,
  onPlatformSendDispatch,
}: ProactiveActivityRawParams): Promise<string> {
  const baseRef = buildConversationReference(ctx.ref);
  const response = await sendMSTeamsActivityWithReference(ctx.app, baseRef, activity, {
    accountId: ctx.accountId,
    assertDirectAdapterHandoff,
    onPlatformSendDispatch,
    ...(ctx.threadActivityId ? { threadActivityId: ctx.threadActivityId } : {}),
    serviceUrlBoundary: ctx.sdkCloudOptions,
  });
  return extractMessageId(response) ?? "unknown";
}

async function sendProactiveActivity(params: ProactiveActivityParams): Promise<string> {
  try {
    return await sendProactiveActivityRaw(params);
  } catch (err) {
    throw createMSTeamsSendError(params.errorPrefix, err);
  }
}

export async function sendPollMSTeams(params: SendMSTeamsPollParams) {
  assertMSTeamsSendHandoff(params);
  const { cfg, accountId, to, question, options, maxSelections } = params;
  const ctx = await resolveMSTeamsSendContext({
    cfg,
    accountId,
    to,
    assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
  });
  const { conversationId } = ctx;

  const pollCard = buildMSTeamsPollCard({
    question,
    options,
    maxSelections,
  });

  const activity = buildMSTeamsAdaptiveCardActivity(pollCard.card);

  const pollStore = createMSTeamsPollStoreState({ accountId: ctx.accountId });
  assertMSTeamsSendHandoff(params);
  await pollStore.createPoll(
    {
      id: pollCard.pollId,
      question,
      options,
      maxSelections: maxSelections ?? 1,
      createdAt: new Date().toISOString(),
      conversationId,
    },
    { pendingPublication: true },
  );
  let messageId: string;
  try {
    messageId = await sendProactiveActivityRaw({
      ctx,
      activity,
      assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
      onPlatformSendDispatch: params.onPlatformSendDispatch,
    });
  } catch (error) {
    const { kind } = classifyMSTeamsSendError(error);
    if (
      error instanceof PlatformMessageNotDispatchedError ||
      kind === "auth" ||
      kind === "permanent" ||
      kind === "replay-safe"
    ) {
      await pollStore.discardPoll(pollCard.pollId);
    }
    throw createMSTeamsSendError("msteams poll send", error);
  }

  await finishMSTeamsSend(createMSTeamsSendResult({ ctx, messageId, kind: "poll" }), () =>
    pollStore.setPollMessageId(pollCard.pollId, messageId),
  );

  return {
    pollId: pollCard.pollId,
    messageId,
    conversationId,
  };
}

export async function sendAdaptiveCardMSTeams(
  params: SendMSTeamsCardParams,
): Promise<SendMSTeamsMessageResult> {
  assertMSTeamsSendHandoff(params);
  const { cfg, accountId, to, card } = params;
  const ctx = await resolveMSTeamsSendContext({
    cfg,
    accountId,
    to,
    assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
  });
  const activity = buildMSTeamsAdaptiveCardActivity(card);

  const messageId = await sendProactiveActivity({
    ctx,
    activity,
    errorPrefix: "msteams card send",
    assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
    onPlatformSendDispatch: params.onPlatformSendDispatch,
  });

  const result = createMSTeamsSendResult({
    messageId,
    ctx,
    kind: "card",
  });
  return finishMSTeamsSend(result, async () => {
    await params.onDeliveryResult?.(result);
  });
}

type MSTeamsMessageMutationParams = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  to: string;
  activityId: string;
};

export async function editMessageMSTeams(params: MSTeamsMessageMutationParams & { text: string }) {
  return mutateMSTeamsMessageActivity({
    ...params,
    activity: {
      ...buildMSTeamsMessageActivity(
        formatMSTeamsMarkdown(
          params.text,
          resolveMSTeamsMarkdownTableMode(params.cfg, params.accountId),
        ),
      ),
      id: params.activityId,
    },
  });
}

export async function editAdaptiveCardMSTeams(
  params: MSTeamsMessageMutationParams & { card: Record<string, unknown> },
) {
  return mutateMSTeamsMessageActivity({
    ...params,
    activity: {
      ...buildMSTeamsAdaptiveCardActivity(params.card),
      id: params.activityId,
    },
  });
}

export async function deleteMessageMSTeams(params: MSTeamsMessageMutationParams) {
  return mutateMSTeamsMessageActivity(params);
}

async function mutateMSTeamsMessageActivity(
  params: MSTeamsMessageMutationParams & { activity?: Record<string, unknown> },
) {
  const { cfg, accountId, to, activityId, activity } = params;
  const { app, conversationId, ref, sdkCloudOptions } = await resolveMSTeamsSendContext({
    cfg,
    accountId,
    to,
  });

  const operation = activity ? "edit" : "delete";
  try {
    const baseRef = buildConversationReference(ref);
    const options = { serviceUrlBoundary: sdkCloudOptions };
    if (activity) {
      await updateMSTeamsActivityWithReference(app, baseRef, activityId, activity, options);
    } else {
      await deleteMSTeamsActivityWithReference(app, baseRef, activityId, options);
    }
  } catch (err) {
    throw createMSTeamsSendError(`msteams ${operation}`, err);
  }

  return { conversationId };
}
