import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { openRootFile, root } from "openclaw/plugin-sdk/file-access-runtime";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { Check } from "typebox/value";
import { MEMORY_IMPORT_CHECK_LIMIT, MemoryImportPath } from "./memory-import-progress-contract.js";
import { REMEMBER_EXCERPT_MAX_BYTES } from "./remember-contract.js";

export function hasMemorySourceSelection(
  scope: unknown,
): scope is { kind: "memory"; sources: string[] } {
  return isRecord(scope) && scope.kind === "memory" && Array.isArray(scope.sources);
}

export function assertMemoryImportPathsSelected(scope: unknown, paths: readonly string[]) {
  const sources = hasMemorySourceSelection(scope) ? scope.sources : undefined;
  for (const sourcePath of paths) {
    const source = sourcePath.startsWith("memory/")
      ? "daily-notes"
      : sourcePath === "DREAMS.md"
        ? "dreams"
        : "memory-md";
    if (sources && !sources.includes(source)) {
      throw new Error("This source was not selected for the Memory import.");
    }
  }
}

export async function listDailyMemoryPaths(
  tool: OpenClawPluginToolContext,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  let names: string[];
  if (tool.sandbox) {
    const { code, stdout } = await tool.sandbox.run({
      argv: [
        "sh",
        "-c",
        `[ ! -L memory ] || exit 1
[ -e memory ] || exit 0
cd memory && exec find . -maxdepth 1 -type f -name "*.md" -print0`,
      ],
      signal,
    });
    if (code !== 0) {
      return undefined;
    }
    names = stdout.split("\0").map((entry) => path.posix.basename(entry));
  } else {
    const workspace = tool.fsPolicy?.root ?? tool.workspaceDir;
    if (!workspace || tool.sandboxed) {
      return undefined;
    }
    const directory = await root(workspace);
    if (!(await directory.exists("memory"))) {
      return [];
    }
    names = (await directory.list("memory", { withFileTypes: true }))
      .filter((entry) => entry.isFile)
      .map((entry) => entry.name);
  }
  return names.map((name) => `memory/${name}`).filter((file) => Check(MemoryImportPath, file));
}

export async function selectedMemoryFilePage(
  scope: unknown,
  cursor: string | undefined,
  listDaily: () => Promise<string[] | undefined>,
) {
  if (!hasMemorySourceSelection(scope)) {
    throw new Error("Provide the files to check for this file-only import.");
  }
  const notes = scope.sources.includes("daily-notes") ? await listDaily() : [];
  if (!notes) {
    throw new Error(
      "List the dated notes in the authorized workspace and pass their paths in check.files.",
    );
  }
  const paths = [
    ...(scope.sources.includes("memory-md") ? ["MEMORY.md"] : []),
    ...(scope.sources.includes("dreams") ? ["DREAMS.md"] : []),
    ...notes,
  ]
    .filter((sourcePath) => cursor === undefined || sourcePath > cursor)
    .toSorted();
  const page = paths.slice(0, MEMORY_IMPORT_CHECK_LIMIT);
  return { paths: page, nextCursor: paths.length > page.length ? page.at(-1) : undefined };
}

export type DiaryPosition = {
  sha256: string;
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  uniqueQuote: boolean;
  heading: string;
  context: string;
  offset: number;
  coversHeading: boolean;
  coversDiary: boolean;
};

function diaryMarker(line: string, anchor = ""): string | undefined {
  const text = line.trimEnd();
  if (text === "---" || /^<!-- openclaw:dreaming:diary:(?:start|end) -->$/.test(text)) {
    return "";
  }
  if (
    (!anchor.startsWith("*") && /^#{1,6}[ \t]+\S/.test(text)) ||
    /^\*(?:[A-Z][a-z]+ \d{1,2}, \d{4}|\d{4}-\d{2}-\d{2})(?:,? [^*]+)?\*$/.test(text)
  ) {
    return text;
  }
  return undefined;
}

const ambiguousPassage =
  "This passage occurs more than once in the diary. Include surrounding text that identifies the entry.";

export class DiaryQuoteMismatch extends Error {
  constructor(
    readonly sha256: string,
    message = "The excerpt does not occur in DREAMS.md within one entry. Read it again. Quote a shorter complete clause that preserves the subject, negation and uncertainty, or copy the punctuation exactly (JSON \\u2019 represents a curly apostrophe). If you cannot verify the observation, leave the diary pending.",
  ) {
    super(message);
  }
}

type DiaryChunks = AsyncIterable<Buffer> | readonly Buffer[];

export class DiaryLines {
  private tail: Buffer = Buffer.alloc(0);
  private anchor = "";
  private entry = 0;
  private number = 1;
  private lineStart = true;
  private first = true;
  private afterDivider = false;

  *read(chunk?: Uint8Array) {
    const input = chunk && Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const bytes = input
      ? this.tail.length
        ? Buffer.concat([this.tail, input])
        : input
      : this.tail;
    let from = 0;
    while (from < bytes.length) {
      const newline = bytes.indexOf(10, from);
      if (chunk && newline < 0 && bytes.length - from <= REMEMBER_EXCERPT_MAX_BYTES) {
        break;
      }
      const end = newline < 0 ? bytes.length : newline + 1;
      const part = bytes.subarray(from, end);
      const line =
        this.lineStart && part.length <= REMEMBER_EXCERPT_MAX_BYTES
          ? part.toString("utf8")
          : undefined;
      const marker =
        line === undefined
          ? undefined
          : diaryMarker(this.first ? line.replace(/^\uFEFF/u, "") : line, this.anchor);
      if (marker !== undefined) {
        if (!(this.afterDivider && marker)) {
          this.entry++;
        }
        this.anchor = marker;
        this.afterDivider = marker === "";
      } else if (line === undefined || line.trim()) {
        this.afterDivider = false;
      }
      yield {
        bytes: part,
        anchor: this.anchor,
        entry: this.entry,
        number: this.number,
        prose: marker === undefined && (line === undefined || Boolean(line.trim())),
      };
      this.first = false;
      this.lineStart = newline >= 0;
      this.number += Number(this.lineStart);
      from = end;
    }
    this.tail = Buffer.from(bytes.subarray(from));
  }
}

export function diaryHeading(anchor: string) {
  return (
    (anchor.length > 1000 ? createHash("sha256").update(anchor).digest("hex") : anchor) ||
    "DREAMS.md"
  );
}

async function* diarySourceLines(chunks: DiaryChunks, hash: ReturnType<typeof createHash>) {
  const lines = new DiaryLines();
  for await (const chunk of chunks) {
    hash.update(chunk);
    yield* lines.read(chunk);
  }
  yield* lines.read();
}

async function* diarySections(chunks: DiaryChunks, hash: ReturnType<typeof createHash>) {
  let anchor = "",
    entry = 0,
    size = 0,
    firstLine = 1;
  let parts: Buffer[] = [];
  for await (const line of diarySourceLines(chunks, hash)) {
    if (size && (entry !== line.entry || size >= sourcePageBytes)) {
      yield { anchor, entry, firstLine, bytes: Buffer.concat(parts, size) };
      parts = [];
      size = 0;
    }
    if (!size) {
      firstLine = line.number;
    }
    anchor = line.anchor;
    entry = line.entry;
    parts.push(line.bytes);
    size += line.bytes.length;
  }
  if (size) {
    yield { anchor, entry, firstLine, bytes: Buffer.concat(parts, size) };
  }
}

function occurrences(bytes: Buffer, needle: Buffer, from = 0) {
  let count = 0;
  for (let at = bytes.indexOf(needle, from); at >= 0; at = bytes.indexOf(needle, at + 1)) {
    count++;
  }
  return count;
}
const newlineByte = Buffer.from("\n");

async function inspectDiary(
  chunks: DiaryChunks,
  locator: string,
  observation: string,
  about: string,
) {
  const text = observation.trim();
  const needle = Buffer.from(locator),
    quote = Buffer.from(text);
  const within = needle.indexOf(quote);
  const validLocator =
    text && locator.includes(observation) && within >= 0 && !needle.includes(quote, within + 1);
  const hash = createHash("sha256");
  let tail: Buffer = Buffer.alloc(0),
    previous = -1,
    position = 0,
    total = 0;
  const hitsByHeading = new Map<string, number>();
  let selected:
    | {
        start: number;
        startLine: number;
        excerpt: string;
        anchor: string;
        entry: number;
        context: Buffer;
        offset: number;
      }
    | undefined;
  let problem = validLocator
    ? undefined
    : "Give a passage that contains the quoted observation exactly once.";
  for await (const { anchor, entry, firstLine, bytes } of diarySections(chunks, hash)) {
    if (!validLocator) {
      continue;
    }
    if (entry !== previous) {
      tail = Buffer.alloc(0);
    }
    const window = tail.length ? Buffer.concat([tail, bytes]) : bytes;
    if (selected?.entry === entry) {
      const remaining =
        selected.offset + quote.length + REMEMBER_EXCERPT_MAX_BYTES - selected.context.length;
      if (remaining > 0) {
        selected.context = Buffer.concat([selected.context, bytes.subarray(0, remaining)]);
      }
    }
    const hits = occurrences(window, quote, Math.max(0, tail.length - quote.length + 1));
    if (hits) {
      hitsByHeading.set(anchor, (hitsByHeading.get(anchor) ?? 0) + hits);
      total += hits;
    }
    const at = window.indexOf(needle, Math.max(0, tail.length - needle.length + 1));
    if (at >= 0) {
      if (selected || window.includes(needle, at + 1)) {
        problem = ambiguousPassage;
      }
      let excerpt = locator;
      if (!excerpt.includes(about) && window.length <= REMEMBER_EXCERPT_MAX_BYTES) {
        excerpt = new TextDecoder("utf-8", { fatal: true }).decode(window).trim();
      }
      if (
        previous !== entry &&
        anchor.startsWith("*") &&
        anchor.includes(about) &&
        !window.toString("utf8").replace(anchor, "").includes(about)
      ) {
        problem ??=
          "The date heading alone cannot supply the subject. Quote a subject from the entry text. Leave the diary pending if you cannot verify an observation.";
      }
      if (!about.trim() || !excerpt.includes(about) || !excerpt.includes(observation)) {
        problem ??=
          "Copy one contiguous subject phrase exactly as it occurs in the entry. Retry the observation with that phrase in about and a verbatim excerpt containing both.";
      }
      const offset = at + within;
      const startLine =
        firstLine -
        occurrences(tail, newlineByte) +
        occurrences(window.subarray(0, offset), newlineByte);
      const begin = Math.max(0, offset - REMEMBER_EXCERPT_MAX_BYTES);
      selected = {
        excerpt,
        start: position - tail.length + offset,
        startLine,
        anchor,
        entry,
        context: window.subarray(begin, offset + quote.length + REMEMBER_EXCERPT_MAX_BYTES),
        offset: offset - begin,
      };
    }
    previous = entry;
    position += bytes.length;
    tail = window.subarray(Math.max(0, window.length - REMEMBER_EXCERPT_MAX_BYTES));
  }
  const sha256 = hash.digest("hex");
  if (!selected || problem) {
    throw new DiaryQuoteMismatch(sha256, problem);
  }
  const nearbyHits = occurrences(selected.context, quote);
  const entry: DiaryPosition = {
    sha256,
    start: selected.start,
    end: selected.start + quote.length,
    startLine: selected.startLine,
    endLine: selected.startLine + occurrences(quote, newlineByte),
    uniqueQuote: total === 1,
    heading: diaryHeading(selected.anchor),
    context: selected.context.toString("utf8").replaceAll("\r\n", "\n"),
    offset: selected.context.subarray(0, selected.offset).toString("utf8").replaceAll("\r\n", "\n")
      .length,
    coversHeading: nearbyHits === hitsByHeading.get(selected.anchor),
    coversDiary: nearbyHits === total,
  };
  return { path: "DREAMS.md", sha256, excerpt: selected.excerpt, entry };
}

const sourcePageBytes = 256 * 1024;
const sandboxFileGuard = `set -eu
case "$1" in memory/*) [ ! -L memory ] || exit 1 ;; esac
[ ! -L "$1" ] || exit 1
[ -e "$1" ] || exit 3
[ -f "$1" ] || exit 1`;

export async function resolveMemoryImportFile(
  file: { path: string; sha256?: string },
  tool: OpenClawPluginToolContext,
  signal?: AbortSignal,
  excerpt?: string,
  observation?: { text: string; about: string },
): Promise<{ path: string; sha256?: string; excerpt?: string; entry?: DiaryPosition } | undefined> {
  const workspace = tool.fsPolicy?.root ?? tool.workspaceDir;
  if (tool.sandbox) {
    const captureDiary = observation && excerpt !== undefined;
    const result = await tool.sandbox.run({
      argv: [
        "sh",
        "-c",
        captureDiary
          ? `${sandboxFileGuard}
exec base64 < "$1"`
          : `${sandboxFileGuard}
sha256sum < "$1"
[ "$2" = hash ] || LC_ALL=C awk '
  FILENAME == "-" { quote = quote sep $0; sep = "\\n"; next }
  { window = tail $0 "\\n"; if (index(window, quote)) { found = 1; exit }
    tail = substr(window, length(window) - length(quote) + 2) }
  END { exit !found }' - "$1"`,
        "memory-import",
        file.path,
        excerpt === undefined ? "hash" : "quote",
      ],
      input: captureDiary ? undefined : excerpt,
      signal,
      ...(captureDiary && {
        maxOutputBytes: (await import("openclaw/plugin-sdk/sandbox"))
          .SANDBOX_COMMAND_MAX_BUFFER_BYTES,
      }),
    });
    if (result.code === 3) {
      return undefined;
    }
    if (result.code !== 0) {
      throw new Error(
        `Could not verify the selected source or excerpt in the sandbox: ${file.path}`,
      );
    }
    if (captureDiary) {
      return inspectDiary(
        [Buffer.from(result.stdout, "base64")],
        excerpt,
        observation.text,
        observation.about,
      );
    }
    return { path: file.path, sha256: result.stdout.trim().split(/\s+/, 1)[0] };
  }
  if (!workspace || tool.sandboxed) {
    return file;
  }
  const absolutePath = path.resolve(workspace, file.path);
  const opened = await openRootFile({
    rootPath: workspace,
    absolutePath,
    boundaryLabel: "Memory import workspace",
    rejectSymlinks: true,
    rejectHardlinks: true,
  });
  if (!opened.ok) {
    const error = "error" in opened ? opened.error : undefined;
    if (
      opened.reason === "path" &&
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return undefined;
    }
    throw new Error(`Could not read Memory import file: ${file.path}`);
  }
  const bytes = createReadStream(absolutePath, { fd: opened.fd, signal });
  if (observation && excerpt !== undefined) {
    return inspectDiary(bytes, excerpt, observation.text, observation.about);
  }
  const hash = createHash("sha256");
  const needle = excerpt === undefined ? undefined : Buffer.from(excerpt);
  let tail: Buffer = Buffer.alloc(0);
  let matched = !needle;
  for await (const chunk of bytes) {
    hash.update(chunk);
    if (needle && !matched) {
      const window = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      matched = window.includes(needle);
      tail = window.subarray(Math.max(0, window.length - needle.length + 1));
    }
  }
  if (!matched) {
    throw new Error(
      `The excerpt does not occur in ${file.path}. Read that source and quote its own text.`,
    );
  }
  return { path: file.path, sha256: hash.digest("hex") };
}

export async function verifyMemoryImportSource(
  tool: OpenClawPluginToolContext,
  file: { path: string; sha256?: string },
  excerpt: string | undefined,
  signal?: AbortSignal,
  observation?: { text: string; about: string },
) {
  if (
    excerpt !== undefined &&
    (!excerpt.trim() || Buffer.byteLength(excerpt) > REMEMBER_EXCERPT_MAX_BYTES)
  ) {
    throw new Error("Provide a nonempty verbatim excerpt within the Knowledge excerpt limit.");
  }
  if (
    (!tool.workspaceDir && !tool.fsPolicy?.root && !tool.sandbox) ||
    (tool.sandboxed && !tool.sandbox)
  ) {
    if (file.path === "DREAMS.md") {
      throw new Error(
        "The selected diary cannot be verified. Read it through the authorized workspace before saving.",
      );
    }
    if (
      file.sha256 &&
      createHash("sha256")
        .update(excerpt ?? "")
        .digest("hex") !== file.sha256
    ) {
      throw new Error(
        "This workspace cannot verify the source bytes. Use save without a hash to retain the facts without a checkpoint, or quote the complete file matching its observed hash.",
      );
    }
    return { excerpt, entry: undefined };
  }
  const found = await resolveMemoryImportFile(file, tool, signal, excerpt, observation);
  if (!found) {
    throw new Error(`The selected file no longer exists: ${file.path}`);
  }
  const hash = found.sha256;
  if (file.sha256 !== undefined && file.sha256 !== hash) {
    const message = `The selected source has changed. Check ${file.path} again before saving.`;
    if (observation && hash) {
      throw new DiaryQuoteMismatch(hash, message);
    }
    throw new Error(message);
  }
  return { excerpt: found.excerpt ?? excerpt, entry: found.entry };
}
