import { rewriteAssistantDisplayText } from "../../shared/assistant-display-content.js";
import {
  sanitizeAssistantDisplayText,
  type AssistantDisplayContentBlock,
} from "./chat-assistant-content.js";

export function findAssistantCaptionBlocks(params: {
  content: AssistantDisplayContentBlock[];
  caption: string;
  nativeMirror: boolean;
  usageLine?: string;
}) {
  const suffix = params.usageLine ? `\n${params.usageLine}` : "";
  let usage = "";
  const blocks = params.content.filter((block) => {
    const delivered = block.type === "text" && typeof block.text === "string" ? block.text : "";
    const hasUsage = Boolean(suffix) && delivered.endsWith(suffix);
    const text = sanitizeAssistantDisplayText(
      hasUsage ? delivered.slice(0, -suffix.length) : delivered,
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

export function appendCaptionUsage(content: AssistantDisplayContentBlock[], usage: string) {
  const index = usage
    ? content.findLastIndex((block) => block.type === "text" && typeof block.text === "string")
    : -1;
  const block = content[index];
  if (block) {
    content[index] = rewriteAssistantDisplayText(block, `${String(block.text).trimEnd()}${usage}`);
  }
}
