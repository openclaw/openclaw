import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { openRootFile } from "openclaw/plugin-sdk/file-access-runtime";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { Check } from "typebox/value";
import { LanceDbImportPage, type CheckedMemorySource } from "./memory-import-progress-contract.js";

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
