/**
 * Public SDK helpers for maintaining generated blocks inside Markdown files.
 */
import { escapeRegExp } from "../shared/regexp.js";

export const MEMORY_IMPORT_PATH_PATTERN =
  "^(?:MEMORY\\.md|DREAMS\\.md|memory/[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-[a-z0-9]+)*\\.md)$";
const memoryImportPath = new RegExp(MEMORY_IMPORT_PATH_PATTERN, "u");

export function memoryImportSourceForPath(
  path: string,
): "memory-md" | "daily-notes" | "dreams" | undefined {
  if (!memoryImportPath.test(path)) {
    return undefined;
  }
  if (path === "MEMORY.md") {
    return "memory-md";
  }
  return path === "DREAMS.md" ? "dreams" : "daily-notes";
}

export type ManagedMarkdownBlockParams = {
  original: string;
  body: string;
  startMarker: string;
  endMarker: string;
  heading?: string;
};

function isLineWhitespace(value: string): boolean {
  return /^[\t \r\n]*$/.test(value);
}

/** Ensures generated Markdown content ends with exactly the caller-provided body plus newline. */
export function withTrailingNewline(content: string): string {
  return content.endsWith("\n") ? content : `${content}\n`;
}

/** Replaces all existing managed blocks with one current block, or appends it if missing. */
export function replaceManagedMarkdownBlock(params: ManagedMarkdownBlockParams): string {
  const headingPrefix = params.heading ? `${params.heading}\n` : "";
  const managedBlock = `${headingPrefix}${params.startMarker}\n${params.body}\n${params.endMarker}`;
  const headingPattern = params.heading
    ? `${escapeRegExp(params.heading)}(?:[ \t]*(?:\r\n|\n|\r))+[ \t]*`
    : "";
  const existingPattern = new RegExp(
    `${headingPattern}${escapeRegExp(params.startMarker)}[\\s\\S]*?${escapeRegExp(params.endMarker)}`,
    "g",
  );
  const matches = Array.from(params.original.matchAll(existingPattern));

  if (matches.length > 0) {
    let updated = "";
    let lastEnd = 0;
    matches.forEach((match, index) => {
      const matchStart = match.index;
      const matchEnd = matchStart + match[0].length;
      const betweenMatches = params.original.slice(lastEnd, matchStart);
      if (index === 0) {
        updated += params.original.slice(0, matchStart);
        updated += managedBlock;
      } else if (!isLineWhitespace(betweenMatches)) {
        updated += betweenMatches;
      }
      lastEnd = matchEnd;
    });
    return updated + params.original.slice(lastEnd);
  }

  const trimmed = params.original.trimEnd();
  if (trimmed.length === 0) {
    return `${managedBlock}\n`;
  }
  return `${trimmed}\n\n${managedBlock}\n`;
}
