import type {
  ChatHistoryPage,
  ChatHistoryPageParams,
} from "../config/sessions/session-history-types.js";
import { resolveSessionTranscriptActiveLeafEntryId } from "../config/sessions/transcript-tree.js";
import { createTranscriptDisplaySource } from "../sessions/transcript-display-position.js";
import { augmentChatHistoryWithCanvasBlocks } from "./chat-display-projection.canvas.js";
import {
  projectChatDisplayMessagesWithState,
  createChatHistoryRecoveryProjection,
  type ChatDisplayProjectionOptions,
} from "./chat-display-projection.core.js";
import {
  dropPreSessionStartAnnouncePairs,
  isProjectedHistoryTurnBoundaryMessage,
} from "./chat-display-projection.history.js";
import type { LinkedChannelSenderDisplayPreparation } from "./chat-display-projection.linked-sender-preparation.js";
import { requiresLinkedChannelSenderDisplayRead } from "./chat-display-projection.linked-senders.js";
import { prepareChatHistoryReplyMessages } from "./chat-history-reply-messages.js";
import { isChatHistoryResponsePageByteLimited } from "./chat-history-response-page.js";
import type { CurrentUserProfileDisplayResolver } from "./current-user-profile-display.js";
import {
  dropChatHistoryOverreadContextMessage,
  readChatHistoryAnchorPage,
  readChatHistoryMessageId,
  readChatHistoryRecoveryContext,
  readChatHistoryMessageSeq,
  readIncrementalChatHistoryTail,
} from "./session-history-tail.js";
import type {
  SessionTranscriptPageReader,
  ReadRecentSessionMessagesResult,
} from "./session-transcript-read.types.js";

export type ChatHistoryPageKernelOptions = {
  readers: SessionTranscriptPageReader;
  readOnly?: boolean;
  deferProfileDisplay?: boolean;
  prepareLinkedChannelDisplay?: LinkedChannelSenderDisplayPreparation;
  resolveCurrentUserProfileDisplay?: CurrentUserProfileDisplayResolver;
  resolveCronJobName?: ChatDisplayProjectionOptions["resolveCronJobName"];
  readMessageSequence?: (message: unknown) => number | undefined;
};

function resolveChatHistoryActiveLeafEntryId(
  readPage: ReadRecentSessionMessagesResult,
): string | null {
  if (readPage.transcriptSource !== "active") {
    return null;
  }
  if (Object.hasOwn(readPage, "activeLeafEntryId")) {
    return readPage.activeLeafEntryId ?? null;
  }
  return resolveSessionTranscriptActiveLeafEntryId(readPage.transcriptEvents ?? []) ?? null;
}

/** Assemble one page from admitted readers; host imports and profile discovery stay outside. */
export async function readChatHistoryPageKernel(
  params: ChatHistoryPageParams,
  options: ChatHistoryPageKernelOptions,
): Promise<ChatHistoryPage> {
  const {
    entry,
    sessionId,
    storePath,
    sessionAgentId,
    canonicalKey,
    max,
    maxHistoryBytes,
    effectiveMaxChars,
    offset,
    messageId,
    pageCursor,
  } = params;
  if (!sessionId || !storePath) {
    if (messageId) {
      return { messages: [] };
    }
    return {
      ...((offset ?? 0) === 0 ? { activeLeafEntryId: null } : {}),
      messages: [],
      ...(offset !== undefined ? { responseOffset: offset } : {}),
      pagination: { offset: offset ?? 0, totalMessages: 0, rawPageMessages: 0 },
    };
  }

  const readScope = {
    agentId: sessionAgentId,
    sessionEntry: entry,
    sessionId,
    sessionKey: canonicalKey,
    storePath,
  };
  let replies: Awaited<ReturnType<typeof prepareChatHistoryReplyMessages>> | undefined;
  const preparePageDisplay = async (senders: readonly unknown[], visible: readonly unknown[]) => {
    replies = await prepareChatHistoryReplyMessages(visible, senders, params, options);
    return replies.resolveLinkedChannelSenderDisplay;
  };
  const attachReplyMessages = (messages: unknown[]) => {
    const augmented = augmentChatHistoryWithCanvasBlocks(messages);
    return replies ? augmented.map(replies.attach) : augmented;
  };
  const readSequence = options.readMessageSequence ?? readChatHistoryMessageSeq;
  if (messageId) {
    const direction = pageCursor?.direction;
    const readPage = await readChatHistoryAnchorPage(options.readers, readScope, {
      messageId,
      // Directional pages exclude the anchor; older pages also need preceding turn context.
      maxMessages: max + (direction === "older" ? 2 : direction === "newer" ? 1 : 0),
      direction,
      allowResetArchiveFallback: true,
      readOnly: options.readOnly,
    });
    const source = readPage.displaySource
      ? createTranscriptDisplaySource([readPage.displaySource])
      : undefined;
    if (pageCursor && (!readPage.found || readPage.windowReset || source !== pageCursor.source)) {
      return { messages: [], windowReset: true };
    }
    // An exact lookup can attest to the selected leaf only from the anchor's own read.
    const selectedLeaf =
      !direction && entry?.sessionId === sessionId && readPage.activeLeafEntryId !== undefined
        ? { activeLeafEntryId: readPage.activeLeafEntryId }
        : {};
    if (!readPage.found) {
      return { messages: [], ...selectedLeaf };
    }
    let pageMessages = readPage.messages;
    let overreadContextMessage = readPage.hasOverreadContext ? pageMessages[0] : undefined;
    if (direction) {
      const anchorIndex = pageMessages.findIndex(
        (message) => readChatHistoryMessageId(message) === messageId,
      );
      if (anchorIndex < 0) {
        return { messages: [], windowReset: true };
      }
      const anchorSeq = readSequence(pageMessages[anchorIndex]);
      let start = anchorIndex;
      let end = anchorIndex + 1;
      if (anchorSeq !== undefined) {
        while (start > 0 && readSequence(pageMessages[start - 1]) === anchorSeq) {
          start -= 1;
        }
        while (end < pageMessages.length && readSequence(pageMessages[end]) === anchorSeq) {
          end += 1;
        }
      }
      if (direction === "newer") {
        overreadContextMessage = pageMessages[end - 1];
        pageMessages = pageMessages.slice(end - 1);
      } else {
        pageMessages = pageMessages.slice(0, start);
        const firstSeq = readSequence(pageMessages[0]);
        if (anchorSeq !== undefined && firstSeq !== undefined && anchorSeq - firstSeq > max) {
          overreadContextMessage = pageMessages[0];
          pageMessages = [
            overreadContextMessage,
            ...pageMessages.filter((message) => readSequence(message) !== firstSeq),
          ];
        }
      }
    }
    const localMessages = dropChatHistoryOverreadContextMessage(
      dropPreSessionStartAnnouncePairs(
        pageMessages,
        typeof entry?.sessionStartedAt === "number" ? entry.sessionStartedAt : undefined,
      ),
      overreadContextMessage,
    );
    const project = (
      messages: unknown[],
      resolveLinkedChannelSenderDisplay?: ChatDisplayProjectionOptions["resolveLinkedChannelSenderDisplay"],
    ) =>
      projectChatDisplayMessagesWithState(messages, {
        resolveLinkedChannelSenderDisplay,
        includePluginSteering: params.includePluginSteering,
        subagentCoordination: options.readers.subagentCoordination,
        includeCommentaryFallbacks: true,
        maxChars: effectiveMaxChars,
        toolResultMaxChars: params.toolResultMaxChars,
        resolveCronJobName: options.resolveCronJobName,
        ...(options.deferProfileDisplay
          ? {}
          : { resolveCurrentUserProfileDisplay: options.resolveCurrentUserProfileDisplay }),
        turnBoundaryPending: isProjectedHistoryTurnBoundaryMessage(overreadContextMessage),
      });
    const projection = project(localMessages);
    let windowMessages = localMessages;
    let projected = projection.messages;
    const newestPageSeq = readSequence(localMessages.at(-1));
    if (
      (direction === "older" || readPage.offset > 0) &&
      newestPageSeq !== undefined &&
      projection.assistantErrorPending
    ) {
      const recoveryContext = await readChatHistoryRecoveryContext({
        messages: localMessages,
        createRecovery: (messages) => {
          const recovery = createChatHistoryRecoveryProjection({
            maxChars: effectiveMaxChars,
            subagentCoordination: options.readers.subagentCoordination,
          });
          recovery.append(messages);
          return recovery;
        },
        readScope,
        readers: options.readers,
        displaySource: readPage.displaySource,
        maxBytes: maxHistoryBytes,
        readOnly: options.readOnly,
        sessionStartedAt: entry?.sessionStartedAt,
      });
      if (recoveryContext.length > 0) {
        windowMessages = [...localMessages, ...recoveryContext];
        projected = project(windowMessages).messages.filter(
          (message) => (readSequence(message) ?? Infinity) <= newestPageSeq,
        );
      }
    }
    const resolveLinkedChannelSenderDisplay = await preparePageDisplay(localMessages, projected);
    if (
      resolveLinkedChannelSenderDisplay &&
      localMessages.some(requiresLinkedChannelSenderDisplayRead)
    ) {
      projected = project(windowMessages, resolveLinkedChannelSenderDisplay).messages;
      if (windowMessages !== localMessages && newestPageSeq !== undefined) {
        projected = projected.filter(
          (message) => (readSequence(message) ?? Infinity) <= newestPageSeq,
        );
      }
    }
    const cursorMessages = dropChatHistoryOverreadContextMessage(
      pageMessages,
      overreadContextMessage,
    );
    const oldestSeq = readSequence(cursorMessages[0]);
    return {
      ...selectedLeaf,
      nativeSource: source,
      messages: attachReplyMessages(projected),
      ...(projection.activity.length ? { activity: projection.activity } : {}),
      ...(source
        ? {
            anchor: {
              sessionId,
              source,
              direction,
              hasOlder: direction === "newer" || (oldestSeq !== undefined && oldestSeq > 1),
              hasNewer: direction === "older" || readPage.offset > 0,
              oldestMessageId: readChatHistoryMessageId(cursorMessages[0]),
              newestMessageId: readChatHistoryMessageId(cursorMessages.at(-1)),
            },
          }
        : {}),
    };
  }

  const incrementalTail = await readIncrementalChatHistoryTail({
    entry,
    readScope,
    effectiveMaxChars,
    max,
    toolResultMaxChars: params.toolResultMaxChars,
    includePluginSteering: params.includePluginSteering,
    maxBytes: maxHistoryBytes,
    isPageFull: (projection) =>
      isChatHistoryResponsePageByteLimited(projection, params, options.readMessageSequence),
    offset,
    ...options,
    preparePageDisplay,
  });
  const { readPage } = incrementalTail;
  const currentOffset = incrementalTail.windowReset ? 0 : offset;
  const isOffsetPage = currentOffset !== undefined;
  const includeActiveLeaf = !isOffsetPage || currentOffset === 0;
  const activeLeafEntryId = includeActiveLeaf
    ? resolveChatHistoryActiveLeafEntryId(readPage)
    : null;
  const source = readPage.displaySource
    ? createTranscriptDisplaySource([readPage.displaySource])
    : undefined;
  return {
    nativeSource: source,
    ...(incrementalTail.windowReset ? { windowReset: true } : {}),
    ...(includeActiveLeaf ? { activeLeafEntryId } : {}),
    ...(includeActiveLeaf &&
    readPage.transcriptSource === "active" &&
    readPage.deltaCursor &&
    !incrementalTail.projection.assistantErrorPending
      ? { deltaCursor: readPage.deltaCursor }
      : {}),
    messages: attachReplyMessages(incrementalTail.projected),
    ...(incrementalTail.projection.activity.length
      ? { activity: incrementalTail.projection.activity }
      : {}),
    ...(isOffsetPage ? { responseOffset: currentOffset } : {}),
    ...(source
      ? {
          anchor: {
            sessionId,
            source,
            hasOlder: incrementalTail.hasOlder,
            hasNewer: (currentOffset ?? 0) > 0,
            oldestMessageId: incrementalTail.oldestMessageId,
            newestMessageId: incrementalTail.newestMessageId,
          },
        }
      : {}),
    pagination: {
      offset: currentOffset ?? 0,
      totalMessages: readPage.totalMessages,
      rawPageMessages: incrementalTail.rawPageMessages,
    },
  };
}
