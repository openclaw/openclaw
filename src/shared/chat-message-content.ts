import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { hasAnyNonEmptyString as hasNonEmptyStringArray } from "../agents/delivery-evidence-values.js";
import { stripMixedSilentReplyTokens } from "../auto-reply/reply/mixed-silent-reply-tokens.js";
import { readTaggedReplyControl } from "../auto-reply/reply/tagged-reply-control.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { hasPersistedMedia } from "../sessions/user-turn-media.js";
import { projectAssistantDisplayContent } from "./assistant-display-content.js";
import { isToolCallBlockType } from "./tool-block-contract.js";

export function extractFirstTextBlock(message: unknown): string | undefined {
  const content = asOptionalObjectRecord(message)?.content;
  const inline = readStringValue(content);
  if (inline !== undefined) {
    return inline;
  }
  return Array.isArray(content)
    ? readStringValue(asOptionalObjectRecord(content[0])?.text)
    : undefined;
}

export type AssistantPhase = "commentary" | "final_answer";
type AssistantTextBlock = AssistantTextSignatureBlock &
  Record<string, unknown> & { type: string; text: string };

type AssistantTextSignature = { id?: string; phase?: AssistantPhase; derived?: boolean } | null;
type AssistantTextSignatureBlock = { textSignature?: unknown };

const assistantTextSignatureCache = new WeakMap<
  object,
  { text: unknown; result: AssistantTextSignature }
>();

export function isAssistantTextContentBlockType(value: unknown): boolean {
  return value === "text" || value === "input_text" || value === "output_text";
}

export function normalizeAssistantPhase(value: unknown): AssistantPhase | undefined {
  return value === "commentary" || value === "final_answer" ? value : undefined;
}

export function parseAssistantTextSignature(
  block: AssistantTextSignatureBlock,
): AssistantTextSignature {
  const value = block.textSignature;
  const cached = assistantTextSignatureCache.get(block);
  if (cached && cached.text === value) {
    return cached.result;
  }
  let result: AssistantTextSignature;
  if (typeof value !== "string" || value.trim().length === 0) {
    result = null;
  } else if (!value.startsWith("{")) {
    result = { id: value };
  } else {
    try {
      const parsed = JSON.parse(value) as {
        id?: unknown;
        phase?: unknown;
        v?: unknown;
        derived?: unknown;
      };
      const phase = normalizeAssistantPhase(parsed.phase);
      result =
        parsed.v === 1
          ? {
              ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
              ...(phase ? { phase } : {}),
              ...(parsed.derived === true ? { derived: true } : {}),
            }
          : null;
    } catch {
      result = null;
    }
  }
  assistantTextSignatureCache.set(block, { text: value, result });
  return result;
}

export function resolveAssistantMessagePhase(message: unknown): AssistantPhase | undefined {
  const entry = asOptionalObjectRecord(message);
  if (!entry) {
    return undefined;
  }
  const directPhase = normalizeAssistantPhase(entry.phase);
  if (directPhase) {
    return directPhase;
  }
  if (!Array.isArray(entry.content)) {
    return undefined;
  }
  let explicitPhase: AssistantPhase | undefined;
  for (const block of entry.content) {
    const record = asOptionalObjectRecord(block);
    if (!record || !isAssistantTextContentBlockType(record.type)) {
      continue;
    }
    const phase = parseAssistantTextSignature(record)?.phase;
    if (phase) {
      if (explicitPhase && explicitPhase !== phase) {
        return undefined;
      }
      explicitPhase = phase;
    }
  }
  return explicitPhase;
}

/**
 * Providers that do not annotate text phases send the narration leading into tool calls as
 * unlabelled assistant text. Give that text the commentary phase so transcripts fold it into
 * the turn's work instead of drawing it as a reply. Failure replies, messages without tool
 * calls, and messages carrying any provider phase are left untouched.
 */
export function labelUnphasedToolCallCommentary<T>(message: T): T {
  const entry = asOptionalObjectRecord(message);
  if (!entry || entry.role !== "assistant" || !Array.isArray(entry.content)) {
    return message;
  }
  if (!hasLabelableInterimText(entry)) {
    return message;
  }
  if (!entry.content.some((block) => isToolCallBlockType(asOptionalObjectRecord(block)?.type))) {
    return message;
  }
  return labelAssistantTextCommentary(message, entry);
}

const TOOL_RESULT_ROLES = new Set(["tool", "toolresult", "tool_result", "function"]);

function hasLabelableInterimText(entry: Record<string, unknown>): boolean {
  if (resolveAssistantMessagePhase(entry)) {
    return false;
  }
  const stopReason = typeof entry.stopReason === "string" ? entry.stopReason.toLowerCase() : "";
  if (["aborted", "cancelled", "canceled", "error", "timeout", "timed_out"].includes(stopReason)) {
    return false;
  }
  if (!Array.isArray(entry.content)) {
    return false;
  }
  let hasUnphasedText = false;
  for (const block of entry.content) {
    const record = asOptionalObjectRecord(block);
    if (!record || !isAssistantTextContentBlockType(record.type)) {
      continue;
    }
    if (parseAssistantTextSignature(record)?.phase) {
      return false;
    }
    if (typeof record.text === "string" && record.text.trim()) {
      hasUnphasedText = true;
    }
  }
  return hasUnphasedText;
}

function hasVisibleAssistantText(entry: Record<string, unknown>): boolean {
  return (
    Array.isArray(entry.content) &&
    entry.content.some((block) => {
      const record = asOptionalObjectRecord(block);
      return Boolean(
        record &&
        isAssistantTextContentBlockType(record.type) &&
        typeof record.text === "string" &&
        record.text.trim(),
      );
    })
  );
}

export function hasDerivedAssistantCommentaryText(message: unknown): boolean {
  const entry = asOptionalObjectRecord(message);
  if (!entry || !Array.isArray(entry.content)) {
    return false;
  }
  return entry.content.some((block) => {
    const record = asOptionalObjectRecord(block);
    return Boolean(
      record &&
      isAssistantTextContentBlockType(record.type) &&
      parseAssistantTextSignature(record)?.derived === true,
    );
  });
}

function labelAssistantTextCommentary<T>(message: T, entry: Record<string, unknown>): T {
  let changed = false;
  const content = (entry.content as unknown[]).map((block) => {
    const record = asOptionalObjectRecord(block);
    if (
      !record ||
      !isAssistantTextContentBlockType(record.type) ||
      typeof record.text !== "string" ||
      !record.text.trim() ||
      record.textSignature !== undefined
    ) {
      return block;
    }
    changed = true;
    return {
      ...record,
      textSignature: JSON.stringify({ v: 1, phase: "commentary", derived: true }),
    };
  });
  return changed ? ({ ...entry, content } as T) : message;
}

/**
 * Label interim narration across a page of projected messages: text sharing a message with a
 * tool call, and unlabelled tool-use text messages followed by tool activity in the same turn.
 */
export function labelUnphasedInterimCommentary<T>(messages: readonly T[]): T[] {
  const entries = messages.map((message) => asOptionalObjectRecord(message));
  return messages.map((message, index) => {
    const entry = entries[index];
    if (!entry || entry.role !== "assistant" || !Array.isArray(entry.content)) {
      return message;
    }
    const hasToolCall = entry.content.some((block) =>
      isToolCallBlockType(asOptionalObjectRecord(block)?.type),
    );
    if (hasToolCall) {
      return labelUnphasedToolCallCommentary(message);
    }
    const stopReason = typeof entry.stopReason === "string" ? entry.stopReason.toLowerCase() : "";
    if (stopReason !== "tooluse" || !hasLabelableInterimText(entry)) {
      return message;
    }
    let followedByToolActivity = false;
    for (let next = index + 1; next < entries.length; next += 1) {
      const later = entries[next];
      if (!later) {
        continue;
      }
      const role = typeof later.role === "string" ? later.role.toLowerCase() : "";
      if (role === "user") {
        break;
      }
      if (
        (Array.isArray(later.content) &&
          later.content.some((block) =>
            isToolCallBlockType(asOptionalObjectRecord(block)?.type),
          )) ||
        TOOL_RESULT_ROLES.has(role)
      ) {
        followedByToolActivity = true;
        break;
      }
      if (resolveAssistantMessagePhase(later) === "final_answer") {
        break;
      }
      const laterStopReason =
        typeof later.stopReason === "string" ? later.stopReason.toLowerCase() : "";
      if (
        role === "assistant" &&
        resolveAssistantMessagePhase(later) !== "commentary" &&
        laterStopReason !== "tooluse" &&
        hasVisibleAssistantText(later)
      ) {
        break;
      }
    }
    return followedByToolActivity ? labelAssistantTextCommentary(message, entry) : message;
  });
}

export function resolveAssistantEventPhase(data: unknown): AssistantPhase | undefined {
  const record = asOptionalObjectRecord(data);
  if (!record) {
    return undefined;
  }
  return (
    normalizeAssistantPhase(record.phase) ??
    resolveAssistantMessagePhase(record.message) ??
    resolveAssistantMessagePhase(record.partial) ??
    resolveAssistantMessagePhase(record.item) ??
    resolveAssistantMessagePhase(record)
  );
}

export function readAssistantTextBlocksForPhase(
  message: unknown,
  phase?: AssistantPhase,
): AssistantTextBlock[] {
  const entry = asOptionalRecord(message);
  if (!Array.isArray(entry?.content)) {
    return [];
  }
  const hasExplicitPhases = entry.content.some((value) => {
    const block = asOptionalRecord(value);
    return Boolean(
      block &&
      isAssistantTextContentBlockType(block.type) &&
      parseAssistantTextSignature(block)?.phase,
    );
  });
  if (!phase && hasExplicitPhases) {
    return [];
  }
  const messagePhase = hasExplicitPhases ? undefined : normalizeAssistantPhase(entry.phase);
  return entry.content.filter((value): value is AssistantTextBlock => {
    const block = asOptionalRecord(value);
    return Boolean(
      block &&
      isAssistantTextContentBlockType(block.type) &&
      typeof block.text === "string" &&
      (parseAssistantTextSignature(block)?.phase ?? messagePhase) === phase,
    );
  });
}

export function extractAssistantTextForPhase(
  message: unknown,
  options?: { phase?: AssistantPhase },
): string | undefined {
  const entry = asOptionalObjectRecord(message);
  if (!entry) {
    return undefined;
  }
  const messagePhase = normalizeAssistantPhase(entry.phase);
  const phase = options?.phase;
  const inlineText = typeof entry.text === "string" ? entry.text : entry.content;
  if (typeof inlineText === "string") {
    const text = messagePhase === phase ? inlineText : undefined;
    return text?.trim() ? text : undefined;
  }

  const parts: string[] = [];
  for (const block of readAssistantTextBlocksForPhase(message, phase)) {
    if (block.text.trim()) {
      parts.push(block.text);
    }
  }
  return parts.length ? parts.join("\n") : undefined;
}

export function extractAssistantPhaseText(message: unknown): string | undefined {
  return (
    extractAssistantTextForPhase(message, { phase: "final_answer" }) ??
    extractAssistantTextForPhase(message)
  );
}

export function extractAssistantTranscriptSourceText(message: unknown): string | undefined {
  const record = asOptionalObjectRecord(message);
  const displayed = record ? projectAssistantDisplayContent(record) : message;
  const commentary = extractAssistantTextForPhase(displayed, { phase: "commentary" });
  const reply = extractAssistantPhaseText(displayed);
  return commentary && reply ? `${commentary}\n${reply}` : (commentary ?? reply);
}

export function readTerminalSourceReplyDeliveryMirror(
  message: unknown,
): { sourceTurnId: string; toolCallId?: string } | undefined {
  const delivery = asOptionalObjectRecord(asOptionalObjectRecord(message)?.openclawDeliveryMirror);
  if (!delivery) {
    return undefined;
  }
  const sourceTurnId =
    typeof delivery.sourceTurnId === "string" ? delivery.sourceTurnId.trim() : "";
  if (delivery.kind !== "message-tool-source-reply" || delivery.final !== true || !sourceTurnId) {
    return undefined;
  }
  const toolCallId = typeof delivery.toolCallId === "string" ? delivery.toolCallId.trim() : "";
  return { sourceTurnId, ...(toolCallId ? { toolCallId } : {}) };
}

type AssistantSilenceBlockFact = {
  ignored: boolean;
  text?: string | null;
  phase?: AssistantPhase;
  explicitPhase: boolean;
};

function collectAssistantSilenceBlockFact(value: unknown): AssistantSilenceBlockFact {
  const block = asOptionalRecord(value);
  const textType = isAssistantTextContentBlockType(block?.type);
  const phase = textType && block ? parseAssistantTextSignature(block)?.phase : undefined;
  const raw = textType && typeof block?.text === "string" ? block.text : undefined;
  const tagged = raw === undefined ? undefined : readTaggedReplyControl(raw);
  const text = tagged && tagged.text === undefined ? SILENT_REPLY_TOKEN : raw;
  const trimmed = text?.trim().toUpperCase();
  return {
    ignored:
      block?.type === "thinking" ||
      block?.type === "reasoning" ||
      block?.type === "redacted_thinking",
    text:
      text === undefined
        ? undefined
        : !SILENT_REPLY_TOKEN.includes(trimmed!)
          ? null
          : `${text.trimStart() === text ? "" : " "}${trimmed}${text.trimEnd() === text ? "" : " "}`,
    phase,
    explicitPhase: Boolean(phase),
  };
}

function assistantSilenceOverride(message: unknown): boolean | undefined {
  const record = asOptionalObjectRecord(message);
  if (record?.role !== "assistant") {
    return false;
  }
  if (record.display === false) {
    return true;
  }
  if (
    record.display === true ||
    readTerminalSourceReplyDeliveryMirror(message) ||
    hasPersistedMedia(message) ||
    hasNonEmptyStringArray(asOptionalRecord(record.openclawDelivery)?.mediaUrls)
  ) {
    return false;
  }
  const inline = typeof record.text === "string" ? record.text : record.content;
  if (typeof inline !== "string") {
    return undefined;
  }
  const tagged = readTaggedReplyControl(inline);
  return tagged ? tagged.text === undefined : isSilentReplyText(inline);
}

function isSilentAssistantFromFacts(
  override: boolean | undefined,
  blocks: readonly AssistantSilenceBlockFact[] | undefined,
  phase?: AssistantPhase,
): boolean {
  if (override !== undefined) {
    return override;
  }
  if (!blocks) {
    return false;
  }
  if (blocks.some((block) => !block.ignored && block.text === undefined)) {
    return false;
  }
  const explicit = blocks.some((block) => block.explicitPhase);
  const final = blocks.filter(
    (block) =>
      block.text !== undefined &&
      (block.phase ?? (explicit ? undefined : phase)) === "final_answer",
  );
  const selected = final.length > 0 ? final : blocks.filter((block) => !block.ignored);
  return (
    !selected.some((block) => block.text === null) &&
    isSilentReplyText(selected.map((block) => block.text).join(""))
  );
}

export function isSilentAssistantTranscriptMessage(message: unknown): boolean {
  const record = asOptionalObjectRecord(message);
  return isSilentAssistantFromFacts(
    assistantSilenceOverride(message),
    Array.isArray(record?.content)
      ? record.content.map(collectAssistantSilenceBlockFact)
      : undefined,
    normalizeAssistantPhase(record?.phase),
  );
}

export function prepareAssistantTranscriptText(
  message: unknown,
  text: string | undefined,
): string | undefined {
  const record = asOptionalObjectRecord(message);
  if (record?.role !== "assistant") {
    return text;
  }
  if (isSilentAssistantTranscriptMessage(message)) {
    return undefined;
  }
  return record.display !== true &&
    !readTerminalSourceReplyDeliveryMirror(message) &&
    text !== undefined
    ? (readTaggedReplyControl(text)?.text ?? stripMixedSilentReplyTokens(text) ?? text)
    : text;
}
