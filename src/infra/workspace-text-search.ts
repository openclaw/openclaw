import { detectMime } from "@openclaw/media-core/mime";
import { foldSearchCase } from "../shared/search-case.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import type {
  FsSafeWorkspaceObservationCommand,
  FsSafeWorkspaceObservationReply,
} from "./fs-safe-copy-worker-contract.js";
import { FsSafeError, root } from "./fs-safe.js";

type TextSearch = Extract<FsSafeWorkspaceObservationCommand, { type: "search-workspace-text" }>;
type TextSearchReply = Extract<FsSafeWorkspaceObservationReply, { type: "search-workspace-text" }>;

const TEXT_SEARCH_CONCURRENCY = 16;
const MAX_MATCH_SNIPPET_CHARS = 160;
const LINE_BREAK = /\r\n|\r|\n/g;
const DETECTED_TEXT_MIME_TYPES = new Set([
  "application/rtf",
  "application/xml",
  "application/x-ms-regedit",
  "model/stl",
]);

export function isDetectedTextMime(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType.endsWith("+xml") ||
    DETECTED_TEXT_MIME_TYPES.has(mimeType)
  );
}

export function decodeUtf8Strict(buffer: Buffer): string | undefined {
  if (buffer.includes(0)) {
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    return undefined;
  }
}

export async function searchWorkspaceText(command: TextSearch): Promise<TextSearchReply> {
  const workspace = await root(command.rootDir, {
    hardlinks: "reject",
    maxBytes: command.maxBytes,
    symlinks: "reject",
  }).catch(() => undefined);
  if (!workspace) {
    return { type: command.type, matches: [], failed: command.paths.map((_, file) => file) };
  }
  const { results } = await runTasksWithConcurrency({
    limit: TEXT_SEARCH_CONCURRENCY,
    errorMode: "continue",
    tasks: command.paths.map((filePath) => async () => {
      let buffer: Buffer;
      try {
        ({ buffer } = await workspace.read(filePath, { maxBytes: command.maxBytes }));
      } catch (error) {
        return error instanceof FsSafeError && error.code === "too-large" ? [] : undefined;
      }
      const text = decodeUtf8Strict(buffer);
      if (text === undefined) {
        return [];
      }
      const mimeType = await detectMime({ buffer });
      return mimeType && !isDetectedTextMime(mimeType)
        ? []
        : findTextMatches(text, command.queries);
    }),
  });
  const matches: NonNullable<TextSearchReply["matches"]> = [];
  const failed: number[] = [];
  for (const [file, found] of results.entries()) {
    if (found === undefined) {
      failed.push(file);
      continue;
    }
    for (const [query, match] of found.entries()) {
      if (match) {
        matches.push({ file, query, ...match });
      }
    }
  }
  return { type: command.type, matches, failed };
}

function findTextMatches(text: string, queries: readonly string[]) {
  const folded = foldSearchCase(text).normalize("NFC");
  return queries.map((query) => {
    const index = folded.indexOf(query);
    if (index < 0) {
      return undefined;
    }
    let line = 1;
    let lineStart = 0;
    for (const lineBreak of folded.slice(0, index).matchAll(LINE_BREAK)) {
      line += 1;
      lineStart = lineBreak.index + lineBreak[0].length;
    }
    const original = text.normalize("NFC").split(LINE_BREAK)[line - 1] ?? "";
    const foldedPrefixLength = (length: number) =>
      foldSearchCase(original.slice(0, length)).normalize("NFC").length;
    let low = 0;
    let high = original.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (foldedPrefixLength(middle + 1) > index - lineStart) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    const start = Math.max(0, low - MAX_MATCH_SNIPPET_CHARS / 2);
    const end = start + MAX_MATCH_SNIPPET_CHARS;
    const snippet = original.slice(start, end).replace(/\s+/g, " ").trim();
    return { line, text: `${start > 0 ? "…" : ""}${snippet}${end < original.length ? "…" : ""}` };
  });
}
