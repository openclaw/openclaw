import {
  sanitizeAssistantDisplayText,
  type AssistantDisplayContentBlock,
} from "./chat-assistant-content.js";

export function findAssistantCaptionBlocks(params: {
  content: AssistantDisplayContentBlock[];
  caption?: string;
  nativeMirror: boolean;
  usageLine?: string;
  canonicalMedia?: boolean;
  excludedBlocks?: ReadonlySet<AssistantDisplayContentBlock>;
}) {
  const usageLine = params.usageLine?.trim() ?? "";
  const suffix = usageLine ? `\n${usageLine}` : "";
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
    const hasUsage = Boolean(usageLine) && (delivered === usageLine || delivered.endsWith(suffix));
    if (params.canonicalMedia) {
      if (hasUsage) {
        usage = suffix;
      }
      return true;
    }
    if (!params.caption) {
      return false;
    }
    const text = sanitizeAssistantDisplayText(
      hasUsage && delivered.endsWith(suffix) ? delivered.slice(0, -suffix.length) : delivered,
    );
    const matched =
      text === params.caption ||
      (params.nativeMirror && text?.endsWith(`\n${params.caption}`) === true);
    if (matched && hasUsage) {
      usage = suffix;
    }
    return matched;
  });
  return { blocks, usage };
}

export function appendCaptionUsage(
  content: AssistantDisplayContentBlock[],
  usage: string,
  excludedBlocks?: ReadonlySet<unknown>,
) {
  if (!usage) {
    return;
  }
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
    const trimmed = String(block.text).trimEnd();
    if (trimmed.endsWith(usage) || trimmed === usage.trimStart()) {
      return;
    }
    const { textSignature: _textSignature, ...rest } = block;
    content[index] = { ...rest, text: `${trimmed}${usage}` };
    return;
  }
  const standalone = usage.trimStart();
  if (standalone) {
    content.push({ type: "text", text: standalone });
  }
}
