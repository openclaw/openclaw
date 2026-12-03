import type {
  ChatHistoryPage,
  ChatHistoryPageParams,
} from "../config/sessions/session-history-types.js";
import { resolveSessionTranscriptActiveLeafEntryId } from "../config/sessions/transcript-tree.js";
import { createTranscriptDisplaySource } from "../sessions/transcript-display-position.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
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
import { getMaxChatHistoryMessagesBytes } from "./chat-history-budget.js";
import { attachChatHistoryReplyMessages } from "./chat-history-reply-messages.js";
import {
  isChatHistoryResponsePageByteLimited,
  retainChatHistoryPageForContinuation,
} from "./chat-history-response-page.js";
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
  readers: SessionTranscriptPageReader & {
    verifyRestoreRange?: (
      range: NonNullable<ChatHistoryPageParams["restoreRange"]>,
    ) => Promise<ChatHistoryPage["verifiedRange"]>;
  };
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

/** Assemble one page from admitted readers; host imports and profile discovery stay outside. */
export async function readChatHistoryPageKernel(
  params: ChatHistoryPageParams,
  options: ChatHistoryPageKernelOptions,
): Promise<ChatHistoryPage> {
  const hint = params.restoreRange;
  const range =
    params.messageId && hint ? await options.readers.verifyRestoreRange?.(hint) : undefined;
  const page = await readChatHistoryPageChunk(params, options, range);
  const sequence = options.readMessageSequence;
  if (!range || !hint || !sequence || !page.anchor) {
    return page;
  }

  // Stored rows can be much larger than their display previews. Fill at least the
  // ordinary backward span from bounded reads while the projected page still fits.
  let endSeq = range.endSeq;
  while (true) {
    const oldestId = page.anchor.oldestMessageId;
    if (!oldestId || oldestId === hint.startMessageId) {
      break;
    }
    const oldest = page.messages.find((message) => readChatHistoryMessageId(message) === oldestId);
    const nextSeq = oldest === undefined ? undefined : sequence(oldest);
    if (
      nextSeq === undefined ||
      nextSeq <= range.startSeq ||
      nextSeq >= endSeq ||
      range.endSeq - nextSeq >= hint.fallbackLimit
    ) {
      break;
    }
    const cursor = retainChatHistoryPageForContinuation(page, params, sequence);
    if (!cursor) {
      break;
    }
    const older = await readChatHistoryPageChunk(
      { ...params, messageId: cursor.messageId, pageCursor: cursor },
      options,
      { startSeq: range.startSeq, endSeq: nextSeq },
    );
    if (older.windowReset) {
      return older;
    }
    const olderAnchor = older.anchor;
    if (
      !olderAnchor?.oldestMessageId ||
      !older.messages.some(
        (message) => readChatHistoryMessageId(message) === olderAnchor.oldestMessageId,
      )
    ) {
      break;
    }
    page.messages = older.messages.concat(page.messages);
    if (older.activity?.length) {
      page.activity = older.activity.concat(page.activity ?? []);
    }
    page.anchor.oldestMessageId = olderAnchor.oldestMessageId;
    page.anchor.hasOlder = olderAnchor.hasOlder;
    endSeq = nextSeq;
  }
  return page;
}

async function readChatHistoryPageChunk(
  params: ChatHistoryPageParams,
  options: ChatHistoryPageKernelOptions,
  verifiedRange: ChatHistoryPage["verifiedRange"],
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
    continuity,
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
    const pageLimit = verifiedRange
      ? verifiedRange.endSeq - verifiedRange.startSeq
      : (params.restoreRange?.fallbackLimit ?? max);
    const readPage = await readChatHistoryAnchorPage(options.readers, readScope, {
      messageId,
      // Directional pages exclude the anchor; older pages also need preceding turn context.
      maxMessages: pageLimit + (direction === "older" ? 2 : direction === "newer" ? 1 : 0),
      direction,
      ...(verifiedRange ? { maxBytes: getMaxChatHistoryMessagesBytes() } : {}),
      allowResetArchiveFallback: !continuity,
      // Keep the bounded raw source available for projection; the response budget applies
      // after display truncation, including when continuity authenticates the anchor.
      ...(continuity ? { continuity } : {}),
      readOnly: options.readOnly,
    });
    const source = readPage.displaySource
      ? createTranscriptDisplaySource([readPage.displaySource])
      : undefined;
    if (pageCursor && (!readPage.found || readPage.windowReset || source !== pageCursor.source)) {
      return { messages: [], windowReset: true };
    }
    const currentRead = readPage.continuity
      ? {
          continuity: readPage.continuity,
          activeLeafEntryId: readPage.activeLeafEntryId,
          deltaCursor: readPage.deltaCursor,
        }
      : {};
    if (!readPage.found) {
      return { ...currentRead, messages: [] };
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
        if (anchorSeq !== undefined && firstSeq !== undefined && anchorSeq - firstSeq > pageLimit) {
          overreadContextMessage = pageMessages[0];
          pageMessages = [
            overreadContextMessage,
            ...pageMessages.filter((message) => readSequence(message) !== firstSeq),
          ];
        }
      }
    }
    const cursorMessages = dropChatHistoryOverreadContextMessage(
      pageMessages,
      overreadContextMessage,
    );
    const localMessages = dropChatHistoryOverreadContextMessage(
      dropPreSessionStartAnnouncePairs(
        pageMessages,
        typeof entry?.sessionStartedAt === "number" ? entry.sessionStartedAt : undefined,
      ),
      overreadContextMessage,
    );
    const project = (messages: unknown[]) =>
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
      });
    const projection = project(localMessages);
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
        projected = project([...localMessages, ...recoveryContext]).messages.filter(
          (message) => (readSequence(message) ?? Infinity) <= newestPageSeq,
        );
      }
    }
    if (
      verifiedRange &&
      (projected.some(
        (message) =>
          readSessionTranscriptRunId(message) && readChatHistoryMessageSeq(message) === undefined,
      ) ||
        (cursorMessages.some(
          (message) => readChatHistoryMessageId(message) === params.restoreRange?.startMessageId,
        ) &&
          !projected.some(
            (message) => readChatHistoryMessageId(message) === params.restoreRange?.startMessageId,
          )))
    ) {
      // A clipped ordinary page can omit context needed to disclose native run chatter.
      return { messages: [], verifiedRange };
    }
    const oldestSeq = readSequence(cursorMessages[0]);
    return {
      ...(verifiedRange ? { verifiedRange } : {}),
      ...currentRead,
      messages: await attachReplyMessages(projected),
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
  return {
    ...(incrementalTail.windowReset ? { windowReset: true } : {}),
    ...(includeActiveLeaf ? { activeLeafEntryId } : {}),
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
