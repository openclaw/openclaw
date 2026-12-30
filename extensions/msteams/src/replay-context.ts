import type { MSTeamsSdkCloudOptions } from "./cloud.js";
import { extractMSTeamsConversationMessageId, normalizeMSTeamsConversationId } from "./inbound.js";
import {
  sendMSTeamsActivityWithReference,
  updateMSTeamsActivityWithReference,
} from "./sdk-proactive.js";
import type { MSTeamsActivityLike, MSTeamsTurnContext } from "./sdk-types.js";
import type { MSTeamsApp } from "./sdk.js";

export function createMSTeamsReplayContext(
  activity: MSTeamsTurnContext["activity"],
  app: MSTeamsApp,
  serviceUrlBoundary: MSTeamsSdkCloudOptions,
  accountId?: string,
): MSTeamsTurnContext {
  const rawConversationId = activity.conversation?.id ?? "";
  const conversationId = normalizeMSTeamsConversationId(rawConversationId);
  const conversationType = activity.conversation?.conversationType ?? "personal";
  const normalizedConversationType = conversationType.toLowerCase();
  const threadActivityId =
    normalizedConversationType === "channel"
      ? (extractMSTeamsConversationMessageId(rawConversationId) ?? activity.replyToId)
      : undefined;
  const quoteActivityId =
    normalizedConversationType === "channel" || normalizedConversationType === "groupchat"
      ? activity.id
      : undefined;
  const tenantId = activity.channelData?.tenant?.id ?? activity.conversation?.tenantId;
  const reference = {
    activityId: activity.id,
    user: activity.from,
    agent: activity.recipient,
    conversation: {
      id: conversationId,
      conversationType,
      ...(tenantId ? { tenantId } : {}),
    },
    channelId: activity.channelId,
    serviceUrl: activity.serviceUrl,
    locale: activity.locale,
    ...(tenantId ? { tenantId } : {}),
    ...(activity.from?.aadObjectId ? { aadObjectId: activity.from.aadObjectId } : {}),
  };
  const proactiveOptions = {
    accountId,
    ...(quoteActivityId ? { quoteActivityId } : {}),
    ...(threadActivityId ? { threadActivityId } : {}),
    serviceUrlBoundary,
  };
  const sendActivity: MSTeamsTurnContext["sendActivity"] = (outbound) => {
    const message: Exclude<MSTeamsActivityLike, string> =
      typeof outbound === "string" ? { type: "message", text: outbound } : outbound;
    if (!activity.recipient?.isTargeted || message.type !== "message" || message.id) {
      return sendMSTeamsActivityWithReference(app, reference, outbound, proactiveOptions);
    }
    // The live SDK context answers a targeted message privately, with targetedMessageInfo and no quote.
    const entities: unknown[] = Array.isArray(message.entities) ? message.entities : [];
    return sendMSTeamsActivityWithReference(
      app,
      { ...reference, user: { ...activity.from, isTargeted: true } },
      {
        ...message,
        entities: [...entities, { type: "targetedMessageInfo", messageId: activity.id }],
      },
      { ...proactiveOptions, quoteActivityId: undefined },
    );
  };
  return {
    activity,
    sendActivity,
    updateActivity: async (outbound) => {
      const result = await updateMSTeamsActivityWithReference(
        app,
        reference,
        typeof outbound.id === "string" ? outbound.id : "",
        outbound,
        proactiveOptions,
      );
      // SAFETY: the SDK update result exposes only the optional activity id used by this adapter.
      return result as { id?: string } | void;
    },
    getTeamDetails: (teamId) => app.api.teams.getById(teamId),
  };
}
