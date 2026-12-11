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
  anchor: string;
  start: number;
  end: number;
  sha256: string;
  unique: "diary" | "entry" | false;
};

const ambiguousPassage =
  "This passage occurs more than once in the diary. Include surrounding text that identifies the entry.";

export class DiaryQuoteMismatch extends Error {
  constructor(readonly sha256: string) {
    super(
      "The excerpt does not occur in DREAMS.md within one entry. Read it again. Quote a shorter complete clause that preserves the subject, negation and uncertainty, or copy the punctuation exactly (JSON \\u2019 represents a curly apostrophe). If you cannot verify the observation, leave the diary pending.",
    );
  }
}

export function diaryMarker(line: string, anchor = ""): string | undefined {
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

async function* diaryLineParts(chunks: AsyncIterable<Buffer>, hash: ReturnType<typeof createHash>) {
  let carry: Buffer = Buffer.alloc(0);
  for await (const chunk of chunks) {
    hash.update(chunk);
    const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      if (newline < 0 && bytes.length - start <= REMEMBER_EXCERPT_MAX_BYTES) {
        break;
      }
      const end = newline < 0 ? bytes.length : newline + 1;
      yield bytes.subarray(start, end);
      start = end;
    }
    carry = bytes.subarray(start);
  }
  if (carry.length) {
    yield carry;
  }
}

async function* diarySections(chunks: AsyncIterable<Buffer>, hash: ReturnType<typeof createHash>) {
  let anchor = "",
    entry = 0,
    afterDivider = false,
    lineStart = true;
  let parts: Buffer[] = [],
    size = 0;
  for await (const part of diaryLineParts(chunks, hash)) {
    const line =
      lineStart && part.length <= REMEMBER_EXCERPT_MAX_BYTES ? part.toString("utf8") : undefined;
    const marker = line === undefined ? undefined : diaryMarker(line, anchor);
    const boundary = marker !== undefined && !(afterDivider && marker);
    if (parts.length && (boundary || size >= sourcePageBytes)) {
      yield { anchor, entry, bytes: Buffer.concat(parts, size) };
      parts = [];
      size = 0;
    }
    if (boundary) {
      entry++;
    }
    if (marker !== undefined) {
      anchor = marker;
      afterDivider = marker === "";
    } else if (line === undefined || line.trim()) {
      afterDivider = false;
    }
    parts.push(part);
    size += part.length;
    lineStart = part.at(-1) === 10;
  }
  if (size) {
    yield { anchor, entry, bytes: Buffer.concat(parts, size) };
  }
}

async function inspectDiary(
  chunks: AsyncIterable<Buffer>,
  locator: string,
  observation: string,
  about: string,
) {
  const needle = Buffer.from(locator),
    quote = Buffer.from(observation);
  const within = needle.indexOf(quote);
  if (!observation.trim() || within < 0 || needle.includes(quote, within + 1)) {
    throw new Error("Give a passage that contains the quoted observation exactly once.");
  }
  const hash = createHash("sha256");
  const counts = new Map<string, number>();
  let tail: Buffer = Buffer.alloc(0),
    previous = -1,
    position = 0,
    total = 0;
  let selected: { anchor: string; start: number; excerpt: string } | undefined;
  for await (const { anchor, entry, bytes } of diarySections(chunks, hash)) {
    if (entry !== previous) {
      tail = Buffer.alloc(0);
    }
    const window = tail.length ? Buffer.concat([tail, bytes]) : bytes;
    const hit = window.indexOf(quote, Math.max(0, tail.length - quote.length + 1));
    if (hit >= 0) {
      const count = window.includes(quote, hit + 1) ? 2 : 1;
      counts.set(anchor, (counts.get(anchor) ?? 0) + count);
      total += count;
    }
    const at = window.indexOf(needle);
    if (at >= 0) {
      if (selected || window.includes(needle, at + 1)) {
        throw new Error(ambiguousPassage);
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
        throw new Error(
          "The date heading alone cannot supply the subject. Quote a subject from the entry text. If the diary only describes itself, use no_grounded_observations with the checked hash and a reason.",
        );
      }
      if (!about.trim() || !excerpt.includes(about) || !excerpt.includes(observation)) {
        throw new Error(
          "Copy one contiguous subject phrase exactly as it occurs in the entry. Retry the observation with that phrase in about and a verbatim excerpt containing both.",
        );
      }
      selected = { anchor, excerpt, start: position - tail.length + at + within };
    }
    previous = entry;
    position += bytes.length;
    tail = window.subarray(Math.max(0, window.length - needle.length + 1));
  }
  const sha256 = hash.digest("hex");
  if (!selected) {
    throw new DiaryQuoteMismatch(sha256);
  }
  const start = selected.start + quote.length - Buffer.byteLength(observation.trimStart());
  const entry: DiaryPosition = {
    anchor: selected.anchor,
    start,
    end: start + Buffer.byteLength(observation.trim()),
    sha256,
    unique: total === 1 ? "diary" : counts.get(selected.anchor) === 1 ? "entry" : false,
  };
  return { path: "DREAMS.md", sha256, excerpt: selected.excerpt, entry };
}

const sourcePageBytes = 256 * 1024;
const sandboxFileGuard = `set -eu
case "$1" in memory/*) [ ! -L memory ] || exit 1 ;; esac
[ ! -L "$1" ] || exit 1
[ -e "$1" ] || exit 3
[ -f "$1" ] || exit 1`;

async function* sandboxPages(
  sandbox: NonNullable<OpenClawPluginToolContext["sandbox"]>,
  file: string,
  signal?: AbortSignal,
) {
  for (let page = 0; ; page++) {
    const result = await sandbox.run({
      argv: [
        "sh",
        "-c",
        `${sandboxFileGuard}
{ dd if="$1" bs="$2" skip="$3" count=1 2>/dev/null || echo "source read failed" >&2; } | base64`,
        "memory-import",
        file,
        String(sourcePageBytes),
        String(page),
      ],
      signal,
      maxOutputBytes: sourcePageBytes * 2,
    });
    if (result.code !== 0 || result.stderr.includes("source read failed")) {
      throw new Error(`Could not read the selected source in the sandbox: ${file}`);
    }
    const bytes = Buffer.from(result.stdout, "base64");
    if (bytes.length) {
      yield bytes;
    }
    if (bytes.length < sourcePageBytes) {
      return;
    }
  }
}

export async function resolveMemoryImportFile(
  file: { path: string; sha256?: string },
  tool: OpenClawPluginToolContext,
  signal?: AbortSignal,
  excerpt?: string,
  observation?: { text: string; about: string },
): Promise<{ path: string; sha256?: string; excerpt?: string; entry?: DiaryPosition } | undefined> {
  const workspace = tool.fsPolicy?.root ?? tool.workspaceDir;
  if (tool.sandbox) {
    if (observation && excerpt !== undefined) {
      return inspectDiary(
        sandboxPages(tool.sandbox, file.path, signal),
        excerpt,
        observation.text,
        observation.about,
      );
    }
    const result = await tool.sandbox.run({
      argv: [
        "sh",
        "-c",
        `${sandboxFileGuard}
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
      input: excerpt,
      signal,
    });
    if (result.code === 3) {
      return undefined;
    }
    if (result.code !== 0) {
      throw new Error(
        `Could not verify the selected source or excerpt in the sandbox: ${file.path}`,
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
    if (
      file.path === "DREAMS.md" ||
      !file.sha256 ||
      createHash("sha256")
        .update(excerpt ?? "")
        .digest("hex") !== file.sha256
    ) {
      throw new Error(
        "The selected workspace source cannot be verified. Read it through the authorized workspace before saving.",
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
    throw new Error(`The selected source has changed. Check ${file.path} again before saving.`);
  }
  return { excerpt: found.excerpt ?? excerpt, entry: found.entry };
}
