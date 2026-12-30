import {
  filterStringEntries,
  normalizeUniqueTrimmedStringList,
} from "@openclaw/normalization-core/string-normalization";
import type { Context } from "../../llm/types.js";
import { renderDocumentTruncationNotice } from "../../media/document-extraction-metadata.js";
import type { PdfExtractedContent } from "../../media/pdf-extract.js";
import { wrapExternalContent } from "../../security/external-content.js";

export function resolvePdfInputs(record: Record<string, unknown>): string[] {
  const pdfInputs = normalizeUniqueTrimmedStringList([
    record.pdf,
    ...filterStringEntries(record.pdfs),
  ]);
  if (pdfInputs.length === 0) {
    throw new Error("pdf required: provide a path or URL to a PDF document");
  }
  return pdfInputs;
}

function readPageNumber(value: string, errorLabel: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${errorLabel}: "${value}"`);
  }
  return parsed;
}

export function parsePageRange(
  range: string,
  maxPages: number,
): { pages: number[]; truncated: boolean } {
  const ranges: [number, number][] = [];
  const parts = range.split(",").map((p) => p.trim());
  for (const part of parts) {
    if (!part) {
      continue;
    }
    const dashMatch = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (dashMatch) {
      const start = readPageNumber(dashMatch[1] ?? "", "Invalid page range");
      const end = readPageNumber(dashMatch[2] ?? "", "Invalid page range");
      if (end < start) {
        throw new Error(`Invalid page range: "${part}"`);
      }
      ranges.push([start, end]);
    } else {
      if (!/^\d+$/.test(part)) {
        throw new Error(`Invalid page number: "${part}"`);
      }
      const num = readPageNumber(part, "Invalid page number");
      ranges.push([num, num]);
    }
  }
  ranges.sort(([left], [right]) => left - right);
  const pages: number[] = [];
  for (const [start, end] of ranges) {
    for (let page = Math.max(start, (pages.at(-1) ?? 0) + 1); page <= end; page++) {
      if (pages.length >= maxPages) {
        return { pages, truncated: true };
      }
      pages.push(page);
    }
  }
  if (pages.length === 0) {
    throw new Error(`No PDF pages matched requested range "${range}"`);
  }
  return { pages, truncated: false };
}

export function renderPdfOutputLimitNotice(native: boolean): string {
  return `[Partial answer: the model reached its output limit. Ask for fewer pages at a time in \`${native ? "prompt" : "pages"}\`.]`;
}

const CODEX_PDF_INSTRUCTIONS =
  "Analyze the provided PDF content and answer the user's request accurately.";

export function buildPdfExtractionContext(
  prompt: string,
  extractions: PdfExtractedContent[],
  explicitSelectionLimit?: number,
  model?: { api?: string },
  downloaded = false,
): { context: Context; truncationNotices: string[] } {
  const content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  > = [];
  const truncationNotices: string[] = [];

  for (const [i, extraction] of extractions.entries()) {
    const notice = renderDocumentTruncationNotice(extraction.metadata, explicitSelectionLimit);
    if (notice) {
      truncationNotices.push(extractions.length > 1 ? `PDF ${i + 1}: ${notice}` : notice);
    }
    if (extraction.text.trim() || notice) {
      const label = extractions.length > 1 ? `[PDF ${i + 1} text]\n` : "[PDF text]\n";
      const text = !extraction.text.trim()
        ? undefined
        : downloaded
          ? wrapExternalContent(extraction.text, { source: "web_fetch", includeWarning: false })
          : extraction.text;
      content.push({
        type: "text",
        text: label + [notice, text].filter(Boolean).join("\n"),
      });
    }
    if (extractions.length > 1 && extraction.images.length > 0) {
      content.push({ type: "text", text: `[PDF ${i + 1} page images]` });
    }
    for (const img of extraction.images) {
      content.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
  }

  content.push({ type: "text", text: prompt });

  const systemPrompt =
    model?.api === "openai-chatgpt-responses" ? CODEX_PDF_INSTRUCTIONS : undefined;

  return {
    context: {
      ...(systemPrompt ? { systemPrompt } : {}),
      messages: [{ role: "user", content, timestamp: Date.now() }],
    },
    truncationNotices,
  };
}
