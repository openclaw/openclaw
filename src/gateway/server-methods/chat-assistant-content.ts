import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  getReplyPayloadMetadata,
  isReplyPayloadStatusNotice,
  readPairingQrReplyChannelData,
  stripReplyMediaFailureFallback,
  type ReplyPayload,
  type ReplyPayloadDeliveryHookTextEdit,
} from "../../auto-reply/reply-payload.js";
import type { ReplyDispatchOperation } from "../../auto-reply/reply/reply-dispatcher.types.js";
import { createOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { collectReplyMediaEntries } from "../../infra/outbound/reply-media-entries.js";
import type { OutboundMediaAccess } from "../../media/load-options.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { renderQrPngDataUrl } from "../../media/qr-image.js";
import { renderQrTerminal } from "../../media/qr-terminal.js";
import {
  combineNonStreamingReplyParts,
  trimTextPreservingCode,
} from "../../shared/text/trim-code-text.js";
import { stripInlineDirectiveTagsForDelivery } from "../../utils/directive-tags.js";
import {
  buildManagedMediaFailureBlock,
  createManagedOutgoingMediaBlocks,
  prepareOutgoingMediaFromReplyPayload,
} from "../managed-image-attachments.js";
import { formatForLog } from "../ws-log.js";
import type { buildWebchatAssistantMessageFromReplyPayloads } from "./chat-webchat-media.js";

const MANAGED_OUTGOING_MEDIA_PATH_PREFIX = "/api/chat/media/outgoing/";

export type AssistantDisplayContentBlock = Record<string, unknown>;
export type AssistantDisplayMediaBySource = ReadonlyMap<
  string,
  readonly AssistantDisplayContentBlock[]
>;

export function isMediaBearingPayload(payload: ReplyPayload): boolean {
  return (
    payload.isReasoning !== true &&
    Boolean(payload.mediaUrl?.trim() || payload.mediaUrls?.some((url) => url.trim()))
  );
}

async function buildPairingQrAssistantContentBlock(
  payload: ReplyPayload,
): Promise<AssistantDisplayContentBlock | undefined> {
  const qr = readPairingQrReplyChannelData(payload);
  if (!qr) {
    return undefined;
  }
  const [imageUrl, terminalText] = await Promise.all([
    renderQrPngDataUrl(qr.setupCode),
    renderQrTerminal(qr.setupCode, { small: true }),
  ]);
  return {
    type: "openclaw_pairing_qr",
    image_url: imageUrl,
    terminalText,
    alt: "OpenClaw pairing QR code",
    expiresAtMs: qr.expiresAtMs,
    sensitive: true,
  };
}

export function sanitizeAssistantDisplayText(
  value?: string | null,
  options?: { preserveBoundaries?: boolean },
): string | undefined {
  if (!value) {
    return undefined;
  }
  const stripped = stripInlineDirectiveTagsForDelivery(value);
  const visible = trimTextPreservingCode(stripped.text);
  return visible ? (options?.preserveBoundaries && !stripped.changed ? value : visible) : undefined;
}

export function prepareAssistantDisplayText(
  value?: string | null,
  options?: { preserveBoundaries?: boolean },
): string | undefined {
  if (!value) {
    return undefined;
  }
  return value.trim()
    ? options?.preserveBoundaries
      ? value
      : trimTextPreservingCode(value)
    : undefined;
}

export function extractAssistantDisplayText(
  content?: readonly AssistantDisplayContentBlock[] | null,
): string | undefined {
  if (!Array.isArray(content) || content.length === 0) {
    return undefined;
  }
  const parts: string[] = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text) {
      parts.push(block.text);
    }
  }
  return combineNonStreamingReplyParts(parts) || undefined;
}

type AssistantReplyContentParams = {
  assertCurrent?: () => void;
  abortSignal?: AbortSignal;
  sessionKey: string;
  agentId?: string;
  payloads: ReplyPayload[];
  managedMediaLocalRoots?: Parameters<typeof createManagedOutgoingMediaBlocks>[0]["localRoots"];
  mediaAccess?: OutboundMediaAccess;
  includeSensitiveMedia?: boolean;
  includeSensitiveDisplay?: boolean;
  onManagedMediaPrepareError?: (message: string) => void;
  onSensitiveDisplayPrepareError?: (message: string) => void;
  transcriptMediaMessage?: Awaited<
    ReturnType<typeof buildWebchatAssistantMessageFromReplyPayloads>
  >;
  targetAssistantMessageIndex?: number;
  preservePrecedingInputAnswers?: boolean;
  preserveAllDeliveryCaptions?: boolean;
};

export function buildAssistantReplyContent(params: AssistantReplyContentParams) {
  return buildAssistantReplyContentFromInputs({
    ...params,
    inputs: params.payloads.map((payload) => ({ kind: "raw", payload })),
  });
}

export async function buildAssistantReplyContentFromInputs(
  params: Omit<AssistantReplyContentParams, "payloads"> & {
    inputs: readonly ReplyDispatchOperation[];
  },
): Promise<{
  assistantContent: AssistantDisplayContentBlock[] | undefined;
  persistedAssistantContent: AssistantDisplayContentBlock[] | undefined;
  mediaBySource?: AssistantDisplayMediaBySource;
  preservedDeliveryCaptions?: ReadonlySet<AssistantDisplayContentBlock>;
  deliveryCaptionEdited?: true;
  deliveryCaptionEdit?: Readonly<ReplyPayloadDeliveryHookTextEdit>;
}> {
  const payloads = params.inputs.map((input) =>
    input.kind === "raw" ? input.payload : input.plan.payload,
  );
  const rawTextPayloadCount = payloads.filter(
    (payload) =>
      payload.isReasoning !== true &&
      typeof payload.text === "string" &&
      payload.text.trim().length > 0,
  ).length;
  const plan = params.inputs.flatMap((input, sourceIndex) => {
    if (payloads[sourceIndex]?.isReasoning === true) {
      return [];
    }
    return (input.kind === "raw" ? createOutboundPayloadPlan([input.payload]) : [input.plan]).map(
      (entry) => Object.assign({}, entry, { sourceIndex }),
    );
  });
  if (plan.length === 0) {
    const failureBlocks = payloads.flatMap((payload) =>
      payload.isReasoning === true
        ? []
        : (getReplyPayloadMetadata(payload)?.assistantMediaFailures ?? []).map(
            buildManagedMediaFailureBlock,
          ),
    );
    const assistantContent =
      failureBlocks.length > 0
        ? failureBlocks
        : rawTextPayloadCount > 0
          ? [{ type: "text", text: "" }]
          : undefined;
    return { assistantContent, persistedAssistantContent: assistantContent };
  }

  const preserveTextBoundaries =
    plan.filter(({ payload }) => typeof payload.text === "string" && payload.text.trim()).length >
    1;
  const content: Array<AssistantDisplayContentBlock | [string, ...string[]]> = [];
  const persistedContent: AssistantDisplayContentBlock[] = [];
  const preservedDeliveryCaptions = new Set<AssistantDisplayContentBlock>();
  const mediaBySource = new Map<string, readonly AssistantDisplayContentBlock[]>();
  const persistSensitiveDisplay = !payloads.some(
    (payload) =>
      payload.sensitiveMedia === true &&
      (isMediaBearingPayload(payload) || Boolean(readPairingQrReplyChannelData(payload))),
  );
  let strippedTextPayloadCount = 0;
  let deliveryCaptionEdited = false;
  let deliveryCaptionEditCount = 0;
  let deliveryCaptionEdit: Readonly<ReplyPayloadDeliveryHookTextEdit> | undefined;
  for (const entry of plan) {
    const payload = entry.payload;
    const metadataSource = payloads[entry.sourceIndex] ?? payload;
    const payloadMeta = getReplyPayloadMetadata(payload);
    const sourceMeta = getReplyPayloadMetadata(metadataSource);
    const mediaFailures = payloadMeta?.assistantMediaFailures ?? [];
    const isSourceReplyMirror = Boolean(
      payloadMeta?.sourceReplyTranscriptMirror ?? sourceMeta?.sourceReplyTranscriptMirror,
    );
    const isPrecedingInputAnswer = Boolean(
      payloadMeta?.precedingInputAnswer ?? sourceMeta?.precedingInputAnswer,
    );
    const payloadAssistantMessageIndex =
      payloadMeta?.assistantMessageIndex ?? sourceMeta?.assistantMessageIndex;
    const isSeparateAssistantOccurrence =
      params.targetAssistantMessageIndex !== undefined &&
      payloadAssistantMessageIndex !== undefined &&
      payloadAssistantMessageIndex !== params.targetAssistantMessageIndex;
    const preserveDeliveryCaption =
      params.preserveAllDeliveryCaptions === true ||
      isSourceReplyMirror ||
      isSeparateAssistantOccurrence ||
      (isPrecedingInputAnswer &&
        (params.preservePrecedingInputAnswers === true ||
          (params.targetAssistantMessageIndex !== undefined &&
            payloadAssistantMessageIndex === undefined)));
    if (
      !preserveDeliveryCaption &&
      (payloadMeta?.deliveryHookTextEdited === true || sourceMeta?.deliveryHookTextEdited === true)
    ) {
      deliveryCaptionEdited = true;
      deliveryCaptionEditCount += 1;
      const edit = payloadMeta?.deliveryHookTextEdit ?? sourceMeta?.deliveryHookTextEdit;
      deliveryCaptionEdit = deliveryCaptionEditCount === 1 ? edit : undefined;
    }
    const isPrepared = params.inputs[entry.sourceIndex]?.kind === "prepared";
    const statusNotice = isReplyPayloadStatusNotice(payload);
    const statusNoticeFields = statusNotice
      ? {
          openclawStatusNotice: true,
          ...(payloadMeta?.modelFallbackNotice ? { openclawFallback: true } : {}),
        }
      : {};
    const displayText = isPrepared ? prepareAssistantDisplayText : sanitizeAssistantDisplayText;
    const text = displayText(stripReplyMediaFailureFallback(payload.text, mediaFailures), {
      preserveBoundaries: preserveTextBoundaries,
    });
    if (text) {
      if (statusNotice) {
        content.push({ type: "text", text, ...statusNoticeFields });
      } else {
        const previousBlock = content.at(-1);
        if (Array.isArray(previousBlock)) {
          previousBlock.push(text);
        } else {
          content.push([text]);
        }
      }
    } else if (typeof payload.text === "string" && payload.text.trim().length > 0) {
      strippedTextPayloadCount += 1;
    }
    const transcriptText = params.transcriptMediaMessage?.payloadTexts[entry.sourceIndex] ?? text;
    if (transcriptText) {
      const persistedTextBlock: AssistantDisplayContentBlock = {
        type: "text",
        text: transcriptText,
        ...statusNoticeFields,
      };
      persistedContent.push(persistedTextBlock);
      if (preserveDeliveryCaption) {
        preservedDeliveryCaptions.add(persistedTextBlock);
      }
    }
    if (params.includeSensitiveDisplay === true) {
      try {
        const pairingQrBlock = await buildPairingQrAssistantContentBlock(payload);
        if (pairingQrBlock) {
          content.push(pairingQrBlock);
          if (persistSensitiveDisplay) {
            persistedContent.push(pairingQrBlock);
          }
        }
      } catch (err) {
        params.onSensitiveDisplayPrepareError?.(formatForLog(err));
      }
    }
    if (params.includeSensitiveMedia === false && payload.sensitiveMedia === true) {
      continue;
    }
    const sourceMedia = new Map(
      collectReplyMediaEntries(payload).map((media) => [media.url.trim(), media.sourceUrls]),
    );
    const mediaBlocks = await createManagedOutgoingMediaBlocks({
      assertCurrent: params.assertCurrent,
      abortSignal: params.abortSignal,
      sessionKey: params.sessionKey,
      ...(params.agentId ? { agentId: params.agentId } : {}),
      items: prepareOutgoingMediaFromReplyPayload(payload, metadataSource),
      localRoots: params.managedMediaLocalRoots,
      mediaAccess: params.mediaAccess,
      continueOnPrepareError: true,
      onPrepared: (item, blocks) => {
        for (const url of [item.url, ...(sourceMedia.get(item.url.trim()) ?? [])]) {
          mediaBySource.set(normalizeMediaReferenceForComparison(url), blocks);
        }
      },
      onPrepareError: (error) => {
        params.onManagedMediaPrepareError?.(error.message);
      },
    });
    if (payload.audioAsVoice === true) {
      for (const block of mediaBlocks) {
        if (block.type === "audio") {
          block.isVoiceNote = true;
        }
      }
    }
    const failureSources = getReplyPayloadMetadata(payload)?.assistantMediaFailureSources;
    const failureBlocks = mediaFailures.map((failure) => {
      const block = buildManagedMediaFailureBlock(failure);
      const source = failureSources?.get(failure);
      if (source && failure.code === "unsupported-format") {
        const key = normalizeMediaReferenceForComparison(source);
        mediaBySource.set(key, [...(mediaBySource.get(key) ?? []), block]);
      }
      return block;
    });
    const mediaContent = [...mediaBlocks, ...failureBlocks];
    content.push(...mediaContent);
    persistedContent.push(...mediaContent);
  }

  const assistantContent =
    content.length > 0
      ? content.map((block) =>
          Array.isArray(block)
            ? {
                type: "text",
                text: block.length === 1 ? block[0] : combineNonStreamingReplyParts(block),
              }
            : block,
        )
      : strippedTextPayloadCount > 0
        ? [{ type: "text", text: "" }]
        : undefined;
  return {
    assistantContent,
    ...(mediaBySource.size > 0 ? { mediaBySource } : {}),
    ...(preservedDeliveryCaptions.size > 0 ? { preservedDeliveryCaptions } : {}),
    ...(deliveryCaptionEdited ? { deliveryCaptionEdited: true as const } : {}),
    ...(deliveryCaptionEdit ? { deliveryCaptionEdit } : {}),
    persistedAssistantContent:
      persistedContent.length > 0
        ? persistedContent
        : strippedTextPayloadCount > 0
          ? [{ type: "text", text: "" }]
          : undefined,
  };
}

function isManagedOutgoingMediaUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) {
    return false;
  }
  try {
    const parsed = new URL(value, "http://localhost");
    return parsed.pathname.startsWith(MANAGED_OUTGOING_MEDIA_PATH_PREFIX);
  } catch {
    return false;
  }
}

function hasManagedOutgoingMediaBlock(
  block: AssistantDisplayContentBlock,
  includeAttachmentBlockUrls = false,
): boolean {
  const attachment = block?.type === "attachment" ? asOptionalRecord(block.attachment) : undefined;
  return (
    ((block?.type === "image" ||
      block?.type === "audio" ||
      block?.type === "video" ||
      (includeAttachmentBlockUrls && Boolean(attachment))) &&
      (isManagedOutgoingMediaUrl(block.url) || isManagedOutgoingMediaUrl(block.openUrl))) ||
    isManagedOutgoingMediaUrl(attachment?.url)
  );
}

export function stripManagedOutgoingAssistantContentBlocks(
  content: readonly AssistantDisplayContentBlock[] | undefined,
): AssistantDisplayContentBlock[] | undefined {
  const filtered = content?.filter((block) => !hasManagedOutgoingMediaBlock(block, true));
  return filtered?.length ? filtered : undefined;
}

export function hasAssistantDisplayMediaContent(
  content: readonly AssistantDisplayContentBlock[] | undefined,
): boolean {
  return Boolean(content?.some((block) => block?.type !== "text"));
}

export function hasVisibleAssistantFinalMessage(
  message: Record<string, unknown> | undefined,
): boolean {
  if (!message) {
    return false;
  }
  if (typeof message.text === "string" && message.text.trim()) {
    return true;
  }
  const content = Array.isArray(message.content) ? message.content : [];
  return content.some((block) => {
    if (!block || typeof block !== "object") {
      return false;
    }
    const record = block as Record<string, unknown>;
    if (record.type === "text") {
      return typeof record.text === "string" && record.text.trim().length > 0;
    }
    return true;
  });
}

export function hasManagedOutgoingAssistantContent(
  content: readonly AssistantDisplayContentBlock[] | undefined,
): boolean {
  return Boolean(content?.some((block) => hasManagedOutgoingMediaBlock(block)));
}
