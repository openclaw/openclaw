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
        : activity.text;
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
    if (
      !acknowledgedLogicalText ||
      typeof payload.text !== "string" ||
      !payload.text.startsWith(acknowledgedLogicalText)
    ) {
      return payload;
    }
    const remainingText = payload.text.slice(acknowledgedLogicalText.length);
    if (!remainingText && !hasUnstreamedContent(payload)) {
      return undefined;
    }
    return { ...payload, text: remainingText || undefined };
  };

  const fallbackPayloadForSuppressedFinal = (payload: ReplyPayload): ReplyPayload => {
    const hasMedia = Boolean(payload.mediaUrl || payload.mediaUrls?.length);
    return hasMedia ? { ...payload, mediaUrl: undefined, mediaUrls: undefined } : payload;
  };

  const finalStreamActivity = (text?: string) => ({
    ...buildMSTeamsMessageActivity(
      text === undefined ? undefined : formatMSTeamsMarkdown(text, params.tableMode ?? "code"),
    ),
    channelData: params.feedbackLoopEnabled ? { feedbackLoopEnabled: true } : {},
  });

  const queueFinalReplacement = (activeStream: NonNullable<typeof stream>, text: string) => {
    const activity = finalStreamActivity(text);
    replacementTextAwaitingAcknowledgement = { text: activity.text!, logicalText: text };
    activeStream.emit(activity);
    queuedFinalActivity = activity;
    emittedText = text;
  };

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
      if (streamFinalizationPending || nativeDeliveryClaimed) {
        return;
      }
      const fullText = payload.text;
      let prefixLength = 0;
      while (
        prefixLength < emittedText.length &&
        prefixLength < fullText.length &&
        emittedText[prefixLength] === fullText[prefixLength]
      ) {
        prefixLength += 1;
      }
      const previousRemainder = emittedText.slice(prefixLength);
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
      stream.emit(delta);
      emittedText = fullText;
      tokensEmitted = true;
      nativeDispatchStarted = true;
    },

    pushItemEvent: progressDraft.pushItemEvent.bind(progressDraft),
    pushToolEvent: progressDraft.pushToolEvent,

    pushReasoningProgress: progressDraft.pushReasoningProgress.bind(progressDraft),
    resetReasoningProgress: progressDraft.resetReasoningProgress,
    pushApprovalEvent: progressDraft.pushApprovalEvent.bind(progressDraft),
    pushPlanProgress: progressDraft.pushPlanProgress.bind(progressDraft),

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
      if (streamMode === "progress" && payload.text && !nativeDispatchStarted) {
        queueFinalReplacement(stream, payload.text);
        nativeDispatchStarted = true;
        tokensEmitted = true;
      }
      if (tokensEmitted) {
        const hasMedia = Boolean(payload.mediaUrl || payload.mediaUrls?.length);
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
      return payload;
    },

    claimNativeDelivery(): boolean {
      if (!nativeDispatchStarted || nativeDeliveryClaimed) {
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
        const logicalText = pendingFinalPayload?.text ?? (emittedText || undefined);
        const finalActivity = queuedFinalActivity ?? finalStreamActivity(logicalText);
        const content = finalActivity.text;
        logicalContent ??= content !== logicalText ? logicalText : undefined;
        if (!queuedFinalActivity) {
          if (content !== undefined && content !== emittedText) {
            stream.clearText();
            replacementTextAwaitingAcknowledgement = { text: content, logicalText: logicalText! };
            stream.emit(finalActivity);
          } else {
            stream.emit({ ...finalActivity, text: undefined });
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
