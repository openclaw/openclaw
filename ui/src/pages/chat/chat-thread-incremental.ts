import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { unwrapToolCallForDisplay } from "../../../../src/agents/tool-display-call.js";
import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import { hasAutomationActivity } from "./chat-automation-projection-loader.ts";
import { hasHandoffToolCall, toolCardNeedsUserAction } from "./chat-sessions-yield.ts";
import type { BuildChatItemsProps } from "./chat-thread-build.ts";
import { groupChatDisplayItems } from "./chat-thread-display.ts";
import { sameChatItemsStructuralInput } from "./chat-thread-input-match.ts";
import { buildMessageItems, extractChatMessagePreview } from "./chat-thread-items.ts";
import type { CachedChatItems } from "./chat-thread.ts";
import { chatItemStartsUserTurn } from "./chat-turn-boundary.ts";

export { prependOlderChatItems } from "./chat-thread-prepend.ts";

function plainLiveTool(value: unknown) {
  const message = asOptionalRecord(value);
  if (
    message?.["__openclawToolStreamLive"] !== true ||
    !message.toolCallId ||
    extractChatMessagePreview(message) ||
    hasHandoffToolCall(message) ||
    hasAutomationActivity(message)
  ) {
    return undefined;
  }
  const cards = extractToolCardsCached(message);
  const card = cards[0];
  return cards.length === 1 &&
    card &&
    !toolCardNeedsUserAction(card) &&
    !asOptionalRecord(card.details)?.pluginView &&
    unwrapToolCallForDisplay(card).name !== "agents_wait"
    ? message
    : undefined;
}

export function updatePlacedTools(
  cached: CachedChatItems,
  previous: BuildChatItemsProps,
  input: BuildChatItemsProps,
  stabilize: (
    previous: CachedChatItems["items"],
    next: CachedChatItems["items"],
  ) => CachedChatItems["items"],
) {
  const facts = cached.facts;
  const turn = facts?.toolTurn;
  const live = cached.liveStream;
  if (
    !turn ||
    facts.completionIds?.size ||
    facts.currentReplies?.size ||
    previous.toolMessages === input.toolMessages ||
    previous.toolMessages.length !== input.toolMessages.length ||
    previous.stream !== input.stream ||
    previous.reasoning !== input.reasoning ||
    input.guardianNotices?.length ||
    facts.streamOnset !== live?.onset ||
    !sameChatItemsStructuralInput(previous, { ...input, toolMessages: previous.toolMessages })
  ) {
    return false;
  }
  const start = cached.items.findLastIndex(chatItemStartsUserTurn);
  const prompt = cached.items[start];
  if (
    start <= 0 ||
    prompt?.kind !== "group" ||
    prompt.role !== "user" ||
    prompt.messages.length !== 1 ||
    !prompt.messages[0]?.hasVisibleContent ||
    prompt.messages[0].key !== turn[0]?.key
  ) {
    return false;
  }
  const changed = new Map<unknown, Extract<ChatItem, { kind: "message" }>>();
  for (const [index, item] of buildMessageItems(input.toolMessages).entries()) {
    const before = previous.toolMessages[index];
    if (before === item.message) {
      continue;
    }
    const old = plainLiveTool(before);
    const next = plainLiveTool(item.message);
    if (
      !old ||
      !next ||
      old.runId !== input.runId ||
      next.runId !== input.runId ||
      old.toolCallId !== next.toolCallId ||
      old.timestamp !== next.timestamp ||
      old.openclawToolStreamAfterSendId !== next.openclawToolStreamAfterSendId ||
      old["__openclawToolStreamReceivedAt"] !== next["__openclawToolStreamReceivedAt"] ||
      next["__openclawToolStreamResultReceived"] !== true
    ) {
      return false;
    }
    changed.set(before, item);
  }
  if (!changed.size) {
    return false;
  }
  const stream = live && !live.onset ? cached.items[live.index] : undefined;
  const source = turn.slice();
  for (const [index, item] of turn.entries()) {
    if (item.kind === "stream") {
      source[index] = { ...(item.isStreaming && stream?.kind === "stream" ? stream : item) };
    } else if (item.kind === "message") {
      const replacement = changed.get(item.message);
      if (replacement) {
        changed.delete(item.message);
        source[index] = replacement;
      }
    }
  }
  if (changed.size) {
    return false;
  }
  const tail = groupChatDisplayItems(
    { ...input, replyPeople: facts.people && [...facts.people] },
    source,
  );
  const first = tail[0];
  if (
    first?.kind !== "group" ||
    first.messages[0]?.message !== prompt.messages[0]?.message ||
    first.messages.length !== 1
  ) {
    return false;
  }
  tail[0] = prompt;
  const updated = stabilize(cached.items.slice(start), tail);
  if (live) {
    const index = live.onset
      ? updated.findIndex(
          (item) => item.kind === "reading-indicator" && item.key === live.onset?.key,
        )
      : updated.findIndex((item) => item.kind === "stream" && item.isStreaming);
    if (index < 0) {
      return false;
    }
    live.index = start + index;
  }
  facts.toolTurn = source;
  cached.items = cached.items.slice(0, start).concat(updated);
  cached.input = input;
  return true;
}
