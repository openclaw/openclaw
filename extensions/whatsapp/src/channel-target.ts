import {
  buildChannelOutboundSessionRoute,
  type ChannelPlugin,
} from "openclaw/plugin-sdk/channel-core";
import { resolveWhatsAppGroupSessionKey } from "./group-session-key.js";
import {
  isWhatsAppGroupJid,
  isWhatsAppNewsletterJid,
  looksLikeWhatsAppTargetId,
  normalizeWhatsAppMessagingTarget,
  normalizeWhatsAppTarget,
} from "./normalize-target.js";

export const whatsappChannelTargets = {
  bindings: {
    compileConfiguredBinding: ({ conversationId }) => {
      const normalized = normalizeWhatsAppTarget(conversationId);
      return normalized ? { conversationId: normalized } : null;
    },
    matchInboundConversation: ({ compiledBinding, conversationId }) => {
      const normalizedConversationId = normalizeWhatsAppTarget(conversationId);
      if (normalizedConversationId === compiledBinding.conversationId) {
        return { conversationId: compiledBinding.conversationId, matchPriority: 2 };
      }
      return null;
    },
  },
  messaging: {
    targetPrefixes: ["whatsapp"],
    normalizeTarget: normalizeWhatsAppMessagingTarget,
    resolveOutboundSessionRoute: (params) => {
      const normalized = normalizeWhatsAppTarget(params.target);
      if (!normalized) {
        return null;
      }
      const isGroup = normalized.endsWith("@g.us");
      const isNewsletter = normalized.endsWith("@newsletter");
      const chatType = isGroup ? "group" : isNewsletter ? "channel" : "direct";
      const route = buildChannelOutboundSessionRoute({
        cfg: params.cfg,
        agentId: params.agentId,
        channel: "whatsapp",
        accountId: params.accountId,
        recipientSessionExact: true,
        peer: {
          kind: chatType,
          id: normalized,
        },
        chatType,
        from: normalized,
        to: normalized,
      });
      return isGroup
        ? {
            ...route,
            sessionKey: resolveWhatsAppGroupSessionKey({
              sessionKey: route.sessionKey,
              accountId: params.accountId,
            }),
          }
        : route;
    },
    inferTargetChatType: ({ to }) => {
      const normalized = normalizeWhatsAppTarget(to);
      return !normalized
        ? undefined
        : isWhatsAppGroupJid(normalized)
          ? "group"
          : isWhatsAppNewsletterJid(normalized)
            ? "channel"
            : "direct";
    },
    targetResolver: {
      looksLikeId: looksLikeWhatsAppTargetId,
      hint: "<E.164|group JID|newsletter JID>",
    },
  },
} satisfies Pick<ChannelPlugin, "bindings" | "messaging">;
