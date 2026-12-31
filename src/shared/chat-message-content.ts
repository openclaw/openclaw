import { isPendingSplitAnswer } from "@openclaw/llm-core/types";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { joinSelectedReplyBlocks } from "../../packages/markdown-core/src/reply-blocks.js";
import { hasAnyNonEmptyString as hasNonEmptyStringArray } from "../agents/delivery-evidence-values.js";
import { stripMixedSilentReplyTokens } from "../auto-reply/reply/mixed-silent-reply-tokens.js";
import { readTaggedReplyControl } from "../auto-reply/reply/tagged-reply-control.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { hasPersistedMedia } from "../sessions/user-turn-media.js";
import { projectAssistantDisplayContent } from "./assistant-display-content.js";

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

type AssistantTextSignature = { id?: string; phase?: AssistantPhase; narration?: true } | null;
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
        anthropicProgressUpdate?: unknown;
      };
      const phase = normalizeAssistantPhase(parsed.phase);
      result =
        parsed.v === 1
          ? {
              ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
              ...(phase ? { phase } : {}),
              ...(typeof parsed.anthropicProgressUpdate === "string" &&
              parsed.anthropicProgressUpdate
                ? { narration: true as const }
                : {}),
            }
          : null;
    } catch {
      result = null;
    }
  }
  assistantTextSignatureCache.set(block, { text: value, result });
  return result;
}

export function inferSplitAnswerPhase(message: {
  openclawSplitAnswer?: unknown;
  content?: unknown;
  phase?: unknown;
}): AssistantPhase | null | undefined {
  if (message.openclawSplitAnswer !== true || !Array.isArray(message.content)) {
    return undefined;
  }
  const hasFinal = message.content.some((value) => {
    const block = asOptionalRecord(value);
    return (
      block &&
      isAssistantTextContentBlockType(block.type) &&
      parseAssistantTextSignature(block)?.phase === "final_answer"
    );
  });
  return hasFinal ? null : message.phase === "commentary" ? "commentary" : "final_answer";
}

export function assistantBlockPhase(
  fallback: ReturnType<typeof inferSplitAnswerPhase>,
  block: { text?: unknown; textSignature?: unknown },
): AssistantPhase | undefined {
  const signature = parseAssistantTextSignature(block);
  if (fallback === undefined || signature?.phase) {
    return signature?.phase;
  }
  if (signature?.narration) {
    return "commentary";
  }
  return fallback && typeof block.text === "string" && block.text.trim() ? fallback : undefined;
}

export function resolveProjectedAssistantMessagePhase(
  message: unknown,
): AssistantPhase | undefined {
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

function readProjectedAssistantTextBlocksForPhase(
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

export function extractProjectedAssistantTextForPhase(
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
  for (const block of readProjectedAssistantTextBlocksForPhase(message, phase)) {
    if (block.text.trim()) {
      parts.push(block.text);
    }
  }
  return parts.length ? parts.join("\n") : undefined;
}

export function extractProjectedAssistantPhaseText(message: unknown): string | undefined {
  return (
    extractProjectedAssistantTextForPhase(message, { phase: "final_answer" }) ??
    extractProjectedAssistantTextForPhase(message)
  );
}

function isAssistantTextBlock(value: unknown): value is AssistantTextBlock {
  const block = asOptionalRecord(value);
  return (
    block !== undefined &&
    isAssistantTextContentBlockType(block.type) &&
    typeof block.text === "string"
  );
}

function inferredAnswerBlocks(message: unknown) {
  const entry = asOptionalRecord(message);
  if (entry?.openclawSplitAnswer !== true || !Array.isArray(entry.content)) {
    return undefined;
  }
  const pending = isPendingSplitAnswer(entry);
  const inferFinal = inferSplitAnswerPhase(entry);
  const blocks: Record<AssistantPhase, AssistantTextBlock[]> = { commentary: [], final_answer: [] };
  const lastCall =
    pending && !inferFinal
      ? entry.content.findLastIndex((block) => asOptionalRecord(block)?.type === "toolCall")
      : -1;
  for (const [index, block] of entry.content.entries()) {
    if (!isAssistantTextBlock(block)) {
      continue;
    }
    const phase = index < lastCall ? "commentary" : assistantBlockPhase(inferFinal, block);
    if (phase) {
      blocks[pending ? "commentary" : phase].push(block);
    }
  }
  return blocks;
}

export function resolveAssistantMessagePhase(message: unknown): AssistantPhase | undefined {
  const blocks = inferredAnswerBlocks(message);
  if (!blocks) {
    return resolveProjectedAssistantMessagePhase(message);
  }
  const entry = asOptionalRecord(message);
  if (entry && isPendingSplitAnswer(entry)) {
    return "commentary";
  }
  if (blocks.final_answer.length) {
    return "final_answer";
  }
  return blocks.commentary.length ? "commentary" : normalizeAssistantPhase(entry?.phase);
}

export function readAssistantTextBlocksForPhase(
  message: unknown,
  phase?: AssistantPhase,
): AssistantTextBlock[] {
  const blocks = inferredAnswerBlocks(message);
  if (!blocks) {
    return readProjectedAssistantTextBlocksForPhase(message, phase);
  }
  return phase ? blocks[phase] : [];
}

function inferredText(message: unknown, phase: AssistantPhase | undefined) {
  const blocks = inferredAnswerBlocks(message);
  const entry = asOptionalRecord(message);
  if (!blocks || !Array.isArray(entry?.content) || typeof entry.text === "string") {
    return null;
  }
  return phase
    ? joinSelectedReplyBlocks(
        entry.content,
        blocks[phase],
        (block) => (block.text.trim() ? block.text : ""),
        (block) => parseAssistantTextSignature(block)?.id,
      )
    : "";
}

export function extractAssistantTextForPhase(
  message: unknown,
  options?: { phase?: AssistantPhase },
): string | undefined {
  const text = inferredText(message, options?.phase);
  return text === null
    ? extractProjectedAssistantTextForPhase(message, options)
    : text || undefined;
}

export function extractAssistantPhaseText(message: unknown): string | undefined {
  const text = inferredText(message, "final_answer");
  return text === null ? extractProjectedAssistantPhaseText(message) : text || undefined;
}

export function resolveAssistantEventPhase(data: unknown): AssistantPhase | undefined {
  const record = asOptionalObjectRecord(data);
  if (!record) {
    return undefined;
  }
  if (record.role === "assistant" && record.openclawSplitAnswer === true) {
    return resolveAssistantMessagePhase(record);
  }
  return (
    normalizeAssistantPhase(record.phase) ??
    resolveAssistantMessagePhase(record.message) ??
    resolveAssistantMessagePhase(record.partial) ??
    resolveAssistantMessagePhase(record.item) ??
    resolveAssistantMessagePhase(record)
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
  raw?: string;
  itemId?: string;
  ignored: boolean;
  text?: string | null;
  phase?: AssistantPhase;
  explicitPhase: boolean;
};

function collectAssistantSilenceBlockFact(
  inferFinal: ReturnType<typeof inferSplitAnswerPhase>,
  value: unknown,
): AssistantSilenceBlockFact {
  const block = asOptionalRecord(value);
  const textType = isAssistantTextContentBlockType(block?.type);
  const phase = textType && block ? assistantBlockPhase(inferFinal, block) : undefined;
  const raw = textType && typeof block?.text === "string" ? block.text : undefined;
  const tagged = raw === undefined ? undefined : readTaggedReplyControl(raw);
  const text = tagged && tagged.text === undefined ? SILENT_REPLY_TOKEN : raw;
  const trimmed = text?.trim().toUpperCase();
  return {
    raw,
    itemId: textType && block ? parseAssistantTextSignature(block)?.id : undefined,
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
  split: boolean,
  blocks: readonly AssistantSilenceBlockFact[] | undefined,
  phase?: AssistantPhase,
): boolean {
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
  const first = selected[0];
  if (split && first && selected.length > 1) {
    const start = blocks.indexOf(first);
    if (
      selected.every(
        (block, index) =>
          block.text != null && block.itemId === first.itemId && blocks[start + index] === block,
      ) &&
      isSilentReplyText(selected.map((block) => block.text).join(""))
    ) {
      return true;
    }
    const assembled = joinSelectedReplyBlocks(
      blocks,
      selected,
      (block) => block.raw ?? "",
      (block) => block.itemId,
    );
    const tagged = readTaggedReplyControl(assembled);
    return tagged ? tagged.text === undefined : isSilentReplyText(assembled);
  }
  return (
    !selected.some((block) => block.text === null) &&
    isSilentReplyText(selected.map((block) => block.text).join(""))
  );
}

export function isSilentAssistantTranscriptMessage(message: unknown): boolean {
  const record = asOptionalObjectRecord(message);
  const override = assistantSilenceOverride(message);
  if (override !== undefined) {
    return override;
  }
  const inferFinal = record ? inferSplitAnswerPhase(record) : undefined;
  return isSilentAssistantFromFacts(
    record?.openclawSplitAnswer === true,
    Array.isArray(record?.content)
      ? record.content.map((block) => collectAssistantSilenceBlockFact(inferFinal, block))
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
