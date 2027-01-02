import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeMSTeamsMessagingTarget } from "./src/resolve-allowlist.js";
import { parseMSTeamsMessageTarget } from "./src/send-target.js";

type Fact = Readonly<{
  accountId: string;
  conversationId: string;
  userId?: string;
  threadId?: string;
}>;

export function captureTransportContext(result: {
  meta?: Record<string, unknown>;
}): Fact | undefined {
  const route = asOptionalRecord(result.meta?.msteamsPreparedRoute);
  if (
    !route ||
    typeof route.accountId !== "string" ||
    !route.accountId.trim() ||
    typeof route.conversationId !== "string" ||
    !route.conversationId.trim() ||
    (route.userId !== undefined && (typeof route.userId !== "string" || !route.userId.trim())) ||
    (route.threadId !== undefined && (typeof route.threadId !== "string" || !route.threadId.trim()))
  ) {
    return undefined;
  }
  return {
    accountId: route.accountId,
    conversationId: route.conversationId,
    userId: route.userId,
    threadId: route.threadId,
  };
}

export function resolveDeliveryPlacement(params: {
  intended: { to: string; accountId?: string | null; threadId?: string | number | null };
  reported: { targets: readonly string[]; threads: readonly string[] };
  contexts: readonly Fact[];
}): { canonicalTo?: string } | undefined {
  const { intended, reported, contexts } = params;
  const normalized = normalizeMSTeamsMessagingTarget(intended.to);
  if (!normalized) {
    return undefined;
  }
  const target = parseMSTeamsMessageTarget(normalized);
  const requestedThread =
    intended.threadId == null ? target.threadId : String(intended.threadId).trim() || undefined;
  const first = contexts[0];
  if (
    contexts.some(
      (route) =>
        normalizeAccountId(route.accountId) !== normalizeAccountId(intended.accountId) ||
        route.conversationId !== first?.conversationId ||
        route.userId !== first?.userId ||
        route.threadId !== first?.threadId,
    )
  ) {
    return undefined;
  }
  const conversationId =
    first?.conversationId ?? (target.type === "conversation" ? target.id : undefined);
  if (
    !conversationId ||
    (target.type === "conversation" ? target.id !== conversationId : target.id !== first?.userId)
  ) {
    return undefined;
  }
  if (
    !reported.targets.every((to) => {
      const normalizedTo = normalizeMSTeamsMessagingTarget(to);
      if (!normalizedTo) {
        return false;
      }
      const actual = parseMSTeamsMessageTarget(
        "conversation:" + normalizedTo.replace(/^conversation:/i, ""),
      );
      return (
        actual.id === conversationId &&
        (actual.threadId === undefined || actual.threadId === first?.threadId)
      );
    }) ||
    !reported.threads.every((thread) => thread === first?.threadId) ||
    (requestedThread !== undefined && requestedThread !== first?.threadId)
  ) {
    return undefined;
  }
  return target.type === "conversation" ? {} : { canonicalTo: "conversation:" + conversationId };
}
