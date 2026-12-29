import { isDeepStrictEqual } from "node:util";
import { trySafeFileURLToPath } from "@openclaw/fs-safe/advanced";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  applyReplyMediaDirectives,
  getReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../config/sessions/session-message-rewrite.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import {
  recordAssistantManagedMediaUrls,
  type PrepareAssistantTranscriptMessage,
} from "../../config/sessions/transcript-assistant-delivery.js";
import {
  captureOwnedTranscriptWriteAssertion,
  runWithOwnedSessionTranscriptWrite,
  SessionTranscriptWriterClaimReboundError,
} from "../../config/sessions/transcript-write-context.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSqliteLifecycleAggregateError } from "../../infra/sqlite-lifecycle-errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import {
  onInternalSessionTranscriptUpdate,
  readSessionTranscriptRunId,
} from "../../sessions/transcript-events.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../../shared/assistant-display-content.js";
import { withChannelReadAuthority } from "../../shared/channel-read-authority.js";
import { readAssistantTextBlocksForPhase } from "../../shared/chat-message-content.js";
import {
  attachManagedOutgoingMediaToMessage,
  buildManagedMediaFailureBlock,
  createManagedOutgoingMediaBlocks,
  prepareOutgoingMediaFromReplyPayload,
  removeManagedOutgoingMediaBlocks,
} from "../managed-image-attachments.js";
import { formatForLog } from "../ws-log.js";
import type { AssistantDisplayContentBlock } from "./chat-assistant-content.js";
import {
  captureWebchatReplyMediaScope,
  getWebchatReplyMediaLocalRoots,
  normalizeWebchatReplyMediaPathsForDisplay,
  type WebchatReplyMediaRequesterContext,
} from "./chat-reply-media.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import {
  publishAssistantTranscriptRewrite,
  splitAssistantMediaText,
} from "./chat-transcript-persistence.js";
import type { GatewayRequestContext } from "./types.js";

type AssistantCommentaryMediaCustodyParams = {
  workerPermissions?: Pick<SessionEntry, "permissionMode">;
  requesterContext?: WebchatReplyMediaRequesterContext;
  session: Pick<
    PreparedChatSendSession,
    "agentId" | "cfg" | "sessionKey" | "sessionLoadOptions"
  > & { storePath?: string };
  accountId: string | undefined;
  getRunId: () => string;
  isCurrent: () => boolean;
  abortSignal?: AbortSignal;
  logGateway: GatewayRequestContext["logGateway"];
};
type CommentaryMediaRewrite = { sessionId: string; generation: string };

export function createAssistantCommentaryMediaCustody(
  params: AssistantCommentaryMediaCustodyParams & {
    prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  },
) {
  let preparingTranscript = false;
  let lastRewrite: CommentaryMediaRewrite | undefined;
  const prepareAssistantTranscriptMessage: PrepareAssistantTranscriptMessage = (
    message,
    sourceText,
  ) => {
    if (!preparingTranscript || !params.isCurrent() || params.abortSignal?.aborted || !sourceText) {
      return message;
    }
    const authored = splitMediaFromOutput(sourceText, { relativeMedia: "prepare" });
    const urls = authored.mediaUrls ?? [];
    if (
      authored.relativeMediaSplits &&
      readAssistantTextBlocksForPhase(message, "commentary").length > 0
    ) {
      for (const { parts, prefix } of authored.relativeMediaSplits.values()) {
        urls.push(...parts);
        if (prefix) {
          urls.push(prefix);
        }
      }
    }
    const prepared = recordAssistantManagedMediaUrls(message, urls);
    return params.prepareAssistantTranscriptMessage?.(prepared, sourceText) ?? prepared;
  };
  return {
    prepareAssistantTranscriptMessage,
    get lastRewrite() {
      return lastRewrite;
    },
    async run<T>(this: void, operation: () => Promise<T>): Promise<T> {
      lastRewrite = undefined;
      preparingTranscript = true;
      const observer = observeChatSendCommentaryMedia(params);
      try {
        return await operation();
      } finally {
        preparingTranscript = false;
        lastRewrite = await observer.close();
      }
    },
  };
}

function observeChatSendCommentaryMedia(params: AssistantCommentaryMediaCustodyParams) {
  const { session } = params;
  const seen = new Set<string>();
  let pending = Promise.resolve();
  let uncertainRewrite = false;
  let lastRewrite: CommentaryMediaRewrite | undefined;
  const reportPreparationFailure = (error: unknown) => {
    if (!(error instanceof SessionTranscriptWriterClaimReboundError)) {
      params.logGateway.warn(`webchat commentary media preparation failed: ${formatForLog(error)}`);
    }
  };
  const unsubscribe = onInternalSessionTranscriptUpdate((update) => {
    const message = asOptionalRecord(update.message);
    const target = update.target;
    const messageId = update.messageId;
    if (
      !target ||
      target.sessionKey !== session.sessionKey ||
      target.agentId !== session.agentId ||
      !messageId ||
      message?.role !== "assistant" ||
      readSessionTranscriptRunId(message) !== params.getRunId() ||
      !params.isCurrent() ||
      uncertainRewrite ||
      !Array.isArray(message.content) ||
      Array.isArray(message[ASSISTANT_DISPLAY_CONTENT_FIELD])
    ) {
      return;
    }
    const delivery = asOptionalRecord(message.openclawDelivery);
    const authoredMedia = new Set(
      Array.isArray(delivery?.mediaUrls)
        ? delivery.mediaUrls.filter((url): url is string => typeof url === "string")
        : [],
    );
    const commentaryBlocks = new Set<unknown>(
      readAssistantTextBlocksForPhase(message, "commentary"),
    );
    const commentaryIndexes = new Set<number>();
    const sources = new Map<string, { mediaUrls: string[] }>();
    for (const [index, value] of message.content.entries()) {
      if (!commentaryBlocks.has(value)) {
        continue;
      }
      commentaryIndexes.add(index);
      const block = asOptionalRecord(value);
      if (typeof block?.text !== "string") {
        continue;
      }
      const parsed = splitMediaFromOutput(block.text, { relativeMedia: "prepare" });
      for (const url of parsed.mediaUrls ?? []) {
        const split = parsed.relativeMediaSplits?.get(url);
        if (!authoredMedia.has(url)) {
          const prefix = split?.prefix;
          const parts = split?.parts ?? [];
          const retainedPrefix = prefix && authoredMedia.has(prefix);
          if (retainedPrefix) {
            const payload = { mediaUrls: [prefix] };
            const fragments = parts.slice(0, -1);
            if (fragments.every((part) => authoredMedia.has(part))) {
              applyReplyMediaDirectives(payload, {
                relativeMediaSplits: new Map([[prefix, { parts: fragments }]]),
              });
            }
            sources.set(prefix, payload);
          }
          for (const part of retainedPrefix ? parts.slice(-1) : parts) {
            if (authoredMedia.has(part)) {
              sources.set(part, { mediaUrls: [part] });
            }
          }
          continue;
        }
        const payload = { mediaUrls: [trySafeFileURLToPath(url) ?? url] };
        if (
          split &&
          (!split.prefix || authoredMedia.has(split.prefix)) &&
          split.parts.every((part) => authoredMedia.has(part))
        ) {
          applyReplyMediaDirectives(payload, { relativeMediaSplits: new Map([[url, split]]) });
        }
        sources.set(url, payload);
      }
    }
    const mediaUrls = [...sources.keys()];
    const key = `${target.sessionId}:${messageId}`;
    if (mediaUrls.length === 0 || seen.has(key)) {
      return;
    }
    seen.add(key);
    const runId = params.getRunId();
    const scope = {
      ...target,
      storePath:
        session.storePath ??
        resolveSessionStorePathCore(session.cfg.session?.store, { agentId: session.agentId }),
    };
    const assertOwned = captureOwnedTranscriptWriteAssertion(scope);
    const assertLive = () => {
      assertOwned();
      if (
        uncertainRewrite ||
        !params.isCurrent() ||
        params.abortSignal?.aborted ||
        params.getRunId() !== runId
      ) {
        throw new SessionTranscriptWriterClaimReboundError();
      }
    };
    const originalContent = structuredClone(message.content);
    const previous = pending;
    pending = runWithOwnedSessionTranscriptWrite({ sessionTarget: scope }, () =>
      previous
        .then(async () => {
          const mediaScope = await captureWebchatReplyMediaScope({
            workerPermissions: params.workerPermissions,
            requesterContext: params.requesterContext,
            cfg: session.cfg,
            sessionKey: scope.sessionKey,
            agentId: scope.agentId,
            sessionLoadOptions: session.sessionLoadOptions,
            accountId: params.accountId,
            assertCurrent: assertLive,
          });
          try {
            if (mediaScope.sessionEntry?.sessionId !== scope.sessionId) {
              throw new SessionTranscriptWriterClaimReboundError();
            }
            const lifecycleRevision = mediaScope.sessionEntry.lifecycleRevision;
            const assertCurrent = mediaScope.assertCurrent;
            assertCurrent();
            let anchor = await readActiveTranscriptEntryAnchorAsync({
              ...scope,
              entryId: messageId,
            });
            assertCurrent();
            if (!anchor) {
              const { waitForSessionTranscriptProjection } =
                await import("../../config/sessions/session-transcript-reconcile.js");
              await waitForSessionTranscriptProjection(scope, params.abortSignal);
              assertCurrent();
              anchor = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId: messageId });
              assertCurrent();
            }
            if (!anchor) {
              return;
            }
            const managedMedia = new Map<string, AssistantDisplayContentBlock[]>();
            let committed = false;
            try {
              await withChannelReadAuthority(mediaScope.assertCurrent, async () => {
                const payloads = await normalizeWebchatReplyMediaPathsForDisplay({
                  ...mediaScope,
                  payloads: [...sources.values()],
                });
                const localRoots = getWebchatReplyMediaLocalRoots(mediaScope);
                assertCurrent();
                for (const [index, payload] of payloads.entries()) {
                  const blocks = await createManagedOutgoingMediaBlocks({
                    sessionKey: scope.sessionKey,
                    agentId: scope.agentId,
                    items: prepareOutgoingMediaFromReplyPayload(payload),
                    localRoots,
                    continueOnPrepareError: true,
                    assertCurrent: mediaScope.assertCurrent,
                    abortSignal: params.abortSignal,
                  });
                  blocks.push(
                    ...(getReplyPayloadMetadata(payload)?.assistantMediaFailures ?? []).map(
                      buildManagedMediaFailureBlock,
                    ),
                  );
                  managedMedia.set(mediaUrls[index]!, blocks);
                  assertCurrent();
                }
              });
              const { waitForSessionTranscriptProjection } =
                await import("../../config/sessions/session-transcript-reconcile.js");
              await waitForSessionTranscriptProjection(scope, params.abortSignal);
              assertCurrent();
              const rewritten = await rewritePreparedTranscriptMessageAtAnchor(
                anchor,
                (value) => {
                  assertLive();
                  const currentMessage = asOptionalRecord(value);
                  if (
                    !currentMessage ||
                    readSessionTranscriptRunId(currentMessage) !== runId ||
                    !isDeepStrictEqual(currentMessage.content, originalContent)
                  ) {
                    return undefined;
                  }
                  const mediaByKey = new Map(
                    [...managedMedia].map(([url, blocks]) => [
                      normalizeMediaReferenceForComparison(url),
                      blocks,
                    ]),
                  );
                  const managedUrls = new Set(managedMedia.keys());
                  const displayContent: unknown[] = [];
                  for (const [index, raw] of originalContent.entries()) {
                    const block = asOptionalRecord(raw);
                    if (!block || !commentaryIndexes.has(index) || typeof block.text !== "string") {
                      displayContent.push(raw);
                      continue;
                    }
                    const segments = splitAssistantMediaText(
                      block.text,
                      (source) => mediaByKey.get(normalizeMediaReferenceForComparison(source)),
                      managedUrls,
                    ).segments ?? [{ type: "text" as const, text: block.text }];
                    displayContent.push({ ...block, text: "" });
                    for (const segment of segments) {
                      if (segment.type === "text") {
                        displayContent.push({ ...block, text: segment.text });
                      } else {
                        displayContent.push(
                          ...(managedMedia.get(segment.url) ?? [
                            { ...block, text: `MEDIA:${segment.url}` },
                          ]),
                        );
                      }
                    }
                  }
                  return { ...currentMessage, [ASSISTANT_DISPLAY_CONTENT_FIELD]: displayContent };
                },
                {
                  active: "sequence",
                  expectedEntry: { lifecycleRevision: lifecycleRevision ?? null },
                  assertCurrent: assertLive,
                  assertNativeCurrent: assertCurrent,
                },
              );
              if (rewritten) {
                committed = true;
                lastRewrite = { sessionId: scope.sessionId, generation: rewritten.generation };
                const mediaBlocks = [...managedMedia.values()]
                  .flat()
                  .filter(
                    (block) =>
                      block.type === "image" ||
                      block.type === "audio" ||
                      block.type === "video" ||
                      block.type === "attachment",
                  );
                if (
                  mediaBlocks.length > 0 &&
                  !(await attachManagedOutgoingMediaToMessage({ messageId, blocks: mediaBlocks }))
                ) {
                  throw new Error("Webchat commentary media ownership could not be persisted");
                }
                await publishAssistantTranscriptRewrite({ scope, rewritten: [{ messageId }] });
              }
            } catch (error) {
              if (hasSqliteWorkerOutcomeUnknown(error)) {
                uncertainRewrite = true;
                committed = true;
                try {
                  if (
                    !(await attachManagedOutgoingMediaToMessage({
                      messageId,
                      blocks: [...managedMedia.values()].flat(),
                    }))
                  ) {
                    throw new Error("Uncertain commentary media ownership could not be retained", {
                      cause: error,
                    });
                  }
                } catch (retentionError) {
                  throw createSqliteLifecycleAggregateError(
                    [error, retentionError],
                    "Transcript rewrite and media retention failed",
                    error,
                  );
                }
              }
              throw error;
            } finally {
              if (!committed) {
                await removeManagedOutgoingMediaBlocks({
                  blocks: [...managedMedia.values()].flat(),
                  messageId: null,
                });
              }
            }
          } finally {
            mediaScope.release();
          }
        })
        .catch(reportPreparationFailure),
    ).catch(reportPreparationFailure);
  });
  return {
    async close() {
      unsubscribe();
      await pending;
      return lastRewrite;
    },
  };
}
