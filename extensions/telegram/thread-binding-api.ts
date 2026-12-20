import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseTelegramThreadId } from "./src/outbound-params.js";
import {
  normalizeTelegramLookupTarget,
  normalizeTelegramChatId,
  normalizeTelegramOutboundTarget,
  parseTelegramTarget,
  replaceTelegramTargetChatId,
} from "./src/targets.js";
import { buildTelegramThreadParams, resolveTelegramSendThreadSpec } from "./src/thread-spec.js";

type Route = { to?: string; threadId?: string | number | null };
type Fact = Readonly<{
  requestedTo: string;
  requestedThreadId?: number;
  chatId: string;
  threadId?: number;
  threadScope?: string;
}>;

export function hasConfiguredDeliveryThread(to: string): boolean {
  const target = parseTelegramTarget(normalizeTelegramOutboundTarget(to));
  return target.messageThreadId !== undefined || target.directMessagesTopicId !== undefined;
}

export function configuredDeliveryTargetsMatch(params: {
  left: Route & { to: string };
  right: Route & { to: string };
}): boolean | undefined {
  const resolve = (route: Route & { to: string }) => {
    const target = parseTelegramTarget(normalizeTelegramOutboundTarget(route.to));
    const chatId = normalizeTelegramLookupTarget(target.chatId)?.toLowerCase();
    if (!chatId) {
      return undefined;
    }
    return {
      chatId,
      ...buildTelegramThreadParams(
        resolveTelegramSendThreadSpec({
          targetMessageThreadId: target.messageThreadId,
          targetDirectMessagesTopicId: target.directMessagesTopicId,
          messageThreadId: parseTelegramThreadId(route.threadId),
          chatType: target.chatType,
        }),
      ),
    };
  };
  const [left, right] = [params.left, params.right].map(resolve);
  return left && right
    ? left.chatId === right.chatId &&
        left.message_thread_id === right.message_thread_id &&
        left.direct_messages_topic_id === right.direct_messages_topic_id
    : undefined;
}

export function captureTransportContext(result: {
  meta?: Record<string, unknown>;
}): Fact | undefined {
  const route = asOptionalRecord(result.meta?.telegramPreparedRoute);
  if (
    !route ||
    typeof route.requestedTo !== "string" ||
    typeof route.chatId !== "string" ||
    !normalizeTelegramChatId(route.chatId) ||
    (route.requestedThreadId !== undefined && typeof route.requestedThreadId !== "number") ||
    (route.threadId !== undefined && typeof route.threadId !== "number") ||
    (route.threadScope !== undefined &&
      (typeof route.threadScope !== "string" ||
        !["direct-messages", "dm", "forum", "none"].includes(route.threadScope)))
  ) {
    return undefined;
  }
  return {
    requestedTo: route.requestedTo,
    requestedThreadId: route.requestedThreadId,
    chatId: route.chatId,
    threadId: route.threadId,
    threadScope: route.threadScope,
  };
}
function inputKey(to: string): string {
  return normalizeTelegramOutboundTarget(to)
    .trim()
    .toLowerCase()
    .replace(/^(?:telegram|tg):/i, "");
}

export function resolveDeliveryPlacement(params: {
  intended: Route & { to: string };
  reported: { targets: readonly string[]; threads: readonly string[] };
  contexts: readonly Fact[];
}): { canonicalTo?: string } | undefined {
  const target = parseTelegramTarget(normalizeTelegramOutboundTarget(params.intended.to));
  const requestedChat = normalizeTelegramLookupTarget(target.chatId)?.toLowerCase();
  if (!requestedChat) {
    return undefined;
  }
  const facts = params.contexts;
  if (
    facts.some(
      (fact) =>
        inputKey(fact.requestedTo) !== inputKey(params.intended.to) ||
        fact.requestedThreadId !== parseTelegramThreadId(params.intended.threadId) ||
        (normalizeTelegramChatId(target.chatId) !== undefined && fact.chatId !== requestedChat) ||
        fact.chatId !== facts[0]?.chatId ||
        fact.threadId !== facts[0]?.threadId ||
        fact.threadScope !== facts[0]?.threadScope,
    )
  ) {
    return undefined;
  }
  const chatId = facts[0]?.chatId ?? requestedChat;
  if (!chatId) {
    return undefined;
  }
  const thread = facts[0]
    ? { id: facts[0].threadId, scope: facts[0].threadScope }
    : resolveTelegramSendThreadSpec({
        targetMessageThreadId: target.messageThreadId,
        targetDirectMessagesTopicId: target.directMessagesTopicId,
        messageThreadId: parseTelegramThreadId(params.intended.threadId),
        chatType: target.chatType,
      });
  const matchesTarget = (to: string): boolean => {
    const reported = parseTelegramTarget(to);
    if (normalizeTelegramLookupTarget(reported.chatId)?.toLowerCase() !== chatId) {
      return false;
    }
    const reportedThread = resolveTelegramSendThreadSpec({
      targetMessageThreadId: reported.messageThreadId,
      targetDirectMessagesTopicId: reported.directMessagesTopicId,
      chatType: reported.chatType,
    });
    return (
      !reportedThread ||
      (reportedThread.id === thread?.id && reportedThread.scope === thread?.scope)
    );
  };
  if (!params.reported.targets.every(matchesTarget)) {
    return undefined;
  }
  for (const reportedThread of params.reported.threads) {
    if (reportedThread.includes(":")) {
      const parsed = parseTelegramTarget(reportedThread);
      if (
        !matchesTarget(reportedThread) ||
        (parsed.messageThreadId ?? parsed.directMessagesTopicId) !== thread?.id
      ) {
        return undefined;
      }
    } else {
      const id = parseTelegramThreadId(reportedThread);
      if (id === undefined || id !== thread?.id) {
        return undefined;
      }
    }
  }
  const preparedInput = facts[0]?.requestedTo;
  return typeof preparedInput === "string" &&
    normalizeTelegramChatId(parseTelegramTarget(preparedInput).chatId) === undefined
    ? { canonicalTo: replaceTelegramTargetChatId(preparedInput, chatId) }
    : {};
}
