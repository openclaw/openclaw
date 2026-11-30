import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  resolveMemoryHostAgentContextLimits,
  resolveMemoryHostAgentWorkspaceDir,
  resolveMemoryHostSearchPathConfig,
  type OpenClawConfig,
} from "./config-utils.js";
import { isExplicitExtraMarkdownFilePath } from "./explicit-extra-markdown.js";
import { isFileMissingError, isPathInside, root } from "./fs-utils.js";
import {
  isMemoryPath,
  matchesExtraMemoryPathEntry,
  normalizeExtraMemoryPathEntries,
} from "./internal.js";
import { getAgentWorkspaceAccess } from "./openclaw-runtime-workspace.js";
import { buildMemoryReadResult, type MemoryReadResult } from "./read-file-shared.js";
import { retryTransientMemoryRead } from "./read-retry.js";
import type { MemoryExtraPath } from "./types.js";

// Secure markdown memory-file reader for workspace and configured extra paths.

type MemoryReadSource = { relativePath: string; fileHash: string };
type MemoryFileRead = MemoryReadResult & { readSource?: MemoryReadSource };

function memoryPathNotAllowed(): Error {
  return Object.assign(new Error("path is not an allowed Markdown memory file"), {
    code: "MEMORY_PATH_NOT_ALLOWED",
  });
}

/** Read a validated memory markdown file from workspace or configured extra paths. */
export async function readMemoryFile(params: {
  workspaceDir: string;
  extraPaths?: MemoryExtraPath[];
  relPath: string;
  from?: number;
  lines?: number;
  defaultLines?: number;
  maxChars?: number;
  includeReadSource?: boolean;
}): Promise<MemoryFileRead> {
  const rawPath = params.relPath.trim();
  if (!rawPath) {
    throw new Error("path required");
  }
  const absPath = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(params.workspaceDir, rawPath);
  const relPath = path.relative(params.workspaceDir, absPath).replace(/\\/g, "/");
  const inWorkspace = relPath.length > 0 && !relPath.startsWith("..") && !path.isAbsolute(relPath);
  const allowedWorkspace = inWorkspace && isMemoryPath(relPath);
  const notFound = (): MemoryReadResult => ({ status: "not_found", text: "", path: relPath });
  const readFromRoot = async (directory: string): Promise<MemoryFileRead> => {
    const filesystem = await root(directory, {
      hardlinks: "allow",
      maxBytes: Infinity,
      symlinks: allowedWorkspace ? "follow-parents-within-root" : "reject",
    });
    let read: Awaited<ReturnType<typeof filesystem.read>>;
    try {
      read = await retryTransientMemoryRead(async () => {
        try {
          return await filesystem.read(`./${path.relative(directory, absPath)}`);
        } catch (err) {
          // Keep native I/O errors visible to memory callers and the retry predicate.
          if (
            err instanceof Error &&
            "code" in err &&
            (err.code === "outside-workspace" || err.code === "permission-denied") &&
            err.cause instanceof Error &&
            "code" in err.cause &&
            !isFileMissingError(err.cause) &&
            err.cause.code !== "ELOOP"
          ) {
            throw err.cause;
          }
          throw err;
        }
      }, `read memory file ${absPath}`);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (code === "not-file") {
        throw new Error("path must be a regular file", { cause: err });
      }
      // Missing leaves return not_found; non-directory extra-path parents are not authorized.
      if (code !== "ENOTDIR" && (isFileMissingError(err) || code === "path-mismatch")) {
        return notFound();
      }
      throw err;
    }
    const result = buildMemoryReadResult({
      content: read.buffer.toString("utf-8"),
      relPath,
      from: params.from,
      lines: params.lines,
      defaultLines: params.defaultLines,
      maxChars: params.maxChars,
      suggestReadFallback: allowedWorkspace,
    });
    if (!params.includeReadSource || !result.text || !inWorkspace) {
      return result;
    }
    const workspaceRoot = allowedWorkspace
      ? filesystem.rootReal
      : await fs.realpath(params.workspaceDir);
    return {
      ...result,
      readSource: {
        relativePath: path.relative(workspaceRoot, read.realPath).replaceAll(path.sep, "/"),
        fileHash: sha256Hex(read.buffer),
      },
    };
  };
  if (allowedWorkspace) {
    if (!absPath.endsWith(".md")) {
      throw memoryPathNotAllowed();
    }
    try {
      return await readFromRoot(params.workspaceDir);
    } catch (err) {
      if (isFileMissingError(err)) {
        return notFound();
      }
      throw err;
    }
  }
  let additionalPathError: Error | undefined;
  if ((params.extraPaths?.length ?? 0) > 0) {
    const additionalPaths = normalizeExtraMemoryPathEntries(params.workspaceDir, params.extraPaths);
    for (const additionalPath of additionalPaths) {
      const matchesFile =
        absPath === additionalPath.path && isExplicitExtraMarkdownFilePath(absPath);
      const matchesDirectory =
        absPath.endsWith(".md") &&
        isPathInside(additionalPath.path, absPath) &&
        matchesExtraMemoryPathEntry(additionalPath, absPath);
      if (!matchesFile && !matchesDirectory) {
        continue;
      }
      try {
        const stat = await fs.lstat(additionalPath.path);
        if (stat.isSymbolicLink()) {
          continue;
        }
        if (stat.isDirectory() && matchesDirectory) {
          return await readFromRoot(additionalPath.path);
        }
        if (stat.isFile() && matchesFile) {
          return await readFromRoot(path.dirname(additionalPath.path));
        }
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
        if (
          err instanceof Error &&
          !isFileMissingError(err) &&
          code !== "symlink" &&
          code !== "outside-workspace"
        ) {
          // Another configured root may still authorize this file.
          additionalPathError ??= err;
        }
      }
    }
  }
  throw additionalPathError ?? memoryPathNotAllowed();
}

/** Resolve agent memory config and read one memory file for that agent. */
export async function readAgentMemoryFile(params: {
  cfg: OpenClawConfig;
  agentId: string;
  relPath: string;
  from?: number;
  lines?: number;
  includeReadSource?: boolean;
}): Promise<MemoryReadResult & { readSource?: MemoryReadSource & { workspaceDir: string } }> {
  const settings = resolveMemoryHostSearchPathConfig(params.cfg, params.agentId);
  if (!settings) {
    throw new Error("memory search disabled");
  }
  const contextLimits = resolveMemoryHostAgentContextLimits(params.cfg, params.agentId);
  const workspaceDir = resolveMemoryHostAgentWorkspaceDir(params.cfg, params.agentId);
  const access = getAgentWorkspaceAccess(workspaceDir, "memoryFiles");
  const { readSource, ...result } = await (access?.memoryFiles?.readFile ?? readMemoryFile)({
    workspaceDir,
    extraPaths: settings.extraPaths,
    relPath: params.relPath,
    from: params.from,
    lines: params.lines,
    maxChars: contextLimits?.memoryGetMaxChars,
    includeReadSource: params.includeReadSource,
  });
  return readSource ? { ...result, readSource: { ...readSource, workspaceDir } } : result;
}
