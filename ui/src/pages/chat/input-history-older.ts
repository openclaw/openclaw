import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { CHAT_MESSAGE_MAX_CHARS } from "../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import {
  nativeHistoryMessageSourceIdentity,
  oldestNativeHistoryMessage,
} from "../../lib/chat/history-message-identity.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import {
  requestOlderChatHistoryPage,
  type captureOlderHistoryClaim,
  type chatHistoryOlderSelector,
  chatHistoryBoundarySelector,
} from "./chat-history-request.ts";
import { formatChatHistoryLoadError } from "./chat-history-retry.ts";
import { resolveChatHistoryPagination } from "./chat-history-snapshot.ts";
import { setChatError } from "./chat-history-state.ts";
import { requiresChatHistoryReload } from "./chat-history.ts";
import { createSidebarFullMessageLoader } from "./chat-pane-sidebar-layout.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import {
  CHAT_INPUT_HISTORY_LIMIT,
  userInput,
  selectChatInput,
  inputIdentity,
  type ChatInputRecall,
} from "./input-history.ts";

function appendOlderInputs(
  items: ChatInputRecall["items"],
  messages: unknown[],
  end = messages.length,
) {
  if (end <= 0) {
    return;
  }
  const known = new Set(items.map(inputIdentity));
  for (let i = end - 1; i >= 0 && items.length < CHAT_INPUT_HISTORY_LIMIT; i--) {
    const text = userInput(asOptionalRecord(messages[i]));
    if (text && !known.has(inputIdentity(text))) {
      known.add(inputIdentity(text));
      items.push(text);
    }
  }
}

export async function recallOlderInput(
  input: ChatPageHost,
  gateway: ApplicationGateway,
  round: ChatInputRecall,
  claim: ReturnType<typeof captureOlderHistoryClaim> | null,
  cursor: { selector: ReturnType<typeof chatHistoryOlderSelector>; boundaryId?: string },
  sessionId: string | null | undefined,
  signal: AbortSignal,
  current: () => boolean,
): Promise<boolean> {
  const { items, index } = round;
  // The user may cancel while the optional module itself is loading.
  if (!current()) {
    return false;
  }
  for (const key of ["lastError", "chatError"] as const) {
    if (input.recallError && input[key] === input.recallError) {
      input[key] = null;
    }
  }
  input.recallError = undefined;
  const messages = input.chatMessages;
  if (round.firstMessage !== messages[0]) {
    appendOlderInputs(items, messages, messages.indexOf(round.firstMessage));
    round.firstMessage = messages[0];
    const next = items[index + 1];
    if (next !== undefined) {
      return selectFullInput(input, gateway, round, index + 1, current);
    }
  }
  if (!claim) {
    return false;
  }
  try {
    for (let page = 0; page < 3 && cursor.selector; page++) {
      const requested = cursor.selector;
      const boundary =
        "messageId" in requested
          ? nativeHistoryMessageSourceIdentity(oldestNativeHistoryMessage(input.chatMessages))
          : undefined;
      const result = await requestOlderChatHistoryPage(
        claim.client,
        claim.sessionKey,
        claim.agentId,
        requested,
        current,
        signal,
      );
      if (!current()) {
        return false;
      }
      const next = resolveChatHistoryPagination(result);
      if (
        requiresChatHistoryReload(result, sessionId?.trim() ?? "", boundary) ||
        (next.hasMore &&
          (!next.olderCursor || ("cursor" in requested && requested.cursor === next.olderCursor)))
      ) {
        cursor.selector = "cursor" in requested ? chatHistoryBoundarySelector(input) : null;
        cursor.boundaryId = cursor.selector?.messageId;
        throw new Error(t("chat.thread.earlierInterrupted"));
      }
      cursor.selector = next.hasMore && next.olderCursor ? { cursor: next.olderCursor } : null;
      // A boundary probe reopens a cursor; its anchor is not an older prompt.
      if ("cursor" in requested) {
        appendOlderInputs(items, result.messages ?? []);
      }
      const older = items[index + 1];
      if (older !== undefined) {
        return selectFullInput(input, gateway, round, index + 1, current);
      }
    }
  } catch (error) {
    if (current()) {
      setChatError(input, (input.recallError = formatChatHistoryLoadError(error)));
    }
  }
  return false;
}

export async function selectFullInput(
  state: ChatPageHost,
  gateway: ApplicationGateway,
  round: ChatInputRecall,
  index: number,
  current: () => boolean,
): Promise<boolean> {
  const item = round.items[index];
  if (typeof item === "string") {
    return selectChatInput(state, round, index, item);
  }
  if (!state.connected) {
    return false;
  }
  let full: string | null = null;
  if (item?.messageId) {
    setChatError(state, null);
    try {
      const result = await createSidebarFullMessageLoader(
        state,
        gateway,
      )?.({
        sessionKey: round.sessionKey,
        agentId: resolveChatAgentId(state),
        sessionId: state.currentSessionId ?? undefined,
        messageId: item.messageId,
        maxChars: CHAT_MESSAGE_MAX_CHARS,
      });
      const message = asOptionalRecord(result?.message);
      if (
        result?.ok &&
        message?.role === "user" &&
        asOptionalRecord(message["__openclaw"])?.truncated !== true
      ) {
        full = extractText(message) ?? null;
      }
    } catch {
      // An unavailable full prompt must never replace the draft with its excerpt.
    }
  }
  if (!current()) {
    return false;
  }
  if (full === null) {
    setChatError(state, t("chat.composer.recallUnavailable"));
    return false;
  }
  return selectChatInput(state, round, index, full.replace(/\r\n?/g, "\n"));
}
