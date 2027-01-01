import { detectMime } from "@openclaw/media-core/mime";
import { foldSearchCase } from "../shared/search-case.js";
import type {
  FsSafeWorkspaceObservationCommand,
  FsSafeWorkspaceObservationReply,
} from "./fs-safe-copy-worker-contract.js";
import { FsSafeError, root } from "./fs-safe.js";
import { decodeUtf8Strict, isDetectedTextMime } from "./text-content.js";

type TextSearch = Extract<FsSafeWorkspaceObservationCommand, { type: "search-workspace-text" }>;
type TextSearchReply = Extract<FsSafeWorkspaceObservationReply, { type: "search-workspace-text" }>;

const MAX_MATCH_SNIPPET_CHARS = 160;
const LINE_BREAK = /\r\n|\r|\n/g;

export async function searchWorkspaceText(command: TextSearch): Promise<TextSearchReply> {
  const workspace = await root(command.rootDir, {
    hardlinks: "reject",
    maxBytes: command.maxBytes,
    symlinks: "reject",
  }).catch(() => undefined);
  if (!workspace) {
    return { type: command.type, truncated: true };
  }
  let truncated = false;
  const matches = await Promise.all(
    command.paths.map(async (filePath) => {
      try {
        const { buffer } = await workspace.read(filePath, { maxBytes: command.maxBytes });
        const text = decodeUtf8Strict(buffer);
        if (text === undefined) {
          return null;
        }
        const mimeType = await detectMime({ buffer });
        return mimeType && !isDetectedTextMime(mimeType)
          ? null
          : findTextMatch(text, command.query);
      } catch (error) {
        if (!(error instanceof FsSafeError && error.code === "too-large")) {
          truncated = true;
        }
        return null;
      }
    }),
  );
  return { type: command.type, matches, truncated };
}

function findTextMatch(text: string, query: string) {
  const folded = foldSearchCase(text).normalize("NFC");
  const index = folded.indexOf(query);
  if (index < 0) {
    return null;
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
}
