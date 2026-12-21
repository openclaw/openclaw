import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  isPluginOwnedSessionBindingRecord,
  resolveRuntimeConversationBindingRouteAsync,
  type SessionBindingRecord,
} from "openclaw/plugin-sdk/conversation-binding-runtime";
import { resolveAgentRoute, resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  normalizeSlackRouteBindingConfig,
  resolveSlackConversationBindingRouteAsync,
} from "../conversation-binding-route.js";
import { normalizeSlackThreadTsCandidate } from "../thread-ts.js";
import type { SlackMessageEvent } from "../types.js";
import { normalizeSlackChannelType, resolveSlackChatType } from "./channel-type.js";
import type { SlackEventScope } from "./event-scope.js";
import { qualifySlackConversationId, resolveSlackAgentRoute } from "./workspace-routing.js";

export function readSlackThreadBinding(binding: SessionBindingRecord, accountId: string) {
  const { conversation, bindingId, boundAt } = binding;
  const channelId = conversation.parentConversationId;
  const threadId = normalizeSlackThreadTsCandidate(conversation.conversationId);
  if (
    binding.targetKind !== "session" ||
    binding.status !== "active" ||
    (binding.expiresAt !== undefined && !(binding.expiresAt > Date.now())) ||
    isPluginOwnedSessionBindingRecord(binding) ||
    conversation.channel !== "slack" ||
    conversation.accountId !== accountId ||
    !channelId ||
    !/^[CG][A-Z0-9]+$/.test(channelId) ||
    !threadId
  ) {
    return undefined;
  }
  return { bindingId, boundAt, channelId, threadId };
}

export type SlackThreadBinding = NonNullable<ReturnType<typeof readSlackThreadBinding>>;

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
    interaction?: "capture" | "revalidate";
  }): Promise<{
    agentId: string;
    sessionKey: string;
    bindingPluginId?: string;
    threadBinding?: SlackThreadBinding;
  }> => {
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
    const resolveRoute = (boundAgentId?: string, bindingOwnerAvailable = true) =>
      resolveSlackAgentRoute({
        cfg:
          boundAgentId || !bindingOwnerAvailable
            ? { session: params.cfg.session }
            : normalizeSlackRouteBindingConfig(params.cfg),
        defaultAgentId: boundAgentId,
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
    const withThread = (route: ReturnType<typeof resolveSlackAgentRoute>) => ({
      agentId: route.agentId,
      sessionKey: resolveThreadSessionKeys({
        baseSessionKey: route.sessionKey,
        threadId: threadTs,
        parentSessionKey: threadTs && params.threadInheritParent ? route.sessionKey : undefined,
      }).sessionKey,
    });
    if (event.interaction) {
      const { runtimeRoute, configuredRoute, route } =
        await resolveSlackConversationBindingRouteAsync({
          cfg: params.cfg,
          resolveRoute: ({ boundAgentId, bindingOwnerAvailable }) =>
            resolveRoute(boundAgentId, bindingOwnerAvailable),
          accountId: params.accountId,
          baseConversationId,
          runtimeBindingThreadId: threadTs,
          bindingsEnabled: !event.eventScope,
          touchBinding: event.interaction === "capture",
        });
      if (!runtimeRoute.bindingOwnerAvailable) {
        throw new Error("Slack could not confirm the current conversation binding");
      }
      const destination =
        runtimeRoute.boundSessionKey || configuredRoute?.boundSessionKey
          ? route
          : withThread(route);
      if (
        event.interaction === "revalidate" &&
        threadTs &&
        runtimeRoute.boundSessionKey &&
        runtimeRoute.bindingRecord
      ) {
        const threadBinding = readSlackThreadBinding(runtimeRoute.bindingRecord, params.accountId);
        if (threadBinding?.channelId === channelId && threadBinding.threadId === threadTs) {
          return { ...destination, threadBinding };
        }
      }
      return runtimeRoute.pluginId
        ? { ...destination, bindingPluginId: runtimeRoute.pluginId }
        : destination;
    }
    const route = resolveRoute();
    const threadBindingRoute =
      !event.eventScope && threadTs
        ? await resolveRuntimeConversationBindingRouteAsync({
            route,
            conversation: {
              channel: "slack",
              accountId: params.accountId,
              conversationId: threadTs,
              parentConversationId: baseConversationId,
            },
          })
        : null;
    const runtimeRoute = event.eventScope
      ? { route, bindingRecord: null, boundSessionKey: undefined }
      : threadBindingRoute?.boundSessionKey || threadBindingRoute?.bindingRecord
        ? threadBindingRoute
        : await resolveRuntimeConversationBindingRouteAsync({
            route,
            conversation: {
              channel: "slack",
              accountId: params.accountId,
              conversationId: baseConversationId,
            },
          });
    return runtimeRoute.boundSessionKey ? runtimeRoute.route : withThread(runtimeRoute.route);
  };
}
