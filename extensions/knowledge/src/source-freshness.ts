import path from "node:path";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { attachmentWorkspace } from "./access.js";
import type { SourceCheck } from "./source-check-contract.js";
import { validSourceDate } from "./temporal.js";

export type SavedQuote = {
  id: string;
  day?: string;
  unmapped?: boolean;
  files: { path: string; startLine: number; endLine?: number; quote?: string }[];
};

const DOCUMENT = "Document: ";
const flat = (value: string) => value.replace(/\s+/gu, " ").trim();
const displayPath = (file: string) => truncateUtf16Safe(file, 200);

function lineLabel({ startLine, endLine }: SavedQuote["files"][number]): string {
  if (endLine === undefined) {
    return "";
  }
  return startLine === endLine ? ` on line ${startLine}` : ` on lines ${startLine}-${endLine}`;
}

function joinsWord(left: string, right: string): boolean {
  return (
    (/[\p{L}\p{N}]$/u.test(left) && /^[._-]?[\p{L}\p{N}]/u.test(right)) ||
    (/[\p{L}\p{N}][._-]$/u.test(left) && /^[\p{L}\p{N}]/u.test(right)) ||
    (/\p{N}$/u.test(left) && /^[,:/]\p{N}/u.test(right)) ||
    (/\p{N}[,:/]$/u.test(left) && /^\p{N}/u.test(right))
  );
}

const BOUNDARY_CHARS = 3;
const DATE_SUFFIX_CHARS = 6;
const LOOKAHEAD = DATE_SUFFIX_CHARS + BOUNDARY_CHARS;

function containsQuote(haystack: string, needle: string, from = 0, final = true): boolean {
  if (!needle.trim()) {
    return false;
  }
  const period = /(?:^|[^\p{L}\p{N}])(\d{4}(?:-\d{2})?)$/u.exec(needle)?.[1];
  for (let at = haystack.indexOf(needle, from); at >= 0; at = haystack.indexOf(needle, at + 1)) {
    if (!final && at + needle.length + LOOKAHEAD > haystack.length) {
      return false;
    }
    const before = haystack.slice(Math.max(0, at - BOUNDARY_CHARS), at);
    const after = haystack.slice(at + needle.length, at + needle.length + BOUNDARY_CHARS);
    if (joinsWord(before, needle)) {
      continue;
    }
    if (!joinsWord(needle, after)) {
      return true;
    }
    if (period && after.startsWith("-")) {
      const start = at + needle.length - period.length;
      const date = haystack.slice(start, start + 10);
      if (validSourceDate(date) && !joinsWord(date, haystack.slice(start + 10, start + 13))) {
        return true;
      }
    }
  }
  return false;
}

export function matchSavedPassage(quote: string) {
  let tail = "";
  let from = 0;
  return (chunk: string, final = false) => {
    const text = tail + chunk;
    if (containsQuote(text, quote, from, final)) {
      return true;
    }
    tail = text.slice(-(quote.length + LOOKAHEAD + BOUNDARY_CHARS));
    from = tail.length < text.length ? BOUNDARY_CHARS : from;
    return false;
  };
}

function fileReader(tool: OpenClawPluginToolContext) {
  return tool.toolBindings?.knowledge_scribe === undefined ? tool.sessionFileRead : undefined;
}

export async function checkSavedSources(
  claims: readonly { id: string; attribution: string }[],
  tool: OpenClawPluginToolContext,
  signal: AbortSignal | undefined,
  lookup: (ids: string[], workspace: string) => Promise<SavedQuote[]>,
): Promise<Map<string, SourceCheck>> {
  const checks = new Map<string, SourceCheck>();
  const read = fileReader(tool);
  const workspace = read ? attachmentWorkspace(tool) : undefined;
  const saved = new Map(
    read && workspace && claims.length
      ? (
          await lookup(
            claims.map((c) => c.id),
            workspace,
          )
        ).map((s) => [s.id, s])
      : [],
  );
  const texts = new Map<string, Promise<string | undefined>>();
  for (const claim of claims) {
    const name = truncateUtf16Safe(claim.attribution.slice(DOCUMENT.length), 200);
    const entry = saved.get(claim.id);
    const day = entry?.day ? ` on ${entry.day}` : "";
    const unavailable = (reason: string): SourceCheck => ({
      status: "unavailable",
      note: `Not checked against a live file: ${reason}. If the current value matters, read the source file yourself; this quote is only what ${name} said${day}.`,
    });
    if (!read || !workspace) {
      checks.set(claim.id, unavailable("this chat cannot read workspace files"));
      continue;
    }
    if (!entry?.files.length) {
      checks.set(claim.id, unavailable("Knowledge has no workspace file on record for it"));
      continue;
    }
    let missing: string | undefined;
    let unreadable = entry.unmapped ?? false;
    let shown: SavedQuote["files"][number] | undefined;
    for (const file of entry.files) {
      if (!file.quote) {
        unreadable = true;
        continue;
      }
      let pending = texts.get(file.path);
      if (!pending) {
        pending = read({ path: path.join(workspace, file.path), signal });
        texts.set(file.path, pending);
      }
      const text = await pending;
      if (text === undefined) {
        unreadable = true;
        continue;
      }
      const lines = text
        .split(/\r?\n/u)
        .slice(file.startLine - 1, file.endLine)
        .join("\n");
      const quote = flat(file.quote);
      if (!containsQuote(flat(lines), quote)) {
        missing = `${displayPath(file.path)} no longer has this quote where it was saved${containsQuote(flat(text), quote) ? " (the same words appear elsewhere in the file)" : ""}`;
        break;
      }
      shown ??= file;
    }
    checks.set(
      claim.id,
      missing
        ? {
            status: "changed",
            note: `Checked now: ${missing}. Read it for the current value; this quote is only what it said${day}.`,
          }
        : unreadable || !shown
          ? unavailable("its workspace file could not be read in this chat")
          : {
              status: "verified",
              note: `Checked now: ${displayPath(shown.path)} still has this quote${lineLabel(shown)}.`,
            },
    );
  }
  return checks;
}
