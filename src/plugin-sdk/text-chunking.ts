import { chunkTextByBreakResolver, splitLongTextLine } from "../shared/text-chunking.js";

export {
  avoidTrailingHighSurrogateBreak,
  chunkTextRanges,
  type ChunkTextRangesOptions,
  type TextChunkRange,
} from "../../packages/markdown-core/src/chunk-text.js";
export { tokenizeHtmlTags } from "../../packages/markdown-core/src/html-tags.js";
export { FormatCapabilityProfile } from "../../packages/markdown-core/src/format-capabilities.js";

export function chunkTextForOutbound(
  text: string,
  limit: number,
  options?: { preserveWhitespace?: boolean; formatting?: unknown },
): string[] {
  if (options?.preserveWhitespace !== undefined) {
    return splitLongTextLine(text, limit, { preserveWhitespace: options.preserveWhitespace });
  }
  return chunkTextByBreakResolver(text, limit, (window) => {
    const lastNewline = window.lastIndexOf("\n");
    const lastSpace = window.lastIndexOf(" ");
    return lastNewline > 0 ? lastNewline : lastSpace;
  });
}

export {
  applyMarkdownTextEdits,
  type MarkdownTextEdit,
} from "../../packages/markdown-core/src/ir-spans.js";
export {
  chunkMarkdownIR,
  markdownToIR,
  markdownToIRWithMeta,
  sliceMarkdownIR,
  type MarkdownIR,
  type MarkdownLinkSpan,
  type MarkdownParseOptions,
  type MarkdownStyle,
  type MarkdownStyleSpan,
  type MarkdownTableCell,
  type MarkdownTableMeta,
} from "../../packages/markdown-core/src/ir.js";
export {
  renderMarkdownIRChunksWithinLimit,
  type RenderMarkdownIRChunksWithinLimitOptions,
} from "../../packages/markdown-core/src/render-aware-chunking.js";
export {
  renderMarkdownWithAttributedRanges,
  type AttributedRenderOptions,
} from "../../packages/markdown-core/src/render-attributed.js";
export {
  renderMarkdownWithMarkers,
  type RenderLink,
  type RenderOptions,
  type RenderStyleMap,
  type RenderStyleMarker,
} from "../../packages/markdown-core/src/render.js";
export { convertMarkdownTables } from "../../packages/markdown-core/src/tables.js";
export {
  sanitizeAssistantVisibleText,
  sanitizeAssistantVisibleTextWithOptions,
  sanitizeAssistantVisibleTextWithProfile,
  stripAssistantInternalScaffolding,
  stripToolCallXmlTags,
  type AssistantVisibleTextSanitizerProfile,
} from "../shared/text/assistant-visible-text.js";
export {
  FILE_REF_EXTENSIONS_WITH_TLD,
  isAutoLinkedFileRef,
} from "../shared/text/auto-linked-file-ref.js";
export { findCodeRegions, isInsideCode, type CodeRegion } from "../shared/text/code-regions.js";
export {
  stripReasoningTagsFromText,
  type ReasoningTagMode,
  type ReasoningTagTrim,
} from "../shared/text/reasoning-tags.js";
export { stripMarkdown } from "../shared/text/strip-markdown.js";
export { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
export { SYSTEM_MARK, hasSystemMark, prefixSystemMessage } from "../infra/system-message.ts";
export {
  stripInlineDirectiveTagsForDelivery,
  stripInlineDirectiveTagsForDisplay,
  type InlineDirectiveParseResult,
} from "../utils/directive-tags.js";
export { chunkItems } from "../utils/chunk-items.js";
