import { createHash } from "node:crypto";
import { closeSync, read } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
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

const ambiguousPassage =
  "This passage occurs more than once in the diary. Include surrounding text that identifies the entry.";
const sourcePageBytes = 256 * 1024;
const readAt = promisify(read);
export type DiaryPosition = { fingerprint: string; offset: number };

async function* lineParts(chunks: AsyncIterable<Buffer> | Buffer[]) {
  let carry: Buffer = Buffer.alloc(0);
  for await (const chunk of chunks) {
    const bytes = Buffer.concat([carry, chunk]);
    let start = 0;
    while (start < bytes.length) {
      const lf = bytes.indexOf(10, start);
      if (lf < 0 && bytes.length - start < 64) {
        break;
      }
      const end = lf < 0 ? bytes.length : lf + 1;
      yield bytes.subarray(start, end);
      start = end;
    }
    carry = bytes.subarray(start);
  }
  if (carry.length) {
    yield carry;
  }
}

const diaryDivider = /(?:^|\n)(?:---(?=\r?\n)|<!-- openclaw:dreaming:diary:(?:start|end) -->)/;
const diaryHeading = /(?:^|\n)#{1,6}[ \t]/;
async function inspectMemorySource(
  pages: () => AsyncIterable<Buffer>,
  file: string,
  locator = "",
  observation = locator,
  about?: string,
) {
  const needle = Buffer.from(locator);
  const text = Buffer.from(observation);
  const diary = file === "DREAMS.md" && needle.length > 0;
  const quoteOffset = diary ? needle.indexOf(text) : 0;
  if (diary && (!text.length || quoteOffset < 0 || needle.indexOf(text, quoteOffset + 1) >= 0)) {
    throw new Error("Give a passage that contains the quoted observation exactly once.");
  }
  const sourceHash = createHash("sha256");
  let tail: Buffer = Buffer.alloc(0),
    singlePage: Buffer | undefined,
    size = 0,
    observationStart = -1;
  let hasDiaryDividers = false,
    hasHeadings = false;
  for await (const chunk of pages()) {
    sourceHash.update(chunk);
    if (!needle.length || (!diary && observationStart >= 0)) {
      continue;
    }
    singlePage = diary && size === 0 ? chunk : undefined;
    const window = Buffer.concat([tail, chunk]);
    const from = Math.max(0, tail.length - needle.length + 1);
    const match = window.indexOf(needle, from);
    if (match >= 0) {
      if (diary && (observationStart >= 0 || window.indexOf(needle, match + 1) >= 0)) {
        throw new Error(ambiguousPassage);
      }
      observationStart = size - tail.length + match + quoteOffset;
    }
    if (diary) {
      const syntax = (size > tail.length ? "x" : "") + window.toString("latin1");
      hasDiaryDividers ||= diaryDivider.test(syntax);
      hasHeadings ||= diaryHeading.test(syntax);
    }
    size += chunk.length;
    tail = window.subarray(Math.max(0, window.length - Math.max(64, needle.length - 1)));
  }
  if (needle.length && observationStart < 0) {
    throw new Error(
      `The excerpt does not occur in ${file}. Read that source and quote its own text.`,
    );
  }
  const sha256 = sourceHash.digest("hex");
  if (!diary) {
    return { path: file, sha256 };
  }
  hasDiaryDividers ||= diaryDivider.test(
    (size > tail.length ? "x" : "") + tail.toString("latin1") + "\n",
  );
  const rereadHash = createHash("sha256");
  const divider = hasDiaryDividers ? diaryDivider : hasHeadings ? diaryHeading : undefined;
  let entryStart = 0,
    entryEnd = size,
    position = 0,
    entryEnded = false,
    lineStart = true,
    paragraphStart = true;
  let hash = createHash("sha256"),
    trimmedHash = hash.copy();
  let retained: Buffer[] | undefined = [];
  for await (const part of lineParts(singlePage ? [singlePage] : pages())) {
    if (!singlePage) {
      rereadHash.update(part);
    }
    const prefix = part.subarray(0, 64).toString("latin1");
    const boundary =
      lineStart &&
      (divider ? divider.exec(prefix === "---" ? "---\n" : prefix)?.index === 0 : paragraphStart);
    if (boundary && !entryEnded) {
      if (position <= observationStart) {
        entryStart = position;
        hash = createHash("sha256");
        retained = [];
      } else {
        if (position < observationStart + text.length) {
          throw new Error("Quote an observation quoteOffset one diary entry.");
        }
        entryEnd = position;
        entryEnded = true;
      }
    }
    position += part.length;
    if (!entryEnded) {
      let used = part.length;
      while (used && [9, 10, 13, 32].includes(part[used - 1]!)) {
        used--;
      }
      if (used) {
        hash.update(part.subarray(0, used));
        trimmedHash = hash.copy();
      }
      hash.update(part.subarray(used));
      if (position - entryStart <= REMEMBER_EXCERPT_MAX_BYTES) {
        retained?.push(part);
      } else {
        retained = undefined;
      }
    }
    paragraphStart = lineStart && /^\r?\n$/.test(prefix);
    lineStart = part.at(-1) === 10;
  }
  if (!singlePage && rereadHash.digest("hex") !== sha256) {
    throw new Error("The diary changed during verification. Check the file again.");
  }
  const bytes = retained && Buffer.concat(retained);
  const decoded = bytes?.toString("utf8");
  const entryText = decoded && bytes?.equals(Buffer.from(decoded)) ? decoded.trim() : undefined;
  const excerptWithinEntry =
    observationStart - quoteOffset >= entryStart &&
    observationStart - quoteOffset + needle.length <= entryEnd;
  const excerpt = !about || (excerptWithinEntry && locator.includes(about)) ? locator : entryText;
  if (
    !excerpt?.includes(observation) ||
    (about !== undefined && (!about.trim() || !excerpt.includes(about)))
  ) {
    throw new Error(
      "Quote a passage from the same diary entry that includes the observation and its exact subject.",
    );
  }
  const offset =
    observationStart -
    entryStart +
    Buffer.byteLength(observation) -
    Buffer.byteLength(observation.trimStart());
  return { path: file, sha256, excerpt, entry: { fingerprint: trimmedHash.digest("hex"), offset } };
}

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
  observation = excerpt,
  about?: string,
): Promise<{ path: string; sha256?: string; excerpt?: string; entry?: DiaryPosition } | undefined> {
  const inspect = (pages: () => AsyncIterable<Buffer>) =>
    inspectMemorySource(pages, file.path, excerpt, observation, about);
  const sandbox = tool.sandbox;
  if (sandbox) {
    if (excerpt !== undefined) {
      return inspect(() => sandboxPages(sandbox, file.path, signal));
    }
    const result = await sandbox.run({
      argv: ["sh", "-c", `${sandboxFileGuard}\nsha256sum < "$1"`, "memory-import", file.path],
      signal,
    });
    if (result.code === 3) {
      return undefined;
    }
    if (result.code !== 0) {
      throw new Error(`Could not verify the selected source in the sandbox: ${file.path}`);
    }
    return { path: file.path, sha256: result.stdout.trim().split(/\s+/, 1)[0] };
  }
  const workspace = tool.fsPolicy?.root ?? tool.workspaceDir;
  if (!workspace || tool.sandboxed) {
    return file;
  }
  const opened = await openRootFile({
    rootPath: workspace,
    absolutePath: path.resolve(workspace, file.path),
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
  try {
    return await inspect(async function* () {
      let position = 0;
      for (;;) {
        signal?.throwIfAborted();
        const bytes = Buffer.allocUnsafe(sourcePageBytes);
        const { bytesRead } = await readAt(opened.fd, bytes, 0, bytes.length, position);
        if (!bytesRead) {
          return;
        }
        yield bytes.subarray(0, bytesRead);
        position += bytesRead;
      }
    });
  } finally {
    closeSync(opened.fd);
  }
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
  const found = await resolveMemoryImportFile(
    file,
    tool,
    signal,
    excerpt,
    observation?.text,
    observation?.about,
  );
  if (!found) {
    throw new Error(`The selected file no longer exists: ${file.path}`);
  }
  const hash = found.sha256;
  if (file.sha256 !== undefined && file.sha256 !== hash) {
    throw new Error(`The selected source has changed. Check ${file.path} again before saving.`);
  }
  return { excerpt: found.excerpt ?? excerpt, entry: found.entry };
}
