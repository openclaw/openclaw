import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { stripInternalRuntimeContext } from "../../../../../src/agents/internal-runtime-context.js";
import { splitMediaOutput } from "../../../../../src/media/parse-output.js";
import {
  extractAssistantTextForPhase,
  isAssistantTextContentBlockType,
} from "../../../../../src/shared/chat-message-content.js";
import type { readModelFallbackNotice } from "../../../../../src/shared/model-fallback-notice.js";
import {
  findCodeRegions,
  isInsideSettledBlockCode,
} from "../../../../../src/shared/text/code-ranges.js";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { stripAssistantMessageText } from "../../../lib/chat/assistant-message-text.ts";
import { resolveMessageDisplayMarkdown } from "../../../lib/chat/message-display.ts";
import {
  extractText,
  extractTextCached,
  projectChatMessageForDisplay,
} from "../../../lib/chat/message-extract.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { stripThinkingTags } from "../../../lib/strip-thinking-tags.ts";
import { chatItemGroups } from "../chat-agent-run-grouping.ts";
import { nativeHistoryMessagePosition } from "../chat-history-pagination.ts";
import type { SystemEventRenderItem } from "../chat-system-event-grouping.ts";
import {
  formatTranscriptMessageKey,
  messageProjectionDigest,
  transcriptMessageSourceKey,
} from "../chat-thread-item-identity.ts";
import { transcriptRunId } from "../chat-thread-run-identity.ts";
import {
  isSessionActivityGroup,
  isInterSessionMessage,
  readInterSessionSummary,
} from "../chat-turn-boundary.ts";
import { readAsyncQuestions } from "./chat-async-question-content.ts";
import {
  readResolvedLocalAttachmentAnnouncementState,
  type LocalAttachmentSettlementSnapshot,
} from "./chat-message-attachment-availability.ts";
import { attachmentFailureReason } from "./chat-message-attachment-status.ts";
import { rendersMediaInOrder } from "./chat-message-bubble-presentation.ts";
import { isLocalAssistantAttachmentSource } from "./chat-message-local-media.ts";
import { projectMessageMedia } from "./chat-message-media-projection.ts";
import type {
  AssistantAttachmentItem,
  ImageBlock,
  ImageRenderOptions,
} from "./chat-message-media.ts";
import { transcriptImageName } from "./chat-transcript-attachments.ts";

registerChatComposerEnglish();

registerChatMediaEnglish();

registerChatMessageMetadataEnglish();

type AttachmentFailureCode = Extract<
  AssistantAttachmentItem,
  { type: "attachment_error" }
>["attachment"]["code"];

type AttachmentFailureCue = {
  key: string;
  label: string;
  code: AttachmentFailureCode;
};

type DeliveredAttachmentCue =
  | { key: string; kind: "named"; label: string }
  | { key: string; kind: "generic-image" }
  | { key: string; kind: "generic-file" };

type AnnouncementPart = {
  key: string;
  text: string;
  source?: unknown;
  structured?: boolean;
  firstCaptionOnly?: boolean;
  prose?: string;
  failures?: readonly AttachmentFailureCue[];
  deliveredAttachments?: readonly DeliveredAttachmentCue[];
  progressAttachments?: readonly AnnouncementPart[];
  resolveProgressAttachments?: () => readonly AnnouncementPart[];
};

type AssistantAnnouncement = {
  prose: string;
  failures: readonly AttachmentFailureCue[];
  deliveredAttachments: readonly DeliveredAttachmentCue[];
};

type ReplyReceipt = {
  failures: readonly string[];
  delivered: readonly string[];
  proseAnnounced: boolean;
  observedFailures?: readonly string[];
  observedDelivered?: readonly string[];
  observedLocalCandidates?: readonly string[];
  observedProse?: boolean;
};

export type TranscriptAnnouncement = {
  reply: AnnouncementPart | null;
  fallback?: AnnouncementPart & { source: unknown };
  messages: readonly unknown[];
  attempt?: { runId: string; model: string; text: string };
  saved?: ReturnType<typeof readModelFallbackNotice>;
  mediaOptions?: AnnouncementMediaAvailabilityOptions;
  availabilitySettlement?: LocalAttachmentSettlementSnapshot;
  sideChat?: boolean;
  resolveProjectedMessage?: (partKey: string) => unknown;
};

type ChatRenderItem = SystemEventRenderItem;
const ANNOUNCEMENT_MAX_CHARS = 500;
const MIN_USABLE_CAPTION = 32;
const MIN_LONG_PROSE_EXCERPT = 8;
const MIN_USABLE_LABEL = 24;
const MIN_CAPTION_BUDGET = 64;
const MAX_TRACKED_REPLY_RECEIPTS = 64;

type MediaAnnouncementSummary = {
  failures: readonly AttachmentFailureCue[];
  delivered: readonly DeliveredAttachmentCue[];
  hasPendingLocal: boolean;
  hasLocalCandidate: boolean;
};

type CachedDeliveredCandidate = {
  cue: DeliveredAttachmentCue;
  localSource?: string;
};

type CachedMessageMediaProjection = {
  failures: readonly AttachmentFailureCue[];
  candidates: readonly CachedDeliveredCandidate[];
  hasUnsettledAgentDirective: boolean;
  hasUnsettledDirective: boolean;
  hasLocalCandidate: boolean;
};

const mediaAnnouncementsCache = new WeakMap<object, CachedMessageMediaProjection>();
const settledGroupProgressCache = new WeakMap<object, readonly AnnouncementPart[]>();

function formatAttachmentFailure(failure: AttachmentFailureCue): string {
  return `${failure.label}: ${t("chat.attachments.notSent")}. ${attachmentFailureReason(failure.code)}`;
}

function failureKeys(failures: readonly AttachmentFailureCue[] | undefined): string[] {
  return failures?.length ? failures.map((failure) => failure.key) : [];
}

function formatDeliveredAttachment(cue: DeliveredAttachmentCue): string {
  if (cue.kind === "named") {
    return cue.label;
  }
  return cue.kind === "generic-image"
    ? t("chat.imageLightbox.untitled")
    : t("chat.attachments.attachedFile");
}

function formatOmittedAttachmentsCue(count: number): string {
  return t(
    count === 1 ? "chat.attachments.moreAttachmentCount" : "chat.attachments.moreAttachmentsCount",
    { count: String(count) },
  );
}

function deliveredKeys(delivered: readonly DeliveredAttachmentCue[] | undefined): string[] {
  return delivered?.length ? delivered.map((cue) => cue.key) : [];
}

function minProseBudgetFor(prose: string): number {
  return prose.length <= MIN_USABLE_CAPTION
    ? prose.length
    : Math.min(prose.length, MIN_LONG_PROSE_EXCERPT);
}

const TRAILING_PARTIAL_MEDIA_LINE_RE =
  /^[^\S\r\n]*(?:(?:\*{1,2}|_{1,2}|`+)[^\S\r\n]*)?(?:MEDIA:.*|MEDIA|MEDI|MED|ME|M)$/iu;

function stripTrailingPartialMediaDirective(text: string): string {
  const withoutTrailingBreaks = text.replace(/[\r\n]+$/u, "");
  const breakIndex = Math.max(
    withoutTrailingBreaks.lastIndexOf("\n"),
    withoutTrailingBreaks.lastIndexOf("\r"),
  );
  const lineStart = breakIndex >= 0 ? breakIndex + 1 : 0;
  const trailingLine = withoutTrailingBreaks.slice(lineStart);
  if (!TRAILING_PARTIAL_MEDIA_LINE_RE.test(trailingLine)) {
    return withoutTrailingBreaks.trim();
  }
  const regions = findCodeRegions(withoutTrailingBreaks);
  const nonSpaceOffset = trailingLine.search(/\S/u);
  const checkPos = lineStart + Math.max(nonSpaceOffset, 0);
  if (isInsideSettledBlockCode(checkPos, withoutTrailingBreaks, regions)) {
    return withoutTrailingBreaks.trim();
  }
  return withoutTrailingBreaks.slice(0, Math.max(0, breakIndex)).trim();
}

function streamAnnouncementText(text: string): string {
  const withoutMedia = splitMediaOutput(stripThinkingTags(text), {
    extractAudioDirectives: false,
  }).text;
  return withoutMedia.trim() ? stripTrailingPartialMediaDirective(withoutMedia) : "";
}

function stripAssistantMediaDirectivesPerBlock(message: unknown): {
  sanitized: unknown;
  strippedDirective: boolean;
} {
  const projected = projectChatMessageForDisplay(message);
  const record = asOptionalRecord(projected);
  if (
    !record ||
    record.role !== "assistant" ||
    asOptionalRecord(record["__openclaw"])?.catalogSource === true
  ) {
    return { sanitized: projected, strippedDirective: false };
  }
  let strippedDirective = false;
  const stripBlock = (text: string): string => {
    const parsed = splitMediaOutput(text, { extractAudioDirectives: false });
    if ((parsed.mediaUrls?.length ?? 0) > 0 || (parsed.rejectedMediaCount ?? 0) > 0) {
      strippedDirective = true;
    }
    return parsed.text;
  };
  let changed = false;
  let contentChanged = false;
  const rawContentBlocks: string[] = [];
  let nextContent = record.content;
  if (typeof record.content === "string") {
    const stripped = stripBlock(record.content);
    if (stripped !== record.content) {
      nextContent = stripped;
      changed = true;
    }
  } else if (Array.isArray(record.content)) {
    const mapped = record.content.map((item) => {
      const block = asOptionalRecord(item);
      if (block && isAssistantTextContentBlockType(block.type) && typeof block.text === "string") {
        rawContentBlocks.push(block.text);
        const stripped = stripBlock(block.text);
        if (stripped !== block.text) {
          contentChanged = true;
          return { ...block, text: stripped };
        }
      }
      return item;
    });
    if (contentChanged) {
      nextContent = mapped;
      changed = true;
    }
  }
  let nextText: unknown = record.text;
  if (typeof record.text === "string") {
    const rawJoined = rawContentBlocks.join("\n");
    const mirrorsContent =
      contentChanged && (record.text === rawJoined || record.text.trim() === rawJoined.trim());
    if (mirrorsContent) {
      nextText = undefined;
      changed = true;
    } else {
      const stripped = stripBlock(record.text);
      const hasContentFallback =
        Array.isArray(record.content) ||
        (typeof record.content === "string" && record.content.trim().length > 0);
      const resolvedText = !stripped.trim() && hasContentFallback ? undefined : stripped;
      if (resolvedText !== record.text) {
        nextText = resolvedText;
        changed = true;
      }
    }
  }
  return {
    sanitized: changed ? { ...record, text: nextText, content: nextContent } : projected,
    strippedDirective,
  };
}

function collectDirectiveMediaUrls(message: unknown): Set<string> {
  const urls = new Set<string>();
  const projected = projectChatMessageForDisplay(message);
  const record = asOptionalRecord(projected);
  if (!record) {
    return urls;
  }
  const collectFromText = (text: string) => {
    const parsed = splitMediaOutput(text, { extractAudioDirectives: false });
    for (const url of parsed.mediaUrls ?? []) {
      const trimmed = url.trim();
      if (trimmed) {
        urls.add(trimmed);
      }
    }
  };
  if (typeof record.text === "string") {
    collectFromText(record.text);
  }
  if (typeof record.content === "string") {
    collectFromText(record.content);
  } else if (Array.isArray(record.content)) {
    for (const item of record.content) {
      const block = asOptionalRecord(item);
      if (block && isAssistantTextContentBlockType(block.type) && typeof block.text === "string") {
        collectFromText(block.text);
      }
    }
  }
  return urls;
}

type AnnouncementMediaAvailabilityOptions = Pick<
  ImageRenderOptions,
  "sessionKey" | "agentId" | "policyKey" | "connectionEpoch" | "resourceBasePath" | "authToken"
>;

function isAgentRunAssistantMessage(message: unknown): boolean {
  const record = asOptionalRecord(message);
  if (!record || record.model === "gateway-injected") {
    return false;
  }
  const runId = transcriptRunId(message);
  return Boolean(runId && !runId.startsWith("inject-"));
}

function projectStableMessageMedia(message: unknown): CachedMessageMediaProjection {
  if (message && typeof message === "object") {
    const cached = mediaAnnouncementsCache.get(message);
    if (cached) {
      return cached;
    }
  }
  const directiveUrls = collectDirectiveMediaUrls(message);
  const agentRunMessage = isAgentRunAssistantMessage(message);
  const normalized = normalizeMessage(message);
  const media = projectMessageMedia(message, normalized.content);
  const markdown = resolveMessageDisplayMarkdown(message, normalized).trim() || null;
  const renderInOrder = rendersMediaInOrder({
    role: normalized.role.toLowerCase(),
    markdown,
    asyncQuestions: Boolean(readAsyncQuestions(message)),
    orderedContent: media.orderedContent,
  });
  const failures: AttachmentFailureCue[] = [];
  const candidates: CachedDeliveredCandidate[] = [];
  let hasUnsettledAgentDirective = false;
  let hasLocalCandidate = false;
  const classifyUrl = (
    url: string | undefined,
  ): { eligible: boolean; localSource?: string; pending: boolean } => {
    if (!url) {
      return { eligible: true, pending: false };
    }
    const trimmed = url.trim();
    if (agentRunMessage && directiveUrls.has(trimmed)) {
      return { eligible: false, pending: true };
    }
    if (isLocalAssistantAttachmentSource(trimmed)) {
      if (agentRunMessage) {
        return { eligible: false, pending: true };
      }
      return { eligible: true, localSource: trimmed, pending: false };
    }
    if (trimmed.startsWith("/media/") && directiveUrls.has(trimmed)) {
      return { eligible: false, pending: true };
    }
    return { eligible: true, pending: false };
  };
  const pushImage = (image: ImageBlock) => {
    const status = classifyUrl(image.url);
    if (!status.eligible) {
      if (status.pending) {
        hasUnsettledAgentDirective = true;
      }
      return;
    }
    if (status.localSource) {
      hasLocalCandidate = true;
    }
    const identity = image.artifactId?.trim() || (image.url ?? "").trim();
    const explicitLabel = (
      transcriptImageName(image) ??
      image.alt?.trim() ??
      image.fileName?.trim() ??
      ""
    ).trim();
    candidates.push({
      cue: explicitLabel
        ? {
            key: `image:${identity}\0named:${explicitLabel}`,
            kind: "named",
            label: explicitLabel,
          }
        : { key: `image:${identity}\0generic:image`, kind: "generic-image" },
      ...(status.localSource ? { localSource: status.localSource } : {}),
    });
  };
  const pushAttachment = (item: AssistantAttachmentItem) => {
    if (item.type === "attachment_error") {
      failures.push({
        key: `${item.attachment.label}\0${item.attachment.code}`,
        label: item.attachment.label,
        code: item.attachment.code,
      });
      return;
    }
    const status = classifyUrl(item.attachment.url);
    if (!status.eligible) {
      if (status.pending) {
        hasUnsettledAgentDirective = true;
      }
      return;
    }
    if (status.localSource) {
      hasLocalCandidate = true;
    }
    const identity = (item.attachment.url ?? "").trim();
    const explicitLabel = item.attachment.label.trim();
    candidates.push({
      cue: explicitLabel
        ? {
            key: `attachment:${identity}\0named:${explicitLabel}`,
            kind: "named",
            label: explicitLabel,
          }
        : { key: `attachment:${identity}\0generic:file`, kind: "generic-file" },
      ...(status.localSource ? { localSource: status.localSource } : {}),
    });
  };
  if (renderInOrder) {
    for (const image of media.supplementalImages) {
      pushImage(image);
    }
    for (const item of media.supplementalAttachments) {
      pushAttachment(item);
    }
    for (const part of media.orderedContent) {
      if (part.type === "image") {
        pushImage(part.image);
      } else if (part.type === "attachment" || part.type === "attachment_error") {
        pushAttachment(part);
      }
    }
  } else {
    for (const image of media.images) {
      pushImage(image);
    }
    for (const item of media.attachments) {
      pushAttachment(item);
    }
  }
  const projection: CachedMessageMediaProjection = {
    failures,
    candidates,
    hasUnsettledAgentDirective,
    hasUnsettledDirective:
      hasUnsettledAgentDirective || (hasLocalCandidate && directiveUrls.size > 0),
    hasLocalCandidate,
  };
  if (message && typeof message === "object") {
    mediaAnnouncementsCache.set(message, projection);
  }
  return projection;
}

function assistantMessageMediaAnnouncements(
  message: unknown,
  mediaOptions?: AnnouncementMediaAvailabilityOptions,
): MediaAnnouncementSummary {
  const projection = projectStableMessageMedia(message);
  if (!projection.hasLocalCandidate) {
    return {
      failures: projection.failures,
      delivered: projection.candidates.map((entry) => entry.cue),
      hasPendingLocal: projection.hasUnsettledAgentDirective,
      hasLocalCandidate: false,
    };
  }
  const messageId = readSessionMessageIdentity(message)?.id ?? undefined;
  const availabilityOptions = mediaOptions ? { ...mediaOptions, messageId } : undefined;
  const delivered: DeliveredAttachmentCue[] = [];
  let hasPendingLocal = projection.hasUnsettledAgentDirective;
  for (const entry of projection.candidates) {
    if (!entry.localSource) {
      delivered.push(entry.cue);
    } else if (availabilityOptions) {
      const state = readResolvedLocalAttachmentAnnouncementState(
        entry.localSource,
        availabilityOptions,
      );
      if (state === "available") {
        delivered.push(entry.cue);
      } else if (state === "pending") {
        hasPendingLocal = true;
      }
    } else {
      hasPendingLocal = true;
    }
  }
  return {
    failures: projection.failures,
    delivered,
    hasPendingLocal,
    hasLocalCandidate: true,
  };
}

function localCandidateKeys(source: unknown): string[] {
  if (source === undefined) {
    return [];
  }
  const projection = projectStableMessageMedia(source);
  if (!projection.hasLocalCandidate) {
    return [];
  }
  const keys: string[] = [];
  for (const entry of projection.candidates) {
    if (entry.localSource) {
      keys.push(entry.cue.key);
    }
  }
  return keys;
}

function subtractKeyMultiset(current: readonly string[], previous: readonly string[]): string[] {
  if (current.length === 0) {
    return [];
  }
  if (previous.length === 0) {
    return [...current];
  }
  const remaining = [...previous];
  const added: string[] = [];
  for (const key of current) {
    const index = remaining.indexOf(key);
    if (index >= 0) {
      remaining.splice(index, 1);
    } else {
      added.push(key);
    }
  }
  return added;
}

function baselineDeliveredKeysWithLocalCandidates(
  source: unknown,
  delivered: readonly DeliveredAttachmentCue[] | undefined,
): string[] {
  const keys = deliveredKeys(delivered);
  const localKeys = localCandidateKeys(source);
  if (localKeys.length === 0) {
    return keys;
  }
  const missingLocal = subtractKeyMultiset(localKeys, keys);
  return missingLocal.length > 0 ? [...keys, ...missingLocal] : keys;
}

function allocateFairProseBudgets(
  proses: readonly string[],
  totalBudget: number,
  firstHasLeadingSep: boolean,
): number[] {
  const budgets = Array<number>(proses.length).fill(0);
  if (proses.length === 0 || totalBudget <= 0) {
    return budgets;
  }
  const eligible: number[] = [];
  let minRequired = 0;
  for (let i = 0; i < proses.length; i += 1) {
    const sep = i > 0 || firstHasLeadingSep ? 1 : 0;
    const minChars = minProseBudgetFor(proses[i]!);
    const needed = sep + minChars;
    if (minRequired + needed <= totalBudget) {
      eligible.push(i);
      budgets[i] = minChars;
      minRequired += needed;
    }
  }
  if (eligible.length === 0) {
    return budgets;
  }
  let pool = totalBudget - minRequired;
  let remaining = eligible.filter((index) => budgets[index]! < proses[index]!.length);
  while (remaining.length > 0 && pool > 0) {
    const fairShare = Math.floor(pool / remaining.length);
    if (fairShare === 0) {
      for (let k = 0; k < pool; k += 1) {
        const index = remaining[k]!;
        budgets[index] = budgets[index]! + 1;
      }
      break;
    }
    const next: number[] = [];
    let satisfiedAny = false;
    for (const index of remaining) {
      const cap = proses[index]!.length - budgets[index]!;
      if (cap <= fairShare) {
        budgets[index] = proses[index]!.length;
        pool -= cap;
        satisfiedAny = true;
      } else {
        next.push(index);
      }
    }
    if (!satisfiedAny) {
      const extra = pool % remaining.length;
      for (let k = 0; k < remaining.length; k += 1) {
        const index = remaining[k]!;
        budgets[index] = budgets[index]! + fairShare + (k < extra ? 1 : 0);
      }
      break;
    }
    remaining = next;
  }
  return budgets;
}

function selectDeliveredAttachmentCues(
  formattedDelivered: ReadonlyArray<{ cue: DeliveredAttachmentCue; label: string }>,
  budget: number,
): {
  deliveredText: string;
  announcedDelivered: string[];
} {
  let deliveredText = "";
  const announcedDelivered: string[] = [];
  let used = 0;

  for (const { cue, label } of formattedDelivered) {
    const sep = deliveredText ? 1 : 0;
    const cost = label.length + sep;
    if (used + cost > budget) {
      continue;
    }
    deliveredText = deliveredText ? `${deliveredText} ${label}` : label;
    announcedDelivered.push(cue.key);
    used += cost;
  }

  return { deliveredText, announcedDelivered };
}

function composeDeliveredAndProse(
  delivered: readonly DeliveredAttachmentCue[],
  prose: string,
  maxChars = ANNOUNCEMENT_MAX_CHARS,
  options?: { allowShortExcerpt?: boolean },
): {
  text: string;
  announcedDelivered: string[];
  announcedProse: boolean;
} {
  let remaining = maxChars;
  const announcedDelivered: string[] = [];
  let deliveredText = "";
  if (delivered.length > 0 && remaining > 0) {
    const formattedDelivered = delivered.map((cue) => ({
      cue,
      label: formatDeliveredAttachment(cue),
    }));
    if (prose) {
      const minUsableCaption = Math.min(prose.length, MIN_USABLE_CAPTION);
      const deliveredBudget = Math.max(0, remaining - 1 - minUsableCaption);
      let selected = selectDeliveredAttachmentCues(formattedDelivered, deliveredBudget);
      if (selected.announcedDelivered.length === 0) {
        const minExcerpt = minProseBudgetFor(prose);
        if (minExcerpt < minUsableCaption) {
          const fallbackDeliveredBudget = Math.max(0, remaining - 1 - minExcerpt);
          const retrySelected = selectDeliveredAttachmentCues(
            formattedDelivered,
            fallbackDeliveredBudget,
          );
          if (retrySelected.announcedDelivered.length > 0) {
            selected = retrySelected;
          }
        }
      }
      deliveredText = selected.deliveredText;
      announcedDelivered.push(...selected.announcedDelivered);
      if (!deliveredText) {
        const first = formattedDelivered[0];
        if (first && first.label.length > ANNOUNCEMENT_MAX_CHARS && remaining >= 3) {
          const captionBudget = Math.min(prose.length, MIN_CAPTION_BUDGET, remaining - 2);
          const overflowReserve =
            formattedDelivered.length > 1
              ? 1 + formatOmittedAttachmentsCue(formattedDelivered.length - 1).length
              : 0;
          const filenameBudget = remaining - captionBudget - 1 - overflowReserve;
          if (filenameBudget >= MIN_USABLE_LABEL) {
            const excerpt = truncateUtf16Safe(first.label, filenameBudget);
            if (excerpt) {
              deliveredText = excerpt;
              announcedDelivered.push(first.cue.key);
            }
          }
        }
      }
    } else {
      const selected = selectDeliveredAttachmentCues(formattedDelivered, remaining);
      deliveredText = selected.deliveredText;
      announcedDelivered.push(...selected.announcedDelivered);
      if (!deliveredText && remaining >= MIN_USABLE_LABEL) {
        const first = formattedDelivered[0];
        if (first && first.label.length > ANNOUNCEMENT_MAX_CHARS) {
          const overflowReserve =
            formattedDelivered.length > 1
              ? 1 + formatOmittedAttachmentsCue(formattedDelivered.length - 1).length
              : 0;
          const filenameBudget = remaining - overflowReserve;
          if (filenameBudget >= MIN_USABLE_LABEL) {
            const excerpt = truncateUtf16Safe(first.label, filenameBudget);
            if (excerpt) {
              deliveredText = excerpt;
              announcedDelivered.push(first.cue.key);
            }
          }
        }
      }
    }
  }

  if (deliveredText) {
    remaining -= deliveredText.length;
  }
  const omittedCount = delivered.length - announcedDelivered.length;
  let overflowCue = "";
  if (omittedCount > 0) {
    const candidate = formatOmittedAttachmentsCue(omittedCount);
    const sepBeforeOverflow = deliveredText || prose ? 1 : 0;
    const minProseNeeded = prose
      ? (deliveredText ? Math.min(prose.length, MIN_USABLE_CAPTION) : minProseBudgetFor(prose)) +
        (deliveredText ? 1 : 0)
      : 0;
    if (candidate.length + sepBeforeOverflow + minProseNeeded <= remaining) {
      overflowCue = candidate;
      remaining -= candidate.length + (deliveredText ? 1 : 0);
    }
  }
  let proseText = "";
  if (prose) {
    const sep = deliveredText || overflowCue ? 1 : 0;
    const proseBudget = remaining - sep;
    if (
      proseBudget > 0 &&
      (options?.allowShortExcerpt || proseBudget >= minProseBudgetFor(prose))
    ) {
      proseText = truncateUtf16Safe(prose, proseBudget);
    }
  }

  const text = [proseText, deliveredText, overflowCue].filter(Boolean).join(" ");
  return {
    text,
    announcedDelivered,
    announcedProse: Boolean(proseText),
  };
}

function assistantMessageAttachmentAnnouncement(
  message: unknown,
  mediaOptions?: AnnouncementMediaAvailabilityOptions,
): {
  announcement: AssistantAnnouncement | null;
  pendingMedia: boolean;
} {
  const { failures, delivered, hasPendingLocal } = assistantMessageMediaAnnouncements(
    message,
    mediaOptions,
  );
  const hasCues = failures.length > 0 || delivered.length > 0;
  return {
    announcement: hasCues
      ? {
          prose: "",
          failures,
          deliveredAttachments: delivered,
        }
      : null,
    pendingMedia: hasPendingLocal,
  };
}

function assistantMessageAnnouncement(
  message: unknown,
  mediaOptions?: AnnouncementMediaAvailabilityOptions,
): {
  announcement: AssistantAnnouncement | null;
  pendingMedia: boolean;
} {
  const { sanitized, strippedDirective } = stripAssistantMediaDirectivesPerBlock(message);
  const prose =
    (sanitized === message ? extractTextCached(message) : extractText(sanitized))?.trim() ?? "";
  const { failures, delivered, hasPendingLocal } = assistantMessageMediaAnnouncements(
    message,
    mediaOptions,
  );
  const hasCues = Boolean(prose) || failures.length > 0 || delivered.length > 0;
  return {
    announcement: hasCues
      ? {
          prose,
          failures,
          deliveredAttachments: delivered,
        }
      : null,
    pendingMedia: strippedDirective || hasPendingLocal,
  };
}

function extractProgressAnnouncementProse(message: unknown): string {
  const { sanitized } = stripAssistantMediaDirectivesPerBlock(message);
  const direct = (
    sanitized === message ? extractTextCached(message) : extractText(sanitized)
  )?.trim();
  if (direct) {
    return direct;
  }
  const projected = projectChatMessageForDisplay(sanitized);
  const commentaryRaw = extractAssistantTextForPhase(projected, { phase: "commentary" });
  if (!commentaryRaw) {
    return "";
  }
  return (
    stripAssistantMessageText(
      projected,
      stripInternalRuntimeContext(commentaryRaw),
      "display",
    )?.trim() ?? ""
  );
}

function assistantCommentaryAttachmentAnnouncement(
  message: unknown,
  mediaOptions?: AnnouncementMediaAvailabilityOptions,
): {
  announcement: AssistantAnnouncement | null;
  pendingMedia: boolean;
  hasLocalCandidate: boolean;
} {
  const { failures, delivered, hasPendingLocal, hasLocalCandidate } =
    assistantMessageMediaAnnouncements(message, mediaOptions);
  const hasCues = failures.length > 0 || delivered.length > 0;
  if (!hasCues) {
    return { announcement: null, pendingMedia: hasPendingLocal, hasLocalCandidate };
  }
  const prose = extractProgressAnnouncementProse(message);
  return {
    announcement: {
      prose,
      failures,
      deliveredAttachments: delivered,
    },
    pendingMedia: hasPendingLocal,
    hasLocalCandidate,
  };
}

function assistantEarlierRowAnnouncement(
  message: unknown,
  mediaOptions?: AnnouncementMediaAvailabilityOptions,
): AssistantAnnouncement | null {
  const resolved = assistantMessageAnnouncement(message, mediaOptions).announcement;
  const prose = resolved?.prose || extractProgressAnnouncementProse(message);
  const failures = resolved?.failures ?? [];
  const deliveredAttachments = resolved?.deliveredAttachments ?? [];
  if (!prose && failures.length === 0 && deliveredAttachments.length === 0) {
    return null;
  }
  return { prose, failures, deliveredAttachments };
}

function collectRunProgressAttachments(
  item: Extract<ChatRenderItem, { kind: "agent-run-frame" }>,
  inherited: (message: unknown) => boolean | undefined,
  excludeKey?: string,
  mediaOptions?: AnnouncementMediaAvailabilityOptions,
): AnnouncementPart[] {
  const results: AnnouncementPart[] = [];
  for (const part of item.parts) {
    if (part.kind === "stream-run") {
      continue;
    }
    for (const group of chatItemGroups(part)) {
      if (inherited(group.messages.at(-1)?.message) || group.role.toLowerCase() !== "assistant") {
        continue;
      }
      let cached = settledGroupProgressCache.get(group);
      if (!cached) {
        const groupParts: AnnouncementPart[] = [];
        let hasPending = false;
        for (const source of group.messages) {
          const resolved = assistantCommentaryAttachmentAnnouncement(source.message, mediaOptions);
          if (resolved.pendingMedia || resolved.hasLocalCandidate) {
            hasPending = true;
          }
          if (resolved.announcement) {
            groupParts.push({
              key: source.key ?? group.key,
              text: "",
              source: source.message,
              structured: true,
              firstCaptionOnly: true,
              ...(resolved.announcement.prose ? { prose: resolved.announcement.prose } : {}),
              failures: resolved.announcement.failures,
              deliveredAttachments: resolved.announcement.deliveredAttachments,
            });
          }
        }
        cached = groupParts;
        if (!hasPending) {
          settledGroupProgressCache.set(group, cached);
        }
      }
      for (const entry of cached) {
        if (entry.key !== excludeKey) {
          results.push(entry);
        }
      }
    }
  }
  return results;
}

export function findProjectedMessageByKey(
  items: readonly ChatRenderItem[],
  partKey: string,
): unknown {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item) {
      continue;
    }
    if (
      item.kind === "agent-run-frame" &&
      item.outcome.kind === "completed" &&
      item.outcome.actionOwner?.key === partKey
    ) {
      return item.outcome.actionOwner.message;
    }
    for (const group of chatItemGroups(item)) {
      for (const entry of group.messages) {
        if ((entry.key ?? group.key) === partKey) {
          return entry.message;
        }
      }
    }
  }
  return undefined;
}

export function latestTranscriptAnnouncement(
  items: readonly ChatRenderItem[],
  liveItem?: ChatRenderItem,
  sideChat = false,
  resolveStreamText?: (streamPart: { key: string; text: string }) => string,
  mediaOptions?: AnnouncementMediaAvailabilityOptions,
): AnnouncementPart | null {
  const inherited = (message: unknown) =>
    sideChat && nativeHistoryMessagePosition(message)?.inherited;
  const announcement = (
    key: string,
    text: string,
    details?: Pick<
      AnnouncementPart,
      | "source"
      | "structured"
      | "firstCaptionOnly"
      | "prose"
      | "failures"
      | "deliveredAttachments"
      | "progressAttachments"
    >,
  ): AnnouncementPart => ({
    key,
    text: truncateUtf16Safe(text, ANNOUNCEMENT_MAX_CHARS),
    ...(details?.source !== undefined ? { source: details.source } : {}),
    ...(details?.structured ? { structured: true } : {}),
    ...(details?.firstCaptionOnly ? { firstCaptionOnly: true } : {}),
    ...(details?.prose ? { prose: details.prose } : {}),
    ...(details?.failures?.length ? { failures: details.failures } : {}),
    ...(details?.deliveredAttachments?.length
      ? { deliveredAttachments: details.deliveredAttachments }
      : {}),
    ...(details?.progressAttachments?.length
      ? { progressAttachments: details.progressAttachments }
      : {}),
  });
  for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
    const base = items[itemIndex];
    const item = base?.key === liveItem?.key ? liveItem : base;
    if (!item) {
      continue;
    }
    const isActiveRunFrame =
      item.kind === "agent-run-frame" &&
      item.outcome.kind !== "completed" &&
      item.outcome.kind !== "failed";
    const attachProgress = (part: AnnouncementPart): AnnouncementPart => {
      if (item.kind !== "agent-run-frame" || item.outcome.kind === "failed") {
        return part;
      }
      return {
        ...part,
        resolveProgressAttachments: () =>
          collectRunProgressAttachments(item, inherited, part.key, mediaOptions),
      };
    };
    const fallbackProgressOnly = (): AnnouncementPart | null => {
      if (item.kind !== "agent-run-frame" || item.outcome.kind === "failed") {
        return null;
      }
      const progressAttachments = collectRunProgressAttachments(
        item,
        inherited,
        undefined,
        mediaOptions,
      );
      const lastProgress = progressAttachments.at(-1);
      if (!lastProgress) {
        return null;
      }
      return {
        ...lastProgress,
        ...(progressAttachments.length > 1
          ? { progressAttachments: progressAttachments.slice(0, -1) }
          : {}),
      };
    };
    let resolveMessage = assistantMessageAnnouncement;
    let firstCaptionOnly = false;
    if (item.kind === "agent-run-frame") {
      if (item.outcome.kind === "completed") {
        const owner = item.outcome.actionOwner;
        if (owner && inherited(owner.message)) {
          return null;
        }
        const resolved = owner ? assistantMessageAnnouncement(owner.message, mediaOptions) : null;
        if (owner && resolved?.announcement) {
          return attachProgress(
            announcement(owner.key, "", {
              source: owner.message,
              structured: true,
              ...resolved.announcement,
            }),
          );
        }
        if (resolved?.pendingMedia) {
          return fallbackProgressOnly();
        }
        resolveMessage = assistantCommentaryAttachmentAnnouncement;
        firstCaptionOnly = true;
      }
      if (item.outcome.kind === "failed") {
        continue;
      }
    }
    for (const part of item.kind === "agent-run-frame" ? item.parts.toReversed() : [item]) {
      if (part.kind === "stream-run") {
        if (isActiveRunFrame) {
          for (let index = part.parts.length - 1; index >= 0; index -= 1) {
            const streamPart = part.parts[index];
            if (streamPart?.kind !== "stream") {
              continue;
            }
            const rawText = resolveStreamText ? resolveStreamText(streamPart) : streamPart.text;
            if (!rawText.trim()) {
              continue;
            }
            const text = streamAnnouncementText(rawText);
            if (text) {
              return attachProgress(
                announcement(streamPart.key, text, {
                  structured: true,
                  prose: text,
                }),
              );
            }
            return fallbackProgressOnly();
          }
        }
        continue;
      }
      for (const group of chatItemGroups(part).toReversed()) {
        if (inherited(group.messages.at(-1)?.message)) {
          return null;
        }
        if (isSessionActivityGroup(group) && isInterSessionMessage(group.messages[0]?.message)) {
          const source = group.messages.at(-1);
          const text =
            readInterSessionSummary(source?.message) ?? extractTextCached(source?.message);
          if (source && text) {
            return attachProgress(announcement(source.key, text, { source: source.message }));
          }
        }
        if (isSessionActivityGroup(group)) {
          const count = group.messages.length;
          const source = group.senderSession?.label ?? group.senderSession?.sessionKey;
          const label = t(
            source
              ? count === 1
                ? "chat.messages.interSessionUpdateFrom"
                : "chat.messages.interSessionUpdatesFrom"
              : count === 1
                ? "chat.messages.interSessionUpdate"
                : "chat.messages.interSessionUpdates",
            { count: String(count) },
          );
          return attachProgress(
            announcement(
              group.messages.at(-1)?.key ?? group.key,
              source ? `${label} ${source}` : label,
              { source: group.messages.at(-1)?.message },
            ),
          );
        }
        if (group.role.toLowerCase() !== "assistant") {
          continue;
        }
        for (let index = group.messages.length - 1; index >= 0; index -= 1) {
          const source = group.messages[index];
          const resolved = resolveMessage(source?.message, mediaOptions);
          if (resolved.announcement) {
            let activeAnnouncement = resolved.announcement;
            let activeFirstCaptionOnly = firstCaptionOnly;
            if (isActiveRunFrame && !activeAnnouncement.prose) {
              const commentaryProse = extractProgressAnnouncementProse(source?.message);
              if (commentaryProse) {
                activeAnnouncement = { ...activeAnnouncement, prose: commentaryProse };
                activeFirstCaptionOnly = true;
              }
            }
            return attachProgress(
              announcement(source?.key ?? group.key, "", {
                source: source?.message,
                structured: true,
                ...(activeFirstCaptionOnly ? { firstCaptionOnly: true } : {}),
                ...activeAnnouncement,
              }),
            );
          }
          if (resolved.pendingMedia) {
            return fallbackProgressOnly();
          }
        }
      }
    }
  }
  return null;
}

function newlyDeliveredAttachments(
  previous: readonly string[],
  current: readonly DeliveredAttachmentCue[] | undefined,
): DeliveredAttachmentCue[] {
  if (!current?.length) {
    return [];
  }
  const remaining = [...previous];
  const added: DeliveredAttachmentCue[] = [];
  for (const cue of current) {
    const index = remaining.indexOf(cue.key);
    if (index >= 0) {
      remaining.splice(index, 1);
    } else {
      added.push(cue);
    }
  }
  return added;
}

function newlyAddedFailures(
  previous: Pick<ReplyReceipt, "failures">,
  current: readonly AttachmentFailureCue[] | undefined,
): AttachmentFailureCue[] {
  if (!current?.length) {
    return [];
  }
  const remainingSpoken = [...previous.failures];
  const added: AttachmentFailureCue[] = [];
  for (const failure of current) {
    const spokenIndex = remainingSpoken.indexOf(failure.key);
    if (spokenIndex >= 0) {
      remainingSpoken.splice(spokenIndex, 1);
    } else {
      added.push(failure);
    }
  }
  return added;
}

function sourceIndex(messages: readonly unknown[], source: unknown): number {
  const index = messages.indexOf(source);
  if (index >= 0) {
    return index;
  }
  const key = transcriptMessageSourceKey(source);
  return key === null
    ? -1
    : messages.findIndex((message) => transcriptMessageSourceKey(message) === key);
}

function compactTextFingerprint(text: string): string {
  if (!text) {
    return "";
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function batchSnapshotSignature(parts: readonly AnnouncementPart[]): string {
  return parts
    .map((part) =>
      [
        part.key,
        failureKeys(part.failures).join("\x1d"),
        deliveredKeys(part.deliveredAttachments).join("\x1d"),
        compactTextFingerprint(part.structured ? (part.prose ?? "") : part.text),
      ].join("\x1f"),
    )
    .join("\x1e");
}

type ResolvedMessageRowIdentity = {
  sourceKey: string | null;
  rowKey: string;
  partKey: string;
  isUniqueSource: boolean;
};

function resolveMessageRowIdentities(messages: readonly unknown[]): ResolvedMessageRowIdentity[] {
  const sourceKeys: Array<string | null> = [];
  const sourceCounts = new Map<string, number>();
  let needsProjection = false;
  for (const message of messages) {
    const key = transcriptMessageSourceKey(message);
    sourceKeys.push(key);
    if (key) {
      const next = (sourceCounts.get(key) ?? 0) + 1;
      sourceCounts.set(key, next);
      if (next > 1) {
        needsProjection = true;
      }
    } else {
      needsProjection = true;
    }
  }
  const projectionOccurrences = needsProjection ? new Map<string, number>() : null;
  const identities: ResolvedMessageRowIdentity[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const sourceKey = sourceKeys[i] ?? null;
    const isUniqueSource = sourceKey !== null && (sourceCounts.get(sourceKey) ?? 0) === 1;
    if (isUniqueSource) {
      identities.push({
        sourceKey,
        rowKey: sourceKey,
        partKey: `source:${sourceKey}`,
        isUniqueSource: true,
      });
    } else {
      const projectionKey = `${sourceKey ?? "legacy"}:projection:${messageProjectionDigest(messages[i])}`;
      const occurrence = projectionOccurrences!.get(projectionKey) ?? 0;
      projectionOccurrences!.set(projectionKey, occurrence + 1);
      const entryKey = formatTranscriptMessageKey(messages[i], `${projectionKey}:${occurrence}`);
      identities.push({
        sourceKey,
        rowKey: entryKey,
        partKey: entryKey,
        isUniqueSource: false,
      });
    }
  }
  return identities;
}

function receiptKeyForPart(part: AnnouncementPart): string {
  if (part.key.includes(":projection:")) {
    return part.key;
  }
  if (part.source !== undefined) {
    const sourceKey = transcriptMessageSourceKey(part.source);
    if (sourceKey) {
      return `source:${sourceKey}`;
    }
  }
  return part.key;
}

type PendingPartDelta = {
  part: AnnouncementPart;
  isPrimary: boolean;
  previous: ReplyReceipt | undefined;
  deltaFailures: readonly AttachmentFailureCue[];
  deltaDelivered: readonly DeliveredAttachmentCue[];
  deltaProse: string;
  spokenFailures: string[];
  spokenDelivered: string[];
  spokenProse: boolean;
};

export class TranscriptAnnouncementState {
  private initialized = false;
  private replyReceipts = new Map<string, ReplyReceipt>();
  private savedHistoryTail: {
    message: unknown;
    rowKey: string;
    sourceKey: string | null;
    occurrence: number;
  } | null = null;
  private savedHistoryBaselineEstablished = false;
  private deferredHistoryBaselines = new Map<string, unknown>();
  private seenAssistantMessages = new Map<string, unknown>();
  private pendingEarlierRowKeys = new Set<string>();
  private pendingProjectedParts = new Map<string, AnnouncementPart>();
  private pendingLocalEarlierRowKeys = new Set<string>();
  private lastBaselineMessages: readonly unknown[] | null = null;
  private lastBaselineMessagesLength = -1;
  private lastSettlementVersion?: number;
  private lastAttemptedBatchSignature: string | null = null;
  private fallbackKey?: string;
  private pendingAttempts?: { runId: string; models: Set<string> };
  private lastMessage: unknown;
  current: { text: string } | null = null;

  private savedHistoryBoundary(
    messages: readonly unknown[],
    identities?: readonly ResolvedMessageRowIdentity[],
  ): number {
    const tail = this.savedHistoryTail;
    if (!tail) {
      return -1;
    }
    const retained = messages.indexOf(tail.message);
    if (retained >= 0) {
      return retained;
    }
    const rows = identities ?? resolveMessageRowIdentities(messages);
    let occurrence = 0;
    let fallback = -1;
    for (const [index, row] of rows.entries()) {
      if (row.rowKey === tail.rowKey) {
        return index;
      }
      if (tail.sourceKey && row.sourceKey === tail.sourceKey && ++occurrence === tail.occurrence) {
        fallback = index;
      }
    }
    return fallback;
  }

  private seedSavedHistoryBaselines(messages: readonly unknown[]): void {
    this.deferredHistoryBaselines.clear();
    this.seenAssistantMessages.clear();
    this.pendingEarlierRowKeys.clear();
    this.pendingProjectedParts.clear();
    this.pendingLocalEarlierRowKeys.clear();
    this.lastBaselineMessages = messages;
    this.lastBaselineMessagesLength = messages.length;
    this.savedHistoryBaselineEstablished = true;
    const start = Math.max(0, messages.length - MAX_TRACKED_REPLY_RECEIPTS);
    const identities = resolveMessageRowIdentities(messages);
    const tail = identities.at(-1);
    this.savedHistoryTail = tail
      ? {
          message: messages.at(-1),
          rowKey: tail.rowKey,
          sourceKey: tail.sourceKey,
          occurrence: tail.isUniqueSource
            ? 1
            : identities.filter((row) => row.sourceKey === tail.sourceKey).length,
        }
      : null;
    for (let i = start; i < messages.length; i += 1) {
      const message = messages[i];
      if (asOptionalRecord(message)?.role !== "assistant") {
        continue;
      }
      const identity = identities[i];
      if (!identity) {
        continue;
      }
      this.deferredHistoryBaselines.set(identity.rowKey, message);
      this.seenAssistantMessages.set(identity.rowKey, message);
    }
  }

  private trackSeenAssistantMessage(rowKey: string, message: unknown): void {
    this.seenAssistantMessages.delete(rowKey);
    this.seenAssistantMessages.set(rowKey, message);
    if (this.seenAssistantMessages.size > MAX_TRACKED_REPLY_RECEIPTS) {
      for (const oldest of this.seenAssistantMessages.keys()) {
        if (this.seenAssistantMessages.size <= MAX_TRACKED_REPLY_RECEIPTS) {
          break;
        }
        const oldestPartKey = oldest.includes(":projection:") ? oldest : `source:${oldest}`;
        if (
          oldest === rowKey ||
          this.pendingEarlierRowKeys.has(oldestPartKey) ||
          this.pendingLocalEarlierRowKeys.has(oldestPartKey)
        ) {
          continue;
        }
        this.seenAssistantMessages.delete(oldest);
      }
    }
  }

  private collectReplacedEarlierAssistantAttachments(
    messages: readonly unknown[],
    coveredSourceKeys: ReadonlySet<string>,
    mediaOptions?: AnnouncementMediaAvailabilityOptions,
    options?: {
      targetedMessageIds?: readonly string[];
      muted?: boolean;
      previousLiveBoundary?: number;
      sideChat?: boolean;
      previousMessages?: readonly unknown[];
      coveredPartKeys?: ReadonlySet<string>;
    },
  ): AnnouncementPart[] {
    const parts: AnnouncementPart[] = [];
    const targetedIds = options?.targetedMessageIds;
    const isTargetedOnly = Boolean(targetedIds && targetedIds.length > 0);
    const tailStart = Math.max(0, messages.length - MAX_TRACKED_REPLY_RECEIPTS);
    const start =
      options?.previousLiveBoundary !== undefined
        ? Math.min(tailStart, Math.max(0, options.previousLiveBoundary + 1))
        : tailStart;
    const targetedSourceKeys = new Set<string>();
    if (targetedIds) {
      for (const id of targetedIds) {
        if (id) {
          targetedSourceKeys.add(`id:${id}`);
        }
      }
    }
    const pendingPartKeys = new Set<string>();
    if (!isTargetedOnly) {
      for (const partKey of this.pendingEarlierRowKeys) {
        pendingPartKeys.add(partKey);
      }
      for (const partKey of this.pendingLocalEarlierRowKeys) {
        pendingPartKeys.add(partKey);
      }
    }
    const identities = resolveMessageRowIdentities(messages);
    const candidateIndices: number[] = [];
    const replacedOlderPrevByIndex = new Map<number, unknown>();
    const lineagePrevByIndex = new Map<
      number,
      { message: unknown; rowKey: string; partKey: string }
    >();
    const previousMessages = !isTargetedOnly ? options?.previousMessages : undefined;
    let prevIdentities: ResolvedMessageRowIdentity[] | null = null;
    let prevByRowKey: Map<string, unknown> | null = null;
    const ensurePrevIdentities = (): ResolvedMessageRowIdentity[] | null => {
      if (!previousMessages) {
        return null;
      }
      if (!prevIdentities) {
        prevIdentities = resolveMessageRowIdentities(previousMessages);
      }
      return prevIdentities;
    };
    const matchRepeatedRowLineage = (
      index: number,
      identity: ResolvedMessageRowIdentity,
      message: unknown,
    ): { message: unknown; rowKey: string; partKey: string } | undefined => {
      if (identity.isUniqueSource || !previousMessages || index >= previousMessages.length) {
        return undefined;
      }
      const prevIds = ensurePrevIdentities();
      const prevIdentity = prevIds?.[index];
      const prevMsg = previousMessages[index];
      if (
        !prevIdentity ||
        prevMsg === undefined ||
        prevMsg === message ||
        prevIdentity.isUniqueSource ||
        prevIdentity.sourceKey !== identity.sourceKey ||
        prevIdentity.rowKey === identity.rowKey ||
        asOptionalRecord(prevMsg)?.role !== "assistant"
      ) {
        return undefined;
      }
      const previousPosition = nativeHistoryMessagePosition(prevMsg);
      const currentPosition = nativeHistoryMessagePosition(message);
      if (
        previousPosition &&
        currentPosition &&
        (previousPosition.source !== currentPosition.source ||
          previousPosition.rawSeq !== currentPosition.rawSeq)
      ) {
        return undefined;
      }
      const prevHadDirective = projectStableMessageMedia(prevMsg).hasUnsettledDirective;
      const prevProse = assistantEarlierRowAnnouncement(prevMsg, mediaOptions)?.prose ?? "";
      const currProse = assistantEarlierRowAnnouncement(message, mediaOptions)?.prose ?? "";
      let sharesAttachmentLineage = false;
      if (!prevHadDirective && identity.sourceKey && prevProse && prevProse !== currProse) {
        const previous = assistantMessageMediaAnnouncements(prevMsg, mediaOptions);
        const current = assistantMessageMediaAnnouncements(message, mediaOptions);
        sharesAttachmentLineage =
          newlyDeliveredAttachments(deliveredKeys(previous.delivered), current.delivered).length >
            0 ||
          newlyAddedFailures({ failures: failureKeys(previous.failures) }, current.failures)
            .length > 0 ||
          subtractKeyMultiset(localCandidateKeys(message), localCandidateKeys(prevMsg)).length > 0;
      }
      if (!prevHadDirective && !prevProse && currProse) {
        const prevMedia = assistantMessageMediaAnnouncements(prevMsg, mediaOptions);
        const currMedia = assistantMessageMediaAnnouncements(message, mediaOptions);
        const prevDeliveredKeys = deliveredKeys(prevMedia.delivered);
        const prevFailureKeys = failureKeys(prevMedia.failures);
        const currDeliveredSet = new Set(deliveredKeys(currMedia.delivered));
        const currFailureSet = new Set(failureKeys(currMedia.failures));
        sharesAttachmentLineage =
          (prevDeliveredKeys.length > 0 &&
            prevDeliveredKeys.every((key) => currDeliveredSet.has(key))) ||
          (prevFailureKeys.length > 0 && prevFailureKeys.every((key) => currFailureSet.has(key)));
      }
      if (
        !prevHadDirective &&
        !sharesAttachmentLineage &&
        (!prevProse || prevProse !== currProse)
      ) {
        return undefined;
      }
      return { message: prevMsg, rowKey: prevIdentity.rowKey, partKey: prevIdentity.partKey };
    };
    const lookupPreviousMessage = (
      index: number,
      identity: ResolvedMessageRowIdentity,
      message: unknown,
    ): unknown => {
      if (!previousMessages) {
        return undefined;
      }
      const prevIds = ensurePrevIdentities()!;
      if (index < previousMessages.length && prevIds[index]?.rowKey === identity.rowKey) {
        return previousMessages[index];
      }
      if (!prevByRowKey) {
        prevByRowKey = new Map();
        for (let j = 0; j < previousMessages.length; j += 1) {
          const key = prevIds[j]?.rowKey;
          if (!key) {
            continue;
          }
          prevByRowKey.set(key, prevByRowKey.has(key) ? null : previousMessages[j]);
        }
      }
      const matched = prevByRowKey.get(identity.rowKey);
      if (matched !== undefined) {
        return matched === null ? undefined : matched;
      }
      const lineage = matchRepeatedRowLineage(index, identity, message);
      if (lineage) {
        lineagePrevByIndex.set(index, lineage);
        return lineage.message;
      }
      return undefined;
    };
    if (isTargetedOnly) {
      for (let i = 0; i < messages.length; i += 1) {
        const sourceKey = identities[i]?.sourceKey;
        if (sourceKey && targetedSourceKeys.has(sourceKey)) {
          candidateIndices.push(i);
        }
      }
    } else {
      if (start > 0 && (pendingPartKeys.size > 0 || previousMessages)) {
        for (let i = 0; i < start; i += 1) {
          const message = messages[i];
          const identity = identities[i];
          if (!identity) {
            continue;
          }
          if (pendingPartKeys.has(identity.partKey)) {
            candidateIndices.push(i);
            continue;
          }
          if (!previousMessages || asOptionalRecord(message)?.role !== "assistant") {
            continue;
          }
          if (i < previousMessages.length && previousMessages[i] === message) {
            continue;
          }
          const prevMsg = lookupPreviousMessage(i, identity, message);
          if (prevMsg === undefined || prevMsg === message) {
            continue;
          }
          const prevMedia = assistantMessageMediaAnnouncements(prevMsg, mediaOptions);
          const currMedia = assistantMessageMediaAnnouncements(message, mediaOptions);
          const addedDelivered = newlyDeliveredAttachments(
            deliveredKeys(prevMedia.delivered),
            currMedia.delivered,
          );
          const addedFailures = newlyAddedFailures(
            { failures: failureKeys(prevMedia.failures) },
            currMedia.failures,
          );
          const addedPendingLocal = subtractKeyMultiset(
            localCandidateKeys(message),
            localCandidateKeys(prevMsg),
          );
          const introducedPendingMedia =
            addedPendingLocal.length > 0 ||
            (currMedia.hasPendingLocal && !prevMedia.hasPendingLocal);
          const prevProse = Boolean(assistantEarlierRowAnnouncement(prevMsg, mediaOptions)?.prose);
          const currProse = Boolean(assistantEarlierRowAnnouncement(message, mediaOptions)?.prose);
          const existingReceipt =
            this.replyReceipts.get(identity.partKey) ??
            (lineagePrevByIndex.get(i)
              ? this.replyReceipts.get(lineagePrevByIndex.get(i)!.partKey)
              : undefined);
          const gainedFirstCaption =
            currProse &&
            !prevProse &&
            !existingReceipt?.proseAnnounced &&
            (existingReceipt
              ? existingReceipt.delivered.length > 0 || existingReceipt.failures.length > 0
              : prevMedia.delivered.length > 0 || prevMedia.failures.length > 0);
          if (
            addedDelivered.length > 0 ||
            addedFailures.length > 0 ||
            introducedPendingMedia ||
            gainedFirstCaption
          ) {
            replacedOlderPrevByIndex.set(i, prevMsg);
            candidateIndices.push(i);
          }
        }
      }
      for (let i = start; i < messages.length; i += 1) {
        candidateIndices.push(i);
      }
    }
    const presentPendingPartKeys = new Set<string>();
    const savedHistoryBoundary = this.savedHistoryBoundary(messages, identities);
    const coveredPartKeys = options?.coveredPartKeys;
    for (const i of candidateIndices) {
      const message = messages[i];
      if (asOptionalRecord(message)?.role !== "assistant") {
        continue;
      }
      if (options?.sideChat && nativeHistoryMessagePosition(message)?.inherited) {
        continue;
      }
      const identity = identities[i];
      if (!identity) {
        continue;
      }
      const { sourceKey, rowKey, partKey, isUniqueSource } = identity;
      const isCovered =
        (isUniqueSource && sourceKey !== null && coveredSourceKeys.has(sourceKey)) ||
        Boolean(coveredPartKeys?.has(partKey));
      const replacedOlderPrev = replacedOlderPrevByIndex.get(i);
      let seenPrev = this.seenAssistantMessages.get(rowKey);
      let lineagePrev = lineagePrevByIndex.get(i);
      if (seenPrev === undefined && !lineagePrev && !isUniqueSource && !isTargetedOnly) {
        lineagePrev = matchRepeatedRowLineage(i, identity, message);
      }
      if (lineagePrev) {
        if (!this.replyReceipts.has(partKey)) {
          const carriedReceipt = this.replyReceipts.get(lineagePrev.partKey);
          if (carriedReceipt) {
            this.recordReceipt(partKey, { ...carriedReceipt });
          }
        }
        this.pendingEarlierRowKeys.delete(lineagePrev.partKey);
        this.pendingLocalEarlierRowKeys.delete(lineagePrev.partKey);
        this.pendingProjectedParts.delete(lineagePrev.partKey);
        seenPrev = lineagePrev.message;
      }
      const prevMessage = seenPrev ?? replacedOlderPrev;
      this.trackSeenAssistantMessage(rowKey, message);
      const wasPending = this.pendingEarlierRowKeys.has(partKey);
      const wasPendingLocal = this.pendingLocalEarlierRowKeys.has(partKey);
      const isTargetedRow = sourceKey !== null && targetedSourceKeys.has(sourceKey);
      if (wasPending || wasPendingLocal) {
        presentPendingPartKeys.add(partKey);
      }
      if (prevMessage === message && !wasPending && !wasPendingLocal && !isTargetedRow) {
        if (isCovered) {
          this.pendingEarlierRowKeys.delete(partKey);
        }
        continue;
      }
      const mediaSummary = assistantMessageMediaAnnouncements(message, mediaOptions);
      if (mediaSummary.hasPendingLocal) {
        this.pendingLocalEarlierRowKeys.add(partKey);
        presentPendingPartKeys.add(partKey);
      } else {
        this.pendingLocalEarlierRowKeys.delete(partKey);
      }
      if (isCovered) {
        continue;
      }
      const isNewlyAppended =
        options?.previousLiveBoundary !== undefined && i > options.previousLiveBoundary;
      if (prevMessage === undefined && !isTargetedRow && !isNewlyAppended) {
        continue;
      }
      const syncReceiptLocalCandidates = (targetReceipt: ReplyReceipt) => {
        const currentLocalCandidates = localCandidateKeys(message);
        if (options?.muted) {
          const addedPendingLocal = subtractKeyMultiset(
            currentLocalCandidates,
            targetReceipt.observedLocalCandidates ?? [],
          );
          const newlySilencedDelivered = subtractKeyMultiset(
            addedPendingLocal,
            targetReceipt.delivered,
          );
          if (newlySilencedDelivered.length > 0) {
            targetReceipt.delivered = [...targetReceipt.delivered, ...newlySilencedDelivered];
          }
          const observedBase = targetReceipt.observedDelivered ?? targetReceipt.delivered;
          const newlyObservedLocal = subtractKeyMultiset(addedPendingLocal, observedBase);
          if (newlyObservedLocal.length > 0) {
            targetReceipt.observedDelivered = [...observedBase, ...newlyObservedLocal];
          }
        }
        targetReceipt.observedLocalCandidates = currentLocalCandidates;
      };
      const existingBeforeResolve = this.replyReceipts.get(partKey);
      if (existingBeforeResolve) {
        syncReceiptLocalCandidates(existingBeforeResolve);
      }
      const resolved = assistantEarlierRowAnnouncement(message, mediaOptions);
      if (!resolved) {
        if (!existingBeforeResolve && prevMessage !== message) {
          if (options?.muted && mediaSummary.hasLocalCandidate) {
            const deferredSource = this.deferredHistoryBaselines.get(rowKey);
            const baseSource = deferredSource ?? prevMessage;
            if (deferredSource !== undefined) {
              this.deferredHistoryBaselines.delete(rowKey);
            }
            const baseResolved = assistantEarlierRowAnnouncement(baseSource, mediaOptions);
            const baseFailures = failureKeys(baseResolved?.failures);
            const prevLocalCandidates = localCandidateKeys(baseSource);
            const currentLocalCandidates = localCandidateKeys(message);
            const addedLocalCandidates = subtractKeyMultiset(
              currentLocalCandidates,
              prevLocalCandidates,
            );
            const isRestoredSavedRow =
              deferredSource !== undefined ||
              (savedHistoryBoundary >= 0 && i <= savedHistoryBoundary);
            const resolvedBaseDelivered = isRestoredSavedRow
              ? baselineDeliveredKeysWithLocalCandidates(
                  baseSource,
                  baseResolved?.deliveredAttachments,
                )
              : deliveredKeys(baseResolved?.deliveredAttachments);
            const baseDelivered = [
              ...resolvedBaseDelivered,
              ...subtractKeyMultiset(addedLocalCandidates, resolvedBaseDelivered),
            ];
            const baseProse = Boolean(baseResolved?.prose);
            this.recordReceipt(partKey, {
              failures: baseFailures,
              delivered: baseDelivered,
              proseAnnounced: baseProse,
              observedFailures: baseFailures,
              observedDelivered: baseDelivered,
              observedLocalCandidates: currentLocalCandidates,
              observedProse: baseProse,
            });
          } else if (replacedOlderPrev !== undefined) {
            const baseResolved = assistantEarlierRowAnnouncement(replacedOlderPrev, mediaOptions);
            const baseFailures = failureKeys(baseResolved?.failures);
            const baseDelivered = baselineDeliveredKeysWithLocalCandidates(
              replacedOlderPrev,
              baseResolved?.deliveredAttachments,
            );
            const baseProse = Boolean(baseResolved?.prose);
            this.recordReceipt(partKey, {
              failures: baseFailures,
              delivered: baseDelivered,
              proseAnnounced: baseProse,
              observedFailures: baseFailures,
              observedDelivered: baseDelivered,
              observedLocalCandidates: localCandidateKeys(message),
              observedProse: baseProse,
            });
          }
        }
        this.pendingEarlierRowKeys.delete(partKey);
        continue;
      }
      const hadExistingReceipt = this.replyReceipts.has(partKey);
      let hadDeferredBaseline = false;
      if (!hadExistingReceipt) {
        const deferredSource = this.deferredHistoryBaselines.get(rowKey);
        if (deferredSource !== undefined) {
          hadDeferredBaseline = true;
          this.deferredHistoryBaselines.delete(rowKey);
          const baselineResolved = assistantEarlierRowAnnouncement(deferredSource, mediaOptions);
          const baseFailures = failureKeys(baselineResolved?.failures);
          const baseDelivered = baselineDeliveredKeysWithLocalCandidates(
            deferredSource,
            baselineResolved?.deliveredAttachments,
          );
          const baseProse = Boolean(baselineResolved?.prose);
          this.recordReceipt(partKey, {
            failures: baseFailures,
            delivered: baseDelivered,
            proseAnnounced: baseProse,
            observedFailures: baseFailures,
            observedDelivered: baseDelivered,
            observedLocalCandidates: localCandidateKeys(deferredSource),
            observedProse: baseProse,
          });
        } else if (savedHistoryBoundary >= 0 && i <= savedHistoryBoundary) {
          hadDeferredBaseline = true;
          const baselineSource = replacedOlderPrev ?? message;
          const baselineResolved = replacedOlderPrev
            ? assistantEarlierRowAnnouncement(replacedOlderPrev, mediaOptions)
            : resolved;
          const baseFailures = failureKeys(baselineResolved?.failures);
          const baseDelivered = baselineDeliveredKeysWithLocalCandidates(
            baselineSource,
            baselineResolved?.deliveredAttachments,
          );
          const baseProse = Boolean(baselineResolved?.prose);
          this.recordReceipt(partKey, {
            failures: baseFailures,
            delivered: baseDelivered,
            proseAnnounced: baseProse,
            observedFailures: baseFailures,
            observedDelivered: baseDelivered,
            observedLocalCandidates: localCandidateKeys(baselineSource),
            observedProse: baseProse,
          });
        } else {
          const prevResolved =
            prevMessage === undefined || prevMessage === message
              ? null
              : replacedOlderPrev
                ? assistantEarlierRowAnnouncement(replacedOlderPrev, mediaOptions)
                : assistantMessageAttachmentAnnouncement(prevMessage, mediaOptions).announcement;
          const prevFailures = failureKeys(prevResolved?.failures);
          const prevDelivered = deliveredKeys(prevResolved?.deliveredAttachments);
          const prevProse = Boolean(replacedOlderPrev && prevResolved?.prose);
          this.recordReceipt(partKey, {
            failures: prevFailures,
            delivered: prevDelivered,
            proseAnnounced: prevProse,
            observedFailures: prevFailures,
            observedDelivered: prevDelivered,
            observedLocalCandidates: localCandidateKeys(prevMessage),
            observedProse: prevProse,
          });
        }
      }
      const receipt = this.replyReceipts.get(partKey);
      if (receipt && !existingBeforeResolve) {
        syncReceiptLocalCandidates(receipt);
      }
      const includeFirstProse = Boolean(
        resolved.prose &&
        (hadExistingReceipt || hadDeferredBaseline || replacedOlderPrev !== undefined) &&
        receipt &&
        !receipt.proseAnnounced &&
        (receipt.delivered.length > 0 || receipt.failures.length > 0),
      );
      if (
        !includeFirstProse &&
        resolved.failures.length === 0 &&
        resolved.deliveredAttachments.length === 0
      ) {
        this.pendingEarlierRowKeys.delete(partKey);
        continue;
      }
      parts.push({
        key: partKey,
        text: "",
        source: message,
        structured: true,
        ...(includeFirstProse ? { prose: resolved.prose } : {}),
        failures: resolved.failures,
        deliveredAttachments: resolved.deliveredAttachments,
      });
    }
    if (!isTargetedOnly) {
      for (const partKey of this.pendingEarlierRowKeys) {
        if (!presentPendingPartKeys.has(partKey)) {
          this.pendingEarlierRowKeys.delete(partKey);
        }
      }
      for (const partKey of this.pendingLocalEarlierRowKeys) {
        if (!presentPendingPartKeys.has(partKey)) {
          this.pendingLocalEarlierRowKeys.delete(partKey);
        }
      }
    }
    return parts;
  }

  private recordReceipt(
    key: string,
    receipt: ReplyReceipt,
    protectedKeys?: ReadonlySet<string>,
  ): void {
    this.replyReceipts.delete(key);
    this.replyReceipts.set(key, receipt);
    if (this.replyReceipts.size > MAX_TRACKED_REPLY_RECEIPTS) {
      for (const oldest of this.replyReceipts.keys()) {
        if (this.replyReceipts.size <= MAX_TRACKED_REPLY_RECEIPTS) {
          break;
        }
        if (
          oldest === key ||
          protectedKeys?.has(oldest) ||
          this.pendingEarlierRowKeys.has(oldest) ||
          this.pendingProjectedParts.has(oldest) ||
          this.pendingLocalEarlierRowKeys.has(oldest)
        ) {
          continue;
        }
        this.replyReceipts.delete(oldest);
      }
    }
  }

  needsLiveStreamProse(streamKey: string): boolean {
    return !this.replyReceipts.get(streamKey)?.proseAnnounced;
  }

  sync(announcement: TranscriptAnnouncement | null, announce: boolean): void {
    if (!announce && !this.initialized) {
      return;
    }
    const previousTail = this.lastMessage;
    const messages = announcement?.messages ?? [];
    this.lastMessage = messages.at(-1);
    const reply = announcement?.reply;
    const fallback = announcement?.fallback;
    const previousMessages = this.lastBaselineMessages;
    const messagesChanged =
      messages !== this.lastBaselineMessages || messages.length !== this.lastBaselineMessagesLength;
    if (messagesChanged) {
      this.lastBaselineMessages = messages;
      this.lastBaselineMessagesLength = messages.length;
      if (this.savedHistoryTail !== null && this.savedHistoryBoundary(messages) < 0) {
        this.deferredHistoryBaselines.clear();
        this.seenAssistantMessages.clear();
        this.pendingEarlierRowKeys.clear();
        this.pendingLocalEarlierRowKeys.clear();
        this.savedHistoryTail = null;
        this.savedHistoryBaselineEstablished = false;
      }
    }
    const settlement = announcement?.availabilitySettlement;
    let settledMessageIds: string[] | undefined;
    let hasUntargetedSettlement = false;
    if (settlement !== undefined) {
      const prevVersion = this.lastSettlementVersion ?? settlement.version;
      this.lastSettlementVersion = settlement.version;
      if (settlement.version > prevVersion) {
        const newEvents = settlement.events.filter((entry) => entry.version > prevVersion);
        const ids: string[] = [];
        for (const entry of newEvents) {
          if (typeof entry.messageId === "string" && entry.messageId.length > 0) {
            ids.push(entry.messageId);
          } else {
            hasUntargetedSettlement = true;
          }
        }
        if (newEvents.length === 0) {
          hasUntargetedSettlement = true;
        }
        settledMessageIds = ids;
      } else {
        settledMessageIds = [];
      }
    }
    const resolvePreviousLiveBoundary = (): number | undefined => {
      if (previousTail !== undefined) {
        const index = sourceIndex(messages, previousTail);
        return index >= 0 ? index : undefined;
      }
      return this.savedHistoryBaselineEstablished ? -1 : undefined;
    };
    const collectRefreshedPendingProjectedParts = (
      coveredReceiptKeys: ReadonlySet<string>,
    ): AnnouncementPart[] => {
      if (this.pendingProjectedParts.size === 0) {
        return [];
      }
      const refreshedParts: AnnouncementPart[] = [];
      for (const [receiptKey, pendingPart] of this.pendingProjectedParts) {
        if (coveredReceiptKeys.has(receiptKey)) {
          continue;
        }
        const currentMessage =
          announcement?.resolveProjectedMessage?.(receiptKey) ??
          (pendingPart.source !== undefined && messages.includes(pendingPart.source)
            ? pendingPart.source
            : undefined);
        if (currentMessage === undefined) {
          this.pendingProjectedParts.delete(receiptKey);
          continue;
        }
        const refreshed = assistantEarlierRowAnnouncement(
          currentMessage,
          announcement?.mediaOptions,
        );
        if (!refreshed) {
          this.pendingProjectedParts.delete(receiptKey);
          continue;
        }
        const refreshedPart: AnnouncementPart = {
          key: receiptKey,
          text: "",
          source: currentMessage,
          structured: true,
          ...(refreshed.prose ? { prose: refreshed.prose } : {}),
          failures: refreshed.failures,
          deliveredAttachments: refreshed.deliveredAttachments,
        };
        this.pendingProjectedParts.set(receiptKey, refreshedPart);
        refreshedParts.push(refreshedPart);
      }
      return refreshedParts;
    };
    if (!this.initialized || !announce) {
      const wasInitialized = this.initialized;
      const previouslySeenKeys = wasInitialized ? new Set(this.seenAssistantMessages.keys()) : null;
      if (!this.initialized || !this.savedHistoryBaselineEstablished) {
        this.seedSavedHistoryBaselines(messages);
      }
      this.initialized = true;
      const seedQuietPart = (part: AnnouncementPart, protectedKeys: ReadonlySet<string>) => {
        const sourceKey =
          part.source !== undefined ? transcriptMessageSourceKey(part.source) : null;
        const wasSeenBefore =
          sourceKey !== null &&
          (previouslySeenKeys !== null
            ? previouslySeenKeys.has(sourceKey)
            : this.seenAssistantMessages.has(sourceKey));
        if (sourceKey) {
          this.deferredHistoryBaselines.delete(sourceKey);
        }
        const receiptKey = receiptKeyForPart(part);
        const currentFailures = failureKeys(part.failures);
        const currentDelivered = deliveredKeys(part.deliveredAttachments);
        const currentLocalCandidates = localCandidateKeys(part.source);
        const currentProse = Boolean(part.prose || !part.structured);
        const existing = this.replyReceipts.get(receiptKey);
        if (!existing) {
          const baselineDelivered =
            !wasInitialized || !wasSeenBefore
              ? baselineDeliveredKeysWithLocalCandidates(part.source, part.deliveredAttachments)
              : currentDelivered;
          this.recordReceipt(
            receiptKey,
            {
              failures: currentFailures,
              delivered: baselineDelivered,
              proseAnnounced: currentProse,
              observedFailures: currentFailures,
              observedDelivered: baselineDelivered,
              observedLocalCandidates: currentLocalCandidates,
              observedProse: currentProse,
            },
            protectedKeys,
          );
          return;
        }
        // While muted, silence any cues (including newly added pending local previews) that
        // arrived during mute while preserving cues that were already pending before muting began.
        const addedFailures = newlyAddedFailures(
          { failures: existing.observedFailures ?? existing.failures },
          part.failures,
        ).map((failure) => failure.key);
        const addedDelivered = newlyDeliveredAttachments(
          existing.observedDelivered ?? existing.delivered,
          part.deliveredAttachments,
        ).map((cue) => cue.key);
        const addedPendingLocal = subtractKeyMultiset(
          currentLocalCandidates,
          existing.observedLocalCandidates ?? [],
        );
        const newlySilencedDelivered = [
          ...addedDelivered,
          ...subtractKeyMultiset(addedPendingLocal, [...existing.delivered, ...addedDelivered]),
        ];
        const nextDelivered = newlySilencedDelivered.length
          ? [...existing.delivered, ...newlySilencedDelivered]
          : existing.delivered;
        const nextObservedDelivered = [
          ...currentDelivered,
          ...subtractKeyMultiset(addedPendingLocal, currentDelivered),
        ];
        const addedProse = currentProse && !(existing.observedProse ?? existing.proseAnnounced);
        this.recordReceipt(
          receiptKey,
          {
            failures: addedFailures.length
              ? [...existing.failures, ...addedFailures]
              : existing.failures,
            delivered: nextDelivered,
            proseAnnounced: existing.proseAnnounced || addedProse,
            observedFailures: currentFailures,
            observedDelivered: nextObservedDelivered,
            observedLocalCandidates: currentLocalCandidates,
            observedProse: currentProse,
          },
          protectedKeys,
        );
      };
      const quietParts: AnnouncementPart[] = [];
      if (reply) {
        quietParts.push(reply);
        const quietProgress = wasInitialized
          ? (reply.progressAttachments ?? reply.resolveProgressAttachments?.() ?? [])
          : (reply.progressAttachments ?? []);
        for (const progress of quietProgress) {
          quietParts.push(progress);
        }
      }
      const hasMutedSettledTargets = Boolean(settledMessageIds && settledMessageIds.length > 0);
      const needsMutedFullEarlierScan =
        messagesChanged ||
        this.pendingEarlierRowKeys.size > 0 ||
        ((settledMessageIds === undefined || hasUntargetedSettlement) &&
          this.pendingLocalEarlierRowKeys.size > 0);
      if (wasInitialized && (needsMutedFullEarlierScan || hasMutedSettledTargets)) {
        const coveredSourceKeys = new Set<string>();
        const coveredPartKeys = new Set<string>();
        for (const part of quietParts) {
          coveredPartKeys.add(receiptKeyForPart(part));
          if (part.source !== undefined) {
            const sourceKey = transcriptMessageSourceKey(part.source);
            if (sourceKey) {
              coveredSourceKeys.add(sourceKey);
            }
          }
        }
        const earlierMutedParts = this.collectReplacedEarlierAssistantAttachments(
          messages,
          coveredSourceKeys,
          announcement?.mediaOptions,
          {
            muted: true,
            previousLiveBoundary: resolvePreviousLiveBoundary(),
            sideChat: announcement?.sideChat,
            coveredPartKeys,
            ...(messagesChanged && previousMessages ? { previousMessages } : {}),
            ...(!needsMutedFullEarlierScan && hasMutedSettledTargets
              ? { targetedMessageIds: settledMessageIds }
              : {}),
          },
        );
        for (const part of earlierMutedParts) {
          quietParts.push(part);
        }
      }
      const quietBatchReceiptKeys = new Set(quietParts.map((part) => receiptKeyForPart(part)));
      const mutedPendingProjectedParts =
        collectRefreshedPendingProjectedParts(quietBatchReceiptKeys);
      for (const part of mutedPendingProjectedParts) {
        quietBatchReceiptKeys.add(receiptKeyForPart(part));
      }
      for (const part of quietParts) {
        seedQuietPart(part, quietBatchReceiptKeys);
      }
      for (const part of mutedPendingProjectedParts) {
        seedQuietPart(part, quietBatchReceiptKeys);
      }
      if (wasInitialized && previouslySeenKeys !== null) {
        for (const [rowKey, message] of this.seenAssistantMessages) {
          if (previouslySeenKeys.has(rowKey)) {
            continue;
          }
          const partKey = rowKey.includes(":projection:") ? rowKey : `source:${rowKey}`;
          const projected = projectStableMessageMedia(message);
          if (this.replyReceipts.has(partKey)) {
            if (!projected.hasUnsettledDirective) {
              this.pendingLocalEarlierRowKeys.delete(partKey);
            }
            continue;
          }
          if (!projected.hasLocalCandidate) {
            continue;
          }
          const resolved = assistantEarlierRowAnnouncement(message, announcement?.mediaOptions);
          const baseFailures = failureKeys(resolved?.failures);
          const baseDelivered = baselineDeliveredKeysWithLocalCandidates(
            message,
            resolved?.deliveredAttachments,
          );
          const baseProse = Boolean(resolved?.prose);
          this.recordReceipt(
            partKey,
            {
              failures: baseFailures,
              delivered: baseDelivered,
              proseAnnounced: baseProse,
              observedFailures: baseFailures,
              observedDelivered: baseDelivered,
              observedProse: baseProse,
            },
            quietBatchReceiptKeys,
          );
          if (!projected.hasUnsettledDirective) {
            this.pendingLocalEarlierRowKeys.delete(partKey);
          }
        }
      }
      if (!wasInitialized) {
        this.lastAttemptedBatchSignature = null;
      } else {
        const fullQuietSignature = quietParts.length > 0 ? batchSnapshotSignature(quietParts) : "";
        if (fullQuietSignature !== this.lastAttemptedBatchSignature) {
          const signatureQuietParts = quietParts.filter((part) => {
            const key = receiptKeyForPart(part);
            return !this.pendingProjectedParts.has(key) && !this.pendingEarlierRowKeys.has(key);
          });
          this.lastAttemptedBatchSignature =
            signatureQuietParts.length > 0 ? batchSnapshotSignature(signatureQuietParts) : "";
        }
      }
      this.fallbackKey = fallback?.key;
      this.current = null;
      return;
    }
    if (fallback && previousTail !== undefined && fallback.key !== this.fallbackKey) {
      const boundary = sourceIndex(messages, previousTail);
      const position = boundary >= 0 ? sourceIndex(messages, fallback.source) : -1;
      if (position >= 0 && position <= boundary) {
        this.fallbackKey = fallback.key;
      }
    }

    const resolvePrevious = (part: AnnouncementPart): ReplyReceipt | undefined => {
      const receiptKey = receiptKeyForPart(part);
      const usesProjectionKey = part.key.includes(":projection:");
      let previous = this.replyReceipts.get(receiptKey);
      if (!previous && part.source !== undefined) {
        const replySourceKey = transcriptMessageSourceKey(part.source);
        if (
          usesProjectionKey &&
          replySourceKey &&
          this.seenAssistantMessages.get(replySourceKey) === part.source
        ) {
          const priorUniqueReceipt = this.replyReceipts.get(`source:${replySourceKey}`);
          if (priorUniqueReceipt) {
            previous = priorUniqueReceipt;
            this.recordReceipt(receiptKey, previous);
            return previous;
          }
        }
        const deferredSource = replySourceKey
          ? this.deferredHistoryBaselines.get(replySourceKey)
          : undefined;
        if (
          deferredSource !== undefined &&
          (!usesProjectionKey || deferredSource === part.source)
        ) {
          this.deferredHistoryBaselines.delete(replySourceKey!);
          if (deferredSource === part.source) {
            previous = {
              failures: failureKeys(part.failures),
              delivered: baselineDeliveredKeysWithLocalCandidates(
                deferredSource,
                part.deliveredAttachments,
              ),
              proseAnnounced: Boolean(part.prose || !part.structured),
            };
          } else {
            const resolved = assistantEarlierRowAnnouncement(
              deferredSource,
              announcement?.mediaOptions,
            );
            previous = {
              failures: failureKeys(resolved?.failures),
              delivered: baselineDeliveredKeysWithLocalCandidates(
                deferredSource,
                resolved?.deliveredAttachments,
              ),
              proseAnnounced: Boolean(resolved?.prose),
            };
          }
          this.recordReceipt(receiptKey, previous);
        } else if (this.savedHistoryTail !== null) {
          const boundary = this.savedHistoryBoundary(messages);
          const position = boundary >= 0 ? sourceIndex(messages, part.source) : -1;
          if (position >= 0 && position <= boundary) {
            previous = {
              failures: failureKeys(part.failures),
              delivered: deliveredKeys(part.deliveredAttachments),
              proseAnnounced: Boolean(part.prose || !part.structured),
            };
            this.recordReceipt(receiptKey, previous);
          }
        }
      }
      return previous;
    };

    const candidates: PendingPartDelta[] = [];
    const orderedParts: Array<{ part: AnnouncementPart; isPrimary: boolean }> = [];
    if (reply) {
      const progressParts = reply.progressAttachments ?? reply.resolveProgressAttachments?.() ?? [];
      orderedParts.push(
        { part: reply, isPrimary: true },
        ...progressParts.map((part) => ({ part, isPrimary: false })),
      );
    }
    const hasSettledTargets = Boolean(settledMessageIds && settledMessageIds.length > 0);
    const needsFullEarlierScan =
      messagesChanged ||
      this.pendingEarlierRowKeys.size > 0 ||
      ((settledMessageIds === undefined || hasUntargetedSettlement) &&
        this.pendingLocalEarlierRowKeys.size > 0);
    if (needsFullEarlierScan || hasSettledTargets) {
      const coveredSourceKeys = new Set<string>();
      const coveredPartKeys = new Set<string>();
      for (const { part } of orderedParts) {
        coveredPartKeys.add(receiptKeyForPart(part));
        if (part.source !== undefined) {
          const sourceKey = transcriptMessageSourceKey(part.source);
          if (sourceKey) {
            coveredSourceKeys.add(sourceKey);
          }
        }
      }
      const earlierParts = this.collectReplacedEarlierAssistantAttachments(
        messages,
        coveredSourceKeys,
        announcement?.mediaOptions,
        {
          previousLiveBoundary: resolvePreviousLiveBoundary(),
          sideChat: announcement?.sideChat,
          coveredPartKeys,
          ...(messagesChanged && previousMessages ? { previousMessages } : {}),
          ...(!needsFullEarlierScan && hasSettledTargets
            ? { targetedMessageIds: settledMessageIds }
            : {}),
        },
      );
      for (const part of earlierParts) {
        orderedParts.push({ part, isPrimary: false });
      }
    }
    if (this.pendingProjectedParts.size > 0) {
      const coveredReceiptKeys = new Set(orderedParts.map(({ part }) => receiptKeyForPart(part)));
      for (const refreshedPart of collectRefreshedPendingProjectedParts(coveredReceiptKeys)) {
        orderedParts.push({ part: refreshedPart, isPrimary: false });
      }
    }
    if (orderedParts.length > 0) {
      for (const { part } of orderedParts) {
        if (part.source === undefined) {
          continue;
        }
        const receiptKey = receiptKeyForPart(part);
        const existing = this.replyReceipts.get(receiptKey);
        if (existing) {
          existing.observedLocalCandidates = localCandidateKeys(part.source);
        }
      }
      const batchSignature = batchSnapshotSignature(orderedParts.map(({ part }) => part));
      if (batchSignature !== this.lastAttemptedBatchSignature) {
        this.lastAttemptedBatchSignature = batchSignature;
        for (const { part, isPrimary } of orderedParts) {
          const previous = resolvePrevious(part);
          if (part.structured) {
            const deltaFailures = previous
              ? newlyAddedFailures(previous, part.failures)
              : (part.failures ?? []);
            const deltaDelivered = previous
              ? newlyDeliveredAttachments(previous.delivered, part.deliveredAttachments)
              : (part.deliveredAttachments ?? []);
            const allowProse =
              (isPrimary && !part.firstCaptionOnly) ||
              Boolean(
                previous &&
                !previous.proseAnnounced &&
                (previous.delivered.length > 0 || previous.failures.length > 0),
              );
            const deltaProse =
              allowProse && !previous?.proseAnnounced && part.prose ? part.prose : "";
            if (deltaFailures.length === 0 && deltaDelivered.length === 0 && !deltaProse) {
              continue;
            }
            candidates.push({
              part,
              isPrimary,
              previous,
              deltaFailures,
              deltaDelivered,
              deltaProse,
              spokenFailures: [],
              spokenDelivered: [],
              spokenProse: false,
            });
          } else if (!previous) {
            candidates.push({
              part,
              isPrimary,
              previous,
              deltaFailures: [],
              deltaDelivered: [],
              deltaProse: part.text,
              spokenFailures: [],
              spokenDelivered: [],
              spokenProse: false,
            });
          }
        }
      }
    } else {
      this.lastAttemptedBatchSignature = "";
    }

    const segments: string[] = [];
    let replyBudget = ANNOUNCEMENT_MAX_CHARS;
    const appendSegment = (text: string) => {
      if (!text) {
        return;
      }
      const sep = segments.length > 0 ? 1 : 0;
      segments.push(text);
      replyBudget -= text.length + sep;
    };
    const emitFailuresFor = (candidate: PendingPartDelta): boolean => {
      for (const failure of candidate.deltaFailures) {
        const formatted = formatAttachmentFailure(failure);
        const sep = segments.length > 0 ? 1 : 0;
        const available = replyBudget - sep;
        if (available <= 0) {
          return true;
        }
        if (formatted.length <= available) {
          appendSegment(formatted);
          candidate.spokenFailures.push(failure.key);
        } else {
          const excerpt = truncateUtf16Safe(formatted, available);
          if (excerpt) {
            appendSegment(excerpt);
            if (!candidate.spokenFailures.length && formatted.length > ANNOUNCEMENT_MAX_CHARS) {
              candidate.spokenFailures.push(failure.key);
            }
          }
          replyBudget = 0;
          return true;
        }
      }
      return false;
    };

    const primary = candidates.find((candidate) => candidate.isPrimary);
    const earlierDeliveredCandidates = candidates.filter(
      (candidate) => !candidate.isPrimary && candidate.deltaDelivered.length > 0,
    );
    const hasProgressDelivered = earlierDeliveredCandidates.length > 0;
    const hasProgressProse = candidates.some(
      (candidate) => !candidate.isPrimary && Boolean(candidate.deltaProse),
    );
    const planBatchDeliveredAttachments = (
      batchCandidates: readonly PendingPartDelta[],
      totalBudget: number,
      hasLeadingSegment: boolean,
    ): {
      used: number;
      earlierUsed: number;
      namedCount: number;
      entries: Array<{ candidate: PendingPartDelta; text: string; announcedDelivered: string[] }>;
    } => {
      const perCandidate: Array<{
        candidate: PendingPartDelta;
        formatted: Array<{ cue: DeliveredAttachmentCue; label: string }>;
        selectedLabels: string[];
        announcedDelivered: string[];
        overflowCue: string;
      }> = batchCandidates.map((candidate) => ({
        candidate,
        formatted: candidate.deltaDelivered.map((cue) => ({
          cue,
          label: formatDeliveredAttachment(cue),
        })),
        selectedLabels: [],
        announcedDelivered: [],
        overflowCue: "",
      }));
      let used = 0;
      let namedCount = 0;
      const sepCost = () => (hasLeadingSegment || used > 0 ? 1 : 0);

      // Pass A: Fit complete filenames across all rows in the batch before any row spends budget
      // on an overflow count ("+N attached file(s)").
      for (const entry of perCandidate) {
        for (const { cue, label } of entry.formatted) {
          const cost = label.length + sepCost();
          if (used + cost <= totalBudget) {
            entry.selectedLabels.push(label);
            entry.announcedDelivered.push(cue.key);
            used += cost;
            namedCount += 1;
          }
        }
      }

      // Pass A2: If no complete filename fit anywhere, allow truncating an inherently oversized
      // (> ANNOUNCEMENT_MAX_CHARS) filename on the first eligible row.
      if (namedCount === 0) {
        for (const entry of perCandidate) {
          const first = entry.formatted[0];
          if (!first || first.label.length <= ANNOUNCEMENT_MAX_CHARS) {
            continue;
          }
          const sep = sepCost();
          const overflowReserve =
            entry.formatted.length > 1
              ? 1 + formatOmittedAttachmentsCue(entry.formatted.length - 1).length
              : 0;
          const filenameBudget = totalBudget - used - sep - overflowReserve;
          if (filenameBudget >= MIN_USABLE_LABEL) {
            const excerpt = truncateUtf16Safe(first.label, filenameBudget);
            if (excerpt) {
              entry.selectedLabels.push(excerpt);
              entry.announcedDelivered.push(first.cue.key);
              used += excerpt.length + sep;
              namedCount += 1;
              break;
            }
          }
        }
      }

      // Pass B: Spend any remaining budget on overflow counts for rows with omitted files.
      for (const entry of perCandidate) {
        const omittedCount = entry.formatted.length - entry.announcedDelivered.length;
        if (omittedCount <= 0) {
          continue;
        }
        const cue = formatOmittedAttachmentsCue(omittedCount);
        const cost = cue.length + sepCost();
        if (used + cost <= totalBudget) {
          entry.overflowCue = cue;
          used += cost;
        }
      }

      const entries = perCandidate
        .map((entry) => ({
          candidate: entry.candidate,
          text: [...entry.selectedLabels, entry.overflowCue].filter(Boolean).join(" "),
          announcedDelivered: entry.announcedDelivered,
        }))
        .filter((entry) => Boolean(entry.text));
      const earlierUsed = entries.reduce(
        (sum, entry) => (entry.candidate.isPrimary ? sum : sum + entry.text.length + 1),
        0,
      );

      return { used, earlierUsed, namedCount, entries };
    };

    // Tier 1: All named attachment failures first (primary, then earlier progress/commentary
    // rows) so complete failure cues and recovery instructions are never truncated by prose
    // reservations (#131826, #132102).
    let failureExhausted = false;
    if (primary && primary.deltaFailures.length > 0) {
      failureExhausted = emitFailuresFor(primary);
    }
    for (const candidate of candidates) {
      if (failureExhausted || candidate.isPrimary || candidate.deltaFailures.length === 0) {
        continue;
      }
      failureExhausted = emitFailuresFor(candidate);
    }

    // Tier 2: Primary reply prose/caption and primary delivered attachments. Reserve space for
    // pending delivered attachment cues and earlier first captions across the run after
    // guaranteeing at least min(prose.length, MIN_USABLE_CAPTION) for the final answer.
    if (primary && (primary.deltaProse || primary.deltaDelivered.length > 0)) {
      const sep = segments.length > 0 ? 1 : 0;
      const available = replyBudget - sep;
      if (available > 0) {
        if (primary.part.structured) {
          const deliveredForTier2 = primary.deltaDelivered;
          if (!primary.deltaProse && hasProgressDelivered && deliveredForTier2.length > 0) {
            const batchPlan = planBatchDeliveredAttachments(
              [primary, ...earlierDeliveredCandidates],
              replyBudget,
              segments.length > 0,
            );
            const primaryEntry = batchPlan.entries.find((entry) => entry.candidate.isPrimary);
            if (primaryEntry) {
              appendSegment(primaryEntry.text);
              primary.spokenDelivered.push(...primaryEntry.announcedDelivered);
            }
          } else {
            let tier2Budget = available;
            let plannedPrimaryEntry:
              | { candidate: PendingPartDelta; text: string; announcedDelivered: string[] }
              | undefined;
            let usedBatchPrimaryPlan = false;
            if ((hasProgressDelivered || hasProgressProse) && primary.deltaProse) {
              const minProseReserve = Math.min(primary.deltaProse.length, MIN_USABLE_CAPTION);
              let remainingAfterMinProse = Math.max(0, available - minProseReserve);
              const batchCandidates =
                deliveredForTier2.length > 0
                  ? [primary, ...earlierDeliveredCandidates]
                  : earlierDeliveredCandidates;
              let batchDelivered = planBatchDeliveredAttachments(
                batchCandidates,
                remainingAfterMinProse,
                true,
              );
              if (batchCandidates.length > 0 && batchDelivered.namedCount === 0) {
                const shortProseReserve = minProseBudgetFor(primary.deltaProse);
                if (shortProseReserve < minProseReserve) {
                  const retryRoom = Math.max(0, available - shortProseReserve);
                  const retryBatch = planBatchDeliveredAttachments(
                    batchCandidates,
                    retryRoom,
                    true,
                  );
                  if (retryBatch.namedCount > 0) {
                    remainingAfterMinProse = retryRoom;
                    batchDelivered = retryBatch;
                  }
                }
              }
              if (deliveredForTier2.length > 0) {
                usedBatchPrimaryPlan = true;
                plannedPrimaryEntry = batchDelivered.entries.find(
                  (entry) => entry.candidate.isPrimary,
                );
              }
              let reservedForCues = batchDelivered.earlierUsed;
              const earlierProseRoom = Math.max(0, remainingAfterMinProse - batchDelivered.used);
              const earlierProses = candidates
                .filter((candidate) => !candidate.isPrimary && Boolean(candidate.deltaProse))
                .map((candidate) => candidate.deltaProse);
              const fairReserved = allocateFairProseBudgets(earlierProses, earlierProseRoom, true);
              for (const budget of fairReserved) {
                if (budget > 0) {
                  reservedForCues += budget + 1;
                }
              }
              tier2Budget = available - reservedForCues;
            }
            if (usedBatchPrimaryPlan) {
              const allowShortExcerpt = segments.length > 0 && !primary.previous;
              const deliveredText = plannedPrimaryEntry?.text ?? "";
              const proseBudget = tier2Budget - (deliveredText ? deliveredText.length + 1 : 0);
              const proseText =
                proseBudget > 0 &&
                (allowShortExcerpt || proseBudget >= minProseBudgetFor(primary.deltaProse))
                  ? truncateUtf16Safe(primary.deltaProse, proseBudget)
                  : "";
              const combined = [proseText, deliveredText].filter(Boolean).join(" ");
              if (combined) {
                appendSegment(combined);
              }
              if (plannedPrimaryEntry) {
                primary.spokenDelivered.push(...plannedPrimaryEntry.announcedDelivered);
              }
              primary.spokenProse = Boolean(proseText);
            } else {
              const composed = composeDeliveredAndProse(
                deliveredForTier2,
                primary.deltaProse,
                tier2Budget,
                { allowShortExcerpt: segments.length > 0 && !primary.previous },
              );
              if (composed.text) {
                appendSegment(composed.text);
                primary.spokenDelivered.push(...composed.announcedDelivered);
                primary.spokenProse = composed.announcedProse;
              }
            }
          }
        } else if (available >= minProseBudgetFor(primary.deltaProse)) {
          const excerpt = truncateUtf16Safe(primary.deltaProse, available);
          if (excerpt) {
            appendSegment(excerpt);
            primary.spokenProse = true;
          }
        }
      }
    }

    // Tier 4a: Optional delivered attachments on earlier/progress rows. Fit complete filenames
    // across all earlier rows before spending leftover budget on overflow counts.
    if (hasProgressDelivered && replyBudget > 0) {
      const earlierPlan = planBatchDeliveredAttachments(
        earlierDeliveredCandidates,
        replyBudget,
        segments.length > 0,
      );
      for (const entry of earlierPlan.entries) {
        appendSegment(entry.text);
        entry.candidate.spokenDelivered.push(...entry.announcedDelivered);
      }
    }

    // Tier 4b: Fair-share allocation for any previously unheard first captions added to earlier
    // attachment-only replies so one long caption cannot starve another eligible caption.
    const earlierProseCandidates = candidates.filter(
      (candidate) => !candidate.isPrimary && Boolean(candidate.deltaProse),
    );
    if (earlierProseCandidates.length > 0 && replyBudget > 0) {
      const fairBudgets = allocateFairProseBudgets(
        earlierProseCandidates.map((candidate) => candidate.deltaProse),
        replyBudget,
        segments.length > 0,
      );
      for (let i = 0; i < earlierProseCandidates.length; i += 1) {
        const candidate = earlierProseCandidates[i]!;
        const proseBudget = fairBudgets[i] ?? 0;
        if (proseBudget <= 0) {
          continue;
        }
        const excerpt = truncateUtf16Safe(candidate.deltaProse, proseBudget);
        if (excerpt) {
          appendSegment(excerpt);
          candidate.spokenProse = true;
        }
      }
    }

    const newReplyText = segments.join(" ");

    const attempt = announcement?.attempt;
    const saved = announcement?.saved;
    const newFallback = fallback && fallback.key !== this.fallbackKey;
    let alreadyAnnounced = false;
    if (newFallback) {
      this.fallbackKey = fallback.key;
      if (saved && this.pendingAttempts?.runId === saved.runId) {
        if (saved.phase === "restored") {
          this.pendingAttempts.models.delete(saved.fromModel);
          alreadyAnnounced = attempt !== undefined;
        } else {
          alreadyAnnounced = this.pendingAttempts.models.delete(saved.toModel);
        }
      }
    }
    const newAttempt =
      attempt &&
      (attempt.runId !== this.pendingAttempts?.runId ||
        !this.pendingAttempts.models.has(attempt.model));
    if (newAttempt) {
      if (this.pendingAttempts?.runId !== attempt.runId) {
        this.pendingAttempts = { runId: attempt.runId, models: new Set() };
      }
      this.pendingAttempts.models.add(attempt.model);
    }
    const activeBatchReceiptKeys = new Set(orderedParts.map(({ part }) => receiptKeyForPart(part)));
    if (newReplyText || newAttempt || (newFallback && !alreadyAnnounced)) {
      for (const candidate of candidates) {
        const receiptKey = receiptKeyForPart(candidate.part);
        this.recordReceipt(
          receiptKey,
          {
            failures: [...(candidate.previous?.failures ?? []), ...candidate.spokenFailures],
            delivered: [...(candidate.previous?.delivered ?? []), ...candidate.spokenDelivered],
            proseAnnounced: Boolean(
              candidate.previous?.proseAnnounced ||
              candidate.spokenProse ||
              ((!candidate.isPrimary || candidate.part.firstCaptionOnly) &&
                !candidate.previous &&
                Boolean(candidate.part.prose)),
            ),
            observedFailures: failureKeys(candidate.part.failures),
            observedDelivered: deliveredKeys(candidate.part.deliveredAttachments),
            observedLocalCandidates: localCandidateKeys(candidate.part.source),
            observedProse: Boolean(
              candidate.previous?.observedProse ||
              candidate.part.prose ||
              !candidate.part.structured,
            ),
          },
          activeBatchReceiptKeys,
        );
        const allCuesSpoken =
          candidate.spokenFailures.length === candidate.deltaFailures.length &&
          candidate.spokenDelivered.length === candidate.deltaDelivered.length &&
          (!candidate.deltaProse || candidate.spokenProse);
        if (receiptKey.startsWith("source:")) {
          if (allCuesSpoken) {
            this.pendingEarlierRowKeys.delete(receiptKey);
          } else {
            this.pendingEarlierRowKeys.add(receiptKey);
          }
        } else if (candidate.part.source !== undefined) {
          if (allCuesSpoken) {
            this.pendingProjectedParts.delete(receiptKey);
          } else {
            this.pendingProjectedParts.set(receiptKey, candidate.part);
          }
        }
      }
      const modelText = newAttempt
        ? attempt.text
        : newFallback && !alreadyAnnounced && fallback.text;
      const text = [modelText && truncateUtf16Safe(modelText, ANNOUNCEMENT_MAX_CHARS), newReplyText]
        .filter(Boolean)
        .join(" ");
      this.current = text ? { text } : null;
    }
  }
}
