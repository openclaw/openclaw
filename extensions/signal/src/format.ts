import type { MarkdownTableMode } from "openclaw/plugin-sdk/config-contracts";
import type { ChunkMode } from "openclaw/plugin-sdk/reply-chunking";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  FormatCapabilityProfile,
  markdownToIR,
  type MarkdownIR,
  renderMarkdownWithAttributedRanges,
  renderMarkdownIRChunksWithinLimit,
  sliceMarkdownIR,
} from "openclaw/plugin-sdk/text-chunking";

export type SignalTextStyleRange = {
  start: number;
  length: number;
  style: "BOLD" | "ITALIC" | "STRIKETHROUGH" | "MONOSPACE" | "SPOILER";
};

export type SignalFormattedText = {
  text: string;
  styles: SignalTextStyleRange[];
};

type SignalMarkdownOptions = {
  tableMode?: MarkdownTableMode;
  chunkMode?: ChunkMode;
};

const SIGNAL_STYLE_MAP = {
  bold: "BOLD",
  italic: "ITALIC",
  strikethrough: "STRIKETHROUGH",
  code: "MONOSPACE",
  code_block: "MONOSPACE",
  spoiler: "SPOILER",
} as const;

const SIGNAL_FORMAT_PROFILE = FormatCapabilityProfile.define({
  mechanism: "ranges",
  constructs: {
    underline: "strip",
    codeLanguage: "fallback",
    linkLabel: "fallback",
    heading: "fallback",
    bulletList: "fallback",
    orderedList: "fallback",
    taskList: "fallback",
    table: "fallback",
    blockquote: "fallback",
    image: "fallback",
    mention: "strip",
  },
  chunk: { limit: 4_000, unit: "chars" },
});

function decodeLinkHref(href: string): string {
  try {
    const decoded = decodeURI(href.replace(/%25/gi, "%2525"));
    return /[\s\p{Cc}]/u.test(decoded) ? href : decoded;
  } catch {
    return href;
  }
}

function renderSignalText(ir: MarkdownIR): SignalFormattedText {
  const codeEnd = ir.styles.findLast((span) => span.style === "code")?.end ?? 0;
  const keepCodeTail = codeEnd > 0 && codeEnd > ir.text.trimEnd().length;
  const retained = sliceMarkdownIR(ir, 0, keepCodeTail ? codeEnd : ir.text.length);
  const normalize = (value: string, preserveSuffixCase: boolean) => {
    const stripped = value.trim().replace(/^(?:https?:\/\/)?(?:www\.)?/i, "");
    const normalized = /[?#]/.test(stripped) ? stripped : stripped.replace(/\/+$/, "");
    return preserveSuffixCase
      ? normalized.replace(/^[^/?#]+/, (host) => host.toLowerCase())
      : normalizeLowercaseStringOrEmpty(normalized);
  };
  retained.links = retained.links.filter((link) => {
    const label = retained.text.slice(link.start, link.end);
    const href = link.href.trim();
    const preserveSuffixCase = /^https?:\/\//i.test(href);
    const comparableHref = href.replace(/^mailto:/, "");
    const normalizedLabel = normalize(label, preserveSuffixCase);
    return (
      normalize(comparableHref, preserveSuffixCase) !== normalizedLabel &&
      normalize(decodeLinkHref(comparableHref), preserveSuffixCase) !== normalizedLabel
    );
  });
  const rendered = renderMarkdownWithAttributedRanges(
    retained,
    {
      styleMap: SIGNAL_STYLE_MAP,
      annotationStyleMap: { assistant_transcript_role: "MONOSPACE" },
      blockquotePrefix: "> ",
      trimEnd: !keepCodeTail,
    },
    SIGNAL_FORMAT_PROFILE,
  );
  return { text: rendered.text, styles: rendered.ranges };
}

function markdownToSignalIR(markdown: string, options: SignalMarkdownOptions): MarkdownIR {
  return markdownToIR(markdown ?? "", {
    assistantTranscriptRoleHeaders: true,
    linkify: true,
    enableSpoilers: true,
    headingStyle: "rich",
    tableMode: options.tableMode,
  });
}

export function markdownToSignalText(
  markdown: string,
  options: SignalMarkdownOptions = {},
): SignalFormattedText {
  return renderSignalText(markdownToSignalIR(markdown, options));
}

function chunkSignalIRByParagraph(ir: MarkdownIR, limit: number): MarkdownIR[] {
  let styleIndex = 0;
  let codeEnd = 0;
  const paragraphs: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (const match of ir.text.matchAll(/\n[\t ]*\n+/g)) {
    const end = match.index + match[0].length;
    // A blank line can straddle two fences. Walk the ordered styles once,
    // extending coverage only across touching ranges, never across prose.
    while (styleIndex < ir.styles.length) {
      const span = ir.styles[styleIndex];
      if (!span || span.start > Math.max(match.index, codeEnd)) {
        break;
      }
      if (span.style === "code" || span.style === "code_block") {
        codeEnd = Math.max(codeEnd, span.end);
      }
      styleIndex++;
    }
    if (codeEnd >= end) {
      continue;
    }
    if (match.index > start) {
      paragraphs.push({ start, end: match.index });
    }
    start = end;
  }
  if (start < ir.text.length) {
    paragraphs.push({ start, end: ir.text.length });
  }

  const chunks: MarkdownIR[] = [];
  let pending: { start: number; end: number } | undefined;
  for (const paragraph of paragraphs) {
    if (
      pending &&
      renderSignalText(sliceMarkdownIR(ir, pending.start, paragraph.end)).text.length <= limit
    ) {
      pending.end = paragraph.end;
    } else {
      if (pending) {
        chunks.push(sliceMarkdownIR(ir, pending.start, pending.end));
      }
      pending = paragraph;
    }
  }
  if (pending) {
    chunks.push(sliceMarkdownIR(ir, pending.start, pending.end));
  }
  return chunks;
}

export function markdownToSignalTextChunks(
  markdown: string,
  limit: number,
  options: SignalMarkdownOptions = {},
): SignalFormattedText[] {
  const ir = markdownToSignalIR(markdown, options);
  if (ir.listItems && ir.text.length > limit) {
    ir.listItems = ir.listItems.map((item) => ({ ...item }));
  }
  const chunks = options.chunkMode === "newline" ? chunkSignalIRByParagraph(ir, limit) : [ir];
  return chunks.flatMap((chunk) =>
    renderMarkdownIRChunksWithinLimit({
      ir: chunk,
      limit,
      assistantTranscriptRoleMessageBoundaries: true,
      renderChunk: renderSignalText,
      measureRendered: (rendered) => rendered.text.length,
    }).map(({ rendered }) => rendered),
  );
}
