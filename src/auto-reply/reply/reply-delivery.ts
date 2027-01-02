import { hasOutboundReplyContent } from "openclaw/plugin-sdk/reply-payload";
import { logVerbose } from "../../globals.js";
import { trimTextPreservingCode } from "../../shared/text/text-projection.js";
import {
  addReplyPayloadMediaFailures,
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  hasReplyPayloadSpeechContent,
  isRenderablePayload,
  isReplyPayloadTerminalContent,
  setReplyPayloadMetadata,
  shouldKeepPayloadDuringSilentTurn,
} from "../reply-payload.js";
import type { BlockReplyContext, ReplyPayload, ReplyThreadingPolicy } from "../types.js";
import { deliverBlockReply } from "./block-reply-delivery.js";
import type { BlockReplyPipeline } from "./block-reply-pipeline.js";
import {
  prepareProviderFailurePayload,
  type ProviderNoticeOptions,
} from "./provider-failure-payload.js";
import { parseReplyDirectives } from "./reply-directives.js";
import {
  ReplyDispatchDeliveryError,
  resolveReplyDispatchErrorOutcome,
  shouldRetryReplyDispatch,
} from "./reply-dispatch-outcome.js";
import { omitUnchangedSentMedia } from "./reply-payloads-dedupe.js";
import type { TypingSignaler } from "./typing-mode.js";

export type DirectBlockDelivery = Awaited<ReturnType<typeof deliverBlockReply>> & {
  payload: ReplyPayload;
  terminalDeliveryConfirmed?: true;
};

export async function resolveReplyFailureVisibility(
  resolveVisibleReplyDelivery: (() => Promise<boolean>) | undefined,
  directBlockDeliveries: readonly DirectBlockDelivery[],
): Promise<boolean> {
  return (
    (await resolveVisibleReplyDelivery?.()) === true ||
    directBlockDeliveries.some(
      (delivery) =>
        delivery.outcome === "delivered" &&
        hasOutboundReplyContent(delivery.payload, { trimText: true }),
    )
  );
}

export function normalizeReplyPayloadDirectives(params: {
  payload: ReplyPayload;
  providerNotice?: ProviderNoticeOptions;
  currentMessageId?: string;
  trimLeadingWhitespace?: boolean;
  parseMode?: "always" | "auto";
  extractMarkdownImages?: boolean;
}): { payload: ReplyPayload } {
  const payload = prepareProviderFailurePayload(params.payload, params.providerNotice);
  const parseMode = params.parseMode ?? "always";
  const sourceText = payload.text ?? "";

  const shouldParse =
    !payload.failure &&
    (parseMode === "always" ||
      (parseMode === "auto" &&
        (sourceText.includes("[[") ||
          /media:|file:|sandbox:\//i.test(sourceText) ||
          (params.extractMarkdownImages === true && /!\[[^\]]*]\(/.test(sourceText)))));

  const parsed = shouldParse
    ? parseReplyDirectives(sourceText, {
        currentMessageId: params.currentMessageId,
        extractMarkdownImages: params.extractMarkdownImages,
      })
    : undefined;

  let text = parsed ? parsed.text || undefined : payload.text || undefined;
  if (params.trimLeadingWhitespace && text) {
    text = trimTextPreservingCode(text, "start") || undefined;
  }

  const mediaUrls = payload.mediaUrls ?? parsed?.mediaUrls;
  const mediaUrl = payload.mediaUrl ?? parsed?.mediaUrls?.[0] ?? mediaUrls?.[0];

  return {
    payload: addReplyPayloadMediaFailures(
      copyReplyPayloadMetadata(payload, {
        ...payload,
        text,
        mediaUrls,
        mediaUrl,
        replyToId: payload.replyToId ?? parsed?.replyToId,
        replyToTag: payload.replyToTag || parsed?.replyToTag,
        replyToCurrent: payload.replyToCurrent || parsed?.replyToCurrent,
        audioAsVoice: Boolean(payload.audioAsVoice || parsed?.audioAsVoice),
      }),
      parsed?.mediaFailures,
    ),
  };
}

export function createBlockReplyDeliveryHandler(params: {
  onBlockReply: (payload: ReplyPayload, context?: BlockReplyContext) => Promise<void> | void;
  currentMessageId?: string;
  replyThreading?: ReplyThreadingPolicy;
  normalizeStreamingText: (payload: ReplyPayload) => { text?: string; skip: boolean };
  applyReplyToMode: ((payload: ReplyPayload) => ReplyPayload) & {
    releaseUnsent?: (payload?: ReplyPayload) => void;
  };
  normalizeMediaPaths?: (payload: ReplyPayload) => Promise<ReplyPayload>;
  typingSignals: TypingSignaler;
  reasoningPayloadsEnabled?: boolean;
  commentaryPayloadsEnabled?: boolean;
  silentExpected?: boolean;
  blockStreamingEnabled: boolean;
  blockReplyPipeline: BlockReplyPipeline | null;
  directBlockDeliveries: DirectBlockDelivery[];
}): (
  payload: ReplyPayload,
  options?: BlockReplyContext & { completed?: boolean },
) => Promise<void> {
  const quotedPayloads = new Map<string, ReplyPayload>();
  const sendDirectBlockReply = async (payload: ReplyPayload, context?: BlockReplyContext) => {
    const attempt: DirectBlockDelivery = { payload, outcome: "failed-deliver", pending: true };
    params.directBlockDeliveries.push(attempt);
    const delivery = await deliverBlockReply(() =>
      context ? params.onBlockReply(payload, context) : params.onBlockReply(payload),
    ).catch((error: unknown) => {
      attempt.outcome = resolveReplyDispatchErrorOutcome(error);
      attempt.pending = false;
      throw error;
    });
    Object.assign(attempt, delivery, { pending: delivery.pending === true });
    if (delivery.settled && context?.deliveryIntentId !== undefined) {
      params.applyReplyToMode.releaseUnsent?.(quotedPayloads.get(context.deliveryIntentId));
    }
    if (
      context?.deliveryIntentId !== undefined &&
      !delivery.pending &&
      !delivery.settled &&
      shouldRetryReplyDispatch(delivery.outcome)
    ) {
      throw new ReplyDispatchDeliveryError(delivery.outcome);
    }
    if (
      delivery.outcome === "delivered" &&
      !delivery.pending &&
      delivery.source?.complete !== false &&
      isReplyPayloadTerminalContent(payload)
    ) {
      attempt.terminalDeliveryConfirmed = true;
    }
  };

  let acceptedSourceMessage: number | undefined;
  let admissionTail: Promise<void> = Promise.resolve();
  const deliver = async (
    payload: ReplyPayload,
    options?: BlockReplyContext & { completed?: boolean },
  ): Promise<{ delivery: Promise<void> } | undefined> => {
    if (
      (params.silentExpected && !shouldKeepPayloadDuringSilentTurn(payload)) ||
      (payload.isReasoning === true && params.reasoningPayloadsEnabled !== true) ||
      (payload.isCommentary === true && params.commentaryPayloadsEnabled !== true)
    ) {
      return undefined;
    }
    const metadata = getReplyPayloadMetadata(payload);
    const sourceMessage = metadata?.assistantMessageIndex;
    const sourceRange = metadata?.blockSourceRange;
    const isSourceTextBlock =
      params.blockStreamingEnabled &&
      !options?.completed &&
      isReplyPayloadTerminalContent(payload) &&
      !payload.isError &&
      sourceMessage !== undefined &&
      sourceRange !== undefined;
    const preserveLeadingSourceBoundary =
      isSourceTextBlock && acceptedSourceMessage === sourceMessage && sourceRange[0] > 0;
    setReplyPayloadMetadata(payload, {
      streamedSourceBoundary:
        preserveLeadingSourceBoundary && payload.text?.startsWith("\n") ? true : undefined,
    });
    const { text, skip } = params.normalizeStreamingText(payload);
    const isSilent = getReplyPayloadMetadata(payload)?.silentReply === true;
    if (
      skip &&
      !hasOutboundReplyContent({ ...payload, text: undefined }) &&
      !hasReplyPayloadSpeechContent(payload) &&
      !payload.audioAsVoice
    ) {
      return undefined;
    }

    const implicitCurrentMessageAllowed =
      payload.replyToCurrent ?? params.replyThreading?.implicitCurrentMessage !== "deny";

    const normalizedText =
      text && preserveLeadingSourceBoundary && text.startsWith("\n")
        ? text
        : text
          ? trimTextPreservingCode(text, "start")
          : undefined;
    const repliesElsewhere =
      payload.replyToId !== undefined && payload.replyToId !== params.currentMessageId;
    const unsent =
      metadata?.currentInputMediaSends &&
      payload.mediaUrls?.length &&
      !options?.completed &&
      !repliesElsewhere
        ? await omitUnchangedSentMedia(payload, metadata.currentInputMediaSends)
        : payload;
    const normalizedPayload = copyReplyPayloadMetadata(payload, {
      ...unsent,
      text: isSilent ? undefined : normalizedText || undefined,
      audioAsVoice: Boolean(unsent.audioAsVoice),
      mediaUrl: unsent.mediaUrl ?? unsent.mediaUrls?.[0],
      replyToId:
        payload.replyToId ?? (implicitCurrentMessageAllowed ? params.currentMessageId : undefined),
    });
    if (!payload.replyToId && normalizedPayload.replyToId) {
      setReplyPayloadMetadata(normalizedPayload, {
        replyToIdExplicit: Boolean(payload.replyToTag || payload.replyToCurrent),
      });
    }

    if (!isRenderablePayload(normalizedPayload) && !unsent.audioAsVoice) {
      return undefined;
    }

    const mediaNormalizedPayload = params.normalizeMediaPaths
      ? await params.normalizeMediaPaths(normalizedPayload)
      : normalizedPayload;
    if (isSilent) {
      mediaNormalizedPayload.text = undefined;
    }
    const intentId = options?.deliveryIntentId;
    if (
      intentId !== undefined &&
      !hasOutboundReplyContent(mediaNormalizedPayload, { trimText: true })
    ) {
      return undefined;
    }
    const blockPayload = copyReplyPayloadMetadata(
      payload,
      intentId !== undefined && quotedPayloads.has(intentId)
        ? mediaNormalizedPayload
        : params.applyReplyToMode(mediaNormalizedPayload),
    );
    if (intentId !== undefined && blockPayload.replyToId && !quotedPayloads.has(intentId)) {
      quotedPayloads.set(intentId, mediaNormalizedPayload);
    }
    if (blockPayload.text?.trim() !== payload.text?.trim()) {
      setReplyPayloadMetadata(blockPayload, {
        blockSourceText: undefined,
        blockSourceRange: undefined,
      });
    }
    const blockHasNonTextContent = hasOutboundReplyContent({ ...blockPayload, text: undefined });

    if (
      !blockPayload.text &&
      !blockHasNonTextContent &&
      !hasReplyPayloadSpeechContent(blockPayload) &&
      !blockPayload.audioAsVoice
    ) {
      return undefined;
    }

    if (blockPayload.text) {
      if (isSourceTextBlock && !isSilent) {
        acceptedSourceMessage = sourceMessage;
      }
      void params.typingSignals.signalTextDelta(blockPayload.text).catch((err: unknown) => {
        logVerbose(`block reply typing signal failed: ${String(err)}`);
      });
    }

    if (options?.deliveryIntentId !== undefined) {
      setReplyPayloadMetadata(blockPayload, {
        independentDeliveryIntentId: options.deliveryIntentId,
      });
    } else if (params.blockStreamingEnabled && params.blockReplyPipeline) {
      if (options?.completed) {
        await params.blockReplyPipeline.flush({ force: true });
      }
      params.blockReplyPipeline.enqueue(blockPayload);
      if (options?.completed) {
        await params.blockReplyPipeline.flush({ force: true });
      }
      return undefined;
    } else if (
      !params.blockStreamingEnabled &&
      options?.completed !== true &&
      !blockHasNonTextContent &&
      blockPayload.isReasoning !== true &&
      blockPayload.isCommentary !== true
    ) {
      return undefined;
    }
    return {
      delivery: sendDirectBlockReply(
        blockPayload,
        options?.deliveryIntentId !== undefined ? options : undefined,
      ),
    };
  };
  return (payload, options) => {
    const admission = params.normalizeMediaPaths
      ? admissionTail.then(() => deliver(payload, options))
      : deliver(payload, options);
    admissionTail = admission.then(
      () => undefined,
      () => undefined,
    );
    return admission.then((accepted) => accepted?.delivery);
  };
}
