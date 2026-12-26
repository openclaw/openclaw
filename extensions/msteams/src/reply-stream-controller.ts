import {
  createChannelProgressDraftCompositor,
  resolveChannelPreviewStreamMode,
} from "openclaw/plugin-sdk/channel-outbound";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { getMarkdownTableSource } from "openclaw/plugin-sdk/markdown-table-runtime";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { markdownToIRWithMeta } from "openclaw/plugin-sdk/text-chunking";
import type { MarkdownTableMode, MSTeamsConfig, ReplyPayload } from "../runtime-api.js";
import { formatMSTeamsMarkdown, isCompleteMSTeamsAttachmentText } from "./format.js";
import { flattenInformativeStatus } from "./informative-status.js";
import { extractMessageId } from "./media-helpers.js";
import { buildMSTeamsMessageActivity } from "./message-activity.js";
import type { MSTeamsMonitorLogger } from "./monitor-types.js";
import type { MSTeamsTurnContext } from "./sdk-types.js";

type TeamsStreamChunkActivity = {
  id?: string;
  type?: string;
  text?: string;
  channelData?: { streamType?: string };
};

type TeamsStreamChunkEvents = {
  on(event: "chunk", handler: (activity: TeamsStreamChunkActivity) => void): number;
  off(subscriptionId: number): void;
};

type MSTeamsNativeDeliveryFinalization = {
  visibleReplySent: boolean;
  content?: string;
  logicalContent?: string;
  messageId?: string;
  fallbackPayload?: ReplyPayload;
  postNativePayloads?: ReplyPayload[];
};

function hasUnstreamedContent(payload: ReplyPayload): boolean {
  return Boolean(payload.presentation || payload.mediaUrl || payload.mediaUrls?.length);
}

function retainedPrefix(text: string, previous: string): string | undefined {
  if (text.startsWith(previous)) {
    return previous;
  }
  const trimmed = previous.trimEnd();
  return text.startsWith(trimmed) ? trimmed : undefined;
}

const headingStart = /^ {0,3}#{1,6}[ \t]+(?=\S)/u;

function streamableInlineLength(line: string): number {
  const heading = headingStart.exec(line)?.[0].length ?? 0;
  let safe = 0;
  let delimiter = "";
  let brackets = 0;
  let parens = 0;
  for (let index = heading; index <= line.length; index += 1) {
    const char = line[index];
    if (!delimiter && brackets === 0 && parens === 0 && (char === undefined || /\s/u.test(char))) {
      safe = index;
    }
    if (char === undefined) {
      break;
    }
    if (
      "<>\\".includes(char) ||
      ((char === "@" || char === "!") && (line[index + 1] ?? "[") === "[")
    ) {
      break;
    }
    // A marker followed by whitespace cannot open emphasis. This also
    // covers indented list bullets without guessing the list's depth.
    if (!delimiter && char === "*" && /\s/u.test(line[index + 1] ?? "")) {
      continue;
    }
    // A lone tilde is literal once the next character is known.
    if (char === "~" && index + 1 < line.length && line[index + 1] !== "~") {
      continue;
    }
    if (char === "_" && /[\p{L}\p{N}]_[\p{L}\p{N}]/u.test(line.slice(index - 1, index + 2))) {
      continue;
    }
    if (char === "*" || char === "_" || char === "~" || char === "`") {
      const start = index;
      while (line[index + 1] === char) {
        index += 1;
      }
      const run = line.slice(start, index + 1);
      if (delimiter && run !== delimiter) {
        break;
      }
      delimiter = delimiter ? "" : run;
    }
    brackets += char === "[" ? 1 : char === "]" && brackets > 0 ? -1 : 0;
    parens += char === "(" && line[index - 1] === "]" ? 1 : char === ")" && parens > 0 ? -1 : 0;
  }
  return safe;
}

function streamableParagraphEnd(text: string, start = 0): number {
  // Soft breaks can continue emphasis. Only a blank line or an actual
  // block boundary lets us stop checking the preceding lines.
  const blank = Math.max(text.lastIndexOf("\n\n"), text.lastIndexOf("\n\r\n"));
  const from = blank < start ? start : text.indexOf("\n", blank + 1) + 1;
  return from + streamableInlineLength(text.slice(from));
}

function streamableMarkdownLength(text: string): number {
  const lineStart = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
  const line = text.slice(lineStart);
  // A list or table can still change shape while streaming.
  const hold =
    line.includes("|") ||
    (!headingStart.test(line) &&
      /^(?:[*_]+(?:\s|$)|[\s#>+~`=-]|\[|\d+(?:$|[.)](?:\s|$)))/u.test(line));
  const preview = hold ? text.slice(0, lineStart) : text;
  const checkTables = preview.includes("|");
  if (!checkTables && !/`{3}|~{3}/u.test(preview)) {
    return streamableParagraphEnd(preview);
  }
  const { ir, tables } = markdownToIRWithMeta(preview, {
    autolink: false,
    linkify: false,
    tableMode: "block",
  });
  const openFenceLine = ir.blocks?.find((block) => block.codeClosed === false)?.sourceStartLine;
  // GFM accepts a first cell without a pipe. Later cells can resize earlier
  // columns, so keep the whole table out of the append-only preview until it ends.
  const last = checkTables && tables.at(-1);
  const table = last ? getMarkdownTableSource(last) : undefined;
  const limit =
    table && /^(?:\r\n?|\n)?[ \t]*$/u.test(preview.slice(table.end)) ? table.start : preview.length;
  const closedFenceEnd = ir.blocks?.findLast((block) => block.codeClosed)?.sourceEndLine;
  let paragraphStart = 0;
  let safeEnd = 0;
  let lineIndex = 0;
  for (const match of preview.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu)) {
    if (!match[0] || lineIndex === openFenceLine || match.index + match[0].length > limit) {
      break;
    }
    if (!match[0].includes("|")) {
      safeEnd = match.index + match[0].length;
    }
    lineIndex += 1;
    if (lineIndex === closedFenceEnd) {
      paragraphStart = safeEnd;
    }
  }
  return streamableParagraphEnd(preview.slice(0, safeEnd), paragraphStart);
}

export function createTeamsReplyStreamController(params: {
  allowProviderPreview: boolean;
  conversationType?: string;
  context: MSTeamsTurnContext;
  feedbackLoopEnabled: boolean;
  log?: MSTeamsMonitorLogger;
  msteamsConfig?: MSTeamsConfig;
  tableMode?: MarkdownTableMode;
  progressSeed?: string;
}) {
  const isPersonal = normalizeOptionalLowercaseString(params.conversationType) === "personal";
  const streamMode = resolveChannelPreviewStreamMode(params.msteamsConfig, "partial");
  const shouldUseNativeStream =
    params.allowProviderPreview &&
    isPersonal &&
    (streamMode === "partial" || streamMode === "progress");
  const stream = shouldUseNativeStream ? params.context.stream : undefined;

  let tokensEmitted = false;
  let nativeDispatchStarted = false;
  let nativeDeliveryClaimed = false;
  let streamFinalizationPending = false;
  let pendingFinalPayload: ReplyPayload | undefined;
  let emittedText = "";
  let emittedRawText = "";
  const renderedSourceLengths = new Map<number, number>();
  const recordEmission = (source: string, rendered: string) => {
    if (!source.startsWith(emittedRawText)) {
      const end = emittedRawText.trimEnd().length;
      for (const [length, offset] of renderedSourceLengths) {
        if (offset > end) {
          renderedSourceLengths.set(length, end);
        }
      }
    }
    emittedText = rendered;
    emittedRawText = source;
    renderedSourceLengths.set(rendered.length, source.length);
  };
  let lastPartialText = "";
  let streamSkipped = false;
  let acknowledgedText = "";
  let acknowledgedLogicalText = "";
  let acknowledgedStreamId: string | undefined;
  let replacementFinalPending = false;
  let replacementSettlementPending = false;
  let previewMessageIndex: number | undefined;
  let settledPreview: { text: string; content: string; messageId?: string } | undefined;
  let replacementTextAwaitingAcknowledgement: { text: string; logicalText: string } | undefined;
  let deferredReplacementEntries: { kind: "payload" | "replacement"; payload: ReplyPayload }[] = [];
  let queuedFinalActivity: ReturnType<typeof finalStreamActivity> | undefined;
  const streamEvents = (stream as { events?: TeamsStreamChunkEvents } | undefined)?.events;
  let streamChunkSubscription: number | undefined;

  // A turn can be deferred or declined without any stream activity.
  const observeStreamChunks = () => {
    if (
      streamChunkSubscription !== undefined ||
      typeof streamEvents?.on !== "function" ||
      typeof streamEvents.off !== "function"
    ) {
      return;
    }
    streamChunkSubscription = streamEvents.on("chunk", (activity) => {
      const { text } = activity;
      if (
        activity.type !== "typing" ||
        activity.channelData?.streamType !== "streaming" ||
        !activity.id ||
        !text ||
        (acknowledgedStreamId !== undefined && activity.id !== acknowledgedStreamId)
      ) {
        return;
      }

      // Clearing the SDK queue cannot retract a request already in flight. Keep the
      // original offsets until Teams accepts the replacement, then retire them together.
      const pending = replacementTextAwaitingAcknowledgement;
      if (pending && text === pending.text) {
        renderedSourceLengths.clear();
        recordEmission(pending.logicalText, text);
        replacementTextAwaitingAcknowledgement = undefined;
      } else if (
        !text.startsWith(acknowledgedText) ||
        !emittedText.startsWith(text) ||
        (pending && !renderedSourceLengths.has(text.length))
      ) {
        return;
      }
      acknowledgedStreamId = activity.id;
      acknowledgedText = text;
      acknowledgedLogicalText =
        emittedRawText.slice(0, renderedSourceLengths.get(text.length) ?? 0) || text;
    });
  };

  const wasCanceled = () => Boolean(stream?.canceled);

  const releaseStreamChunkSubscription = (): void => {
    if (streamChunkSubscription === undefined) {
      return;
    }
    streamEvents?.off(streamChunkSubscription);
    streamChunkSubscription = undefined;
  };

  const acknowledgedNativeDelivery = (): MSTeamsNativeDeliveryFinalization => {
    if (!acknowledgedStreamId || !acknowledgedText) {
      return { visibleReplySent: false };
    }
    return {
      visibleReplySent: true,
      content: acknowledgedText,
      messageId: acknowledgedStreamId,
    };
  };

  const fallbackPayloadAfterAcknowledgedText = (
    payload: ReplyPayload,
    delivered = acknowledgedLogicalText,
  ): ReplyPayload | undefined => {
    if (!delivered || typeof payload.text !== "string") {
      return payload;
    }
    const prefix = retainedPrefix(payload.text, delivered);
    if (!prefix) {
      return payload;
    }
    const remainingText = payload.text.slice(prefix.length);
    if (remainingText.trim()) {
      return { ...payload, text: remainingText };
    }
    return hasUnstreamedContent(payload) ? { ...payload, text: undefined } : undefined;
  };

  const fallbackPayloadForSuppressedFinal = (payload: ReplyPayload): ReplyPayload => {
    const hasMedia = Boolean(payload.mediaUrl || payload.mediaUrls?.length);
    return hasMedia ? { ...payload, mediaUrl: undefined, mediaUrls: undefined } : payload;
  };

  const finalStreamActivity = (text?: string, continuingLine = false) => ({
    ...buildMSTeamsMessageActivity(
      text === undefined
        ? undefined
        : formatMSTeamsMarkdown(text, params.tableMode ?? "code", continuingLine),
    ),
    channelData: params.feedbackLoopEnabled ? { feedbackLoopEnabled: true } : {},
  });

  const queueFinalReplacement = (activeStream: NonNullable<typeof stream>, text: string) => {
    const activity = finalStreamActivity(text);
    replacementTextAwaitingAcknowledgement = { text: activity.text!, logicalText: text };
    observeStreamChunks();
    activeStream.emit(activity);
    queuedFinalActivity = activity;
  };

  // A normalized silent reply carries an explicit empty string. Only a missing
  // caption on this assistant's attachment can settle held preview text.
  const attachmentText = (payload?: ReplyPayload) => {
    if (
      payload?.text !== undefined ||
      streamSkipped ||
      lastPartialText === emittedRawText ||
      !lastPartialText.startsWith(emittedRawText.trimEnd())
    ) {
      return emittedRawText;
    }
    return isCompleteMSTeamsAttachmentText(lastPartialText) ? lastPartialText : emittedRawText;
  };

  const renderStreamText = (text: string) => finalStreamActivity(text).text ?? "";

  const deferredReplacementLogicalContent = (): string | undefined => {
    const content = deferredReplacementEntries
      .map((entry) => entry.payload.text)
      .filter((text): text is string => Boolean(text))
      .join("\n");
    return content || undefined;
  };

  const deferredReplacementPayloads = (
    replacementFallback: ReplyPayload | undefined,
  ): ReplyPayload[] =>
    deferredReplacementEntries.flatMap((entry) => {
      if (entry.kind === "payload") {
        return [entry.payload];
      }
      const text = replacementFallback?.text;
      if (!text && !hasUnstreamedContent(entry.payload)) {
        return [];
      }
      return [{ ...entry.payload, text: text || undefined }];
    });

  const finalizeWithoutReceipt = (
    logicalContent: string | undefined,
    canceled = wasCanceled(),
  ): MSTeamsNativeDeliveryFinalization => {
    const fallback =
      pendingFinalPayload && !canceled
        ? fallbackPayloadAfterAcknowledgedText(pendingFinalPayload)
        : undefined;
    const postNativePayloads =
      replacementSettlementPending && !canceled ? deferredReplacementPayloads(fallback) : [];
    return {
      ...acknowledgedNativeDelivery(),
      ...(!canceled && logicalContent ? { logicalContent } : {}),
      ...(!replacementSettlementPending && fallback ? { fallbackPayload: fallback } : {}),
      ...(postNativePayloads.length > 0 ? { postNativePayloads } : {}),
    };
  };

  const progressDraft = createChannelProgressDraftCompositor({
    preparedItems: true,
    formatPlainText: (text) => text,
    entry: params.msteamsConfig,
    mode: streamMode,
    active: Boolean(stream) && streamMode === "progress",
    seed: params.progressSeed ?? "msteams",
    update: (text) => {
      if (!stream || wasCanceled() || streamFinalizationPending) {
        return false;
      }
      stream.update(flattenInformativeStatus(text));
      return true;
    },
  });

  return {
    onAssistantMessageStart(index?: number): void {
      // A block for the preview can arrive after a later segment starts. Keep the first
      // segment's identity until its own delivery consumes the settled text.
      if (lastPartialText) {
        streamSkipped = true;
      } else {
        previewMessageIndex = index;
      }
    },

    onPartialReply(payload: { text?: string }): void {
      if (!stream || !payload.text || wasCanceled() || streamSkipped || streamMode !== "partial") {
        return;
      }
      if (replacementSettlementPending && replacementFinalPending) {
        pendingFinalPayload = { text: payload.text };
        return;
      }
      if (streamFinalizationPending || nativeDeliveryClaimed) {
        return;
      }
      const fullText = payload.text;
      if (!lastPartialText.startsWith(fullText)) {
        if (!nativeDispatchStarted && !fullText.trimEnd().startsWith(lastPartialText.trimEnd())) {
          streamSkipped = true;
          return;
        }
        lastPartialText = fullText;
      }
      let prefixLength = 0;
      while (
        prefixLength < emittedRawText.length &&
        prefixLength < fullText.length &&
        emittedRawText[prefixLength] === fullText[prefixLength]
      ) {
        prefixLength += 1;
      }
      const previousRemainder = emittedRawText.slice(prefixLength);
      const delta = fullText.slice(prefixLength);
      if (!delta) {
        return;
      }
      if (previousRemainder.trim()) {
        stream.clearText();
        replacementFinalPending = true;
        replacementSettlementPending = true;
        pendingFinalPayload = { text: fullText };
        streamFinalizationPending = true;
        return;
      }
      if (fullText.length - emittedRawText.length < emittedRawText.length / 100) {
        return;
      }
      const source = fullText.slice(0, streamableMarkdownLength(fullText));
      let rendered = source ? renderStreamText(source) : "";
      // A growing ATX heading closes in bold. Keep its text appendable until
      // the line ends, even if the eventual final carries only an attachment.
      const line = source.slice(Math.max(source.lastIndexOf("\n"), source.lastIndexOf("\r")) + 1);
      if (headingStart.test(line) && rendered.endsWith("**")) {
        rendered = rendered.slice(0, -2);
      }
      if (rendered.length <= emittedText.length || !rendered.startsWith(emittedText)) {
        return;
      }
      observeStreamChunks();
      stream.emit(rendered.slice(emittedText.length));
      recordEmission(source, rendered);
      tokensEmitted = true;
      nativeDispatchStarted = true;
    },

    pushItemEvent: progressDraft.pushItemEvent.bind(progressDraft),
    pushToolEvent: progressDraft.pushToolEvent,

    pushReasoningProgress: progressDraft.pushReasoningProgress.bind(progressDraft),
    resetReasoningProgress: progressDraft.resetReasoningProgress,
    pushApprovalEvent: progressDraft.pushApprovalEvent.bind(progressDraft),
    pushPlanProgress: progressDraft.pushPlanProgress.bind(progressDraft),

    isReplacementPending(): boolean {
      return replacementSettlementPending;
    },

    takeSettledPreview(payload: ReplyPayload, assistantMessageIndex?: number) {
      if (!settledPreview || !payload.text || wasCanceled()) {
        return undefined;
      }
      const sameSegment =
        previewMessageIndex !== undefined && assistantMessageIndex !== undefined
          ? assistantMessageIndex === previewMessageIndex
          : !streamSkipped;
      if (!sameSegment) {
        return undefined;
      }
      const { text, content, messageId } = settledPreview;
      if (!retainedPrefix(payload.text, text)) {
        return undefined;
      }
      settledPreview = undefined;
      return {
        remaining: fallbackPayloadAfterAcknowledgedText(payload, text),
        receipt: { content, messageIds: messageId ? [messageId] : [] },
      };
    },

    // A tool may need the stream closed before sending its image, but it
    // cannot own the text. Keep only what Teams accepted for the assistant.
    async settlePreview(): Promise<string | undefined> {
      if (nativeDeliveryClaimed) {
        return undefined;
      }
      nativeDeliveryClaimed = true;
      const { content, messageId, visibleReplySent } = await this.finalize();
      if (!visibleReplySent || !content) {
        return undefined;
      }
      settledPreview = { text: acknowledgedLogicalText, content, messageId };
      return messageId;
    },

    takeUnreportedPreview() {
      if (!settledPreview) {
        return undefined;
      }
      const { content, messageId } = settledPreview;
      settledPreview = undefined;
      return { visibleReplySent: true, content, messageIds: messageId ? [messageId] : [] };
    },

    preparePayload(payload: ReplyPayload): ReplyPayload | undefined {
      if (!stream) {
        return payload;
      }
      if (wasCanceled()) {
        return undefined;
      }
      if (payload.text) {
        progressDraft.markFinalReplyStarted();
      }
      if (replacementSettlementPending) {
        if (!replacementFinalPending || !payload.text) {
          deferredReplacementEntries.push({ kind: "payload", payload });
          return undefined;
        }
        replacementFinalPending = false;
        deferredReplacementEntries.push({ kind: "replacement", payload });
        pendingFinalPayload = fallbackPayloadForSuppressedFinal(payload);
        queueFinalReplacement(stream, payload.text);
        tokensEmitted = false;
        return undefined;
      }
      const hasMedia = Boolean(payload.mediaUrl || payload.mediaUrls?.length);
      // A single held block (for example, a list) may have no live prefix.
      // An image settles its layout without making draft text the caption.
      if (!nativeDispatchStarted) {
        const text =
          streamMode === "progress"
            ? payload.text
            : hasMedia && payload.text === undefined && !nativeDeliveryClaimed
              ? attachmentText(payload)
              : undefined;
        if (text?.trim()) {
          queueFinalReplacement(stream, text);
          nativeDispatchStarted = true;
          tokensEmitted = true;
        }
      }
      if (tokensEmitted) {
        pendingFinalPayload = fallbackPayloadForSuppressedFinal(payload);
        streamFinalizationPending = true;
        tokensEmitted = false;
        if (!hasMedia) {
          return undefined;
        }
        const {
          presentation: _presentation,
          presentationTextMode: _mode,
          ...mediaPayload
        } = payload;
        return { ...mediaPayload, text: undefined };
      }
      if (payload.text && !nativeDispatchStarted) {
        streamSkipped = true;
      }
      return payload;
    },

    claimNativeDelivery(): boolean {
      if (
        nativeDeliveryClaimed ||
        (!streamFinalizationPending && !(wasCanceled() && acknowledgedStreamId))
      ) {
        return false;
      }
      nativeDeliveryClaimed = true;
      return true;
    },

    async finalize(): Promise<MSTeamsNativeDeliveryFinalization> {
      progressDraft.markFinalReplyStarted();
      if (!stream || !nativeDispatchStarted) {
        releaseStreamChunkSubscription();
        return { visibleReplySent: false };
      }
      let logicalContent: string | undefined;
      try {
        if (wasCanceled() || (!streamFinalizationPending && !tokensEmitted)) {
          return acknowledgedNativeDelivery();
        }
        if (!streamFinalizationPending) {
          // With no final payload, close only what the SDK already holds. Replaying
          // lastPartialText here would expose withheld markdown or a silent suffix.
          // HttpStream takes entities and feedback from the last input. Emitting
          // after an SDK close would open a second message.
          if (!("closed" in stream && stream.closed)) {
            const activity = finalStreamActivity(emittedRawText);
            const suffix = activity.text?.startsWith(emittedText)
              ? activity.text.slice(emittedText.length)
              : "";
            if (suffix) {
              recordEmission(emittedRawText, emittedText + suffix);
            }
            stream.emit({ ...activity, text: suffix || undefined });
          }
          const closed = await stream.close();
          if (closed) {
            acknowledgedLogicalText = emittedRawText;
          }
          return closed
            ? {
                visibleReplySent: true,
                messageId: extractMessageId(closed) ?? acknowledgedStreamId,
                content: emittedText,
              }
            : acknowledgedNativeDelivery();
        }
        if (replacementSettlementPending && replacementFinalPending && pendingFinalPayload?.text) {
          replacementFinalPending = false;
          // The reply queue can drain on a tool before the assistant finishes. Settle its
          // preview now, but only a real answer may fall back to a separate text message.
          if (deferredReplacementEntries.length > 0) {
            deferredReplacementEntries.push({
              kind: "replacement",
              payload: pendingFinalPayload,
            });
          }
          queueFinalReplacement(stream, pendingFinalPayload.text);
        }
        logicalContent = replacementSettlementPending
          ? deferredReplacementLogicalContent()
          : undefined;
        if (!replacementSettlementPending && !pendingFinalPayload?.text) {
          logicalContent = attachmentText(pendingFinalPayload);
          pendingFinalPayload = { ...pendingFinalPayload, text: logicalContent };
        }
        const logicalText = pendingFinalPayload?.text;
        const prefix = logicalText && retainedPrefix(logicalText, emittedRawText);
        let finalActivity = queuedFinalActivity ?? finalStreamActivity(logicalText);
        if (
          !queuedFinalActivity &&
          streamMode === "partial" &&
          emittedText &&
          logicalText &&
          prefix &&
          !finalActivity.text?.startsWith(emittedText)
        ) {
          const rest = logicalText.slice(prefix.length);
          const gap = `${/\s*$/u.exec(prefix)![0]}${/^\s*/u.exec(rest)![0]}`;
          const continuingLine = !prefix.endsWith("\n") && !rest.startsWith("\n");
          const renderedRest = rest.trim()
            ? finalStreamActivity(rest, continuingLine).text || rest.trim()
            : "";
          const space = gap && !/^\s/u.test(renderedRest) ? " " : "";
          const separator = gap.includes("\n\n") ? "\n\n" : gap.includes("\n") ? "\n" : space;
          finalActivity = {
            ...finalActivity,
            text: renderedRest ? `${emittedText}${separator}${renderedRest}` : emittedText,
          };
        }
        const content = finalActivity.text;
        if (content !== logicalText) {
          logicalContent ??= logicalText;
        }
        if (!queuedFinalActivity) {
          if (content !== undefined && (!content.startsWith(emittedText) || prefix === undefined)) {
            stream.clearText();
            replacementTextAwaitingAcknowledgement = { text: content, logicalText: logicalText! };
            stream.emit(finalActivity);
          } else {
            const suffix = content?.slice(emittedText.length);
            if (content && logicalText) {
              recordEmission(logicalText, content);
            }
            stream.emit({ ...finalActivity, text: suffix || undefined });
          }
        }
        const result = await stream.close();
        if (!result) {
          return finalizeWithoutReceipt(logicalContent);
        }
        const messageId = extractMessageId(result) ?? acknowledgedStreamId;
        acknowledgedLogicalText = logicalText ?? "";
        const postNativePayloads = replacementSettlementPending
          ? deferredReplacementPayloads(undefined)
          : pendingFinalPayload?.presentation
            ? [{ ...pendingFinalPayload, text: undefined }]
            : [];
        return {
          visibleReplySent: true,
          ...(content === undefined ? {} : { content }),
          ...(logicalContent ? { logicalContent } : {}),
          ...(messageId ? { messageId } : {}),
          ...(postNativePayloads.length > 0 ? { postNativePayloads } : {}),
        };
      } catch (err) {
        if (err instanceof Error && err.name === "StreamCancelledError") {
          return acknowledgedNativeDelivery();
        }
        params.log?.warn?.(`msteams stream finalize failed: ${coerceErrorMessage(err)}`);
        return finalizeWithoutReceipt(logicalContent);
      } finally {
        tokensEmitted = false;
        pendingFinalPayload = undefined;
        streamFinalizationPending = false;
        queuedFinalActivity = undefined;
        replacementFinalPending = false;
        replacementSettlementPending = false;
        replacementTextAwaitingAcknowledgement = undefined;
        deferredReplacementEntries = [];
        releaseStreamChunkSubscription();
      }
    },

    hasStream(): boolean {
      return Boolean(stream);
    },

    isStreamActive(): boolean {
      return Boolean(stream) && tokensEmitted && !wasCanceled();
    },

    wasCanceled,
  };
}
