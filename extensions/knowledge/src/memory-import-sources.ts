import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { openRootFile, root } from "openclaw/plugin-sdk/file-access-runtime";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe, truncateUtf8Prefix } from "openclaw/plugin-sdk/text-utility-runtime";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { VaultAccess } from "./access.js";
import { ATTACHMENT_CHUNK_BYTES, type AttachOutput } from "./attachment-contract.js";
import { CLAIM_GROUP_ORIGINAL_BYTES } from "./git-history.js";
import { TEXT_PAGE_DEFAULT_CHARS } from "./limits.js";
import {
  MemoryImportPath,
  LanceDbImportPage,
  LanceDbImportRecovery,
  type LanceDbImportStatus,
  MEMORY_IMPORT_CHECK_LIMIT,
  type LanceDbMemorySource,
} from "./memory-import-progress-contract.js";
import type { ClaimInput } from "./mutation-contract.js";
import { publicationRequestId } from "./publication-request-id.js";
import {
  RememberInput,
  REMEMBER_CLAIM_MAX_CHARS,
  REMEMBER_EXCERPT_MAX_BYTES,
} from "./remember-contract.js";
import type { StoreRuntime } from "./store-runtime.js";

export class MemoryImportInputError extends Error {}

export async function rejectMemoryImportInput(
  tool: OpenClawPluginToolContext,
  message: string,
): Promise<never> {
  const observe = tool.toolBindings?.knowledge_memory_import_progress;
  if (typeof observe === "function") {
    await observe({ inputRejected: true });
  }
  throw new MemoryImportInputError(`Nothing was saved. ${message}`);
}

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
    if (sources ? !sources.includes(source) : sourcePath.startsWith("lancedb:")) {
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
) {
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
  const hash = createHash("sha256");
  const needle = excerpt === undefined ? undefined : Buffer.from(excerpt);
  let tail: Buffer = Buffer.alloc(0);
  let matched = !needle;
  for await (const bytes of createReadStream(absolutePath, { fd: opened.fd, signal })) {
    hash.update(bytes);
    if (needle && !matched) {
      const window = tail.length ? Buffer.concat([tail, bytes]) : bytes;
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

type ImportReader = {
  read(cursor?: string, signal?: AbortSignal): Promise<unknown>;
};

function isImportReader(value: unknown): value is ImportReader {
  return isRecord(value) && typeof value.read === "function";
}

export function memoryImportReader(tool: OpenClawPluginToolContext) {
  const reader = tool.toolBindings?.knowledge_memory_import_lancedb;
  return !tool.sandboxed && !tool.sandbox && isImportReader(reader) ? reader : undefined;
}

export async function listLanceDbImportSources(
  tool: OpenClawPluginToolContext,
  cursor?: string,
  signal?: AbortSignal,
): Promise<{
  files: LanceDbMemorySource[];
  nextCursor?: string;
  lanceDbStatus?: LanceDbImportStatus;
}> {
  const reader = memoryImportReader(tool);
  if (!reader) {
    return { files: [], lanceDbStatus: "unavailable" };
  }
  try {
    const page: unknown = await reader.read(cursor, signal);
    if (Check(LanceDbImportRecovery, page)) {
      return { files: [], lanceDbStatus: page.lanceDbStatus };
    }
    if (Check(LanceDbImportPage, page)) {
      return {
        files: page.entries.map(({ id, text, createdAt, category }) => {
          const textSha256 = createHash("sha256").update(text).digest("hex");
          return {
            path: `lancedb:${id}`,
            text,
            createdAt,
            category,
            textSha256,
            sha256: createHash("sha256")
              .update(JSON.stringify([textSha256, createdAt, category]))
              .digest("hex"),
          };
        }),
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      };
    }
  } catch {
    signal?.throwIfAborted();
  }
  return { files: [], lanceDbStatus: "failed" };
}

function* savedMemoryParts(text: string) {
  if (
    text.length <= TEXT_PAGE_DEFAULT_CHARS &&
    Buffer.byteLength(text) <= REMEMBER_EXCERPT_MAX_BYTES
  ) {
    yield { offset: 0, body: text, range: {} };
    return;
  }
  function* passage(start: number, end: number, firstLine: number, lastLine: number) {
    for (let offset = start; offset < end;) {
      const window = truncateUtf16Safe(text.slice(offset, end), TEXT_PAGE_DEFAULT_CHARS);
      const body = truncateUtf8Prefix(window, REMEMBER_EXCERPT_MAX_BYTES);
      yield { offset, body, range: { start_line: firstLine, end_line: lastLine } };
      offset += body.length;
    }
  }
  let start = 0,
    firstLine = 1,
    line = 1;
  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/gu)) {
    if (match.index > start && match.index + match[0].length - start > REMEMBER_CLAIM_MAX_CHARS) {
      yield* passage(start, match.index, firstLine, line - 1);
      start = match.index;
      firstLine = line;
    }
    line++;
  }
  yield* passage(start, text.length, firstLine, line - 1);
}

// A batch of this many short memories still leaves room for the larger originals' outbox chunks.
const IMPORT_GROUP_LIMIT = 2048;

type SavedMemoryOriginal = { requestId: string; filename: string; text: string; sha256: string };

function* savedMemoryOriginals(row: LanceDbMemorySource, requestId: string) {
  for (let offset = 0, number = 1; offset < row.text.length; number++) {
    const window = truncateUtf16Safe(
      row.text.slice(offset, offset + CLAIM_GROUP_ORIGINAL_BYTES + 1),
      CLAIM_GROUP_ORIGINAL_BYTES,
    );
    const text = truncateUtf8Prefix(window, CLAIM_GROUP_ORIGINAL_BYTES);
    const whole = text.length === row.text.length;
    yield {
      offset,
      text,
      requestId: whole
        ? requestId
        : publicationRequestId(JSON.stringify([requestId, "original", offset])),
      filename: whole ? "memory.txt" : `memory-${number}.txt`,
      sha256: whole ? row.textSha256 : createHash("sha256").update(text).digest("hex"),
    };
    offset += text.length;
  }
}

async function attachSavedMemory(
  runtime: StoreRuntime,
  access: VaultAccess,
  source: SavedMemoryOriginal,
  attribution: string,
  signal?: AbortSignal,
) {
  const bytes = Buffer.from(source.text);
  let original: AttachOutput | undefined;
  for (let offset = 0; offset < bytes.length; offset += ATTACHMENT_CHUNK_BYTES) {
    signal?.throwIfAborted();
    const chunk = bytes.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES);
    original = await runtime.client.call("attach", access, {
      requestId: source.requestId,
      expectedVaultId: runtime.vaultId,
      filename: source.filename,
      mediaType: "text/plain",
      attribution,
      offset,
      data: chunk.toString("base64"),
      final: offset + chunk.length === bytes.length,
    });
  }
  if (
    original?.state !== "complete" ||
    original.receivedBytes !== bytes.length ||
    original.evidence?.sha256 !== source.sha256
  ) {
    throw new Error("Knowledge has not retained the complete original memory.");
  }
  return original.evidence;
}

async function publishSavedMemoryRows(
  rows: LanceDbMemorySource[],
  runtime: StoreRuntime,
  access: VaultAccess,
  signal?: AbortSignal,
) {
  let ontologyFingerprint: string | undefined;
  const completed = [];
  const fresh = [];
  const pending = new Set<string>();
  async function publicationState(requestId: string) {
    signal?.throwIfAborted();
    const { receipt } = await runtime.client.call("mutation", access, {
      requestId,
      includeFiles: false,
    });
    if (receipt && receipt.state !== "published") {
      pending.add(requestId);
    }
    return receipt?.state;
  }
  for (const row of rows) {
    const requestId = publicationRequestId(
      JSON.stringify(["lancedb", runtime.vaultId, access.agentId, row.path, row.sha256]),
    );
    const prior = await publicationState(requestId);
    completed.push({ row, unchanged: prior === "published" });
    if (prior) {
      continue;
    }
    const attribution = lanceDbImportAttribution(
      row.path,
      row.category,
      new Date(row.createdAt).toISOString(),
    );
    for (const source of savedMemoryOriginals(row, requestId)) {
      const parts = [];
      for (const part of savedMemoryParts(source.text)) {
        const offset = source.offset + part.offset;
        const id =
          offset + part.body.length === row.text.length
            ? requestId
            : publicationRequestId(JSON.stringify([requestId, offset]));
        if (id === requestId || !(await publicationState(id))) {
          parts.push({ ...part, id });
        }
      }
      if (parts.length) {
        fresh.push({ source, parts, attribution, category: row.category });
      }
    }
  }
  // A group can finish several sources. Observe all their states before recovery.
  for (const requestId of pending) {
    signal?.throwIfAborted();
    if ((await runtime.client.call("resume", access, { requestId })).state !== "published") {
      throw new Error(
        `Knowledge could not finish saving the original memory. Check request ${requestId}.`,
      );
    }
  }
  const values: ClaimInput[] = [];
  let claimBytes = 0;
  async function publishClaims() {
    if (!values.length) {
      return;
    }
    signal?.throwIfAborted();
    const receipts = await runtime.client.call("createClaims", access, {
      values,
      actor: "agent",
    });
    if (receipts.length !== values.length || receipts.some((r) => r.state !== "published")) {
      throw new Error("Knowledge has not confirmed every saved memory in this group.");
    }
    values.length = 0;
    claimBytes = 0;
  }
  for (const { source, parts, attribution, category } of fresh) {
    if (source.offset > 0) {
      await publishClaims();
    }
    const original = await attachSavedMemory(runtime, access, source, attribution, signal);
    ontologyFingerprint ??= (await runtime.client.call("catalog", access)).ontologyFingerprint;
    for (const { id, body, range } of parts) {
      signal?.throwIfAborted();
      const claim: ClaimInput = {
        requestId: id,
        expectedVaultId: runtime.vaultId,
        expectedOntologyFingerprint: ontologyFingerprint,
        title: truncateUtf16Safe(body.trim().replace(/\s+/gu, " "), 200) || "Saved memory",
        body,
        claim_kind: category === "preference" || category === "decision" ? category : "fact",
        assertion_origin: "source",
        attribution,
        evidence: [{ ...original, ...range }],
      };
      const inputBytes = Buffer.byteLength(JSON.stringify({ operation: "claim", input: claim }));
      if (
        values.length === IMPORT_GROUP_LIMIT ||
        claimBytes + inputBytes > CLAIM_GROUP_ORIGINAL_BYTES
      ) {
        await publishClaims();
      }
      values.push(claim);
      claimBytes += inputBytes;
    }
  }
  await publishClaims();
  return completed;
}

export async function importLanceDbMemories(
  tool: OpenClawPluginToolContext,
  runtime: StoreRuntime,
  access: VaultAccess,
  signal?: AbortSignal,
) {
  let saved = 0;
  let alreadyKnown = 0;
  let cursor: string | undefined;
  const observe = tool.toolBindings?.knowledge_memory_import_progress;
  // Read pages stay small. Publication spans pages and yields the shared store between groups.
  const rows: LanceDbMemorySource[] = [];
  let sourceBytes = 0;

  async function publishRows() {
    if (!rows.length) {
      return;
    }
    const outcomes = await runtime.enqueue(access.assertCurrent, () =>
      publishSavedMemoryRows(rows, runtime, access, signal),
    );
    for (const { row, unchanged } of outcomes) {
      if (unchanged) {
        alreadyKnown++;
      } else {
        saved++;
      }
      if (typeof observe === "function") {
        await observe({ completed: [row.path], unchanged }, { path: row.path, sha256: row.sha256 });
      }
    }
    rows.length = 0;
    sourceBytes = 0;
  }

  do {
    signal?.throwIfAborted();
    const page = await listLanceDbImportSources(tool, cursor, signal);
    if (page.lanceDbStatus) {
      await publishRows();
      return { completed: [], saved, alreadyKnown, lanceDbStatus: page.lanceDbStatus };
    }
    for (const row of page.files) {
      const bytes =
        Buffer.byteLength(row.text) + Buffer.byteLength(row.path) + Buffer.byteLength(row.category);
      if (rows.length === IMPORT_GROUP_LIMIT || sourceBytes + bytes > CLAIM_GROUP_ORIGINAL_BYTES) {
        await publishRows();
      }
      rows.push(row);
      sourceBytes += bytes;
    }
    if (page.nextCursor !== undefined && cursor !== undefined && page.nextCursor === cursor) {
      throw new Error("The saved-memory reader did not advance its cursor.");
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  await publishRows();
  return { completed: ["lancedb"], saved, alreadyKnown };
}

export function lanceDbImportAttribution(rowPath: string, category: string, date: string): string {
  const label = (ref: string, kind: string) => `${ref} (${kind}, saved ${date})`;
  const full = label(rowPath, category);
  if (Check(RememberInput.properties.attribution, full)) {
    return full;
  }
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const compact = `lancedb-sha256:${hash(rowPath.slice("lancedb:".length))}`;
  const ref = rowPath.length <= compact.length ? rowPath : compact;
  const shortened = label(ref, category);
  return Check(RememberInput.properties.attribution, shortened)
    ? shortened
    : label(ref, `category-sha256:${hash(category)}`);
}

const ListedSource = Type.Object({
  sha256: Type.String(),
});

export async function resolveListedMemorySource(sourcePath: string, observe: unknown) {
  const receipt: unknown =
    typeof observe === "function" ? await observe({ listedSource: sourcePath }) : undefined;
  if (!Check(ListedSource, receipt)) {
    return undefined;
  }
  return { path: sourcePath, ...receipt };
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
  if (!tool.sandbox && ((!tool.workspaceDir && !tool.fsPolicy?.root) || tool.sandboxed)) {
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
    return file;
  }
  const found = await resolveMemoryImportFile(file, tool, signal, excerpt);
  if (!found) {
    throw new Error(`The selected file no longer exists: ${file.path}`);
  }
  if (file.sha256 !== undefined && file.sha256 !== found.sha256) {
    throw new Error(`The selected source has changed. Check ${file.path} again before saving.`);
  }
  return found;
}
