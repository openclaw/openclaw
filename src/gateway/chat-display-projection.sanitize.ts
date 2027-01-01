import { isPendingSplitAnswer } from "@openclaw/llm-core/types";
import { estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import {
  asFiniteNumber,
  asPositiveFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import {
  asOptionalObjectRecord as readObjectRecord,
  asOptionalRecord as readRecord,
} from "@openclaw/normalization-core/record-coerce";
import { prepareAgentRunReplyText } from "../agents/agent-run-terminal-reply.js";
import { decodeRequesterOrigin } from "../agents/requester-origin.js";
import { normalizeContextUsage, normalizeUsage } from "../agents/usage.js";
import { buildInboundMediaNoteProjection } from "../auto-reply/media-note.js";
import { readTaggedReplyControl } from "../auto-reply/reply/tagged-reply-control.js";
import { buildInboundMediaUriFromPath } from "../media/inbound-media-path.js";
import { parseInboundMediaUri } from "../media/inbound-media-uri.js";
import { readPersistedMediaFacts } from "../media/media-facts.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { STATE_CONTENTION_DIAGNOSTIC } from "../sessions/session-run-error-presentation.js";
import {
  isSilentAssistantTranscriptMessage,
  assistantBlockPhase,
  inferSplitAnswerPhase,
  readAssistantTextBlocksForPhase,
  readTerminalSourceReplyDeliveryMirror,
  resolveAssistantMessagePhase,
} from "../shared/chat-message-content.js";
import { readSubagentCompletions } from "../shared/subagent-completion.js";
import { findNativeToolMarkerTextBlocks } from "../shared/text/native-tool-marker.js";
import {
  isToolHistoryBlockType,
  isToolResultHistoryBlockType,
  messageHasToolResultShape,
  projectToolResultDetails,
} from "./chat-display-projection.canvas.js";
import {
  projectAssistantCommentaryFallbacks,
  sanitizeAssistantPhasedContentBlocks,
} from "./chat-display-projection.commentary.js";
import {
  DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS,
  hasTranscriptMediaFacts,
  isAssistantInternalReasoningContentType,
  isAssistantTextContentType,
  isChatHistoryToolActivityBlock,
  isProjectedForwardedMessage,
  markChatHistoryDisplayTruncated,
  shouldPreserveAssistantControlReplyText,
  stripAssistantMediaDirectivesForDisplay,
  stripPrivateToolCallContextForDisplay,
  takeAssistantManagedMediaUrlsForDisplay,
  truncateChatHistoryText,
} from "./chat-display-projection.helpers.js";
import { projectWorkspaceConflictDetails } from "./worker-environments/workspace-conflicts.js";

const MEDIA_PRIVATE_FIELDS = ["data", "blob", "path", "file", "filePath", "localPath"] as const;
const MEDIA_REFERENCE_FIELDS = ["url", "openUrl", "image_url", "audio_url", "video_url"] as const;
const MEDIA_FACT_PRIVATE_FIELDS = [
  "workspaceDir",
  ...MEDIA_PRIVATE_FIELDS.filter((field) => field !== "path"),
] as const;

function projectChatHistoryMediaReference(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const reference = value.trim();
  if (/^\/(?:api\/chat\/media\/outgoing|media|__openclaw__)\//u.test(reference)) {
    return reference.split(/[?#]/u, 1)[0];
  }
  try {
    if (/^media:/iu.test(reference)) {
      return parseInboundMediaUri(reference)?.normalizedSource;
    }
    const url = new URL(reference);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    url.username = url.password = url.search = url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function projectChatHistoryMediaBlock(entry: Record<string, unknown>, fact = false): boolean {
  if (!fact && (typeof entry.type !== "string" || !/^(?:image|audio|video)$/u.test(entry.type))) {
    return false;
  }
  const media = entry as typeof entry & { type: "image" | "audio" | "video" };
  const hasTopLevelPayload = typeof media.data === "string" || typeof media.blob === "string";
  const source = fact ? undefined : readRecord(media.source);
  const projectedSource = source ? { ...source } : undefined;
  const records: Record<string, unknown>[] = [media, ...(projectedSource ? [projectedSource] : [])];
  if (projectedSource) {
    media.source = projectedSource;
  }
  const privateFields = fact ? MEDIA_FACT_PRIVATE_FIELDS : MEDIA_PRIVATE_FIELDS;
  const referenceFields = fact ? (["path", "url"] as const) : MEDIA_REFERENCE_FIELDS;
  const sourceIsReference =
    !source &&
    (!fact ||
      typeof media.source !== "string" ||
      /^(?:[a-z][a-z0-9+.-]*:|~?[\\/])|[\\/]/iu.test(media.source));
  let encodedPayload: string | undefined;
  for (const record of records) {
    let omitted = false;
    const payload = typeof record.data === "string" ? record.data : record.blob;
    if (encodedPayload === undefined && typeof payload === "string") {
      encodedPayload = payload;
    }
    for (const field of privateFields) {
      if (!Object.hasOwn(record, field)) {
        continue;
      }
      delete record[field];
      omitted = true;
    }
    const recordReferences =
      record === media && sourceIsReference ? [...referenceFields, "source"] : referenceFields;
    for (const field of recordReferences) {
      if (!Object.hasOwn(record, field)) {
        continue;
      }
      const inboundUri = fact ? buildInboundMediaUriFromPath(String(record[field])) : undefined;
      const projected = inboundUri ?? projectChatHistoryMediaReference(record[field]);
      record[field] = projected;
      if (projected === undefined) {
        delete record[field];
        omitted = true;
      }
    }
    if (!fact && omitted) {
      if (record === media || media.type !== "image") {
        record.omitted = true;
      }
      if (record === media || media.type !== "audio") {
        media.omitted = true;
      }
    }
  }
  if (!fact && encodedPayload !== undefined) {
    (media.type === "audio" && !hasTopLevelPayload && projectedSource
      ? projectedSource
      : media
    ).bytes = estimateBase64DecodedBytes(encodedPayload);
  }
  return true;
}

function projectChatHistoryAttachmentBlock(entry: Record<string, unknown>): boolean {
  const attachment = entry.type === "attachment" ? readRecord(entry.attachment) : undefined;
  if (!attachment) {
    return false;
  }
  const projected = { ...attachment };
  for (const field of MEDIA_PRIVATE_FIELDS) {
    delete projected[field];
  }
  projected.url = projectChatHistoryMediaReference(projected.url);
  if (!projected.url) {
    delete projected.url;
  }
  entry.attachment = projected;
  return true;
}

function projectChatHistoryMediaFacts(value: unknown): unknown[] | undefined {
  return Array.isArray(value)
    ? value.map((fact) => {
        const projected = { ...readRecord(fact) };
        projectChatHistoryMediaBlock(projected, true);
        return projected;
      })
    : undefined;
}

export function sanitizeChatHistoryContentBlock(
  block: unknown,
  opts?: { preserveExactToolPayload?: boolean; maxChars?: number; toolResultMaxChars?: number },
): { block: unknown; changed: boolean; truncated: boolean } {
  if (!block || typeof block !== "object") {
    return { block, changed: false, truncated: false };
  }
  const entry = { ...(block as Record<string, unknown>) };
  if (entry.type === "plugin_view") {
    return { block: { type: "text", text: "" }, changed: true, truncated: false };
  }
  let changed = stripPrivateToolCallContextForDisplay(entry);
  let truncated = false;
  const preserveExactToolPayload =
    opts?.preserveExactToolPayload === true || isToolHistoryBlockType(entry.type);
  const maxChars = opts?.maxChars ?? DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS;
  const toolResultMaxChars =
    opts?.preserveExactToolPayload || isToolResultHistoryBlockType(entry.type)
      ? opts?.toolResultMaxChars
      : undefined;
  if (isToolResultHistoryBlockType(entry.type) && "details" in entry) {
    const projectedDetails = projectToolResultDetails(entry.details, maxChars, entry);
    if (projectedDetails.details) {
      entry.details = projectedDetails.details;
    } else {
      delete entry.details;
    }
    changed = true;
    truncated ||= projectedDetails.truncated;
  }
  if (preserveExactToolPayload && Array.isArray(entry.content)) {
    if (typeof entry.text === "string") {
      const text = entry.content
        .flatMap((item) => {
          const value = readRecord(item)?.text;
          return typeof value === "string" ? [value] : [];
        })
        .join("\n");
      if (entry.text === text) {
        delete entry.text;
        changed = true;
      }
    }
    const content = entry.content.map((item) =>
      sanitizeChatHistoryContentBlock(item, {
        preserveExactToolPayload: true,
        maxChars,
        toolResultMaxChars,
      }),
    );
    if (content.some((item) => item.changed)) {
      entry.content = content.map((item) => item.block);
      changed = true;
    }
    truncated ||= content.some((item) => item.truncated);
  }
  for (const field of ["text", "content", "partialJson", "arguments", "thinking"] as const) {
    if (
      typeof entry[field] !== "string" ||
      (preserveExactToolPayload && (field === "partialJson" || field === "arguments"))
    ) {
      continue;
    }
    const res = truncateChatHistoryText(
      entry[field],
      maxChars,
      preserveExactToolPayload && (field === "text" || field === "content"),
      field === "text" || field === "content" ? toolResultMaxChars : undefined,
    );
    entry[field] = res.text;
    changed ||= res.truncated;
    truncated ||= res.truncated;
  }
  const replayFields = isAssistantInternalReasoningContentType(entry.type)
    ? ["signature", "data"]
    : [];
  for (const field of ["thinkingSignature", "openclawReasoningReplay", ...replayFields]) {
    if (field in entry) {
      delete entry[field];
      changed = true;
    }
  }
  const mediaChanged = projectChatHistoryMediaBlock(entry);
  const attachmentChanged = projectChatHistoryAttachmentBlock(entry);
  changed ||= mediaChanged || attachmentChanged;
  return { block: changed ? entry : block, changed, truncated };
}

function projectAssistantMixedToolContent(
  content: unknown[],
  maxChars: number,
  pending: boolean,
  inferred: ReturnType<typeof inferSplitAnswerPhase>,
): unknown[] | null {
  const hasToolHistoryBlock = content.some((block) =>
    isToolHistoryBlockType(readObjectRecord(block)?.type),
  );
  if (!hasToolHistoryBlock) {
    return null;
  }

  let hasVisibleText = false;
  const projectedContent: unknown[] = [];
  for (const block of content) {
    const entry = readObjectRecord(block);
    if (!entry) {
      continue;
    }
    if (!isAssistantTextContentType(entry.type)) {
      projectedContent.push(block);
      continue;
    }
    const phase = assistantBlockPhase(inferred, entry);
    if (pending || phase === "commentary" || (inferred === null && phase !== "final_answer")) {
      continue;
    }
    if (typeof entry.text !== "string" || !entry.text.trim()) {
      continue;
    }
    const truncated = truncateChatHistoryText(entry.text, maxChars);
    if (truncated.text.trim()) {
      projectedContent.push({ type: "text", text: truncated.text });
      hasVisibleText = true;
    }
  }

  return hasVisibleText || pending ? projectedContent : null;
}

const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
const USAGE_FIELDS = [
  "input",
  "output",
  "total",
  "totalTokens",
  "inputTokens",
  "outputTokens",
  "promptTokens",
  "completionTokens",
  "cacheRead",
  "cacheWrite",
  "cacheUnmeasuredInput",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "input_tokens",
  "output_tokens",
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
] as const;

function sanitizeNumericMetadata(
  raw: unknown,
  fields: readonly string[],
): Record<string, unknown> | undefined {
  const record = readObjectRecord(raw);
  if (!record) {
    return undefined;
  }
  const projected: Record<string, unknown> = {};
  for (const key of fields) {
    const value = asFiniteNumber(record[key]);
    if (value !== undefined) {
      projected[key] = value;
    }
  }
  if (fields === COST_FIELDS && (record.status === "partial" || record.status === "unavailable")) {
    // Clients must not show a known subtotal as the whole price.
    projected.status = record.status;
  }
  if (fields === USAGE_FIELDS) {
    const generationRate = asPositiveFiniteNumber(record.generationTokensPerSecond);
    if (generationRate !== undefined) {
      projected.generationTokensPerSecond = generationRate;
    }
    for (const key of ["usageReport", "cacheTelemetry"] as const) {
      const state = readObjectRecord(record[key])?.state;
      if (state === "available" || state === "unavailable") {
        projected[key] = { state };
      }
    }
    const cost = sanitizeNumericMetadata(record.cost, COST_FIELDS);
    if (cost) {
      projected.cost = cost;
    }
    const contextUsage = normalizeContextUsage(record.contextUsage);
    if (contextUsage) {
      projected.contextUsage = contextUsage;
    }
  }
  return Object.keys(projected).length > 0 ? projected : undefined;
}

export function prepareAssistantHistoryMessage(message: unknown): unknown {
  const entry = readObjectRecord(message);
  if (
    entry?.role !== "assistant" ||
    entry.display === true ||
    entry.display === false ||
    readTerminalSourceReplyDeliveryMirror(entry) ||
    isProjectedForwardedMessage(entry)
  ) {
    return message;
  }
  const field = typeof entry.text === "string" ? "text" : "content";
  const inlineText = entry[field];
  if (typeof inlineText !== "string" && !Array.isArray(entry.content)) {
    return message;
  }
  const finalBlocks = readAssistantTextBlocksForPhase(entry, "final_answer");
  const blocks = finalBlocks.length ? finalBlocks : readAssistantTextBlocksForPhase(entry);
  const rawText =
    typeof inlineText === "string" ? inlineText : blocks.map((block) => block.text).join("");
  const tagged = readTaggedReplyControl(rawText);
  const text = tagged ? tagged.text : prepareAgentRunReplyText(rawText);
  if (text === undefined || text === rawText) {
    return message;
  }
  if (typeof inlineText === "string") {
    return { ...entry, [field]: text, display: true };
  }
  let remainingPrefix =
    tagged?.start ?? (rawText.endsWith(text) ? rawText.length - text.length : 0);
  let remainingLength = text.length;
  const replacements = new Map<unknown, unknown>();
  for (const block of blocks) {
    const removed = Math.min(remainingPrefix, block.text.length);
    remainingPrefix -= removed;
    const visible = block.text.slice(removed, removed + remainingLength);
    remainingLength -= visible.length;
    if (visible !== block.text) {
      replacements.set(block, { ...block, text: visible });
    }
  }
  const content = Array.isArray(entry.content)
    ? entry.content.map((block) => replacements.get(block) ?? block)
    : entry.content;
  return {
    ...entry,
    content:
      Array.isArray(content) && entry.openclawSplitAnswer !== true
        ? sanitizeAssistantPhasedContentBlocks(
            content,
            entry.openclawSplitAnswer,
            entry.phase,
            "envelope",
          )
        : content,
    display: true,
  };
}

function recoverSteeredImageCaption(content: unknown[], metadata: Record<string, unknown>) {
  const first = readRecord(content[0]);
  const projection = readRecord(metadata.modelPromptProjection);
  if (
    first?.type !== "text" ||
    typeof first.text !== "string" ||
    !first.text.startsWith("[media attached") ||
    projection?.version !== 1 ||
    projection.text !== first.text ||
    !content.some((block) => readRecord(block)?.type === "image")
  ) {
    return undefined;
  }
  const media = readPersistedMediaFacts({ __openclaw: metadata });
  const note = buildInboundMediaNoteProjection({ media }).text;
  if (!note || (first.text !== note && !first.text.startsWith(`${note}\n`))) {
    return undefined;
  }
  return { ...first, text: first.text.slice(note.length + 1) };
}

export function sanitizeChatHistoryMessage(
  message: unknown,
  maxChars: number = DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS,
  toolResultMaxChars?: number,
): { message: unknown; changed: boolean } {
  if (!message || typeof message !== "object") {
    return { message, changed: false };
  }
  const prepared = prepareAssistantHistoryMessage(message);
  const entry = { ...(prepared as Record<string, unknown>) };
  let changed = prepared !== message;
  const nativeToolMarkerBlocks = findNativeToolMarkerTextBlocks(message);
  if (nativeToolMarkerBlocks.size && Array.isArray(entry.content)) {
    entry.content = entry.content.map((block, index) =>
      nativeToolMarkerBlocks.has(index) ? { ...readRecord(block), text: "" } : block,
    );
    changed = true;
  }
  let truncated = false;
  let activityTruncated = false;
  let detailsTruncated = false;
  if ("providerReplay" in entry || "openclawResponsesInputReplay" in entry) {
    delete entry.providerReplay;
    delete entry.openclawResponsesInputReplay;
    changed = true;
  }
  const openClawMeta = readRecord(entry["__openclaw"]);
  if (
    openClawMeta &&
    ("upstreamUserText" in openClawMeta ||
      "modelPromptProjection" in openClawMeta ||
      "sessionSendDelivery" in openClawMeta ||
      "requesterOrigin" in openClawMeta ||
      "chatInputRecovery" in openClawMeta ||
      "media" in openClawMeta)
  ) {
    const projectedMeta = { ...openClawMeta };
    if (entry.role === "user" && openClawMeta.steerTargetRunId && Array.isArray(entry.content)) {
      const caption = recoverSteeredImageCaption(entry.content, openClawMeta);
      if (caption !== undefined) {
        entry.content = entry.content.with(0, caption);
      }
    }
    delete projectedMeta.upstreamUserText;
    delete projectedMeta.modelPromptProjection;
    delete projectedMeta.sessionSendDelivery;
    const origin = decodeRequesterOrigin(projectedMeta.requesterOrigin);
    const transport = readRecord(projectedMeta.transport);
    if (
      entry.role === "user" &&
      origin?.accountId &&
      origin.messageProvider &&
      transport?.channel === origin.messageProvider
    ) {
      projectedMeta.transport = { ...transport, accountId: origin.accountId };
    }
    delete projectedMeta.requesterOrigin;
    delete projectedMeta.chatInputRecovery;
    if ("media" in projectedMeta) {
      projectedMeta.media = projectChatHistoryMediaFacts(projectedMeta.media);
      if (projectedMeta.media === undefined) {
        delete projectedMeta.media;
      }
    }
    if (Object.keys(projectedMeta).length > 0) {
      entry["__openclaw"] = projectedMeta;
    } else {
      delete entry["__openclaw"];
    }
    changed = true;
  }
  const role = typeof entry.role === "string" ? entry.role.toLowerCase() : "";
  const managedMedia = takeAssistantManagedMediaUrlsForDisplay(entry, role);
  changed ||= managedMedia.changed;
  const preserveExactToolPayload =
    role === "toolresult" ||
    role === "tool_result" ||
    role === "tool" ||
    role === "function" ||
    typeof entry.toolName === "string" ||
    typeof entry.tool_name === "string" ||
    typeof entry.toolCallId === "string" ||
    typeof entry.tool_call_id === "string";
  const resultMaxChars =
    preserveExactToolPayload && messageHasToolResultShape(entry) ? toolResultMaxChars : undefined;

  if ("details" in entry) {
    const conflictDetails = projectWorkspaceConflictDetails(entry);
    const toolResultDetails =
      !conflictDetails && messageHasToolResultShape(entry)
        ? projectToolResultDetails(entry.details, maxChars, entry)
        : undefined;
    const runFailureDetails =
      entry.role === "custom" &&
      entry.customType === "run-failed-before-reply" &&
      readRecord(entry.details)?.errorKind === "state_contention"
        ? { errorKind: "state_contention", diagnostic: STATE_CONTENTION_DIAGNOSTIC }
        : undefined;
    const modelChange =
      entry.role === "custom" && entry.customType === "session-model-change"
        ? readRecord(entry.details)
        : undefined;
    const modelChangeDetails =
      typeof modelChange?.from === "string" && typeof modelChange.to === "string"
        ? { from: modelChange.from, to: modelChange.to }
        : undefined;
    const projectName =
      entry.role === "custom" && entry.customType === "openclaw.project-move"
        ? readRecord(entry.details)?.projectName
        : undefined;
    const task =
      entry.role === "custom" && entry.customType === "subagent-completion-notice"
        ? readRecord(entry.details)
        : undefined;
    const taskCompletions = readSubagentCompletions(task?.completions);
    const taskDetails =
      typeof task?.waiting === "boolean"
        ? {
            waiting: task.waiting,
            ...(typeof task.childSessionKey === "string" &&
            isSubagentSessionKey(task.childSessionKey)
              ? { childSessionKey: task.childSessionKey }
              : {}),
            ...(taskCompletions.length ? { completions: taskCompletions } : {}),
          }
        : undefined;
    const projectedDetails =
      conflictDetails ??
      toolResultDetails?.details ??
      runFailureDetails ??
      modelChangeDetails ??
      taskDetails ??
      (typeof projectName === "string" ? { projectName } : undefined);
    if (projectedDetails) {
      entry.details = projectedDetails;
    } else {
      delete entry.details;
    }
    changed = true;
    detailsTruncated = toolResultDetails?.truncated === true;
  }

  for (const field of ["usage", "cost"] as const) {
    if (!(field in entry)) {
      continue;
    }
    const sanitized =
      entry.role === "assistant"
        ? sanitizeNumericMetadata(entry[field], field === "usage" ? USAGE_FIELDS : COST_FIELDS)
        : undefined;
    const normalized =
      field === "usage" && sanitized ? normalizeUsage(readObjectRecord(entry[field])) : undefined;
    // Clients read canonical counters only, whatever names the provider saved.
    for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      if (sanitized && normalized?.[key] !== undefined) {
        sanitized[key] = normalized[key];
      }
    }
    if (sanitized) {
      entry[field] = sanitized;
    } else {
      delete entry[field];
    }
    changed = true;
  }

  const stripAssistantMedia =
    role === "assistant" && !shouldPreserveAssistantControlReplyText(entry);

  const projectText = (text: string) => {
    const res = truncateChatHistoryText(text, maxChars, preserveExactToolPayload, resultMaxChars);
    const controlStripped = stripAssistantMedia
      ? stripAssistantMediaDirectivesForDisplay(res.text, managedMedia.urls)
      : res.text;
    changed ||= controlStripped !== res.text;
    changed ||= res.truncated;
    truncated ||= res.truncated;
    return controlStripped;
  };
  if (typeof entry.content === "string") {
    entry.content = projectText(entry.content);
  } else if (Array.isArray(entry.content)) {
    const content = entry.content;
    const commentary = readRecord(entry.openclawStreamFallback)?.source === "segment";
    let remainingText = maxChars;
    let updated: unknown[] | undefined;
    for (let index = 0; index < content.length; index++) {
      const rawBlock = commentary ? readRecord(content[index]) : undefined;
      const rawText =
        rawBlock && isAssistantTextContentType(rawBlock.type) && typeof rawBlock.text === "string"
          ? rawBlock.text
          : undefined;
      if (rawText !== undefined && remainingText <= 0) {
        updated ??= content.slice();
        updated[index] = undefined;
        truncated ||= rawText.length > 0;
        continue;
      }
      const sanitized = sanitizeChatHistoryContentBlock(content[index], {
        preserveExactToolPayload,
        maxChars: rawText === undefined ? maxChars : remainingText,
        toolResultMaxChars,
      });
      if (rawText !== undefined) {
        remainingText -= rawText.length + 1;
      }
      const contentBlock = stripAssistantMedia ? readRecord(sanitized.block) : undefined;
      if (
        contentBlock &&
        isAssistantTextContentType(contentBlock.type) &&
        typeof contentBlock.text === "string"
      ) {
        const text = stripAssistantMediaDirectivesForDisplay(contentBlock.text, managedMedia.urls);
        if (text !== contentBlock.text) {
          sanitized.block = { ...contentBlock, text };
          sanitized.changed = true;
        }
      }
      if (sanitized.changed) {
        updated ??= content.slice();
        updated[index] = sanitized.block;
      }
      if (sanitized.truncated) {
        const activity =
          isChatHistoryToolActivityBlock(content[index]) ||
          (role === "assistant" &&
            isAssistantInternalReasoningContentType(readRecord(content[index])?.type));
        activityTruncated ||= activity;
        truncated ||= !activity;
      }
    }
    if (updated) {
      entry.content = commentary ? updated.filter((block) => block !== undefined) : updated;
      changed = true;
    }
    if (entry.role === "assistant" && Array.isArray(entry.content)) {
      const pending = isPendingSplitAnswer(entry);
      const mixedToolContent = projectAssistantMixedToolContent(
        entry.content,
        maxChars,
        pending,
        inferSplitAnswerPhase(entry),
      );
      if (mixedToolContent) {
        entry.content = mixedToolContent;
        if (pending) {
          entry.stopReason = "toolUse";
        }
        if (pending || entry.phase === "commentary") {
          delete entry.phase;
        }
        changed = true;
      } else {
        const sanitizedPhases = sanitizeAssistantPhasedContentBlocks(
          entry.content,
          entry.openclawSplitAnswer,
          entry.phase,
          entry.display === true ? "display" : "source",
        );
        if (sanitizedPhases !== entry.content) {
          if (
            !pending &&
            entry.openclawSplitAnswer === true &&
            sanitizedPhases.length < entry.content.length &&
            sanitizedPhases.length > 1
          ) {
            entry.display ??= !isSilentAssistantTranscriptMessage(entry);
            delete entry.openclawSplitAnswer;
          }
          entry.content = sanitizedPhases;
          changed = true;
        }
      }
    }
  }

  if (typeof entry.text === "string") {
    entry.text = projectText(entry.text);
  }

  if (truncated || activityTruncated || detailsTruncated) {
    const field = truncated ? undefined : activityTruncated ? "activity" : "details";
    entry["__openclaw"] = markChatHistoryDisplayTruncated(entry["__openclaw"], field);
    changed = true;
  }

  return { message: changed ? entry : message, changed };
}

function hasVisibleAssistantToolActivity(content: unknown, pending: boolean): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  let hasToolHistoryBlock = false;
  let hasText = false;
  for (const block of content) {
    const entry = readObjectRecord(block);
    if (!entry) {
      continue;
    }
    hasToolHistoryBlock ||= isToolHistoryBlockType(entry.type);
    if (
      isAssistantTextContentType(entry.type) &&
      typeof entry.text === "string" &&
      entry.text.trim()
    ) {
      hasText = true;
    }
  }
  return hasToolHistoryBlock && (hasText || pending);
}

export function shouldDropAssistantHistoryMessage(message: unknown): boolean {
  const entry = readObjectRecord(message);
  if (entry?.role !== "assistant") {
    return false;
  }
  if (entry.display === false) {
    return true;
  }
  if (entry.display === true || readTerminalSourceReplyDeliveryMirror(entry)) {
    return false;
  }
  if (isProjectedForwardedMessage(entry)) {
    return false;
  }
  return resolveAssistantMessagePhase(message) === "commentary"
    ? !hasVisibleAssistantToolActivity(entry.content, isPendingSplitAnswer(entry))
    : isSilentAssistantTranscriptMessage(message);
}

export const UNDELIVERED_SEND_NOTICE_SOURCE = "restart-undelivered-send";

function isUndeliveredSendNotice(message: unknown): boolean {
  const entry = readObjectRecord(message);
  return (
    entry?.role === "custom" &&
    entry.customType === "openclaw.system-note" &&
    readObjectRecord(entry.details)?.source === UNDELIVERED_SEND_NOTICE_SOURCE
  );
}

type ChatHistorySanitizeOptions = {
  includeCommentaryFallbacks?: boolean;
  includeCommentaryLineRanges?: boolean;
  toolResultMaxChars?: number;
};

export function sanitizeChatHistoryMessages(
  messages: Array<Record<string, unknown>>,
  maxChars?: number,
  opts?: ChatHistorySanitizeOptions,
): Array<Record<string, unknown>>;
export function sanitizeChatHistoryMessages(
  messages: unknown[],
  maxChars?: number,
  opts?: ChatHistorySanitizeOptions,
): unknown[];
export function sanitizeChatHistoryMessages(
  messages: unknown[],
  maxChars: number = DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS,
  opts?: ChatHistorySanitizeOptions,
): unknown[] {
  let changed = false;
  const next: unknown[] = [];
  for (const original of messages) {
    let message = original;
    const start = next.length;
    const toolsBefore: number[] = [];
    if (opts?.includeCommentaryFallbacks === true) {
      const projection = projectAssistantCommentaryFallbacks(
        message,
        maxChars,
        opts.includeCommentaryLineRanges,
      );
      message = projection.message;
      changed ||= message !== original;
      for (const [index, commentary] of projection.fallbacks.entries()) {
        changed = true;
        const hasMediaFacts = hasTranscriptMediaFacts(readRecord(commentary) ?? {});
        if (!hasMediaFacts && shouldDropAssistantHistoryMessage(commentary)) {
          continue;
        }
        const projected = sanitizeChatHistoryMessage(
          commentary,
          maxChars,
          opts?.toolResultMaxChars,
        );
        toolsBefore.push(projection.toolsBefore[index] ?? 0);
        next.push(projected.message);
      }
    }
    if (shouldDropAssistantHistoryMessage(message) || isUndeliveredSendNotice(message)) {
      changed = true;
      continue;
    }
    const res = sanitizeChatHistoryMessage(message, maxChars, opts?.toolResultMaxChars);
    changed ||= res.changed;
    const row = readRecord(res.message);
    if (!toolsBefore.at(-1) || !row || !Array.isArray(row.content)) {
      next.push(res.message);
      continue;
    }
    const progress = next.splice(start);
    const lastTool = row.content.findLastIndex((item) =>
      isToolHistoryBlockType(readRecord(item)?.type),
    );
    let cursor = 0;
    let tools = 0;
    for (const [index, fallback] of progress.entries()) {
      const first = cursor;
      const count = toolsBefore[index] ?? 0;
      while (cursor < row.content.length && tools < count) {
        if (isToolHistoryBlockType(readRecord(row.content[cursor++])?.type)) {
          tools++;
        }
      }
      if (cursor > first) {
        if (cursor > lastTool) {
          next.push(first === 0 ? row : { ...row, content: row.content.slice(first) });
          cursor = row.content.length;
        } else {
          next.push({
            role: "assistant",
            stopReason: "toolUse",
            openclawSplitAnswer: true,
            content: row.content.slice(first, cursor),
            timestamp: row.timestamp,
            __openclaw: row["__openclaw"],
          });
        }
      }
      next.push(fallback);
    }
    if (cursor < row.content.length) {
      next.push({ ...row, content: row.content.slice(cursor) });
    }
  }
  return changed ? next : messages;
}
