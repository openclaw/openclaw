import type { SessionEntry } from "../config/sessions/types.js";
import { normalizeOptionalAccountId } from "../routing/account-id.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";

export type TelegramSessionGroupEntry = Partial<
  Pick<
    SessionEntry,
    | "archivedAt"
    | "sessionId"
    | "lifecycleRevision"
    | "createdVia"
    | "visibility"
    | "incognito"
    | "delivery"
  >
>;

/** Select only an existing channel-created group whose key, origin and route agree. */
export function resolveTelegramSessionGroup(
  sessionKey: string,
  entry: TelegramSessionGroupEntry,
): { accountId: string; groupId: string; conversationId: string } | undefined {
  if (
    !entry.sessionId?.trim() ||
    !entry.lifecycleRevision?.trim() ||
    entry.archivedAt !== undefined ||
    entry.createdVia !== "channel" ||
    ("access" in entry && entry.access !== undefined) ||
    entry.visibility === "draft" ||
    entry.incognito === true ||
    entry.delivery?.kind !== "external"
  ) {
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
  // Telegram ingress records the group and reply route without a native channel ID.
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
