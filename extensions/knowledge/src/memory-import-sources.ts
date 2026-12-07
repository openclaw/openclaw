import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { openRootFile, root } from "openclaw/plugin-sdk/file-access-runtime";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { Check } from "typebox/value";
import {
  datedMemoryNote,
  LanceDbImportPage,
  type CheckedMemorySource,
} from "./memory-import-progress-contract.js";

/** Match the operator's source selection before reading a file or recording its checkpoint.
 * Earlier file-only Scribes carry the string "memory" instead of source selections. */
export function assertMemoryImportPathsSelected(scope: unknown, paths: readonly string[]) {
  const sources =
    isRecord(scope) && scope.kind === "memory" && Array.isArray(scope.sources)
      ? scope.sources
      : undefined;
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

/** List the files visible in the importing workspace, including an isolated workspace. */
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
  return names.filter((name) => datedMemoryNote.test(name)).map((name) => `memory/${name}`);
}

export async function resolveMemoryImportFile(
  file: { path: string; sha256?: string },
  tool: OpenClawPluginToolContext,
  signal?: AbortSignal,
) {
  const workspace = tool.fsPolicy?.root ?? tool.workspaceDir;
  if (!workspace || tool.sandboxed || tool.sandbox) {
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
  for await (const bytes of createReadStream(absolutePath, { fd: opened.fd, signal })) {
    hash.update(bytes);
  }
  return { path: file.path, sha256: hash.digest("hex") };
}

/** Read the private source before queuing checkpoint work in the destination vault. */
export async function listLanceDbImportSources(
  tool: OpenClawPluginToolContext,
  cursor?: string,
  signal?: AbortSignal,
): Promise<{
  files: CheckedMemorySource[];
  nextCursor?: string;
  lanceDbStatus?: "unavailable" | "failed";
}> {
  const read = tool.toolBindings?.knowledge_memory_import_lancedb;
  if (tool.sandboxed || tool.sandbox || typeof read !== "function") {
    return { files: [], lanceDbStatus: "unavailable" };
  }
  try {
    const page: unknown = await read(cursor, signal);
    if (Check(LanceDbImportPage, page)) {
      return {
        files: page.entries.map(({ id, text, createdAt }) => ({
          path: `lancedb:${id}`,
          text,
          createdAt,
          sha256: createHash("sha256")
            .update(JSON.stringify([text, createdAt]))
            .digest("hex"),
        })),
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      };
    }
  } catch {
    signal?.throwIfAborted();
  }
  return { files: [], lanceDbStatus: "failed" };
}
