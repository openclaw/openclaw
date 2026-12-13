import {
  createChannelCommandSource,
  replaceChannelCommandSource,
  type ChannelCommandSource,
} from "openclaw/plugin-sdk/channel-inbound";
import { serializeMSTeamsAdaptiveCardActionValue } from "../adaptive-card-submit.js";
import {
  extractHtmlFromAttachment,
  replaceTeamsEmojiSpriteImagesWithAltText,
  resolveMSTeamsAdvertisedMedia,
  summarizeMSTeamsHtmlAttachments,
} from "../attachments/html.js";
import type { MSTeamsAttachmentLike } from "../attachments/types.js";
import { tryNormalizeBotFrameworkServiceUrl } from "../bot-framework-service-url.js";
import type { StoredConversationReference } from "../conversation-store.js";
import {
  extractMSTeamsConversationMessageId,
  extractMSTeamsQuoteInfo,
  htmlCommandSourceToPlainText,
  normalizeMSTeamsConversationId,
  normalizeMSTeamsCommandSource,
  stripMSTeamsMentionTags,
  wasMSTeamsBotMentioned,
} from "../inbound.js";
import type { MSTeamsIngressLifecycle } from "../msteams-ingress.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";
import { wasMSTeamsMessageSentWithPersistence } from "../sent-message-cache.js";

function extractTextFromHtmlAttachments(
  attachments: MSTeamsAttachmentLike[],
  activity: MSTeamsTurnContext["activity"],
): ChannelCommandSource {
  for (const attachment of attachments) {
    const raw = extractHtmlFromAttachment(attachment);
    if (!raw) {
      continue;
    }
    const source = htmlCommandSourceToPlainText(
      replaceChannelCommandSource(
        normalizeMSTeamsCommandSource(replaceTeamsEmojiSpriteImagesWithAltText(raw), activity, {
          preserveHtml: true,
        }),
        /<a\b[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gis,
        (match) => `${match[2]} ${match[1]}`,
      ),
    );
    if (source.text) {
      return source;
    }
  }
  return createChannelCommandSource("");
}

export type MSTeamsDebounceEntry = Awaited<ReturnType<typeof prepareMSTeamsDebounceEntry>>;

export async function prepareMSTeamsDebounceEntry(params: {
  context: MSTeamsTurnContext;
  accountId: string;
  turnAdoptionLifecycle?: MSTeamsIngressLifecycle;
}) {
  const activity = params.context.activity;
  const attachments: MSTeamsAttachmentLike[] = Array.isArray(activity.attachments)
    ? activity.attachments
    : [];
  const rawText = activity.text?.trim() ?? "";
  const htmlSource = rawText ? undefined : extractTextFromHtmlAttachments(attachments, activity);
  const commandSource = rawText
    ? normalizeMSTeamsCommandSource(rawText, activity)
    : htmlSource?.text
      ? htmlSource
      : createChannelCommandSource(
          stripMSTeamsMentionTags(serializeMSTeamsAdaptiveCardActionValue(activity.value) || ""),
        );
  const text = commandSource.text;
  const conversationId = normalizeMSTeamsConversationId(activity.conversation?.id ?? "");
  const replyToId = activity.replyToId;
  const implicitMentionKinds: Array<"reply_to_bot"> =
    activity.type !== "messageUpdate" &&
    conversationId &&
    replyToId &&
    (await wasMSTeamsMessageSentWithPersistence({
      conversationId,
      messageId: replyToId,
      accountId: params.accountId,
    }))
      ? ["reply_to_bot"]
      : [];

  return {
    context: params.context,
    rawText,
    text,
    commandSource,
    attachments,
    wasMentioned: wasMSTeamsBotMentioned(activity),
    implicitMentionKinds,
    turnAdoptionLifecycle: params.turnAdoptionLifecycle,
  };
}

export function buildMSTeamsConversationReference(
  activity: MSTeamsTurnContext["activity"],
  threadId?: string,
): StoredConversationReference {
  const conversation = activity.conversation;
  const from = activity.from;
  const clientInfo = activity.entities?.find((entity) => entity.type === "clientInfo") as
    | { timezone?: string }
    | undefined;
  const tenantId = activity.channelData?.tenant?.id ?? conversation?.tenantId;
  const aadObjectId = from?.aadObjectId;
  const serviceUrl = tryNormalizeBotFrameworkServiceUrl(activity.serviceUrl);
  return {
    activityId: activity.id,
    user: from ? { id: from.id, name: from.name, aadObjectId: from.aadObjectId } : undefined,
    agent: activity.recipient,
    conversation: {
      id: normalizeMSTeamsConversationId(conversation?.id ?? ""),
      conversationType: conversation?.conversationType ?? "personal",
      tenantId,
    },
    ...(tenantId ? { tenantId } : {}),
    ...(aadObjectId ? { aadObjectId } : {}),
    teamId: activity.channelData?.team?.id,
    channelId: activity.channelId,
    ...(serviceUrl ? { serviceUrl } : {}),
    locale: activity.locale,
    ...(clientInfo?.timezone ? { timezone: clientInfo.timezone } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

export function resolveMSTeamsConversationScope(activity: MSTeamsTurnContext["activity"]) {
  const conversation = activity.conversation;
  const rawConversationId = conversation?.id ?? "";
  const conversationId = normalizeMSTeamsConversationId(rawConversationId);
  const conversationMessageId = extractMSTeamsConversationMessageId(rawConversationId);
  const conversationType = conversation?.conversationType ?? "personal";
  const isChannel = conversationType === "channel";
  const threadId = isChannel ? (conversationMessageId ?? activity.replyToId) : undefined;
  const tenantId = activity.channelData?.tenant?.id ?? conversation?.tenantId;
  return {
    conversationId,
    conversationMessageId,
    conversationType,
    isChannel,
    threadId,
    historyKey: conversationId && JSON.stringify([tenantId, conversationId, threadId]),
  };
}

export function assembleMSTeamsInboundFacts(entry: MSTeamsDebounceEntry) {
  const activity = entry.context.activity;
  const scope = resolveMSTeamsConversationScope(activity);
  const advertisedMedia = resolveMSTeamsAdvertisedMedia(entry.attachments);
  const conversationRef = buildMSTeamsConversationReference(activity, scope.threadId);

  return {
    ...entry,
    activity,
    from: activity.from,
    conversation: activity.conversation,
    rawBody: entry.text,
    advertisedMedia,
    quoteInfo: extractMSTeamsQuoteInfo(entry.attachments),
    htmlSummary: summarizeMSTeamsHtmlAttachments(entry.attachments),
    ...scope,
    teamId: activity.channelData?.team?.id,
    graphChannelId: activity.channelData?.channel?.id?.trim() || scope.conversationId,
    conversationRef,
  };
}
