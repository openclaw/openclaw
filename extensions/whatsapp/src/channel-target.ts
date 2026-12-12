import {
  buildChannelOutboundSessionRoute,
  type ChannelPlugin,
} from "openclaw/plugin-sdk/channel-core";
import { resolveWhatsAppAccount } from "./accounts.js";
import { resolveWhatsAppGroupSessionKey } from "./group-session-key.js";
import {
  looksLikeWhatsAppTargetId,
  normalizeWhatsAppMessagingTarget,
  normalizeWhatsAppTarget,
} from "./normalize-target.js";
import { resolveWhatsAppTargetFacts } from "./target-facts.js";

function resolveWhatsAppTargetInfo(raw: string, allowFrom?: string[]) {
  const resolution = resolveWhatsAppTargetFacts({ target: raw, allowFrom });
  if (!resolution.ok || !resolution.facts.authorization.allowed) {
    return null;
  }
  const facts = resolution.facts;
  return {
    to: facts.wireDelivery.preserveJidAsAuthorizedTarget
      ? facts.wireDelivery.jid
      : facts.normalizedTarget,
    chatType: facts.chatType,
    peer: facts.routePeer,
  };
}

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
      const target = resolveWhatsAppTargetInfo(params.target);
      if (!target) {
        return null;
      }
      const route = buildChannelOutboundSessionRoute({
        cfg: params.cfg,
        agentId: params.agentId,
        channel: "whatsapp",
        accountId: params.accountId,
        recipientSessionExact: true,
        peer: target.peer,
        chatType: target.chatType,
        from: target.to,
        to: target.to,
      });
      return target.chatType === "group"
        ? {
            ...route,
            sessionKey: resolveWhatsAppGroupSessionKey({
              sessionKey: route.sessionKey,
              accountId: params.accountId,
            }),
          }
        : route;
    },
    inferTargetChatType: ({ to }) => resolveWhatsAppTargetInfo(to)?.chatType,
    targetResolver: {
      looksLikeId: looksLikeWhatsAppTargetId,
      hint: "<E.164|group JID|newsletter JID>",
      resolveTarget: async ({ cfg, accountId, input }) => {
        const { allowFrom } = resolveWhatsAppAccount({ cfg, accountId });
        const target = resolveWhatsAppTargetInfo(input, allowFrom);
        if (!target) {
          return null;
        }
        return {
          to: target.to,
          kind: target.chatType === "direct" ? "user" : target.chatType,
          source: "normalized",
        };
      },
    },
  },
} satisfies Pick<ChannelPlugin, "bindings" | "messaging">;
