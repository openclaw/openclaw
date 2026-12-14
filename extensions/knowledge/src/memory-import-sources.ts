import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { openRootFile, root } from "openclaw/plugin-sdk/file-access-runtime";
import { memoryImportSourceForPath } from "openclaw/plugin-sdk/memory-host-markdown";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { Check } from "typebox/value";
import type { VerifiedLines } from "./memory-import-dates.js";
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
    const source = memoryImportSourceForPath(sourcePath);
    if (!source || (sources && !sources.includes(source))) {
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

export async function resolveMemoryImportFile(
  file: { path: string; sha256?: string },
  tool: OpenClawPluginToolContext,
  signal?: AbortSignal,
  excerpt?: string,
): Promise<{ path: string; sha256?: string; lines?: VerifiedLines } | undefined> {
  const workspace = tool.fsPolicy?.root ?? tool.workspaceDir;
  if (tool.sandbox) {
    const result = await tool.sandbox.run({
      argv: [
        "sh",
        "-c",
        `set -eu
case "$1" in memory/*) [ ! -L memory ] || exit 1 ;; esac
[ ! -L "$1" ] || exit 1
[ -e "$1" ] || exit 3
[ -f "$1" ] || exit 1
sha256sum < "$1"
[ "$2" = hash ] || LC_ALL=C awk -v bytes="$(wc -c < "$1")" '
  FILENAME == "-" { quote = quote sep $0; sep = "\\n"; next }
  { window = tail $0 "\\n"
    consumed += length($0) + 1
    if (index(consumed > bytes ? substr(window, 1, length(window) - 1) : window, quote)) {
      lines = (length(window) == consumed ? "\\n" : "") window
      found = 1
      if (index(lines, "\\n" quote "\\n") || (consumed <= bytes && index(lines, "\\n" quote "\\r\\n"))) {
        first = last = 1; exit
      }
      if (!first && !last && index(quote, "\\n")) {
        if (index(lines, "\\n" quote)) first = 1
        else if (index(window, quote "\\n") || (consumed <= bytes && index(window, quote "\\r\\n"))) last = 1
      }
    }
    tail = substr(window, length(window) - length(quote)) }
  END { if (found) print first + 0, last + 0; exit !found }' - "$1"`,
        "memory-import",
        file.path,
        excerpt === undefined ? "hash" : "quote",
      ],
      input: excerpt === undefined ? undefined : excerpt + "\n",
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
    const [sha256, , start, end] = result.stdout.trim().split(/\s+/u);
    return {
      path: file.path,
      sha256,
      ...(excerpt !== undefined && { lines: { start: start === "1", end: end === "1" } }),
    };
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
  const hash = createHash("sha256");
  const needle = excerpt === undefined ? undefined : Buffer.from(excerpt);
  let tail: Buffer = Buffer.alloc(0);
  let matched = !needle;
  let lines = { start: false, end: false };
  const multiline = excerpt?.includes("\n");
  let atEnd: VerifiedLines | undefined;
  for await (const bytes of createReadStream(absolutePath, { fd: opened.fd, signal })) {
    hash.update(bytes);
    if (!needle || (lines.start && lines.end)) {
      continue;
    }
    const window = tail.length ? Buffer.concat([tail, bytes]) : bytes;
    atEnd = undefined;
    for (let i = window.indexOf(needle); i >= 0; i = window.indexOf(needle, i + 1)) {
      matched = true;
      const start = i === 0 ? !tail.length : window[i - 1] === 10;
      const after = i + needle.length;
      const end =
        needle.at(-1) === 10 ||
        window[after] === 10 ||
        (window[after] === 13 && window[after + 1] === 10);
      if (start && end) {
        lines = { start, end };
        break;
      }
      if (multiline && !lines.start && !lines.end) {
        lines = { start, end };
      }
      if (after === window.length && (start || multiline)) {
        atEnd = { start, end: true };
      }
    }
    tail = window.subarray(-needle.length - 2);
  }
  if (atEnd && (atEnd.start || !lines.start)) {
    lines = atEnd;
  }
  if (!matched) {
    throw new Error(
      `The excerpt does not occur in ${file.path}. Read that source and quote its own text.`,
    );
  }
  return {
    path: file.path,
    sha256: hash.digest("hex"),
    ...(excerpt !== undefined && { lines }),
  };
}

export async function verifyMemoryImportSource(
  tool: OpenClawPluginToolContext,
  file: { path: string; sha256?: string },
  excerpt: string | undefined,
  signal?: AbortSignal,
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
      file.sha256 &&
      createHash("sha256")
        .update(excerpt ?? "")
        .digest("hex") !== file.sha256
    ) {
      throw new Error(
        "This workspace cannot verify the source bytes. Use save without a hash to retain the facts without a checkpoint, or quote the complete file matching its observed hash.",
      );
    }
    return file.sha256 ? { start: true, end: true } : undefined;
  }
  const found = await resolveMemoryImportFile(file, tool, signal, excerpt);
  if (!found) {
    throw new Error(`The selected file no longer exists: ${file.path}`);
  }
  const hash = found.sha256;
  if (file.sha256 !== undefined && file.sha256 !== hash) {
    throw new Error(`The selected source has changed. Check ${file.path} again before saving.`);
  }
  return found.lines;
}
