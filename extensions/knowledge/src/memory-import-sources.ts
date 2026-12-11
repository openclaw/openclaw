import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { openRootFile, root } from "openclaw/plugin-sdk/file-access-runtime";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { Check } from "typebox/value";
import { MEMORY_IMPORT_CHECK_LIMIT, MemoryImportPath } from "./memory-import-progress-contract.js";
import { REMEMBER_EXCERPT_MAX_BYTES } from "./remember-contract.js";

const ambiguousPassage =
  "This passage occurs more than once in the diary. Include surrounding text that identifies the entry.";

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

export async function resolveMemoryImportFile(
  file: { path: string; sha256?: string },
  tool: OpenClawPluginToolContext,
  signal?: AbortSignal,
  excerpt?: string,
): Promise<{ path: string; sha256?: string; excerpt?: string } | undefined> {
  const diary = file.path === "DREAMS.md" && excerpt !== undefined;
  const workspace = tool.fsPolicy?.root ?? tool.workspaceDir;
  if (tool.sandbox) {
    const result = await tool.sandbox.run({
      argv: [
        "sh",
        "-c",
        String.raw`set -eu
case "$1" in memory/*) [ ! -L memory ] || exit 1 ;; esac
[ ! -L "$1" ] || exit 1
[ -e "$1" ] || exit 3
[ -f "$1" ] || exit 1
sha256sum < "$1"
[ "$2" != hash ] || exit 0
LC_ALL=C awk -v mode="$2" -v limit="$3" -v size="$(wc -c < "$1")" '
  FILENAME == "-" { input = input sep $0; sep = "\n"; next }
  FNR == 1 { quote = substr(input, 1, length(input) - 1) }
  {
    consumed += length($0)
    window = tail $0
    if (consumed < size) { window = window "\n"; consumed++ }
    start = length(tail) - length(quote) + 2; if (start < 1) start = 1
    foundAt = index(substr(window, start), quote)
    if (foundAt) {
      at = start + foundAt - 1
      if (mode == "quote") { found = 1; exit }
      if (found || index(substr(window, at + 1), quote)) { ambiguous = 1; exit }
      found = 1
      before = substr(window, 1, at - 1); sub(/^.*\n/, "", before)
      after = substr(quote, length(quote)) == "\n" ? "" : substr(window, at + length(quote)); sub(/\n.*$/, "", after)
      expanded = before quote after
      passage = length(expanded) <= limit ? expanded : quote
    }
    cut = length(window) - length(quote) + 2 - (mode == "diary" ? limit : 0)
    tail = substr(window, cut > 1 ? cut : 1)
  }
  END { if (ambiguous) exit 4; if (!found) exit 1; if (mode == "diary") printf "%s", passage }' - "$1"`,
        "memory-import",
        file.path,
        excerpt === undefined ? "hash" : diary ? "diary" : "quote",
        String(REMEMBER_EXCERPT_MAX_BYTES),
      ],
      input: excerpt === undefined ? undefined : excerpt + ".",
      maxOutputBytes: REMEMBER_EXCERPT_MAX_BYTES + 256,
      signal,
    });
    if (result.code === 3) {
      return undefined;
    }
    if (result.code === 4) {
      throw new Error(ambiguousPassage);
    }
    if (result.code !== 0) {
      throw new Error(
        `Could not verify the selected source or excerpt in the sandbox: ${file.path}`,
      );
    }
    return {
      path: file.path,
      sha256: result.stdout.trim().split(/\s+/, 1)[0],
      ...(diary ? { excerpt: result.stdout.slice(result.stdout.indexOf("\n") + 1) } : {}),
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
  let passage: string | undefined;
  let cursor = 0;
  const padding = diary ? REMEMBER_EXCERPT_MAX_BYTES : 0;
  const search = (window: Buffer, final: boolean) => {
    if (!needle || (matched && !diary)) {
      return;
    }
    const end = Math.max(cursor, window.length - needle.length + 1 - (final ? 0 : padding));
    const at = window.indexOf(needle, cursor);
    if (at >= cursor && at < end) {
      const next = diary ? window.indexOf(needle, at + 1) : -1;
      if (diary && (matched || (next >= 0 && next < end))) {
        throw new Error(ambiguousPassage);
      }
      matched = true;
      if (diary) {
        const start = at === 0 ? 0 : window.lastIndexOf(10, at - 1) + 1;
        const lineEnd =
          needle.at(-1) === 10 ? at + needle.length : window.indexOf(10, at + needle.length);
        const stop = lineEnd < 0 ? window.length : lineEnd;
        passage = stop - start <= padding ? window.toString("utf8", start, stop) : excerpt;
      }
    }
    const discard = Math.max(0, end - padding);
    tail = window.subarray(discard);
    cursor = end - discard;
  };
  for await (const bytes of createReadStream(absolutePath, { fd: opened.fd, signal })) {
    hash.update(bytes);
    if (needle && (diary || !matched)) {
      search(Buffer.concat([tail, bytes]), false);
    }
  }
  search(tail, true);
  if (!matched) {
    throw new Error(
      `The excerpt does not occur in ${file.path}. Read that source and quote its own text.`,
    );
  }
  return {
    path: file.path,
    sha256: hash.digest("hex"),
    ...(passage !== undefined ? { excerpt: passage } : {}),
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
    return excerpt;
  }
  const found = await resolveMemoryImportFile(file, tool, signal, excerpt);
  if (!found) {
    throw new Error(`The selected file no longer exists: ${file.path}`);
  }
  const hash = found.sha256;
  if (file.sha256 !== undefined && file.sha256 !== hash) {
    throw new Error(`The selected source has changed. Check ${file.path} again before saving.`);
  }
  return found.excerpt ?? excerpt;
}
