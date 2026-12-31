import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import type { MessageReceiptPartKind } from "openclaw/plugin-sdk/channel-outbound";
import {
  formatErrorMessage,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { isVoiceMessageCompatibleAudio } from "openclaw/plugin-sdk/media-runtime";
import { loadOutboundMediaFromUrl, readMediaDurationMs } from "openclaw/plugin-sdk/outbound-media";
import { requireRuntimeConfig } from "openclaw/plugin-sdk/plugin-config-runtime";
import type { PollInput } from "openclaw/plugin-sdk/poll-runtime";
import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CoreConfig } from "../types.js";
import {
  createMatrixPlannedEvents,
  loadMatrixDeliveryPlan,
  persistMatrixDeliveryPlan,
  resolveMatrixDurableDeliveryIdentity,
  type MatrixPreparedEvent,
} from "./delivery-plan.js";
import { buildPollStartContent, ORG_POLL_START } from "./poll-types.js";
import { buildMatrixReactionContent } from "./reaction-common.js";
import {
  buildMatrixMessageRelation,
  resolveMatrixReplyToEventId,
  resolveMatrixThreadRootId,
} from "./relations.js";
import type { MatrixClient, MatrixRawEvent } from "./sdk.js";
import { MatrixUnsentPlaintextError } from "./sdk/send-currentness.js";
import { chunkMatrixText, prepareMatrixSingleText } from "./send/chunking.js";
import {
  resolveMediaMaxBytes,
  withResolvedMatrixControlClient,
  withResolvedMatrixSendClient,
} from "./send/client.js";
import { resolveMatrixEditContent } from "./send/edit-content.js";
import {
  buildTextContent,
  diffMatrixMentions,
  enrichMatrixFormattedContent,
  extractMatrixMentions,
  resolveMatrixMentionsForBody,
  resolveMatrixMsgType,
} from "./send/formatting.js";
import { prepareImageInfo, uploadMediaWithEncryption } from "./send/media.js";
import { createMatrixSendReceipt, type MatrixReceiptEvent } from "./send/receipt.js";
import { normalizeThreadId, resolveMatrixRoomId } from "./send/targets.js";
import {
  EventType,
  MSC4357_LIVE_KEY,
  MsgType,
  RelationType,
  type MatrixExtraContentFields,
  type MatrixMediaContent,
  type MatrixOutboundContent,
  type MatrixSendOpts,
  type MatrixSendResult,
  type MatrixTextMsgType,
} from "./send/types.js";

export { chunkMatrixText, prepareMatrixSingleText } from "./send/chunking.js";
export { resolveMatrixMentionsForBody } from "./send/formatting.js";
export { resolveMatrixRoomId } from "./send/targets.js";

type MatrixClientResolveOpts = Parameters<typeof withResolvedMatrixControlClient>[0];

const loadMatrixReadPolicy = createLazyRuntimeModule(() => import("./read-policy.js"));

async function readMatrixThreadRoot(
  client: MatrixClient,
  roomId: string,
  threadId: string,
  { cfg, accountId }: MatrixSendOpts,
): Promise<string | undefined> {
  const { withAuthorizedMatrixReadTarget } = await loadMatrixReadPolicy();
  return await withAuthorizedMatrixReadTarget({
    cfg,
    accountId,
    roomId,
    opts: { cfg, accountId, client },
    run: async (target) => {
      const readInRoom = async (eventId: string) => {
        const event = await target.client.getEvent(target.roomId, eventId);
        return event.event_id === eventId && event.room_id === roomId ? event : undefined;
      };
      const event = await readInRoom(threadId);
      const rootId = event && resolveMatrixThreadRootId(event.content);
      return rootId && rootId !== threadId && /^\$\S+$/u.test(rootId) && (await readInRoom(rootId))
        ? rootId
        : undefined;
    },
  });
}

async function sendToMatrixThread<T>(
  client: MatrixClient,
  roomId: string,
  threadId: string | null,
  opts: MatrixSendOpts,
  send: () => Promise<T>,
): Promise<T> {
  try {
    return await send();
  } catch (error) {
    const rootId =
      threadId && asOptionalObjectRecord(error)?.httpStatus === 400
        ? await readMatrixThreadRoot(client, roomId, threadId, opts).catch(() => undefined)
        : undefined;
    if (!rootId) {
      throw error;
    }
    throw new Error(
      `${formatErrorMessage(error)}. ${threadId} is a message inside a thread. Use threadId ${rootId} instead.`,
      { cause: error },
    );
  }
}

function resolvePreviousThreadId(previousEvent: unknown): string | undefined {
  const content = asOptionalObjectRecord(asOptionalObjectRecord(previousEvent)?.content);
  const relation = asOptionalObjectRecord(content?.["m.relates_to"]);
  if (relation?.rel_type !== RelationType.Thread || typeof relation.event_id !== "string") {
    return undefined;
  }
  return normalizeThreadId(relation.event_id) ?? undefined;
}

function withMatrixExtraContentFields<T extends Record<string, unknown>>(
  content: T,
  extraContent?: MatrixExtraContentFields,
): T {
  if (!extraContent) {
    return content;
  }
  return { ...content, ...extraContent };
}

async function resolvePreviousEditMentions(params: {
  client: MatrixClient;
  roomId: string;
  event: MatrixRawEvent | null;
}) {
  const content = await resolveMatrixEditContent(params);
  if (content && Object.hasOwn(content, "m.mentions")) {
    return extractMatrixMentions(content);
  }
  const body = typeof content?.body === "string" ? content.body : "";
  if (!body) {
    return {};
  }
  return await resolveMatrixMentionsForBody({
    client: params.client,
    body,
  });
}

export async function sendMessageMatrix(
  to: string,
  message: string | undefined,
  opts: MatrixSendOpts,
): Promise<MatrixSendResult> {
  const messageText = message?.trimEnd() ?? "";
  if (!messageText.trim() && !opts.mediaUrl) {
    throw new Error("Matrix send requires text or media");
  }
  const durableIdentity = resolveMatrixDurableDeliveryIdentity({
    queueId: opts.deliveryQueueId,
    partIndex: opts.deliveryPartIndex,
    partCount: opts.deliveryPartCount,
  });
  const acceptedEvents: MatrixReceiptEvent[] = [];
  const acceptedContents: string[] = [];
  const threadId = normalizeThreadId(opts.threadId);
  let roomId = "";
  return await withResolvedMatrixSendClient(
    {
      client: opts.client,
      cfg: opts.cfg,
      timeoutMs: opts.timeoutMs,
      accountId: opts.accountId,
      signal: opts.signal,
      assertDirectAdapterHandoff: opts.assertDirectAdapterHandoff,
    },
    async (client) => {
      roomId = await resolveMatrixRoomId(client, to);
      const wireEventType = await client.prepareRoomForMessageSend(roomId);
      const cfg = requireRuntimeConfig(opts.cfg, "Matrix send") as CoreConfig;
      const transactionScopeId = durableIdentity ? await client.getTransactionScopeId() : undefined;
      const storedPlan = durableIdentity
        ? await loadMatrixDeliveryPlan({
            identity: durableIdentity,
            accountId: opts.accountId,
            roomId,
            transactionScopeId: transactionScopeId!,
            wireEventType: wireEventType!,
          })
        : null;
      let plannedEvents: readonly MatrixPreparedEvent[] | undefined = storedPlan?.events;
      if (!plannedEvents) {
        const preparedText = chunkMatrixText(messageText, {
          cfg,
          accountId: opts.accountId,
        });
        const { chunks, convertedText, preparedBody, fitsInSingleEvent, tableMode } = preparedText;
        const singleEventBody = fitsInSingleEvent ? preparedBody : undefined;
        const relation = buildMatrixMessageRelation({ ...opts, threadId });
        let textChunks = chunks;
        let textRelation = relation;
        let pendingExtraContent = opts.extraContent;
        const events: Omit<MatrixPreparedEvent, "transactionId">[] = [];
        const prepareContent = async (
          content: MatrixOutboundContent,
          receiptKind: MessageReceiptPartKind,
          markdown: string,
        ) => {
          await enrichMatrixFormattedContent({
            client,
            content,
            markdown,
            preparedBody: markdown === convertedText ? singleEventBody : undefined,
            tableMode,
          });
          events.push({
            content: withMatrixExtraContentFields(content, pendingExtraContent),
            receiptKind,
          });
          pendingExtraContent = undefined;
        };

        if (opts.mediaUrl) {
          const maxBytes = resolveMediaMaxBytes(opts.accountId, cfg);
          const media = await loadOutboundMediaFromUrl(opts.mediaUrl, {
            maxBytes,
            mediaAccess: opts.mediaAccess,
            mediaLocalRoots: opts.mediaLocalRoots,
            mediaReadFile: opts.mediaReadFile,
          });
          const uploaded = await uploadMediaWithEncryption(client, roomId, media.buffer, {
            contentType: media.contentType,
            filename: media.fileName,
          });
          const durationMs =
            media.kind === "audio" || media.kind === "video"
              ? await readMediaDurationMs(media.buffer, media)
              : undefined;
          const baseMsgType = resolveMatrixMsgType(media.contentType);
          const useVoice = opts.audioAsVoice === true && isVoiceMessageCompatibleAudio(media);
          const msgtype = useVoice ? MsgType.Audio : baseMsgType;
          const receiptKind: MessageReceiptPartKind = useVoice ? "voice" : "media";
          const imageInfo =
            msgtype === MsgType.Image
              ? await prepareImageInfo({
                  buffer: media.buffer,
                  client,
                  roomId,
                })
              : undefined;
          const [firstChunk, ...rest] = chunks;
          const captionMarkdown = useVoice ? "" : (firstChunk ?? "");
          const content: MatrixMediaContent = {
            msgtype,
            body: useVoice ? "Voice message" : captionMarkdown || media.fileName || "(file)",
            filename: media.fileName,
            info: {
              size: media.buffer.byteLength,
              ...(media.contentType ? { mimetype: media.contentType } : {}),
              ...imageInfo,
              ...(typeof durationMs === "number" ? { duration: durationMs } : {}),
            },
          };
          if (!uploaded.file && uploaded.url) {
            content.url = uploaded.url;
          }
          if (uploaded.file) {
            content.file = uploaded.file;
          }
          if (useVoice) {
            content["org.matrix.msc3245.voice"] = {};
            if (typeof durationMs === "number") {
              content["org.matrix.msc1767.audio"] = {
                duration: durationMs,
              };
            }
          }
          if (relation) {
            content["m.relates_to"] = relation;
          }
          await prepareContent(content, receiptKind, captionMarkdown);
          textChunks = useVoice ? chunks : rest;
          textRelation = useVoice || threadId ? relation : undefined;
        }
        for (const chunk of textChunks) {
          if (!chunk.trim()) {
            continue;
          }
          await prepareContent(buildTextContent(chunk, textRelation), "text", chunk);
        }
        plannedEvents = durableIdentity
          ? createMatrixPlannedEvents({ identity: durableIdentity, events })
          : events.map((event) => ({
              content: event.content,
              receiptKind: event.receiptKind,
              transactionId: "",
            }));
      }

      if (opts.mediaUrl) {
        await client.prepareRoomForMessageSend(roomId, plannedEvents[0]?.content);
      }
      let lastMessageId = "";
      for (const planned of plannedEvents) {
        let discardIfUnsent: (() => Promise<boolean>) | undefined;
        const sending = sendToMatrixThread(client, roomId, threadId, opts, () =>
          client.sendMessage(
            roomId,
            planned.content,
            planned.transactionId || undefined,
            durableIdentity
              ? async (dispatch) => {
                  const registration = await persistMatrixDeliveryPlan({
                    identity: durableIdentity,
                    accountId: opts.accountId,
                    roomId,
                    transactionScopeId: transactionScopeId!,
                    wireEventType: dispatch.eventType,
                    events: plannedEvents,
                    dispatch,
                  });
                  if (!storedPlan) {
                    discardIfUnsent = registration.discardIfUnsent;
                  }
                  await opts.onPlatformSendDispatch?.();
                }
              : opts.onPlatformSendDispatch,
          ),
        );
        const eventId = await sending.catch(async (error: unknown) => {
          if (error instanceof MatrixUnsentPlaintextError && (await discardIfUnsent?.())) {
            throw new PlatformMessageNotDispatchedError(error.message, { cause: error });
          }
          throw error;
        });
        lastMessageId = eventId || lastMessageId;
        if (!eventId) {
          continue;
        }
        const eventReplyToId = resolveMatrixReplyToEventId(planned.content);
        const acceptedEvent: MatrixReceiptEvent = {
          messageId: eventId,
          kind: planned.receiptKind,
          ...(eventReplyToId ? { replyToId: eventReplyToId } : {}),
        };
        acceptedEvents.push(acceptedEvent);
        const visibleContent = planned.content.body ?? "";
        acceptedContents.push(visibleContent);
        await opts.onDeliveryResult?.({
          messageId: eventId,
          roomId,
          primaryMessageId: eventId,
          receipt: createMatrixSendReceipt({
            roomId,
            events: [acceptedEvent],
            threadId,
          }),
          content: visibleContent,
        });
      }

      return {
        messageId: lastMessageId || "unknown",
        roomId,
        primaryMessageId: acceptedEvents[0]?.messageId ?? (lastMessageId || "unknown"),
        receipt: createMatrixSendReceipt({
          roomId,
          events: acceptedEvents,
          threadId,
        }),
        content: acceptedContents.join("\n"),
      };
    },
  ).catch((error: unknown) => {
    if (acceptedEvents.length === 0) {
      throw error;
    }
    throw createChannelPartialDeliveryError(error, {
      messageIds: acceptedEvents.map((event) => event.messageId),
      receipt: createMatrixSendReceipt({ roomId, events: acceptedEvents, threadId }),
      content: acceptedContents.join("\n"),
      visibleReplySent: true,
    });
  });
}

export async function sendPollMatrix(
  to: string,
  poll: PollInput,
  opts: MatrixSendOpts,
): Promise<{ eventId: string; roomId: string }> {
  if (!poll.question?.trim()) {
    throw new Error("Matrix poll requires a question");
  }
  if (!poll.options?.length) {
    throw new Error("Matrix poll requires options");
  }
  return await withResolvedMatrixSendClient(
    {
      client: opts.client,
      cfg: opts.cfg,
      timeoutMs: opts.timeoutMs,
      accountId: opts.accountId,
    },
    async (client) => {
      const roomId = await resolveMatrixRoomId(client, to);
      const pollContent = buildPollStartContent(poll);
      const fallbackText =
        pollContent["m.text"] ?? pollContent["org.matrix.msc1767.text"] ?? poll.question ?? "";
      const mentions = await resolveMatrixMentionsForBody({
        client,
        body: fallbackText,
      });
      const threadId = normalizeThreadId(opts.threadId);
      const pollPayload: Record<string, unknown> = threadId
        ? { ...pollContent, "m.relates_to": buildMatrixMessageRelation({ threadId }) }
        : { ...pollContent };
      pollPayload["m.mentions"] = mentions;
      const eventId = await sendToMatrixThread(client, roomId, threadId, opts, () =>
        client.sendEvent(roomId, ORG_POLL_START, pollPayload),
      );

      return {
        eventId: eventId ?? "unknown",
        roomId,
      };
    },
  );
}

export async function sendTypingMatrix(
  roomId: string,
  typing: boolean,
  opts: MatrixClientResolveOpts = {},
): Promise<void> {
  await withResolvedMatrixControlClient(opts, async (resolved) => {
    const resolvedRoom = await resolveMatrixRoomId(resolved, roomId);
    const resolvedTimeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : 30_000;
    await resolved.setTyping(resolvedRoom, typing, resolvedTimeoutMs);
  });
}

export async function sendReadReceiptMatrix(
  roomId: string,
  eventId: string,
  client?: MatrixClient,
): Promise<void> {
  if (!eventId?.trim()) {
    return;
  }
  await withResolvedMatrixControlClient({ client }, async (resolved) => {
    const resolvedRoom = await resolveMatrixRoomId(resolved, roomId);
    await resolved.sendReadReceipt(resolvedRoom, eventId.trim());
  });
}

export async function sendSingleTextMessageMatrix(
  roomId: string,
  text: string,
  opts: {
    client?: MatrixClient;
    cfg: CoreConfig;
    replyToId?: string;
    threadId?: string;
    accountId?: string;
    msgtype?: MatrixTextMsgType;
    includeMentions?: boolean;
    extraContent?: MatrixExtraContentFields;
    live?: boolean;
  },
): Promise<MatrixSendResult> {
  const {
    trimmedText,
    convertedText,
    preparedBody,
    singleEventLimit,
    eventTextLength,
    fitsInSingleEvent,
    tableMode,
  } = prepareMatrixSingleText(text.trimEnd(), {
    cfg: opts.cfg,
    accountId: opts.accountId,
  });
  if (!trimmedText.trim()) {
    throw new Error("Matrix single-message send requires text");
  }
  if (!fitsInSingleEvent) {
    throw new Error(
      `Matrix single-message text exceeds limit (${eventTextLength} > ${singleEventLimit})`,
    );
  }
  return await withResolvedMatrixSendClient(
    {
      client: opts.client,
      cfg: opts.cfg,
      accountId: opts.accountId,
    },
    async (client) => {
      const resolvedRoom = await resolveMatrixRoomId(client, roomId);
      const normalizedThreadId = normalizeThreadId(opts.threadId);
      const relation = buildMatrixMessageRelation({ ...opts, threadId: normalizedThreadId });
      const content = withMatrixExtraContentFields(
        buildTextContent(convertedText, relation, {
          msgtype: opts.msgtype,
        }),
        opts.extraContent,
      );
      await enrichMatrixFormattedContent({
        client,
        content,
        markdown: convertedText,
        preparedBody,
        includeMentions: opts.includeMentions,
        tableMode,
      });
      if (opts.live) {
        (content as Record<string, unknown>)[MSC4357_LIVE_KEY] = {};
      }
      const eventId = await client.sendMessage(resolvedRoom, content);
      const replyToId = resolveMatrixReplyToEventId(content);
      return {
        messageId: eventId ?? "unknown",
        roomId: resolvedRoom,
        primaryMessageId: eventId ?? "unknown",
        receipt: createMatrixSendReceipt({
          roomId: resolvedRoom,
          events: eventId
            ? [{ messageId: eventId, kind: "text", ...(replyToId ? { replyToId } : {}) }]
            : [],
          threadId: normalizedThreadId,
        }),
        content: content.body,
      };
    },
  );
}

export async function editMessageMatrix(
  roomId: string,
  originalEventId: string,
  newText: string,
  opts: {
    client?: MatrixClient;
    cfg: CoreConfig;
    threadId?: string;
    accountId?: string;
    timeoutMs?: number;
    msgtype?: MatrixTextMsgType;
    includeMentions?: boolean;
    extraContent?: MatrixExtraContentFields;
    live?: boolean;
  },
): Promise<string> {
  return await withResolvedMatrixSendClient(
    {
      client: opts.client,
      cfg: opts.cfg,
      accountId: opts.accountId,
      timeoutMs: opts.timeoutMs,
    },
    async (client) => {
      const resolvedRoom = await resolveMatrixRoomId(client, roomId);
      const cfg = requireRuntimeConfig(opts.cfg, "Matrix message edit") as CoreConfig;
      const { convertedText, preparedBody, tableMode } = prepareMatrixSingleText(newText, {
        cfg,
        accountId: opts.accountId,
      });
      const newContent = withMatrixExtraContentFields(
        buildTextContent(convertedText, undefined, {
          msgtype: opts.msgtype,
        }),
        opts.extraContent,
      );
      await enrichMatrixFormattedContent({
        client,
        content: newContent,
        markdown: convertedText,
        preparedBody,
        includeMentions: opts.includeMentions,
        tableMode,
      });
      const threadId = normalizeThreadId(opts.threadId);
      const previousEvent =
        opts.includeMentions !== false || threadId
          ? ((await client.getEvent(resolvedRoom, originalEventId)) as MatrixRawEvent)
          : null;
      const replaceMentions =
        opts.includeMentions === false
          ? undefined
          : diffMatrixMentions(
              extractMatrixMentions(newContent),
              await resolvePreviousEditMentions({
                client,
                roomId: resolvedRoom,
                event: previousEvent,
              }),
            );

      const replaceRelation: Record<string, unknown> = {
        rel_type: RelationType.Replace,
        event_id: originalEventId,
      };
      if (threadId) {
        if (resolvePreviousThreadId(previousEvent) !== threadId) {
          throw new Error("Matrix edit cannot add or change the original event thread relation.");
        }
      }

      const content: Record<string, unknown> = {
        ...newContent,
        body: `* ${newContent.body}`,
        ...(typeof newContent.formatted_body === "string"
          ? { formatted_body: `* ${newContent.formatted_body}` }
          : {}),
        "m.new_content": newContent,
        "m.relates_to": replaceRelation,
      };
      if (replaceMentions !== undefined) {
        content["m.mentions"] = replaceMentions;
      }

      if (opts.live) {
        content[MSC4357_LIVE_KEY] = {};
        (content["m.new_content"] as Record<string, unknown>)[MSC4357_LIVE_KEY] = {};
      }

      const eventId = await client.sendMessage(resolvedRoom, content);
      return eventId ?? "";
    },
  );
}

export async function reactMatrixMessage(
  roomId: string,
  messageId: string,
  emoji: string,
  opts: MatrixClientResolveOpts = {},
): Promise<void> {
  await withResolvedMatrixSendClient(
    {
      ...opts,
      accountId: opts.accountId ?? undefined,
    },
    async (resolved) => {
      const resolvedRoom = await resolveMatrixRoomId(resolved, roomId);
      const reaction = buildMatrixReactionContent(messageId, emoji);
      await resolved.sendEvent(resolvedRoom, EventType.Reaction, reaction);
    },
  );
}
