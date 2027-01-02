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
      (route.userId !== undefined && (typeof route.userId !== "string" || !route.userId.trim())) ||
      (route.threadId !== undefined &&
        (typeof route.threadId !== "string" || !route.threadId.trim()))
    ) {
      return undefined;
    }
    return {
      accountId: route.accountId,
      conversationId: route.conversationId,
      userId: route.userId,
      threadId: route.threadId,
    };
  },
  resolveDeliveryPlacement: ({ intended, reported, contexts }) => {
    const target = normalizeMSTeamsMessagingTarget(intended.to);
    if (!target) {
      return undefined;
    }
    const directConversation = target.replace(/^conversation:/i, "");
    const requestedThread =
      intended.threadId == null ? undefined : String(intended.threadId).trim() || undefined;
    const first = contexts[0];
    if (
      contexts.some(
        (route) =>
          normalizeAccountId(typeof route.accountId === "string" ? route.accountId : undefined) !==
            normalizeAccountId(intended.accountId) ||
          route.conversationId !== first?.conversationId ||
          route.userId !== first?.userId ||
          route.threadId !== first?.threadId,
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
      !reported.threads.every((thread) => thread === first?.threadId) ||
      (requestedThread !== undefined && requestedThread !== first?.threadId)
    ) {
      return undefined;
    }
    return directConversation === conversationId
      ? {}
      : { canonicalTo: "conversation:" + conversationId };
  },
};
