import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { openRootFile, root } from "openclaw/plugin-sdk/file-access-runtime";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveToolResultBudget,
  toolResultFitsBudget,
} from "openclaw/plugin-sdk/text-utility-runtime";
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

const sandboxRegularFile = `set -eu
case "$1" in memory/*) [ ! -L memory ] || exit 1 ;; esac
[ ! -L "$1" ] || exit 1
[ -e "$1" ] || exit 3
[ -f "$1" ] || exit 1`;

async function openMemoryFile(workspace: string, sourcePath: string) {
  const absolutePath = path.resolve(workspace, sourcePath);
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
    throw new Error(`Could not read Memory import file: ${sourcePath}`);
  }
  return opened;
}

export async function resolveMemoryImportFile(
  file: { path: string; sha256?: string },
  tool: OpenClawPluginToolContext,
  signal?: AbortSignal,
  excerpt?: string,
): Promise<{ path: string; sha256?: string; excerptFound?: boolean } | undefined> {
  const workspace = tool.fsPolicy?.root ?? tool.workspaceDir;
  if (tool.sandbox) {
    const result = await tool.sandbox.run({
      argv: [
        "sh",
        "-c",
        `${sandboxRegularFile}
sha256sum < "$1"
[ "$2" = hash ] || LC_ALL=C awk '
  FILENAME == "-" { quote = quote sep $0; sep = "\\n"; next }
  { window = tail $0 "\\n"; if (index(window, quote)) { found = 1; exit }
    tail = substr(window, length(window) - length(quote) + 2) }
  END { exit found ? 0 : 4 }' - "$1"`,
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
    if (result.code !== 0 && result.code !== 4) {
      throw new Error(
        `Could not verify the selected source or excerpt in the sandbox: ${file.path}`,
      );
    }
    return {
      path: file.path,
      sha256: result.stdout.trim().split(/\s+/, 1)[0],
      ...(excerpt !== undefined ? { excerptFound: result.code === 0 } : {}),
    };
  }
  if (!workspace || tool.sandboxed) {
    return file;
  }
  const opened = await openMemoryFile(workspace, file.path);
  if (!opened) {
    return undefined;
  }
  const hash = createHash("sha256");
  const needle = excerpt === undefined ? undefined : Buffer.from(excerpt);
  let tail: Buffer = Buffer.alloc(0);
  let matched = !needle;
  for await (const bytes of createReadStream(opened.path, { fd: opened.fd, signal })) {
    hash.update(bytes);
    if (needle && !matched) {
      const window = tail.length ? Buffer.concat([tail, bytes]) : bytes;
      matched = window.includes(needle);
      tail = window.subarray(Math.max(0, window.length - needle.length + 1));
    }
  }
  return {
    path: file.path,
    sha256: hash.digest("hex"),
    ...(needle ? { excerptFound: matched } : {}),
  };
}

export async function verifyMemoryImportSource(
  tool: OpenClawPluginToolContext,
  file: { path: string; sha256?: string },
  excerpt: string | undefined,
  signal?: AbortSignal,
  read?: MemoryImportRead,
  observeHash?: (hash: string | undefined) => void,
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
    const quoteHash = createHash("sha256")
      .update(excerpt ?? "")
      .digest("hex");
    const native = read?.native;
    if (!file.sha256 && native && excerpt && native.page.includes(excerpt)) {
      native.excerpts.add(quoteHash);
    }
    if (!file.sha256) {
      return false;
    }
    if (
      quoteHash === file.sha256 ||
      (read?.nextOffset === null &&
        native &&
        (!excerpt || native.page.includes(excerpt) || native.excerpts.has(quoteHash)))
    ) {
      return true;
    }
    if (excerpt === undefined) {
      return false;
    }
    throw new Error(
      "This workspace cannot verify the source bytes. Save a passage without a hash, or verify its workspace text with read before completing the file.",
    );
  }
  const found = await resolveMemoryImportFile(file, tool, signal, excerpt);
  observeHash?.(found?.sha256);
  if (!found) {
    throw new Error(`The selected file no longer exists: ${file.path}`);
  }
  if (file.sha256 !== undefined && file.sha256 !== found.sha256) {
    throw new Error(`The selected source has changed. Check ${file.path} again before saving.`);
  }
  if (found.excerptFound === false) {
    throw new Error(
      `The excerpt does not occur in ${file.path}. Read that source and quote its own text.`,
    );
  }
  return false;
}

const PAGE_BYTES = 12_000;

export function nextMemoryImportRead(file: { path: string; sha256?: string }, offset: number) {
  return `Call knowledge_memory_import_progress with ${JSON.stringify({ operation: "read", file, offset })}.`;
}

export type MemoryImportRead = {
  sha256: string;
  nextAction: string;
  native?: { page: string; excerpts: Set<string> };
} & ({ nextOffset: number; digest: ReturnType<typeof createHash> } | { nextOffset: null });

export async function readMemoryImportPage(
  tool: OpenClawPluginToolContext,
  file: { path: string; sha256: string },
  offset: number,
  reads: Map<string, MemoryImportRead>,
  key: string,
  signal?: AbortSignal,
  workspaceText?: string,
) {
  const previous = reads.get(key);
  const digest =
    offset === 0
      ? createHash("sha256")
      : previous?.sha256 === file.sha256 && previous.nextOffset === offset
        ? previous.digest
        : undefined;
  if (!digest) {
    throw new Error(
      `Read ${file.path} in order. Use the nextOffset returned by the preceding page, or start at offset 0.`,
    );
  }
  const wholeFile = JSON.stringify(file);
  const selected = hasMemorySourceSelection(tool.toolBindings?.knowledge_scribe);
  const save =
    file.path === "DREAMS.md"
      ? "Save grounded inferences with knowledge_create_claim."
      : selected
        ? 'Save each durable passage with operation "save", file, and result {excerpt, items}.'
        : "Save durable facts with knowledge_remember.";
  const finish =
    file.path === "DREAMS.md" || !selected
      ? `End of file. ${save} Then call knowledge_memory_import_progress with operation "complete" and file ${wholeFile}.`
      : `End of file. Call knowledge_memory_import_progress with {"operation":"complete","file":${wholeFile},"result":{"excerpt":"<exact passage>","items":[{"kind":"fact","text":"<fact from that passage>"}]}}. Include facts already saved. If the whole file has no durable facts, give result.noDurableFacts explaining why.`;
  let bytes: Buffer;
  if (tool.sandbox) {
    const result = await tool.sandbox.run({
      argv: [
        "sh",
        "-c",
        `${sandboxRegularFile}
tail -c "+$2" "$1" | head -c "$3" | base64`,
        "memory-import",
        file.path,
        String(offset + 1),
        String(PAGE_BYTES + 1),
      ],
      signal,
    });
    if (result.code !== 0) {
      throw new Error(`Could not read ${file.path} in the sandbox.`);
    }
    bytes = Buffer.from(result.stdout, "base64");
  } else {
    const workspace = tool.fsPolicy?.root ?? tool.workspaceDir;
    if (!workspace || tool.sandboxed) {
      const nextNativeRead = (at: number) =>
        `Read ${file.path} with the workspace file tool. Pass the next exact text in knowledge_memory_import_progress with operation "read", file ${wholeFile}, offset ${at}, and text. Preserve its line endings. If the source ends without a matching hash, recheck the file and restart at offset 0.`;
      if (workspaceText === undefined) {
        return { completed: [], nextAction: nextNativeRead(offset) };
      }
      const length = Buffer.byteLength(workspaceText);
      if (
        length > REMEMBER_EXCERPT_MAX_BYTES ||
        (!length && file.sha256 !== createHash("sha256").digest("hex"))
      ) {
        throw new Error(
          "Pass a nonempty page of workspace text within the Knowledge excerpt limit.",
        );
      }
      digest.update(workspaceText);
      const eof = digest.copy().digest("hex") === file.sha256;
      const nextOffset = offset + length;
      const nextAction = eof
        ? finish
        : `${selected && file.path !== "DREAMS.md" ? "Save durable passages from this page without a hash." : save} ${nextNativeRead(nextOffset)}`;
      const native = {
        page: workspaceText,
        excerpts: (offset ? previous?.native?.excerpts : undefined) ?? new Set<string>(),
      };
      reads.set(
        key,
        eof
          ? { sha256: file.sha256, nextOffset: null, native, nextAction }
          : { sha256: file.sha256, nextOffset, native, nextAction, digest },
      );
      return { completed: [], ...(eof ? {} : { nextOffset }), nextAction };
    }
    const opened = await openMemoryFile(workspace, file.path);
    if (!opened) {
      throw new Error(`Could not read ${file.path} in this workspace.`);
    }
    bytes = await buffer(
      createReadStream(opened.path, {
        fd: opened.fd,
        start: offset,
        end: offset + PAGE_BYTES,
        signal,
      }),
    );
  }
  const tokens = tool.toolBindings?.knowledge_memory_import_context_tokens;
  const budget = resolveToolResultBudget(typeof tokens === "number" ? tokens : undefined) ?? {
    maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
    maxContextChars: Infinity,
  };
  let length = Math.min(PAGE_BYTES, bytes.length);
  for (;;) {
    const more = length < bytes.length;
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const text = decoder.decode(bytes.subarray(0, length), { stream: more });
    let delivered = length;
    const endsInsideCharacter = more && decoder.decode() !== "";
    if (endsInsideCharacter) {
      do {
        delivered--;
      } while ((bytes[delivered]! & 0xc0) === 0x80);
    }
    const nextOffset = offset + delivered;
    const nextAction = more ? `${save} ${nextMemoryImportRead(file, nextOffset)}` : finish;
    const result = { completed: [], text, ...(more ? { nextOffset } : {}), nextAction };
    if ((more && delivered === 0) || !toolResultFitsBudget(JSON.stringify(result), budget)) {
      if (length <= 4) {
        throw new Error("The Memory import page cannot fit in this session.");
      }
      length = Math.floor(length / 2);
      continue;
    }
    digest.update(bytes.subarray(0, delivered));
    if (!more && digest.digest("hex") !== file.sha256) {
      reads.delete(key);
      throw new Error(`The selected source has changed. Check ${file.path} and read it again.`);
    }
    reads.set(
      key,
      more
        ? { sha256: file.sha256, nextOffset, digest, nextAction }
        : { sha256: file.sha256, nextOffset: null, nextAction },
    );
    return result;
  }
}
