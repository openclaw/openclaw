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
  projectedHistoryTurnBoundary,
} from "./chat-display-projection.history.js";
import { attachChatHistoryReplyMessages } from "./chat-history-reply-messages.js";
import { isChatHistoryResponsePageByteLimited } from "./chat-history-response-page.js";
import type { CurrentUserProfileDisplayResolver } from "./current-user-profile-display.js";
import {
  dropChatHistoryOverreadContextMessage,
  readChatHistoryAnchorPage,
  readChatHistoryMessageId,
  readChatHistoryRecoveryContext,
  readChatHistoryMessageSeq,
  readChatHistorySilentReply,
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
  const attachReplyMessages = (messages: unknown[]) =>
    attachChatHistoryReplyMessages(augmentChatHistoryWithCanvasBlocks(messages), params, options);
  const readSequence = options.readMessageSequence ?? readChatHistoryMessageSeq;
  if (messageId) {
    const direction = pageCursor?.direction;
    const tail = pageCursor?.tailId
      ? await options.readers.readSessionMessagesAroundIdWithStatsAsync(readScope, {
          messageId: pageCursor.tailId,
          historical: pageCursor.historical,
          maxMessages: 1,
          captureReadWindow: true,
          allowResetArchiveFallback: true,
          readOnly: options.readOnly,
        })
      : undefined;
    if (
      tail &&
      (!tail.found ||
        tail.windowReset ||
        !tail.displaySource ||
        createTranscriptDisplaySource([tail.displaySource]) !== pageCursor?.source ||
        tail.historical !== pageCursor?.historical)
    ) {
      return { messages: [], windowReset: true };
    }
    const readPage = await readChatHistoryAnchorPage(options.readers, readScope, {
      expectedReadWindow: tail?.readWindow,
      messageId,
      historical: pageCursor?.historical,
      maxMessages: max + (direction === "older" ? 2 : direction === "newer" ? 1 : 0),
      direction,
      allowResetArchiveFallback: true,
      readOnly: options.readOnly,
    });
    const source = readPage.displaySource
      ? createTranscriptDisplaySource([readPage.displaySource])
      : undefined;
    if (
      pageCursor &&
      (!readPage.found ||
        readPage.windowReset ||
        source !== pageCursor.source ||
        (pageCursor.historical && !readPage.historical))
    ) {
      return { messages: [], windowReset: true };
    }
    if (!readPage.found) {
      return { messages: [] };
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
      recovered?: Pick<ChatDisplayProjectionOptions, "keepActivityFor" | "sessionSendRuns">,
    ) =>
      projectChatDisplayMessagesWithState(messages, {
        includePluginSteering: params.includePluginSteering,
        subagentCoordination: options.readers.subagentCoordination,
        includeCommentaryFallbacks: true,
        includeCommentaryLineRanges: params.includeCommentaryLineRanges,
        maxChars: effectiveMaxChars,
        toolResultMaxChars: params.toolResultMaxChars,
        resolveCronJobName: options.resolveCronJobName,
        ...(options.deferProfileDisplay
          ? {}
          : { resolveCurrentUserProfileDisplay: options.resolveCurrentUserProfileDisplay }),
        turnBoundaryPending: projectedHistoryTurnBoundary(overreadContextMessage),
        keepActivityFor: recovered?.keepActivityFor,
        sessionSendRuns: recovered?.sessionSendRuns,
      });
    const projection = project(localMessages);
    let projected = projection.messages;
    const newestPageSeq = readSequence(localMessages.at(-1));
    if (newestPageSeq !== undefined) {
      const recoveryContext = await readChatHistoryRecoveryContext({
        messages: localMessages,
        hasOlder: (readSequence(localMessages[0]) ?? 1) > 1,
        hasNewer: direction === "older" || readPage.offset > 0,
        assistantErrorPending: projection.assistantErrorPending,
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
        historical: readPage.historical,
        maxBytes: maxHistoryBytes,
        readOnly: options.readOnly,
        sessionStartedAt: entry?.sessionStartedAt,
      });
      if (
        recoveryContext.newer.length > 0 ||
        recoveryContext.keepActivityFor ||
        recoveryContext.sessionSendRuns
      ) {
        projected = project(
          [...localMessages, ...recoveryContext.newer],
          recoveryContext,
        ).messages.filter((message) => (readSequence(message) ?? Infinity) <= newestPageSeq);
      }
    }
    const cursorMessages = dropChatHistoryOverreadContextMessage(
      pageMessages,
      overreadContextMessage,
    );
    const oldestSeq = readSequence(cursorMessages[0]);
    return {
      messages: await attachReplyMessages(projected),
      ...(pageCursor?.tailId && direction === "older" && oldestSeq !== undefined
        ? {
            pagination: {
              offset: readPage.offset,
              totalMessages: readPage.totalMessages,
              rawPageMessages: cursorMessages.length,
            },
          }
        : {}),
      ...(projection.activity.length ? { activity: projection.activity } : {}),
      ...(source
        ? {
            anchor: {
              sessionId,
              source,
              ...(readPage.historical ? { historical: true } : {}),
              direction,
              hasOlder: direction === "newer" || (oldestSeq !== undefined && oldestSeq > 1),
              hasNewer: direction === "older" || readPage.offset > 0,
              oldestMessageId: readChatHistoryMessageId(cursorMessages[0]),
              resetSeq: readPage.readWindow?.latestResetRawSeq ?? undefined,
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
    maxRows: offset === undefined ? max * 2 - 1 : max,
    toolResultMaxChars: params.toolResultMaxChars,
    includePluginSteering: params.includePluginSteering,
    includeCommentaryLineRanges: params.includeCommentaryLineRanges,
    maxBytes: maxHistoryBytes,
    isPageFull: (projection) =>
      isChatHistoryResponsePageByteLimited(projection, params, options.readMessageSequence),
    offset,
    ...options,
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
  const silentReply =
    params.includeSilentReply && activeLeafEntryId
      ? readChatHistorySilentReply(incrementalTail)
      : undefined;
  return {
    ...(incrementalTail.windowReset ? { windowReset: true } : {}),
    ...(includeActiveLeaf ? { activeLeafEntryId } : {}),
    ...(silentReply ? { silentReply } : {}),
    ...(includeActiveLeaf &&
    readPage.transcriptSource === "active" &&
    readPage.deltaCursor &&
    !incrementalTail.projection.assistantErrorPending
      ? { deltaCursor: readPage.deltaCursor }
      : {}),
    messages: await attachReplyMessages(incrementalTail.projected),
    ...(incrementalTail.projection.activity.length
      ? { activity: incrementalTail.projection.activity }
      : {}),
    ...(isOffsetPage ? { responseOffset: currentOffset } : {}),
    ...(source
      ? {
          anchor: {
            sessionId,
            source,
            resetSeq: readPage.readWindow?.latestResetRawSeq ?? undefined,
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
