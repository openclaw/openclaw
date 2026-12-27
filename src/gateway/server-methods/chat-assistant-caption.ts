import { parseAssistantTextSignature } from "../../shared/chat-message-content.js";
import {
  sanitizeAssistantDisplayText,
  type AssistantDisplayContentBlock,
} from "./chat-assistant-content.js";

export function withPreservedPhaseTextSignature(
  block: AssistantDisplayContentBlock,
  text: string,
): AssistantDisplayContentBlock {
  const { textSignature: _textSignature, ...rest } = block;
  const phase = parseAssistantTextSignature(block)?.phase;
  return phase
    ? { ...rest, text, textSignature: JSON.stringify({ v: 1, phase }) }
    : { ...rest, text };
}

export function findAssistantCaptionBlocks(params: {
  content: AssistantDisplayContentBlock[];
  caption?: string;
  nativeMirror: boolean;
  responsePrefix?: string;
  usageLine?: string;
  canonicalMedia?: boolean;
  excludedBlocks?: ReadonlySet<AssistantDisplayContentBlock>;
}) {
  const rawPrefix = params.responsePrefix?.trimStart() ?? "";
  const expectedPrefix =
    rawPrefix.trim().length > 0 ? (rawPrefix.endsWith(" ") ? rawPrefix : `${rawPrefix} `) : "";
  const usageLine = params.usageLine && params.usageLine.trim().length > 0 ? params.usageLine : "";
  const preparedUsageLine = usageLine.trimEnd();
  const trimmedUsageLine = usageLine.trim();
  const suffix = usageLine ? `\n${usageLine}` : "";
  const preparedSuffix = preparedUsageLine ? `\n${preparedUsageLine}` : "";
  let prefix = "";
  let usage = "";
  const blocks = params.content.filter((block) => {
    if (
      block.type !== "text" ||
      typeof block.text !== "string" ||
      block.openclawStatusNotice === true ||
      params.excludedBlocks?.has(block)
    ) {
      return false;
    }
    const delivered = block.text;
    const hasPrefix = Boolean(expectedPrefix) && delivered.startsWith(expectedPrefix);
    const withoutPrefix = hasPrefix ? delivered.slice(expectedPrefix.length) : delivered;
    const matchedWholeUsage =
      Boolean(usageLine) &&
      (withoutPrefix === usageLine ||
        withoutPrefix === preparedUsageLine ||
        withoutPrefix === trimmedUsageLine);
    const matchedSuffix =
      Boolean(suffix) && delivered.endsWith(suffix)
        ? suffix
        : Boolean(preparedSuffix) && delivered.endsWith(preparedSuffix)
          ? preparedSuffix
          : "";
    const hasUsage = matchedWholeUsage || Boolean(matchedSuffix);
    if (params.canonicalMedia) {
      if (hasPrefix && !prefix) {
        prefix = expectedPrefix;
      }
      if (hasUsage) {
        usage = suffix;
      }
      return true;
    }
    if (!params.caption) {
      return false;
    }
    const strippedBody = matchedWholeUsage
      ? ""
      : matchedSuffix && withoutPrefix.endsWith(matchedSuffix)
        ? withoutPrefix.slice(0, -matchedSuffix.length)
        : withoutPrefix;
    const text = sanitizeAssistantDisplayText(strippedBody);
    const matched =
      text === params.caption ||
      (params.nativeMirror && text?.endsWith(`\n${params.caption}`) === true);
    if (matched) {
      if (hasPrefix && !prefix) {
        prefix = expectedPrefix;
      }
      if (hasUsage) {
        usage = suffix;
      }
    }
    return matched;
  });
  return { blocks, prefix, usage };
}

export function prependCaptionPrefix(
  content: AssistantDisplayContentBlock[],
  prefix: string,
  excludedBlocks?: ReadonlySet<unknown>,
) {
  if (!prefix) {
    return;
  }
  const index = content.findIndex(
    (block) =>
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.trim().length > 0 &&
      block.openclawStatusNotice !== true &&
      !excludedBlocks?.has(block),
  );
  const block = content[index];
  if (!block || typeof block.text !== "string") {
    return;
  }
  const leadingWhitespace = block.text.length - block.text.trimStart().length;
  const leading = block.text.slice(0, leadingWhitespace);
  const body = block.text.slice(leadingWhitespace);
  const trimmedPrefix = prefix.trimEnd();
  if (body.startsWith(prefix) || (trimmedPrefix.length > 0 && body.startsWith(trimmedPrefix))) {
    return;
  }
  content[index] = withPreservedPhaseTextSignature(block, `${leading}${prefix}${body}`);
}

export function appendCaptionUsage(
  content: AssistantDisplayContentBlock[],
  usage: string,
  excludedBlocks?: ReadonlySet<unknown>,
) {
  if (!usage) {
    return;
  }
  const usageBody = usage.startsWith("\n") ? usage.slice(1) : usage;
  const preparedUsage = usage.trimEnd();
  const preparedUsageBody = usageBody.trimEnd();
  const trimmedUsageBody = usageBody.trim();
  const index = content.findLastIndex(
    (block) =>
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.trim().length > 0 &&
      block.openclawStatusNotice !== true &&
      !excludedBlocks?.has(block),
  );
  const block = content[index];
  if (block) {
    const raw = String(block.text);
    const trimmed = raw.trimEnd();
    if (
      raw.endsWith(usage) ||
      raw === usageBody ||
      trimmed.endsWith(usage) ||
      trimmed === usageBody ||
      (preparedUsage.length > 0 && trimmed.endsWith(preparedUsage)) ||
      (preparedUsageBody.length > 0 && trimmed === preparedUsageBody) ||
      (trimmedUsageBody.length > 0 && trimmed === trimmedUsageBody)
    ) {
      return;
    }
    content[index] = withPreservedPhaseTextSignature(block, `${trimmed}${usage}`);
    return;
  }
  if (trimmedUsageBody.length > 0) {
    content.push({ type: "text", text: usageBody });
  }
}
