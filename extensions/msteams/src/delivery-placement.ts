import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { ChannelOutboundAdapter } from "openclaw/plugin-sdk/channel-contract";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeMSTeamsMessagingTarget } from "./resolve-allowlist.js";

export const msteamsDeliveryPlacement: NonNullable<ChannelOutboundAdapter["deliveryPlacement"]> = {
  captureTransportContext: ({ meta }) => {
    const route = asOptionalRecord(meta?.msteamsPreparedRoute);
    if (
      !route ||
      typeof route.accountId !== "string" ||
      !route.accountId.trim() ||
      typeof route.conversationId !== "string" ||
      !route.conversationId.trim() ||
      (route.userId !== undefined && (typeof route.userId !== "string" || !route.userId.trim()))
    ) {
      return undefined;
    }
    return {
      accountId: route.accountId,
      conversationId: route.conversationId,
      userId: route.userId,
    };
  },
  resolveDeliveryPlacement: ({ intended, reported, contexts }) => {
    const target = normalizeMSTeamsMessagingTarget(intended.to);
    if (!target) {
      return undefined;
    }
    const directConversation = target.replace(/^conversation:/i, "");
    const first = contexts[0];
    if (
      contexts.some(
        (route) =>
          normalizeAccountId(typeof route.accountId === "string" ? route.accountId : undefined) !==
            normalizeAccountId(intended.accountId) ||
          route.conversationId !== first?.conversationId ||
          route.userId !== first?.userId,
      )
    ) {
      return undefined;
    }
    const conversationId = first?.conversationId ?? directConversation;
    const boundUser = first?.userId;
    if (
      directConversation !== conversationId &&
      !(typeof boundUser === "string" && (target === boundUser || target === "user:" + boundUser))
    ) {
      return undefined;
    }
    if (
      !reported.targets.every(
        (to) =>
          normalizeMSTeamsMessagingTarget(to)?.replace(/^conversation:/i, "") === conversationId,
      ) ||
      !reported.threads.every((thread) => thread === String(intended.threadId ?? "").trim()) ||
      (directConversation !== conversationId && intended.threadId != null)
    ) {
      return undefined;
    }
    return directConversation === conversationId
      ? {}
      : { canonicalTo: "conversation:" + conversationId };
  },
};
