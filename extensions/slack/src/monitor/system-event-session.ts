import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveRuntimeConversationBindingRouteAsync } from "openclaw/plugin-sdk/conversation-binding-runtime";
import { resolveAgentRoute, resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeSlackRouteBindingConfig } from "../conversation-binding-route.js";
import type { SlackMessageEvent } from "../types.js";
import { normalizeSlackChannelType, resolveSlackChatType } from "./channel-type.js";
import type { SlackEventScope } from "./event-scope.js";
import { qualifySlackConversationId, resolveSlackAgentRoute } from "./workspace-routing.js";

export function createSlackSystemEventRouteResolver(params: {
  cfg: OpenClawConfig;
  accountId: string;
  getTeamId: () => string;
  mainKey: string;
  threadInheritParent: boolean;
  recallSlackChannelType: (
    channelId: string | null | undefined,
    eventScope?: SlackEventScope,
  ) => SlackMessageEvent["channel_type"] | undefined;
}) {
  return async (event: {
    channelId?: string | null;
    channelType?: string | null;
    senderId?: string | null;
    threadTs?: string | null;
    eventScope?: SlackEventScope;
    revalidate?: true;
  }) => {
    const channelId = normalizeOptionalString(event.channelId) ?? "";
    const senderId = normalizeOptionalString(event.senderId) ?? "";
    const channelType = normalizeSlackChannelType(
      event.channelType ?? params.recallSlackChannelType(channelId, event.eventScope),
      channelId,
    );
    const isDirectMessage = channelType === "im";
    if (!channelId && (!isDirectMessage || !senderId)) {
      const route = resolveAgentRoute({
        cfg: params.cfg,
        channel: "slack",
        accountId: params.accountId,
        teamId: event.eventScope?.teamId ?? params.getTeamId(),
      });
      return { agentId: route.agentId, sessionKey: params.mainKey };
    }
    const peerId = isDirectMessage ? senderId : channelId;
    if (!peerId) {
      throw new Error("Slack system event route requires a peer");
    }
    const route = resolveSlackAgentRoute({
      cfg: normalizeSlackRouteBindingConfig(params.cfg),
      accountId: params.accountId,
      teamId: event.eventScope?.teamId ?? params.getTeamId(),
      peer: {
        kind: resolveSlackChatType(channelType),
        id: peerId,
      },
      eventScope: event.eventScope,
    });

    const threadTs = normalizeOptionalString(event.threadTs);
    const baseConversationId = qualifySlackConversationId(
      isDirectMessage ? `user:${senderId}` : channelId,
      event.eventScope,
    );
    const touchBinding = !event.revalidate;
    const threadBindingRoute =
      !event.eventScope && threadTs
        ? await resolveRuntimeConversationBindingRouteAsync({
            route,
            touchBinding,
            conversation: {
              channel: "slack",
              accountId: params.accountId,
              conversationId: threadTs,
              parentConversationId: baseConversationId,
            },
          })
        : null;
    const runtimeRoute = event.eventScope
      ? { route, bindingRecord: null, boundSessionKey: undefined, bindingOwnerAvailable: true }
      : threadBindingRoute?.boundSessionKey || threadBindingRoute?.bindingRecord
        ? threadBindingRoute
        : await resolveRuntimeConversationBindingRouteAsync({
            route,
            touchBinding,
            conversation: {
              channel: "slack",
              accountId: params.accountId,
              conversationId: baseConversationId,
            },
          });
    if (
      event.revalidate &&
      (threadBindingRoute?.bindingOwnerAvailable === false ||
        runtimeRoute.bindingOwnerAvailable === false)
    ) {
      throw new Error("Slack could not confirm the current conversation binding");
    }
    if (runtimeRoute.boundSessionKey) {
      return runtimeRoute.route;
    }
    const sessionKey = resolveThreadSessionKeys({
      baseSessionKey: runtimeRoute.route.sessionKey,
      threadId: threadTs,
      parentSessionKey:
        threadTs && params.threadInheritParent ? runtimeRoute.route.sessionKey : undefined,
    }).sessionKey;
    return { agentId: runtimeRoute.route.agentId, sessionKey };
  };
}
