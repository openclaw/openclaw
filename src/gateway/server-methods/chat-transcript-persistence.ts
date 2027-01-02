import { isDeepStrictEqual } from "node:util";
import {
  asOptionalObjectRecord,
  asOptionalRecord as transcriptEventRecord,
} from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  getReplyPayloadMetadata,
  type ReplyPayloadDeliveryHookTextEdit,
} from "../../auto-reply/reply-payload.js";
import {
  publishTranscriptUpdate,
  type SessionTranscriptRuntimeTarget,
  type SessionTranscriptWriteScope,
  type TranscriptEvent,
} from "../../config/sessions/session-accessor.js";
import {
  applySessionEntryOperation,
  applySessionEntryTargetOperation,
} from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { CapturedSessionEntryReadSource } from "../../config/sessions/session-entry-read-source.types.js";
import { rewritePreparedAssistantTranscriptMessageForRun } from "../../config/sessions/session-message-rewrite.js";
import { withPreparedTranscriptCorrection } from "../../config/sessions/session-transcript-correction.js";
import { withSessionTranscriptHydrationCaller } from "../../config/sessions/session-transcript-hydration-caller.js";
import { withoutSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import type { SessionLifecycleRevisionExpectation } from "../../config/sessions/session-transcript-turn-lifecycle.types.js";
import {
  isTemporaryStorageFailure,
  saveWhenStorageAllows,
} from "../../config/sessions/storage-wait.js";
import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import { resolveMirroredTranscriptText } from "../../config/sessions/transcript-mirror.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { getGatewayRestartDrainSignal } from "../../process/gateway-work-admission.js";
import {
  ASSISTANT_DISPLAY_CONTENT_FIELD,
  readAssistantDisplayContent,
} from "../../shared/assistant-display-content.js";
import {
  extractAssistantPhaseText,
  isAssistantTextContentBlockType,
  parseAssistantTextSignature,
  readAssistantTextBlocksForPhase,
} from "../../shared/chat-message-content.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import {
  ABORTED_PARTIAL_PERSISTENCE_WARNING,
  abortedPartialPersistenceError,
  type AbortedPartialSnapshot,
} from "./chat-aborted-partial.js";
import {
  appendCaptionUsage,
  findAssistantCaptionBlocks,
  findBoundaryAnchoredIndex,
  hasBoundaryAnchoredText,
  hasExactDisplayBlockOrLine,
  prependCaptionPrefix,
  reconstructEditedInlineMediaSlots,
  withPreservedPhaseTextSignature,
} from "./chat-assistant-caption.js";
import {
  extractAssistantDisplayText,
  hasManagedOutgoingAssistantContent,
  sanitizeAssistantDisplayText,
  type AssistantDisplayContentBlock,
  type AssistantDisplayMediaBySource,
} from "./chat-assistant-content.js";
import { appendInjectedAssistantMessageToTranscript } from "./chat-transcript-inject.js";

type AssistantTranscriptScopeParams = {
  sessionId: string;
  storePath: string | undefined;
  sessionKey: string;
  agentId?: string;
};

export type ResolvedAssistantTranscriptScope = SessionTranscriptWriteScope & {
  sessionId: string;
  sessionKey: string;
};

export type SourceReplyContentState = {
  broadcastContent: AssistantDisplayContentBlock[];
  persistedContent: AssistantDisplayContentBlock[];
  mediaBySource?: AssistantDisplayMediaBySource;
  deliveryCaptionEdited?: true;
  deliveryCaptionEdit?: Readonly<ReplyPayloadDeliveryHookTextEdit>;
  hasManagedOutgoingContent: boolean;
  backedManagedOutgoingContent: boolean;
};

export type SourceReplyTranscriptMirror = {
  idempotencyKey: string;
  metadata: NonNullable<ReturnType<typeof getReplyPayloadMetadata>>["sourceReplyTranscriptMirror"];
};

export type SourceReplyTranscriptRewrite = SourceReplyTranscriptMirror & {
  state: SourceReplyContentState;
};

function mergeAssistantDisplayContent(
  modelContent: AssistantDisplayContentBlock[],
  preparedDisplayContent: AssistantDisplayContentBlock[],
  retainedCommentary: ReadonlySet<unknown>,
  preservedDeliveryCaptions: ReadonlySet<unknown> = new Set(),
): AssistantDisplayContentBlock[] {
  const remainingDisplayContent = [...preparedDisplayContent];
  const content: AssistantDisplayContentBlock[] = [];
  for (const block of modelContent) {
    if (
      !isAssistantTextContentBlockType(block.type) ||
      typeof block.text !== "string" ||
      retainedCommentary.has(block)
    ) {
      content.push(block);
      continue;
    }
    const isPreserved = preservedDeliveryCaptions.has(block);
    const matchingTextIndex = remainingDisplayContent.findIndex((candidate) =>
      isPreserved
        ? candidate === block
        : !preservedDeliveryCaptions.has(candidate) &&
          isAssistantTextContentBlockType(candidate.type) &&
          candidate.text === block.text,
    );
    if (matchingTextIndex < 0) {
      content.push(block);
      continue;
    }
    const nextTextOffset = remainingDisplayContent
      .slice(matchingTextIndex + 1)
      .findIndex((candidate) => isAssistantTextContentBlockType(candidate.type));
    const segmentEnd =
      nextTextOffset < 0 ? remainingDisplayContent.length : matchingTextIndex + nextTextOffset + 1;
    content.push(...remainingDisplayContent.splice(0, segmentEnd));
  }
  content.push(...remainingDisplayContent);
  return content;
}

export function splitAssistantMediaText(
  text: string,
  mediaFor: (source: string) => readonly AssistantDisplayContentBlock[] | undefined,
) {
  const isUnsupportedFile = (source: string) => {
    const group = mediaFor(source);
    return (
      group !== undefined &&
      group.length > 0 &&
      group.every(
        (media) =>
          media.type === "attachment_error" &&
          transcriptEventRecord(media.attachment)?.code === "unsupported-format",
      )
    );
  };
  const kept: string[] = [];
  const parsed = splitMediaFromOutput(text);
  if (
    !parsed.segments?.some((segment) => segment.type === "media" && isUnsupportedFile(segment.url))
  ) {
    return { parsed, segments: parsed.segments, kept };
  }
  const { segments } = splitMediaFromOutput(text, {
    keepFileLink: (destination) => {
      const keep = isUnsupportedFile(destination);
      if (keep) {
        kept.push(destination);
      }
      return keep;
    },
  });
  return { parsed, segments, kept };
}

const FINAL_DISPLAY_TEXT_SIGNATURE = JSON.stringify({ v: 1, phase: "final_answer" });

function readAssistantAnswerBlocks(message: Record<string, unknown>) {
  const final = readAssistantTextBlocksForPhase(message, "final_answer");
  return final.length ? final : readAssistantTextBlocksForPhase(message);
}

type AssistantDisplayTextBlock = AssistantDisplayContentBlock & {
  type: string;
  text: string;
  textSignature?: unknown;
};

function isAssistantDisplayTextBlock(
  block: AssistantDisplayContentBlock,
): block is AssistantDisplayTextBlock {
  return isAssistantTextContentBlockType(block.type) && typeof block.text === "string";
}

function prepareOwnedTtsDisplayText(
  blocks: AssistantDisplayTextBlock[],
  options: {
    signature?: "preserve" | "final_answer";
    keepFileLinks?: (source: AssistantDisplayTextBlock) => boolean;
  },
) {
  const copies = new Map(
    blocks.map((block) => {
      const { textSignature: _textSignature, ...copy } = block;
      copy.type = "text";
      return [block, copy];
    }),
  );
  applyAssistantDeliveryDirectives({ role: "assistant", content: [...copies.values()] });
  const keepFileLinks = options.keepFileLinks;
  for (const [source, block] of copies) {
    const { text } = splitMediaFromOutput(block.text, {
      keepFileLink: keepFileLinks ? () => keepFileLinks(source) : undefined,
    });
    block.text = sanitizeAssistantDisplayText(text, { preserveBoundaries: true }) ?? "";
    const signature =
      options.signature === "preserve"
        ? source.textSignature
        : options.signature
          ? FINAL_DISPLAY_TEXT_SIGNATURE
          : undefined;
    if (typeof signature === "string") {
      Object.assign(block, { textSignature: signature });
    }
  }
  return copies;
}

function copyOwnedTtsProgressDisplay(
  modelContent: AssistantDisplayContentBlock[],
  commentary: ReadonlySet<unknown>,
): AssistantDisplayContentBlock[] {
  let inProgress = false;
  return modelContent.flatMap((block) => {
    if (isAssistantTextContentBlockType(block.type)) {
      inProgress = commentary.has(block);
      return inProgress ? [block] : [];
    }
    return block.type === "thinking" ||
      block.type === "toolCall" ||
      (inProgress && hasManagedOutgoingAssistantContent([block]))
      ? [block]
      : [];
  });
}

function mergeOwnedTtsSupplementDisplay(
  message: Record<string, unknown>,
  previousDisplay: AssistantDisplayContentBlock[] | undefined,
  modelContent: AssistantDisplayContentBlock[],
  supplement: AssistantDisplayContentBlock[],
): AssistantDisplayContentBlock[] {
  const projected = { ...message, content: previousDisplay ?? modelContent };
  const signedProgress = readAssistantTextBlocksForPhase(projected, "commentary").filter(
    (block) => parseAssistantTextSignature(block)?.phase === "commentary",
  );
  const commentary = new Set<unknown>(signedProgress);
  const hasSignedCommentary = commentary.size > 0;
  const content = previousDisplay
    ? [...previousDisplay]
    : copyOwnedTtsProgressDisplay(modelContent, commentary);
  const priorAnswer = previousDisplay
    ? readAssistantAnswerBlocks(projected).filter(isAssistantDisplayTextBlock)
    : [];
  const needsFinalDisplayPhase =
    hasSignedCommentary ||
    priorAnswer.some((block) => parseAssistantTextSignature(block)?.phase === "final_answer");
  const keepPreparedAnswerLinks = (block: AssistantDisplayTextBlock) =>
    !hasSignedCommentary || !modelContent.some((raw) => isDeepStrictEqual(raw, block));
  const cleanedPrior = prepareOwnedTtsDisplayText(priorAnswer, {
    signature: "preserve",
    keepFileLinks: keepPreparedAnswerLinks,
  });
  let hasAnswer = Boolean(extractAssistantDisplayText([...cleanedPrior.values()])?.trim());
  if (!hasAnswer && previousDisplay && needsFinalDisplayPhase) {
    const afterProgress = content.findLastIndex((block) => commentary.has(block)) + 1;
    const captions = content
      .slice(afterProgress)
      .filter(isAssistantDisplayTextBlock)
      .filter((block) => !parseAssistantTextSignature(block)?.phase);
    const prepared = prepareOwnedTtsDisplayText(captions, {
      signature: "final_answer",
      keepFileLinks: keepPreparedAnswerLinks,
    });
    for (const [source, block] of prepared) {
      cleanedPrior.set(source, block);
    }
    hasAnswer = Boolean(extractAssistantDisplayText([...prepared.values()])?.trim());
  }
  if (!hasAnswer) {
    const authored = readAssistantAnswerBlocks(message).filter(isAssistantDisplayTextBlock);
    const keepFinalPhase =
      needsFinalDisplayPhase ||
      authored.some((block) => parseAssistantTextSignature(block)?.phase === "final_answer");
    const prepared = prepareOwnedTtsDisplayText(authored, {
      signature: keepFinalPhase ? "final_answer" : undefined,
    });
    const answer = [...prepared.values()].filter((block) => block.text);
    content.push(...answer);
    hasAnswer = answer.length > 0;
  }
  for (const candidate of supplement) {
    if (hasAnswer && candidate.type === "text") {
      continue;
    }
    const block =
      needsFinalDisplayPhase && candidate.type === "text"
        ? { ...candidate, textSignature: FINAL_DISPLAY_TEXT_SIGNATURE }
        : candidate;
    if (
      !content.some(
        (prior) =>
          prior.type === block.type &&
          ((typeof block.artifactId === "string" && prior.artifactId === block.artifactId) ||
            (typeof block.url === "string" && prior.url === block.url) ||
            isDeepStrictEqual(prior, block)),
      )
    ) {
      content.push(block);
    }
  }
  const preparedProgress = prepareOwnedTtsDisplayText(signedProgress, {
    signature: "preserve",
    keepFileLinks: previousDisplay ? () => true : undefined,
  });
  return content.map((block) =>
    isAssistantDisplayTextBlock(block)
      ? (cleanedPrior.get(block) ?? preparedProgress.get(block) ?? block)
      : block,
  );
}

const DISPLAY_MEDIA_BLOCK_TYPES = new Set([
  "image",
  "audio",
  "video",
  "attachment",
  "attachment_error",
  "openclaw_pairing_qr",
]);

function finalizePhasedAssistantDisplayContent(
  blocks: AssistantDisplayContentBlock[],
  commentaryOwnedBlocks: ReadonlySet<unknown>,
): AssistantDisplayContentBlock[] {
  const hasExplicitPhasedText = blocks.some(
    (block) =>
      isAssistantTextContentBlockType(block.type) &&
      Boolean(parseAssistantTextSignature(block)?.phase),
  );
  if (!hasExplicitPhasedText) {
    return blocks;
  }
  const finalized: AssistantDisplayContentBlock[] = [];
  let inOpenCommentary = false;
  for (const block of blocks) {
    if (isAssistantTextContentBlockType(block.type)) {
      const signature = parseAssistantTextSignature(block);
      if (commentaryOwnedBlocks.has(block) || signature?.phase === "commentary") {
        inOpenCommentary = true;
        finalized.push(block);
        continue;
      }
      inOpenCommentary = false;
      if (signature?.phase) {
        finalized.push(block);
      } else {
        finalized.push({
          ...block,
          textSignature: signature?.id
            ? JSON.stringify({ v: 1, id: signature.id, phase: "final_answer" })
            : FINAL_DISPLAY_TEXT_SIGNATURE,
        });
      }
      continue;
    }
    if (
      inOpenCommentary &&
      !commentaryOwnedBlocks.has(block) &&
      typeof block.type === "string" &&
      DISPLAY_MEDIA_BLOCK_TYPES.has(block.type)
    ) {
      finalized.push({ type: "text", text: "", textSignature: FINAL_DISPLAY_TEXT_SIGNATURE });
      inOpenCommentary = false;
    }
    finalized.push(block);
  }
  return finalized;
}

export function buildAssistantDisplayRewrite(params: {
  message: Record<string, unknown>;
  displayContent: AssistantDisplayContentBlock[];
  mediaBySource?: AssistantDisplayMediaBySource;
  preservedDeliveryCaptions?: ReadonlySet<AssistantDisplayContentBlock>;
  deliveryCaptionEdited?: boolean;
  deliveryCaptionEdit?: Readonly<ReplyPayloadDeliveryHookTextEdit>;
  responsePrefix?: string;
  responseUsageLine?: string;
  managedMediaUrls?: readonly string[];
  retainOriginalText?: true;
  ttsSupplement?: boolean;
}): Record<string, unknown> {
  const previousDisplay = Array.isArray(params.message[ASSISTANT_DISPLAY_CONTENT_FIELD])
    ? readAssistantDisplayContent(params.message)
    : undefined;
  const previousMedia = transcriptEventRecord(params.message.openclawDelivery)?.mediaUrls;
  const managedMediaUrls = previousDisplay
    ? [...filterStringEntries(previousMedia), ...(params.managedMediaUrls ?? [])]
    : params.managedMediaUrls;
  const preparedBlocks = new Map<AssistantDisplayContentBlock, AssistantDisplayContentBlock>();
  const prepared = applyAssistantDeliveryDirectives(
    {
      ...params.message,
      content: params.displayContent.flatMap((block) => {
        const record = transcriptEventRecord(block);
        if (!record) {
          return [];
        }
        const preparedBlock = Object.assign({}, record);
        preparedBlocks.set(block, preparedBlock);
        return [preparedBlock];
      }),
    },
    { managedMediaUrls },
  );
  const modelContent: AssistantDisplayContentBlock[] = Array.isArray(params.message.content)
    ? params.message.content.filter(
        (block): block is AssistantDisplayContentBlock =>
          transcriptEventRecord(block) !== undefined,
      )
    : typeof params.message.content === "string"
      ? [{ type: "text", text: params.message.content }]
      : [];
  if (params.ttsSupplement) {
    return {
      ...prepared,
      content: params.message.content,
      [ASSISTANT_DISPLAY_CONTENT_FIELD]: mergeOwnedTtsSupplementDisplay(
        params.message,
        previousDisplay,
        modelContent,
        prepared.content,
      ),
    };
  }
  const authoredText = extractAssistantPhaseText(params.message);
  const hasMediaDisplay =
    Boolean(params.mediaBySource?.size) ||
    prepared.content.some(
      (block) =>
        typeof block.type === "string" &&
        !isAssistantTextContentBlockType(block.type) &&
        block.type !== "thinking" &&
        block.type !== "toolCall",
    );
  const deliveryCaptionEdited = params.deliveryCaptionEdited === true;
  const isCanonicalMediaEnrichment =
    !deliveryCaptionEdited &&
    !isTranscriptOnlyOpenClawAssistantMessage(params.message) &&
    hasMediaDisplay;
  let original = previousDisplay ?? modelContent;
  const previousCommentaryOwned = new Set<unknown>();
  if (
    previousDisplay &&
    !deliveryCaptionEdited &&
    (isCanonicalMediaEnrichment || (authoredText && params.mediaBySource?.size))
  ) {
    const finalSource = Array.isArray(params.message.content)
      ? params.message
      : { ...params.message, content: modelContent };
    const sourceCommentary = new Set<unknown>(
      readAssistantTextBlocksForPhase(finalSource, "commentary"),
    );
    const finalText = modelContent.filter(
      (block) =>
        isAssistantTextContentBlockType(block.type) &&
        typeof block.text === "string" &&
        !sourceCommentary.has(block) &&
        block.text.trim().length > 0,
    );
    const previousCommentary = new Set<unknown>(
      readAssistantTextBlocksForPhase(
        { ...params.message, content: previousDisplay },
        "commentary",
      ),
    );
    let inPreviousCommentary = false;
    let restored = false;
    original = previousDisplay.flatMap((block) => {
      if (isAssistantTextContentBlockType(block.type)) {
        if (previousCommentary.has(block)) {
          inPreviousCommentary = true;
          previousCommentaryOwned.add(block);
          return [block];
        }
        inPreviousCommentary = false;
        const replacement = restored ? [] : finalText;
        restored = true;
        return replacement;
      }
      if (inPreviousCommentary) {
        previousCommentaryOwned.add(block);
      }
      return [block];
    });
  } else if (previousDisplay) {
    const previousCommentary = new Set<unknown>(
      readAssistantTextBlocksForPhase(
        { ...params.message, content: previousDisplay },
        "commentary",
      ),
    );
    let inPreviousCommentary = false;
    for (const block of previousDisplay) {
      if (isAssistantTextContentBlockType(block.type)) {
        inPreviousCommentary = previousCommentary.has(block);
        if (inPreviousCommentary) {
          previousCommentaryOwned.add(block);
        }
      } else if (inPreviousCommentary) {
        previousCommentaryOwned.add(block);
      }
    }
  }
  const commentaryBlocks = readAssistantTextBlocksForPhase(
    { ...params.message, content: original },
    "commentary",
  );
  const commentaryOwnedBlocks = new Set<unknown>([...commentaryBlocks, ...previousCommentaryOwned]);
  const mediaSourceBlocks = new Set<AssistantDisplayContentBlock>();
  for (const group of params.mediaBySource?.values() ?? []) {
    for (const sourceBlock of group) {
      const media = preparedBlocks.get(sourceBlock);
      if (media) {
        mediaSourceBlocks.add(media);
      }
    }
  }
  const preservedDeliveryCaptionBlocks = new Set<AssistantDisplayContentBlock>();
  for (const sourceBlock of params.preservedDeliveryCaptions ?? []) {
    const captionBlock = preparedBlocks.get(sourceBlock);
    if (captionBlock) {
      preservedDeliveryCaptionBlocks.add(captionBlock);
    }
  }
  const excludedCaptionBlocks = new Set<AssistantDisplayContentBlock>([
    ...mediaSourceBlocks,
    ...preservedDeliveryCaptionBlocks,
  ]);
  const nativeMirror = Boolean(
    readNonBlankString(transcriptEventRecord(params.message["__openclaw"])?.externalId),
  );
  const emptyCaptions: ReturnType<typeof findAssistantCaptionBlocks> = {
    blocks: [],
    prefix: "",
    usage: "",
  };
  const matchCaption = (preserveTrailingWhitespace: boolean) => {
    const caption = authoredText
      ? sanitizeAssistantDisplayText(
          splitMediaFromOutput(authoredText, { preserveTrailingWhitespace }).text,
        )
      : undefined;
    return isCanonicalMediaEnrichment || caption
      ? findAssistantCaptionBlocks({
          content: prepared.content,
          caption,
          nativeMirror,
          responsePrefix: params.responsePrefix,
          usageLine: params.responseUsageLine,
          canonicalMedia: isCanonicalMediaEnrichment,
          excludedBlocks: excludedCaptionBlocks,
        })
      : emptyCaptions;
  };
  const preparedCaption = deliveryCaptionEdited
    ? emptyCaptions
    : isCanonicalMediaEnrichment || params.mediaBySource?.size
      ? matchCaption(false)
      : undefined;
  const captions =
    preparedCaption &&
    !preparedCaption.blocks.length &&
    !isCanonicalMediaEnrichment &&
    !deliveryCaptionEdited
      ? matchCaption(true)
      : (preparedCaption ?? emptyCaptions);
  const matchingCaptions = captions.blocks;
  const retainOriginalText =
    !deliveryCaptionEdited &&
    (params.retainOriginalText || isCanonicalMediaEnrichment || matchingCaptions.length > 0);
  const content: AssistantDisplayContentBlock[] = [];
  const seenText = new Set<string>();
  const consumedDisplay = new Set<AssistantDisplayContentBlock>(matchingCaptions);
  for (const block of original) {
    if (
      commentaryOwnedBlocks.has(block) ||
      block.type === "thinking" ||
      block.type === "toolCall"
    ) {
      content.push(block);
      continue;
    }
    if (deliveryCaptionEdited) {
      continue;
    }
    let parsedMedia: ReturnType<typeof splitMediaFromOutput> | undefined;
    if (
      isAssistantTextContentBlockType(block.type) &&
      typeof block.text === "string" &&
      params.mediaBySource
    ) {
      const mediaBySource = params.mediaBySource;
      const split = splitAssistantMediaText(block.text, (source) =>
        mediaBySource.get(normalizeMediaReferenceForComparison(source)),
      );
      const parsed = split.parsed;
      parsedMedia = parsed;
      const segments = split.segments ?? [];
      const visibleText = sanitizeAssistantDisplayText(parsed.text);
      const hasManagedSlot = (parsed.segments ?? []).some(
        (segment) =>
          segment.type === "media" &&
          params.mediaBySource?.has(normalizeMediaReferenceForComparison(segment.url)),
      );
      const matchingText = prepared.content.filter(
        (candidate) =>
          isAssistantTextContentBlockType(candidate.type) &&
          typeof candidate.text === "string" &&
          candidate.openclawStatusNotice !== true &&
          !excludedCaptionBlocks.has(candidate) &&
          sanitizeAssistantDisplayText(candidate.text) === visibleText,
      );
      if (hasManagedSlot && (retainOriginalText || matchingText.length > 0 || !visibleText)) {
        for (const segment of segments) {
          if (segment.type === "media") {
            const group = params.mediaBySource.get(
              normalizeMediaReferenceForComparison(segment.url),
            );
            for (const sourceBlock of group ?? []) {
              const media = preparedBlocks.get(sourceBlock);
              if (media && !consumedDisplay.has(media)) {
                content.push(media);
                consumedDisplay.add(media);
              }
            }
          } else {
            const text = sanitizeAssistantDisplayText(segment.text, { preserveBoundaries: true });
            if (text) {
              content.push(withPreservedPhaseTextSignature(block, text));
            }
          }
        }
        for (const source of split.kept) {
          for (const sourceBlock of mediaBySource.get(
            normalizeMediaReferenceForComparison(source),
          ) ?? []) {
            const media = preparedBlocks.get(sourceBlock);
            if (media) {
              consumedDisplay.add(media);
            }
          }
        }
        seenText.add(parsed.text);
        matchingText.forEach((candidate) => consumedDisplay.add(candidate));
        continue;
      }
    }
    if (
      !isAssistantTextContentBlockType(block.type) ||
      typeof block.text !== "string" ||
      (!retainOriginalText &&
        !prepared.content.some(
          (candidate) =>
            !excludedCaptionBlocks.has(candidate) &&
            isAssistantTextContentBlockType(candidate.type) &&
            candidate.text === block.text,
        ))
    ) {
      continue;
    }
    const splitText = (parsedMedia ?? splitMediaFromOutput(block.text)).text;
    const text = sanitizeAssistantDisplayText(splitText, {
      preserveBoundaries: true,
    });
    if (text) {
      if (text === block.text) {
        content.push(block);
      } else {
        content.push(withPreservedPhaseTextSignature(block, text));
      }
      seenText.add(text);
    } else if (previousDisplay) {
      content.push({ ...block, text: "" });
    }
  }
  const captionDecorationExcluded = new Set<unknown>([
    ...commentaryOwnedBlocks,
    ...excludedCaptionBlocks,
  ]);
  if (deliveryCaptionEdited) {
    const editablePreparedTexts = prepared.content.filter(
      (candidate): candidate is AssistantDisplayTextBlock =>
        isAssistantDisplayTextBlock(candidate) &&
        candidate.text.trim().length > 0 &&
        candidate.openclawStatusNotice !== true &&
        !excludedCaptionBlocks.has(candidate) &&
        !consumedDisplay.has(candidate),
    );
    if (editablePreparedTexts.length === 1) {
      const editedBlock = editablePreparedTexts[0]!;
      const finalSource = Array.isArray(params.message.content)
        ? params.message
        : { ...params.message, content: modelContent };
      const sourceCommentary = new Set<unknown>(
        readAssistantTextBlocksForPhase(finalSource, "commentary"),
      );
      const authoredSlotBlocks = modelContent.filter(
        (block): block is AssistantDisplayTextBlock =>
          isAssistantDisplayTextBlock(block) && !sourceCommentary.has(block),
      );
      const mediaBySource = params.mediaBySource;
      const edit = params.deliveryCaptionEdit;
      const originalDelivered = edit
        ? (sanitizeAssistantDisplayText(edit.originalText)?.trim() ?? "")
        : "";
      const hasRecordedAdditiveWrap = Boolean(
        edit && (edit.prependedPrefix !== undefined || edit.appendedSuffix !== undefined),
      );
      let additiveMatchPos = -1;
      if (originalDelivered.length > 0) {
        if (hasRecordedAdditiveWrap) {
          const expectedPrefixText = edit?.prependedPrefix ?? "";
          const expectedSuffixText = edit?.appendedSuffix ?? "";
          if (
            editedBlock.text.startsWith(expectedPrefixText) &&
            editedBlock.text.endsWith(expectedSuffixText)
          ) {
            const candidateStart = expectedPrefixText.length;
            const candidateEnd = editedBlock.text.length - expectedSuffixText.length;
            if (
              candidateEnd >= candidateStart &&
              editedBlock.text.slice(candidateStart, candidateEnd).trim() === originalDelivered
            ) {
              additiveMatchPos = editedBlock.text.indexOf(originalDelivered, candidateStart);
            }
          }
        }
        if (additiveMatchPos < 0) {
          additiveMatchPos = findBoundaryAnchoredIndex(editedBlock.text, originalDelivered, 0);
        }
      }
      if (additiveMatchPos >= 0 && authoredSlotBlocks.length > 0) {
        const addedPrefix = editedBlock.text.slice(0, additiveMatchPos);
        const addedSuffix = editedBlock.text.slice(additiveMatchPos + originalDelivered.length);
        let placedAnyMedia = false;
        let firstSavedTextIndex = -1;
        for (const authoredBlock of authoredSlotBlocks) {
          if (mediaBySource?.size) {
            const split = splitAssistantMediaText(authoredBlock.text, (source) =>
              mediaBySource.get(normalizeMediaReferenceForComparison(source)),
            );
            const hasManagedSlot = (split.parsed.segments ?? []).some(
              (segment) =>
                segment.type === "media" &&
                mediaBySource.has(normalizeMediaReferenceForComparison(segment.url)),
            );
            if (hasManagedSlot) {
              for (const segment of split.segments ?? []) {
                if (segment.type === "media") {
                  const group = mediaBySource.get(
                    normalizeMediaReferenceForComparison(segment.url),
                  );
                  for (const sourceBlock of group ?? []) {
                    const media = preparedBlocks.get(sourceBlock);
                    if (media && !consumedDisplay.has(media)) {
                      content.push(media);
                      consumedDisplay.add(media);
                      placedAnyMedia = true;
                    }
                  }
                } else {
                  const segmentText = sanitizeAssistantDisplayText(segment.text, {
                    preserveBoundaries: true,
                  });
                  if (segmentText) {
                    if (firstSavedTextIndex < 0) {
                      firstSavedTextIndex = content.length;
                    }
                    content.push(withPreservedPhaseTextSignature(authoredBlock, segmentText));
                    seenText.add(segmentText);
                  }
                }
              }
              for (const source of split.kept) {
                for (const sourceBlock of mediaBySource.get(
                  normalizeMediaReferenceForComparison(source),
                ) ?? []) {
                  const media = preparedBlocks.get(sourceBlock);
                  if (media) {
                    consumedDisplay.add(media);
                  }
                }
              }
              continue;
            }
          }
          const plainText = sanitizeAssistantDisplayText(
            splitMediaFromOutput(authoredBlock.text).text,
            { preserveBoundaries: true },
          );
          if (plainText) {
            if (firstSavedTextIndex < 0) {
              firstSavedTextIndex = content.length;
            }
            content.push(
              plainText === authoredBlock.text
                ? authoredBlock
                : withPreservedPhaseTextSignature(authoredBlock, plainText),
            );
            seenText.add(plainText);
            if (!placedAnyMedia && authoredBlock === authoredSlotBlocks[0]) {
              for (const candidate of prepared.content) {
                if (
                  !consumedDisplay.has(candidate) &&
                  !isAssistantTextContentBlockType(candidate.type) &&
                  candidate.type !== "thinking" &&
                  candidate.type !== "toolCall"
                ) {
                  content.push(candidate);
                  consumedDisplay.add(candidate);
                  placedAnyMedia = true;
                }
              }
            }
          }
        }
        consumedDisplay.add(editedBlock);
        const rawPrefix = params.responsePrefix?.trimStart() ?? "";
        const expectedPrefix =
          rawPrefix.trim().length > 0
            ? rawPrefix.endsWith(" ")
              ? rawPrefix
              : `${rawPrefix} `
            : "";
        const restoredResponsePrefix =
          expectedPrefix &&
          originalDelivered.startsWith(expectedPrefix) &&
          !addedPrefix.startsWith(expectedPrefix)
            ? expectedPrefix
            : "";
        if (restoredResponsePrefix) {
          prependCaptionPrefix(content, restoredResponsePrefix, captionDecorationExcluded);
        }
        if (addedPrefix.trim()) {
          if (firstSavedTextIndex >= 0) {
            const firstBlock = content[firstSavedTextIndex];
            if (firstBlock && isAssistantDisplayTextBlock(firstBlock)) {
              content[firstSavedTextIndex] = {
                ...firstBlock,
                text: `${addedPrefix}${firstBlock.text}`,
              };
            }
          } else {
            const insertAt = content.findIndex((block) => !commentaryOwnedBlocks.has(block));
            const prefixBlock = withPreservedPhaseTextSignature(
              authoredSlotBlocks[0]!,
              addedPrefix.trim(),
            );
            if (insertAt >= 0) {
              content.splice(insertAt, 0, prefixBlock);
            } else {
              content.push(prefixBlock);
            }
          }
        }
        const usageLine =
          params.responseUsageLine && params.responseUsageLine.trim().length > 0
            ? params.responseUsageLine
            : "";
        const preparedUsageLine = usageLine.trimEnd();
        const restoredUsageSuffix =
          usageLine &&
          (originalDelivered.endsWith(`\n${usageLine}`) ||
            originalDelivered.endsWith(`\n${preparedUsageLine}`) ||
            originalDelivered === usageLine ||
            originalDelivered === preparedUsageLine) &&
          !hasExactDisplayBlockOrLine(content, usageLine, captionDecorationExcluded)
            ? `\n${usageLine}`
            : "";
        if (restoredUsageSuffix) {
          appendCaptionUsage(content, restoredUsageSuffix, captionDecorationExcluded);
        }
        const trailingAddition = addedSuffix.trim();
        if (
          trailingAddition &&
          !hasExactDisplayBlockOrLine(content, trailingAddition, captionDecorationExcluded)
        ) {
          const isInlineSuffix = !/^\r?\n/.test(addedSuffix);
          let attachedInline = false;
          if (isInlineSuffix) {
            const lastOriginalLine = originalDelivered
              .split("\n")
              .map((line) => line.trim())
              .findLast((line) => line.length > 0);
            if (lastOriginalLine) {
              for (let idx = content.length - 1; idx >= 0; idx -= 1) {
                const block = content[idx];
                if (
                  !block ||
                  captionDecorationExcluded.has(block) ||
                  !isAssistantDisplayTextBlock(block)
                ) {
                  continue;
                }
                const trimmedEnd = block.text.trimEnd();
                if (trimmedEnd.endsWith(lastOriginalLine)) {
                  const trailingWs = block.text.slice(trimmedEnd.length);
                  content[idx] = {
                    ...block,
                    text: `${trimmedEnd}${addedSuffix}${trailingWs}`,
                  };
                  attachedInline = true;
                  break;
                }
              }
            }
          }
          if (!attachedInline) {
            const tailSource = authoredSlotBlocks.at(-1)!;
            content.push(withPreservedPhaseTextSignature(tailSource, trailingAddition));
            seenText.add(trailingAddition);
          }
        }
      } else {
        let matchedAuthoredBlock: AssistantDisplayTextBlock | undefined;
        let intactAuthoredCaption = false;
        const explicitTrailingSuffix =
          edit?.appendedSuffix && editedBlock.text.endsWith(edit.appendedSuffix)
            ? edit.appendedSuffix
            : undefined;
        if (mediaBySource?.size) {
          for (const authoredBlock of authoredSlotBlocks) {
            const split = splitAssistantMediaText(authoredBlock.text, (source) =>
              mediaBySource.get(normalizeMediaReferenceForComparison(source)),
            );
            const authoredCaption = sanitizeAssistantDisplayText(split.parsed.text);
            const reconstructed = reconstructEditedInlineMediaSlots({
              segments: split.segments ?? [],
              authoredText: authoredCaption,
              editedText: editedBlock.text,
              explicitTrailingSuffix,
              sourceBlock: authoredBlock,
              resolveMedia: (source) => {
                const group = mediaBySource.get(normalizeMediaReferenceForComparison(source));
                const available: AssistantDisplayContentBlock[] = [];
                for (const sourceBlock of group ?? []) {
                  const media = preparedBlocks.get(sourceBlock);
                  if (media && !consumedDisplay.has(media)) {
                    available.push(media);
                  }
                }
                return available;
              },
            });
            if (!reconstructed) {
              continue;
            }
            matchedAuthoredBlock = authoredBlock;
            intactAuthoredCaption = Boolean(
              authoredCaption && hasBoundaryAnchoredText(editedBlock.text, authoredCaption),
            );
            content.push(...reconstructed.blocks);
            consumedDisplay.add(editedBlock);
            for (const media of reconstructed.placedMedia) {
              consumedDisplay.add(media);
            }
            for (const source of split.kept) {
              for (const sourceBlock of mediaBySource.get(
                normalizeMediaReferenceForComparison(source),
              ) ?? []) {
                const media = preparedBlocks.get(sourceBlock);
                if (media) {
                  consumedDisplay.add(media);
                }
              }
            }
            break;
          }
        }
        if (!matchedAuthoredBlock) {
          for (const authoredBlock of authoredSlotBlocks) {
            const authoredCaption = sanitizeAssistantDisplayText(
              splitMediaFromOutput(authoredBlock.text).text,
            );
            if (authoredCaption && hasBoundaryAnchoredText(editedBlock.text, authoredCaption)) {
              matchedAuthoredBlock = authoredBlock;
              intactAuthoredCaption = true;
              content.push(editedBlock);
              seenText.add(editedBlock.text);
              break;
            }
          }
        }
        if (intactAuthoredCaption && matchedAuthoredBlock) {
          for (const extraBlock of authoredSlotBlocks) {
            if (extraBlock === matchedAuthoredBlock) {
              continue;
            }
            const extraText = sanitizeAssistantDisplayText(
              splitMediaFromOutput(extraBlock.text).text,
              { preserveBoundaries: true },
            );
            if (extraText && !hasExactDisplayBlockOrLine([editedBlock], extraText)) {
              content.push(
                extraText === extraBlock.text
                  ? extraBlock
                  : withPreservedPhaseTextSignature(extraBlock, extraText),
              );
              seenText.add(extraText);
            }
          }
        }
      }
    }
  }
  prependCaptionPrefix(content, captions.prefix, captionDecorationExcluded);
  appendCaptionUsage(content, captions.usage, captionDecorationExcluded);
  for (const block of prepared.content) {
    if (
      isAssistantTextContentBlockType(block.type) &&
      typeof block.text === "string" &&
      (!seenText.has(block.text) || preservedDeliveryCaptionBlocks.has(block)) &&
      !consumedDisplay.has(block)
    ) {
      content.push(block);
    }
  }
  return {
    ...prepared,
    content: params.message.content,
    [ASSISTANT_DISPLAY_CONTENT_FIELD]: finalizePhasedAssistantDisplayContent(
      mergeAssistantDisplayContent(
        content,
        prepared.content.filter((block) => !consumedDisplay.has(block)),
        commentaryOwnedBlocks,
        preservedDeliveryCaptionBlocks,
      ),
      commentaryOwnedBlocks,
    ),
  };
}

export function assistantTranscriptScope(
  params: AssistantTranscriptScopeParams,
): ResolvedAssistantTranscriptScope | null {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey || !params.sessionId.trim()) {
    return null;
  }
  return {
    sessionKey,
    sessionId: params.sessionId,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
  };
}

function transcriptEventId(event: TranscriptEvent): string | undefined {
  return readNonBlankString(transcriptEventRecord(event)?.id);
}

function transcriptEventMessage(event: TranscriptEvent): Record<string, unknown> | undefined {
  return transcriptEventRecord(transcriptEventRecord(event)?.message);
}

function transcriptMessageTarget(
  event: TranscriptEvent,
): { messageId: string; message: Record<string, unknown> } | null {
  const message = event ? transcriptEventMessage(event) : undefined;
  const messageId = event ? transcriptEventId(event) : undefined;
  return messageId && message ? { messageId, message } : null;
}

function findAssistantTranscriptMessageByIdempotencyKeyInEvents(
  events: readonly TranscriptEvent[],
  idempotencyKey: string,
): { messageId: string; message: Record<string, unknown> } | null {
  const trimmedIdempotencyKey = idempotencyKey.trim();
  if (!trimmedIdempotencyKey) {
    return null;
  }
  const target = events.findLast((event) => {
    const message = transcriptEventMessage(event);
    return message?.role === "assistant" && message.idempotencyKey === trimmedIdempotencyKey;
  });
  return transcriptMessageTarget(target);
}

function mediaReferenceSet(mediaUrls: readonly string[]) {
  return new Set(
    mediaUrls.map(normalizeMediaReferenceForComparison).filter((value) => value.length > 0),
  );
}

function findAssistantTranscriptMessageByTurnIndexAndMediaInEvents(
  events: readonly TranscriptEvent[],
  params: Parameters<typeof rewriteAssistantTranscriptMessageByTurnIndexAndMedia>[0],
): { messageId: string; message: Record<string, unknown> } | null {
  const expectedMedia = mediaReferenceSet(params.mediaUrls);
  if (
    (expectedMedia.size === 0 && params.rejectedMediaCount === 0) ||
    !Number.isSafeInteger(params.assistantMessageIndex) ||
    params.assistantMessageIndex < 1
  ) {
    return null;
  }
  const target = events.filter((event) => transcriptEventMessage(event)?.role === "assistant")[
    params.assistantMessageIndex - 1
  ];
  const found = transcriptMessageTarget(target);
  const text = found ? extractAssistantPhaseText(found.message) : undefined;
  if (!found || !text) {
    return null;
  }
  const parsed = splitMediaFromOutput(text);
  const actualMedia = mediaReferenceSet(parsed.mediaUrls ?? []);
  const exactMediaMatch =
    actualMedia.size === expectedMedia.size &&
    [...expectedMedia].every((value) => actualMedia.has(value)) &&
    (parsed.rejectedMediaCount ?? 0) === params.rejectedMediaCount;
  return exactMediaMatch ? found : null;
}

function extractAssistantTranscriptText(message: Record<string, unknown>): string | undefined {
  const content = message.content;
  if (!Array.isArray(content)) {
    return undefined;
  }
  const text = content
    .map((value) => {
      const block = asOptionalObjectRecord(value);
      return isAssistantTextContentBlockType(block?.type) && typeof block?.text === "string"
        ? block.text.trim()
        : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
  return text || undefined;
}

function findSourceReplyTranscriptMirrorByMetadataInEvents(
  params: SourceReplyTranscriptMirror & { events: readonly TranscriptEvent[] },
): { messageId: string; message: Record<string, unknown> } | null {
  const byIdempotencyKey = findAssistantTranscriptMessageByIdempotencyKeyInEvents(
    params.events,
    params.idempotencyKey,
  );
  if (
    byIdempotencyKey?.message.provider === "openclaw" &&
    byIdempotencyKey.message.model === "delivery-mirror"
  ) {
    return byIdempotencyKey;
  }
  const expectedText = resolveMirroredTranscriptText({
    text: params.metadata?.text,
    mediaUrls: params.metadata?.mediaUrls,
  });
  if (!expectedText) {
    return null;
  }
  const target = params.events.findLast((event) => {
    const message = transcriptEventMessage(event);
    return (
      typeof transcriptEventId(event) === "string" &&
      message?.role === "assistant" &&
      message.provider === "openclaw" &&
      message.model === "delivery-mirror" &&
      extractAssistantTranscriptText(message) === expectedText
    );
  });
  return transcriptMessageTarget(target);
}

export async function persistAbortedPartials(params: {
  context: { logGateway: { warn: (message: string) => void } };
  snapshots: AbortedPartialSnapshot[];
  missingToolResultText?: string;
}): Promise<string | undefined> {
  let warning: string | undefined;
  for (const snapshot of params.snapshots) {
    try {
      warning = (await persistAbortedPartial({ ...params, snapshot })) ?? warning;
    } catch (error) {
      throw abortedPartialPersistenceError(error, warning);
    }
  }
  return warning;
}

export async function persistAbortedPartial(params: {
  context: { logGateway: { warn: (message: string) => void } };
  snapshot: AbortedPartialSnapshot;
  producerSettled?: true;
  onWaiting?: () => void;
  previousWriterRunId?: string;
  missingToolResultText?: string;
}): Promise<string | undefined> {
  const { snapshot } = params;
  if (!snapshot.ok) {
    throw snapshot.error;
  }
  if (params.missingToolResultText) {
    const [{ SessionManager }, { repairToolUseResultPairing }] = await Promise.all([
      import("../../agents/sessions/session-manager.js"),
      import("../../agents/session-transcript-repair.js"),
    ]);
    const target: SessionTranscriptRuntimeTarget & SessionTranscriptWriteScope = {
      ...snapshot.value,
      expectedWriterRunId: snapshot.runId,
      expectedLifecycleRevision: snapshot.value.expectedLifecycleRevision ?? undefined,
      expectedOwner: {
        lifecycleRevision: snapshot.value.expectedLifecycleRevision ?? undefined,
        activeWriterRunId: snapshot.runId,
      },
    };
    const manager = await withoutSessionTranscriptReadFence(() =>
      withSessionTranscriptHydrationCaller("correction", () => SessionManager.openAsync(target)),
    );
    const messages = manager.buildSessionContext().messages;
    const start = messages.findLastIndex((message) => message.role === "user");
    for (const result of repairToolUseResultPairing(messages.slice(Math.max(0, start)), {
      missingToolResultText: params.missingToolResultText,
    }).added) {
      await manager.appendMessageAsync(result);
    }
    if (!snapshot.value.message.trim()) {
      return undefined;
    }
  }
  let waiting = false;
  const append = async () => {
    const result = await appendInjectedAssistantMessageToTranscript({
      ...snapshot.value,
      abortMeta: {
        ...snapshot.value.abortMeta,
        ...(params.producerSettled ? { producerSettled: true } : {}),
        ...(params.previousWriterRunId ? { previousWriterRunId: params.previousWriterRunId } : {}),
      },
    });
    if (params.producerSettled && isTemporaryStorageFailure(result.cause)) {
      if (!waiting) {
        waiting = true;
        params.context.logGateway.warn(`A stopped reply is waiting to be saved: ${result.error}`);
        params.onWaiting?.();
      }
      throw result.cause;
    }
    return result;
  };
  const appended = await saveWhenStorageAllows(append, getGatewayRestartDrainSignal());
  if (appended.skipped || appended.ok) {
    return undefined;
  }
  const error = `chat.abort transcript append failed: ${appended.error ?? "unknown error"}`;
  params.context.logGateway.warn(error);
  if (snapshot.abortOrigin === "placement-abandon") {
    throw new Error(error);
  }
  return ABORTED_PARTIAL_PERSISTENCE_WARNING;
}

async function touchAssistantTranscriptSessionEntry(
  scope: SessionTranscriptWriteScope,
  readSource?: CapturedSessionEntryReadSource,
): Promise<void> {
  if (!scope.storePath || !scope.sessionKey || !scope.sessionId) {
    return;
  }
  const transcriptMarkerUpdatedAt = Date.now();
  const target = {
    storePath: scope.storePath,
    sessionKey: scope.sessionKey,
    ...(scope.agentId ? { agentId: scope.agentId } : {}),
  };
  const operation = {
    kind: "fields" as const,
    expected: { sessionId: scope.sessionId },
    patch: { updatedAt: transcriptMarkerUpdatedAt },
  };
  if (readSource) {
    await applySessionEntryTargetOperation(
      {
        ...target,
        readSource,
        target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
      },
      operation,
      { result: "none", skipMaintenance: true },
    );
  } else {
    await applySessionEntryOperation(target, operation, { result: "none", skipMaintenance: true });
  }
}

export async function rewriteSourceReplyTranscriptMirrors(params: {
  candidates: readonly SourceReplyTranscriptMirror[];
  requests: readonly SourceReplyTranscriptRewrite[];
  scope: SessionTranscriptWriteScope;
}): Promise<Array<{ messageId: string; request: SourceReplyTranscriptRewrite }>> {
  if (params.requests.length === 0 || params.candidates.length === 0) {
    return [];
  }

  return await withPreparedTranscriptCorrection(params.scope, async (transcript) => {
    const events = await transcript.readEvents();
    const findMirror = (mirror: SourceReplyTranscriptMirror) =>
      findSourceReplyTranscriptMirrorByMetadataInEvents({ ...mirror, events });
    const allowedSourceReplyMirrorIds = new Set<string>();
    for (const candidate of params.candidates) {
      const target = findMirror(candidate);
      if (target) {
        allowedSourceReplyMirrorIds.add(target.messageId);
      }
    }

    const rewriteTargets = params.requests.flatMap((request) => {
      const target = findMirror(request);
      return target ? [{ request, ...target }] : [];
    });
    if (rewriteTargets.length === 0) {
      return [];
    }

    const rewriteTargetIds = new Set(rewriteTargets.map((target) => target.messageId));
    const firstRewriteEntryIndex = events.findIndex((event) => {
      const id = transcriptEventId(event);
      return id ? rewriteTargetIds.has(id) : false;
    });
    const canRewriteSourceReplyMirrors =
      firstRewriteEntryIndex >= 0 &&
      events.slice(firstRewriteEntryIndex).every((event) => {
        const id = transcriptEventId(event);
        return !id || allowedSourceReplyMirrorIds.has(id);
      });
    if (!canRewriteSourceReplyMirrors) {
      return [];
    }

    const replacementsById = new Map(rewriteTargets.map((target) => [target.messageId, target]));
    const rewrittenEvents = events.map((event) => {
      const id = transcriptEventId(event);
      const replacement = id ? replacementsById.get(id) : undefined;
      if (!replacement) {
        return event;
      }
      const message = buildAssistantDisplayRewrite({
        message: {
          ...replacement.message,
          idempotencyKey: replacement.request.idempotencyKey,
        },
        displayContent: replacement.request.state.persistedContent,
        managedMediaUrls: replacement.request.metadata?.mediaUrls,
      });
      return Object.assign({}, event as Record<string, unknown>, {
        message,
      });
    });
    await transcript.replaceEvents(rewrittenEvents);
    return rewriteTargets.map((target) => ({
      messageId: target.messageId,
      request: target.request,
    }));
  });
}

export async function rewriteAssistantTranscriptMessageByIdempotencyKey(params: {
  content: AssistantDisplayContentBlock[];
  mediaBySource?: AssistantDisplayMediaBySource;
  preservedDeliveryCaptions?: ReadonlySet<AssistantDisplayContentBlock>;
  deliveryCaptionEdited?: boolean;
  deliveryCaptionEdit?: Readonly<ReplyPayloadDeliveryHookTextEdit>;
  responsePrefix?: string;
  responseUsageLine?: string;
  idempotencyKey: string;
  managedMediaUrls?: readonly string[];
  ttsSupplement?: boolean;
  scope: SessionTranscriptWriteScope;
}): Promise<{ messageId: string } | null> {
  const idempotencyKey = params.idempotencyKey.trim();
  if (!idempotencyKey || params.content.length === 0) {
    return null;
  }
  return await withPreparedTranscriptCorrection(
    params.scope,
    async (transcript) => {
      const events = await transcript.readEvents();
      const target = findAssistantTranscriptMessageByIdempotencyKeyInEvents(events, idempotencyKey);
      if (!target) {
        return null;
      }
      const rewrittenEvents = events.map((event) =>
        transcriptEventId(event) === target.messageId
          ? Object.assign({}, event as Record<string, unknown>, {
              message: buildAssistantDisplayRewrite({
                message: target.message,
                displayContent: params.content,
                mediaBySource: params.mediaBySource,
                preservedDeliveryCaptions: params.preservedDeliveryCaptions,
                deliveryCaptionEdited: params.deliveryCaptionEdited,
                deliveryCaptionEdit: params.deliveryCaptionEdit,
                responsePrefix: params.responsePrefix,
                responseUsageLine: params.responseUsageLine,
                managedMediaUrls: params.managedMediaUrls,
                ttsSupplement: params.ttsSupplement,
              }),
            })
          : event,
      );
      await transcript.replaceEvents(rewrittenEvents);
      return { messageId: target.messageId };
    },
    undefined,
    idempotencyKey,
  );
}

export async function rewriteAssistantTranscriptMessageByTurnIndexAndMedia(params: {
  afterSeq: number;
  assistantMessageIndex: number;
  content: AssistantDisplayContentBlock[];
  mediaBySource?: AssistantDisplayMediaBySource;
  preservedDeliveryCaptions?: ReadonlySet<AssistantDisplayContentBlock>;
  deliveryCaptionEdited?: boolean;
  deliveryCaptionEdit?: Readonly<ReplyPayloadDeliveryHookTextEdit>;
  responsePrefix?: string;
  responseUsageLine?: string;
  expectedGeneration: string | null;
  mediaUrls: readonly string[];
  rejectedMediaCount: number;
  scope: ResolvedAssistantTranscriptScope;
}): Promise<{ generation: string; messageId: string } | null> {
  if (
    params.content.length === 0 ||
    (params.mediaUrls.length === 0 && params.rejectedMediaCount === 0)
  ) {
    return null;
  }
  return withPreparedTranscriptCorrection(
    params.scope,
    async (transcript) => {
      const initialGenerationMaterialized =
        params.expectedGeneration === null && params.afterSeq === 0;
      if (transcript.generation !== params.expectedGeneration && !initialGenerationMaterialized) {
        return null;
      }
      const events = await transcript.readEvents();
      const target = findAssistantTranscriptMessageByTurnIndexAndMediaInEvents(events, params);
      if (!target) {
        return null;
      }
      const rewrittenMessage = buildAssistantDisplayRewrite({
        message: target.message,
        displayContent: params.content,
        mediaBySource: params.mediaBySource,
        preservedDeliveryCaptions: params.preservedDeliveryCaptions,
        deliveryCaptionEdited: params.deliveryCaptionEdited,
        deliveryCaptionEdit: params.deliveryCaptionEdit,
        responsePrefix: params.responsePrefix,
        responseUsageLine: params.responseUsageLine,
        managedMediaUrls: params.mediaUrls,
        retainOriginalText: true,
      });
      await transcript.replaceEvents(
        events.map((event) =>
          transcriptEventId(event) === target.messageId
            ? Object.assign({}, event as Record<string, unknown>, { message: rewrittenMessage })
            : event,
        ),
      );
      return transcript.generation
        ? { generation: transcript.generation, messageId: target.messageId }
        : null;
    },
    params.afterSeq,
  );
}

export async function enrichAssistantTranscriptMediaForRun(params: {
  content: AssistantDisplayContentBlock[];
  mediaBySource?: AssistantDisplayMediaBySource;
  preservedDeliveryCaptions?: ReadonlySet<AssistantDisplayContentBlock>;
  deliveryCaptionEdited?: boolean;
  deliveryCaptionEdit?: Readonly<ReplyPayloadDeliveryHookTextEdit>;
  responsePrefix?: string;
  responseUsageLine?: string;
  expectedTargetMessageId?: string;
  mediaUrls: readonly string[];
  runId: string;
  expectedLifecycleRevision: SessionLifecycleRevisionExpectation;
  scope: ResolvedAssistantTranscriptScope;
  readSource?: CapturedSessionEntryReadSource;
}): Promise<{ messageId: string } | null> {
  return await rewritePreparedAssistantTranscriptMessageForRun({
    scope: params.scope,
    readSource: params.readSource,
    runId: params.runId,
    expectedLifecycleRevision: params.expectedLifecycleRevision,
    rewriteMessage: (message, messageId) => {
      const targetRowMismatched =
        Boolean(params.expectedTargetMessageId) &&
        Boolean(messageId) &&
        messageId !== params.expectedTargetMessageId;
      const preservedDeliveryCaptions = targetRowMismatched
        ? new Set<AssistantDisplayContentBlock>([
            ...(params.preservedDeliveryCaptions ?? []),
            ...params.content.filter(
              (block) =>
                isAssistantTextContentBlockType(block.type) &&
                typeof block.text === "string" &&
                block.openclawStatusNotice !== true,
            ),
          ])
        : params.preservedDeliveryCaptions;
      return {
        ...buildAssistantDisplayRewrite({
          message,
          displayContent: params.content,
          mediaBySource: params.mediaBySource,
          preservedDeliveryCaptions,
          deliveryCaptionEdited: targetRowMismatched ? false : params.deliveryCaptionEdited,
          deliveryCaptionEdit: targetRowMismatched ? undefined : params.deliveryCaptionEdit,
          responsePrefix: targetRowMismatched ? undefined : params.responsePrefix,
          responseUsageLine: targetRowMismatched ? undefined : params.responseUsageLine,
          managedMediaUrls: params.mediaUrls,
          retainOriginalText: true,
        }),
        content: message.content,
      };
    },
  });
}

export async function publishAssistantTranscriptRewrite(params: {
  scope: SessionTranscriptWriteScope;
  readSource?: CapturedSessionEntryReadSource;
  rewritten: readonly { messageId: string }[];
}): Promise<void> {
  if (params.rewritten.length === 0) {
    return;
  }
  await touchAssistantTranscriptSessionEntry(params.scope, params.readSource);
  await publishTranscriptUpdate(
    params.scope,
    { messageId: params.rewritten.at(-1)?.messageId },
    params.readSource,
  );
}
