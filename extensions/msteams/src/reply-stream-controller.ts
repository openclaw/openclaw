import {
  createChannelProgressDraftCompositor,
  resolveChannelPreviewStreamMode,
} from "openclaw/plugin-sdk/channel-outbound";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { MarkdownTableMode, MSTeamsConfig, ReplyPayload } from "../runtime-api.js";
import { formatMSTeamsMarkdown } from "./format.js";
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

// A snapshot can replace trailing whitespace, but it cannot rewrite an
// acknowledged word. Keep the original offset when the whitespace survives.
function retainedPrefix(text: string, previous: string): string | undefined {
  if (text.startsWith(previous)) {
    return previous;
  }
  const trimmed = previous.trimEnd();
  return text.startsWith(trimmed) ? trimmed : undefined;
}

// How much of an unfinished line is safe to format and stream: it must not be able to
// become a block (list, heading, quote, table), and inline markup must be closed. Cut at
// the last word boundary where code, emphasis, strikethrough, and link syntax balance.
function streamablePartialLineLength(line: string): number {
  // A line with a pipe can turn out to be a table header once the next line arrives.
  if (!/^[\p{L}"'({$]/u.test(line) || line.includes("|")) {
    return 0;
  }
  let safe = 0;
  let delimiter = "";
  let brackets = 0;
  let parens = 0;
  for (let index = 0; index <= line.length; index += 1) {
    const char = line[index];
    if (!delimiter && brackets === 0 && parens === 0 && (char === " " || char === undefined)) {
      safe = index;
    }
    if (
      char === undefined ||
      "|<>\\".includes(char) ||
      ((char === "@" || char === "!") && (line[index + 1] ?? "[") === "[") ||
      (char === "_" && !/[\p{L}\p{N}]_[\p{L}\p{N}]/u.test(line.slice(index - 1, index + 2)))
    ) {
      break;
    }
    if (char === "*" || char === "~" || char === "`") {
      const start = index;
      while (line[index + 1] === char) {
        index += 1;
      }
      const run = line.slice(start, index + 1);
      // A shorter closing run can still grow into another style. Leave mixed
      // or nested runs to the full-line renderer instead of guessing a boundary.
      if (delimiter && run !== delimiter) {
        break;
      }
      delimiter = delimiter ? "" : run;
    }
    brackets += char === "[" ? 1 : char === "]" ? -1 : 0;
    parens += char === "(" && line[index - 1] === "]" ? 1 : char === ")" && parens > 0 ? -1 : 0;
  }
  return safe;
}

const FENCE_LINE_RE = /^[\s>*+\-\d.)]*(`{3,}|~{3,})(.*)$/u;

// Teams rejects a stream update that does not extend the text it already accepted, and
// formatting rewrites unfinished Markdown (heading and list markers, table layout, open
// fences). Format and stream only complete lines outside open fences and tables, plus
// the safe part of the unfinished line.
function streamableMarkdownLength(text: string): number {
  const lineStart = text.lastIndexOf("\n") + 1;
  const end = lineStart + streamablePartialLineLength(text.slice(lineStart));
  let safeEnd = 0;
  let openFence: string | undefined;
  let tableStart: number | undefined;
  for (let start = 0; start < end;) {
    const newline = text.indexOf("\n", start);
    const next = newline === -1 || newline >= end ? end : newline + 1;
    const line = text.slice(start, next);
    const fence = FENCE_LINE_RE.exec(line.replace(/\r?\n$/u, ""));
    if (openFence !== undefined) {
      // Only a bare run of the same character, at least as long, closes a fence.
      if (fence?.[1]?.startsWith(openFence) && !fence[2]?.trim()) {
        openFence = undefined;
      }
    } else if (fence?.[1]) {
      openFence = fence[1];
    } else {
      tableStart = line.includes("|") ? (tableStart ?? start) : undefined;
    }
    if (openFence === undefined && tableStart === undefined) {
      safeEnd = next;
    }
    start = next;
  }
  return safeEnd;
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
  // Partial mode streams formatted text; keep the source Markdown it was rendered from
  // and each rendered snapshot's source so acknowledgements map back to logical text.
  let emittedRawText = "";
  const renderedSourceLengths = new Map<number, number>();
  const recordEmission = (source: string, rendered: string) => {
    // A snapshot can replace trailing whitespace. An older in-flight receipt must
    // never credit new characters that now occupy those source offsets.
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
  // The latest partial snapshot, including text still held back from the stream.
  let lastPartialText = "";
  // Text that went to block delivery before anything streamed; the stream must not then
  // start on a later segment.
  let streamSkipped = false;
  let acknowledgedText = "";
  let acknowledgedLogicalText = "";
  let acknowledgedStreamId: string | undefined;
  let replacementFinalPending = false;
  let replacementSettlementPending = false;
  let replacementTextAwaitingAcknowledgement: { text: string; logicalText: string } | undefined;
  let deferredReplacementEntries: { kind: "payload" | "replacement"; payload: ReplyPayload }[] = [];
  let queuedFinalActivity: ReturnType<typeof finalStreamActivity> | undefined;
  const streamEvents = (stream as { events?: TeamsStreamChunkEvents } | undefined)?.events;
  let streamChunkSubscription: number | undefined;

  if (typeof streamEvents?.on === "function" && typeof streamEvents.off === "function") {
    streamChunkSubscription = streamEvents.on("chunk", (activity) => {
      const replacementAcknowledgementPending =
        replacementTextAwaitingAcknowledgement !== undefined;
      const replacementAcknowledgement =
        typeof activity.text === "string" &&
        replacementAcknowledgementPending &&
        activity.text === replacementTextAwaitingAcknowledgement?.text;
      if (
        activity.type !== "typing" ||
        activity.channelData?.streamType !== "streaming" ||
        !activity.id ||
        !activity.text ||
        (acknowledgedStreamId !== undefined && activity.id !== acknowledgedStreamId) ||
        (replacementAcknowledgementPending
          ? !replacementAcknowledgement
          : !activity.text.startsWith(acknowledgedText)) ||
        (!replacementAcknowledgement && !emittedText.startsWith(activity.text))
      ) {
        return;
      }
      acknowledgedStreamId = activity.id;
      acknowledgedText = activity.text;
      acknowledgedLogicalText = replacementAcknowledgement
        ? replacementTextAwaitingAcknowledgement!.logicalText
        : emittedRawText.slice(0, renderedSourceLengths.get(activity.text.length) ?? 0) ||
          activity.text;
      if (replacementAcknowledgement) {
        replacementTextAwaitingAcknowledgement = undefined;
      }
    });
  }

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
  ): ReplyPayload | undefined => {
    if (!acknowledgedLogicalText || typeof payload.text !== "string") {
      return payload;
    }
    const prefix = retainedPrefix(payload.text, acknowledgedLogicalText);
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
    activeStream.emit(activity);
    queuedFinalActivity = activity;
    emittedText = activity.text!;
    emittedRawText = text;
  };

  // The finalized message text, as one string, for any source Markdown.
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
    logicalContent?: string,
    canceled = false,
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
    onPartialReply(payload: { text?: string }): void {
      if (!stream || !payload.text || wasCanceled() || streamMode !== "partial") {
        return;
      }
      if (replacementSettlementPending && replacementFinalPending) {
        pendingFinalPayload = { text: payload.text };
        return;
      }
      if (streamFinalizationPending || nativeDeliveryClaimed || streamSkipped) {
        return;
      }
      const fullText = payload.text;
      if (!lastPartialText.startsWith(fullText)) {
        // A different segment arrived while the first was still held back: the stream
        // can no longer own the first segment, so leave this turn to block delivery.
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
      // Stream the same formatting the final message uses. Hold text until it is safe to
      // format, and skip snapshots whose formatting would not extend what Teams accepted.
      // Each snapshot formats the whole streamable text, so long replies advance in steps
      // of about 1% instead of on every token.
      if (fullText.length - emittedRawText.length < emittedRawText.length / 100) {
        return;
      }
      const source = fullText.slice(0, streamableMarkdownLength(fullText));
      const rendered = source ? renderStreamText(source) : "";
      if (rendered.length <= emittedText.length || !rendered.startsWith(emittedText)) {
        return;
      }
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

    preparePayload(payload: ReplyPayload, isToolResult = false): ReplyPayload | undefined {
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
      if (streamMode === "progress" && payload.text && !nativeDispatchStarted) {
        queueFinalReplacement(stream, payload.text);
        nativeDispatchStarted = true;
        tokensEmitted = true;
      }
      if (tokensEmitted) {
        const hasMedia = Boolean(payload.mediaUrl || payload.mediaUrls?.length);
        // A tool can send media between previews. Keep its receipt separate so
        // the assistant's own final payload can still settle this stream.
        if (isToolResult && hasMedia) {
          return payload;
        }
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
      if (!streamFinalizationPending || nativeDeliveryClaimed) {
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
        if (wasCanceled() || !streamFinalizationPending) {
          return acknowledgedNativeDelivery();
        }
        if (replacementSettlementPending && replacementFinalPending && pendingFinalPayload?.text) {
          replacementFinalPending = false;
          deferredReplacementEntries.push({
            kind: "replacement",
            payload: pendingFinalPayload,
          });
          logicalContent = deferredReplacementLogicalContent();
          queueFinalReplacement(stream, pendingFinalPayload.text);
        }
        logicalContent ??= replacementSettlementPending
          ? deferredReplacementLogicalContent()
          : undefined;
        // A media-only final still owns the latest partial. Preserve its held
        // text for both a successful close and suffix recovery after a failure.
        if (!replacementSettlementPending && !pendingFinalPayload?.text) {
          logicalContent = lastPartialText.startsWith(emittedRawText.trimEnd())
            ? lastPartialText
            : emittedRawText;
          pendingFinalPayload = { ...pendingFinalPayload, text: logicalContent };
        }
        const logicalText = pendingFinalPayload?.text;
        const prefix = logicalText && retainedPrefix(logicalText, emittedRawText);
        let finalActivity = queuedFinalActivity ?? finalStreamActivity(logicalText);
        // Formatting the whole reply normally extends the formatted text already streamed.
        // When it would rewrite streamed text instead, Teams would reject the final update,
        // so format only the unstreamed rest.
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
          // Text that only has meaning with the streamed part (a link definition) renders
          // to nothing alone; keep it as written.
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
        logicalContent ??= content !== logicalText ? logicalText : undefined;
        if (!queuedFinalActivity) {
          if (content !== undefined && (!content.startsWith(emittedText) || prefix === undefined)) {
            stream.clearText();
            replacementTextAwaitingAcknowledgement = { text: content, logicalText: logicalText! };
            stream.emit(finalActivity);
          } else {
            // The SDK may still be sending a shorter prefix. Keep its receipt
            // eligible if the suffix or close fails, and attach final metadata once.
            const suffix = content?.slice(emittedText.length);
            if (content && logicalText) {
              recordEmission(logicalText, content);
            }
            stream.emit({ ...finalActivity, text: suffix || undefined });
          }
        }
        const result = await stream.close();
        if (!result) {
          return finalizeWithoutReceipt(logicalContent, wasCanceled());
        }
        const messageId = extractMessageId(result) ?? acknowledgedStreamId;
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
