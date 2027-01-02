import type { SessionEntry } from "../config/sessions/types.js";
import { normalizeOptionalAccountId } from "../routing/account-id.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";

export function resolveTelegramGroupRoute(
  sessionKey: string,
  entry: Pick<SessionEntry, "createdVia" | "delivery">,
): { accountId: string; groupId: string; conversationId: string } | undefined {
  if (entry.createdVia !== "channel" || entry.delivery?.kind !== "external") {
    return undefined;
  }
  const parsed = parseAgentSessionKey(sessionKey);
  const match = parsed?.rest.match(
    /^telegram:(?:([^:]+):)?group:(-[1-9]\d*)(?::topic:([1-9]\d*))?$/,
  );
  const { route, origin } = entry.delivery;
  const accountId = normalizeOptionalAccountId(route.accountId);
  if (
    !match ||
    !accountId ||
    route.accountId !== accountId ||
    route.channel !== "telegram" ||
    origin.provider !== "telegram" ||
    origin.chatType !== "group" ||
    origin.accountId !== accountId ||
    (match[1] !== undefined && match[1] !== accountId)
  ) {
    return undefined;
  }
  const groupId = match[2]!;
  const topic = match[3];
  const conversationId = topic ? `${groupId}:topic:${topic}` : groupId;
  const matchesDestination = (to: string | undefined) =>
    to === `telegram:${conversationId}` || (topic === "1" && to === `telegram:${groupId}`);
  const matchesOrigin =
    origin.nativeChannelId !== undefined
      ? origin.nativeChannelId === conversationId
      : origin.from === `telegram:group:${conversationId}` &&
        matchesDestination(origin.to) &&
        String(origin.threadId ?? "") === (topic ?? "");
  if (
    !matchesDestination(route.target?.to) ||
    !matchesOrigin ||
    (topic === undefined ? route.thread !== undefined : String(route.thread?.id) !== topic)
  ) {
    return undefined;
  }
  return { accountId, groupId, conversationId };
}
