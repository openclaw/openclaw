import { isUtf8 } from "node:buffer";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { detectMime } from "@openclaw/media-core/mime";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { Minimatch, type MinimatchOptions } from "minimatch";
import { runWithConcurrency } from "./concurrency.js";
import { MEMORY_HOST_ROOT_FILENAME, normalizeConfiguredMemoryExtraPaths } from "./config-utils.js";
import { estimateStructuredEmbeddingInputBytes } from "./embedding-input-limits.js";
import type { EmbeddingInput } from "./embedding-inputs.js";
import { isExplicitExtraMarkdownFilePath } from "./explicit-extra-markdown.js";
import {
  isFileMissingError,
  isPathInside,
  readRegularFile,
  statRegularFile,
  walkDirectory,
} from "./fs-utils.js";
import type { MemoryChunk } from "./markdown-chunks.js";
import {
  buildMemoryMultimodalLabel,
  classifyMemoryMultimodalPath,
  type MemoryMultimodalModality,
  type MemoryMultimodalSettings,
} from "./multimodal.js";
import {
  resolveCanonicalRootMemoryFile,
  shouldSkipRootMemoryAuxiliaryPath,
} from "./openclaw-runtime-paths.js";
import { retryTransientMemoryRead } from "./read-retry.js";
import type { MemoryExtraPath } from "./types.js";
import type { MemoryWorkspaceMaintenance } from "./workspace-files.js";

export const hashText: (value: string) => string = sha256Hex;
export { encodeMemoryEmbedding, decodeMemoryEmbedding } from "./embedding-vector.js";
export {
  chunkMarkdown,
  splitCuratedMarkdownEntries,
  remapChunkLines,
  MEMORY_CHUNKING_VERSION,
  type MemoryChunk,
} from "./markdown-chunks.js";

export type MemoryFileEntry = {
  path: string;
  absPath: string;
  mtimeMs: number;
  size: number;
  hash: string;
  dataHash?: string;
  kind?: "markdown" | "multimodal";
  contentText?: string;
  modality?: MemoryMultimodalModality;
  mimeType?: string;
};

type MultimodalMemoryChunk = {
  chunk: MemoryChunk;
  structuredInputBytes: number;
};

const DISABLED_MULTIMODAL_SETTINGS: MemoryMultimodalSettings = {
  enabled: false,
  modalities: [],
  maxFileBytes: 0,
};

function ensureMemoryHostDir(dir: string): string {
  fsSync.mkdirSync(dir, { recursive: true });
  return dir;
}

export { ensureMemoryHostDir as ensureDir };

async function statEnumerableMemoryFile(absPath: string): Promise<fsSync.Stats | null> {
  try {
    const stat = await fs.lstat(absPath);
    return stat.isFile() ? stat : null;
  } catch (error) {
    if (isFileMissingError(error)) {
      return null;
    }
    throw error;
  }
}

function expandHomePath(value: string): string {
  if (value === "~") {
    return homedir();
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(homedir(), value.slice(2));
  }
  return value;
}

type NormalizedExtraMemoryPath = { path: string; pattern?: string; evergreen?: true };

const memoryGlobOptions: MinimatchOptions = {
  dot: false,
  nonegate: true,
  nocomment: true,
  windowsPathsNoEscape: true,
  optimizationLevel: 2,
  platform: "linux",
  nocase: process.platform === "win32" || process.platform === "darwin",
  nocaseMagicOnly: true,
};

const extraMemoryPathMatchers = new WeakMap<
  NormalizedExtraMemoryPath,
  { file: Minimatch; directories?: Minimatch[] }
>();
const excludePathMatchers = new WeakMap<readonly string[], Minimatch[]>();

export function normalizeExtraMemoryPathEntries(
  workspaceDir: string,
  extraPaths?: MemoryExtraPath[],
): NormalizedExtraMemoryPath[] {
  return normalizeConfiguredMemoryExtraPaths(extraPaths).map((entry) => {
    const configuredPath = typeof entry === "string" ? entry : entry.path;
    const normalized: NormalizedExtraMemoryPath = {
      path: path.resolve(workspaceDir, expandHomePath(configuredPath)),
    };
    if (typeof entry !== "string") {
      normalized.pattern = entry.pattern?.replaceAll("\\", "/");
      if (entry.evergreen === true) {
        normalized.evergreen = true;
      }
    }
    return normalized;
  });
}

export function normalizeExtraMemoryPaths(
  workspaceDir: string,
  extraPaths?: MemoryExtraPath[],
): string[] {
  return Array.from(
    new Set(normalizeExtraMemoryPathEntries(workspaceDir, extraPaths).map((entry) => entry.path)),
  );
}

export function matchesExtraMemoryPathEntry(
  entry: NormalizedExtraMemoryPath,
  candidatePath: string,
  options?: { directory?: boolean },
): boolean {
  if (!entry.pattern) {
    return true;
  }
  const relativePath = path.relative(entry.path, candidatePath);
  try {
    if (!relativePath) {
      return true;
    }
    if (!isPathInside(entry.path, candidatePath)) {
      return false;
    }
    const normalizedRelativePath = relativePath.replaceAll(path.sep, "/");
    let matchers = extraMemoryPathMatchers.get(entry);
    if (!matchers || matchers.file.pattern !== entry.pattern) {
      const segments = entry.pattern.split("/");
      const conservative =
        /[{[(]/.test(entry.pattern) ||
        segments.some((segment) => segment === "." || segment === "..");
      const parentCount = segments.at(-1) === "**" ? segments.length : segments.length - 1;
      matchers = {
        file: new Minimatch(entry.pattern, memoryGlobOptions),
        directories: conservative
          ? undefined
          : Array.from(
              { length: parentCount },
              (_, index) =>
                new Minimatch(segments.slice(0, index + 1).join("/"), memoryGlobOptions),
            ),
      };
      extraMemoryPathMatchers.set(entry, matchers);
    }
    return options?.directory
      ? !matchers.directories ||
          matchers.directories.some((matcher) => matcher.match(normalizedRelativePath))
      : matchers.file.match(normalizedRelativePath);
  } catch {
    return false;
  }
}

export function shouldSkipMemorySearchPath(params: {
  workspaceDir: string;
  absPath: string;
  excludePaths?: readonly string[];
}): boolean {
  const relative = path.relative(params.workspaceDir, params.absPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  const normalized = relative.replaceAll(path.sep, "/");
  if (normalized === "memory/dreaming" || normalized.startsWith("memory/dreaming/")) {
    return true;
  }
  if (!params.excludePaths?.length) {
    return false;
  }
  let matchers = excludePathMatchers.get(params.excludePaths);
  if (!matchers) {
    matchers = params.excludePaths.map((pattern) => new Minimatch(pattern, memoryGlobOptions));
    excludePathMatchers.set(params.excludePaths, matchers);
  }
  return matchers.some(
    (matcher) =>
      (matcher.pattern.endsWith("/**") && normalized === matcher.pattern.slice(0, -3)) ||
      matcher.match(normalized),
  );
}

export function isMemoryPath(relPath: string): boolean {
  const normalized = relPath
    .trim()
    .replace(/^[./]+/, "")
    .replace(/\\/g, "/");
  return (
    normalized === MEMORY_HOST_ROOT_FILENAME ||
    normalized === "USER.md" ||
    normalized.startsWith("memory/")
  );
}

function isAllowedMemoryFilePath(filePath: string, multimodal?: MemoryMultimodalSettings): boolean {
  if (filePath.endsWith(".md")) {
    return true;
  }
  return (
    classifyMemoryMultimodalPath(filePath, multimodal ?? DISABLED_MULTIMODAL_SETTINGS) !== null
  );
}

class MemorySourceScanError extends Error {
  readonly path: string;
  readonly code?: string;

  constructor(sourcePath: string, cause: unknown) {
    const code =
      cause !== null &&
      typeof cause === "object" &&
      "code" in cause &&
      typeof cause.code === "string"
        ? cause.code
        : undefined;
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`memory source scan failed at ${sourcePath}${code ? ` (${code})` : ""}: ${detail}`, {
      cause,
    });
    this.name = "MemorySourceScanError";
    this.path = sourcePath;
    this.code = code;
  }
}

async function scanMemorySource<T>(sourcePath: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isFileMissingError(error) || error instanceof MemorySourceScanError) {
      throw error;
    }
    throw new MemorySourceScanError(sourcePath, error);
  }
}

type MemoryDiscoveryStat = Pick<
  Awaited<ReturnType<MemoryWorkspaceMaintenance["stat"]>>,
  "isFile" | "isDirectory" | "isSymbolicLink"
>;

type MemoryFileDiscovery = Pick<MemoryWorkspaceMaintenance, "listDirectory"> & {
  stat: (filePath: string, followSymlinks: false) => Promise<MemoryDiscoveryStat>;
  realpaths: (filePaths: readonly string[]) => Promise<string[]>;
};

async function collectMemoryFilesFromDir(
  dir: string,
  files: string[],
  multimodal?: MemoryMultimodalSettings,
  shouldSkipPath?: (absPath: string) => boolean,
  extraPathEntries?: NormalizedExtraMemoryPath[],
  discovery?: MemoryFileDiscovery,
): Promise<void> {
  const descend = (entry: { path: string; name: string; kind: string }) =>
    !shouldSkipPath?.(entry.path) &&
    entry.kind === "directory" &&
    entry.name !== ".openclaw-repair" &&
    (!extraPathEntries ||
      extraPathEntries.some((extraPathEntry) =>
        matchesExtraMemoryPathEntry(extraPathEntry, entry.path, { directory: true }),
      ));
  const include = (entry: { path: string; kind: string }) =>
    !shouldSkipPath?.(entry.path) &&
    entry.kind === "file" &&
    isAllowedMemoryFilePath(entry.path, multimodal) &&
    (!extraPathEntries ||
      extraPathEntries.some((extraPathEntry) =>
        matchesExtraMemoryPathEntry(extraPathEntry, entry.path),
      ));
  if (discovery) {
    const paths: string[] = [];
    const pending = [dir];
    while (pending.length) {
      const directory = pending.pop()!;
      let entries: Awaited<ReturnType<MemoryFileDiscovery["listDirectory"]>>;
      try {
        entries = await scanMemorySource(directory, () => discovery.listDirectory(directory));
      } catch (error) {
        if (isFileMissingError(error)) {
          continue;
        }
        throw error;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink) {
          continue;
        }
        const candidate = {
          name: entry.name,
          path: path.join(directory, entry.name),
          kind: entry.isDirectory ? "directory" : entry.isFile ? "file" : "other",
        };
        if (include(candidate)) {
          paths.push(candidate.path);
        }
        if (descend(candidate)) {
          pending.push(candidate.path);
        }
      }
    }
    for (const file of paths.toSorted()) {
      files.push(file);
    }
    return;
  }
  const scan = await scanMemorySource(dir, () =>
    walkDirectory(dir, { symlinks: "skip", descend, include }),
  );
  const operationalFailure = scan.failedDirs.find((failure) => !isFileMissingError(failure.error));
  if (operationalFailure) {
    throw new MemorySourceScanError(operationalFailure.path, operationalFailure.error);
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- map creates a private path array.
  const paths = scan.entries.map((entry) => entry.path).sort();
  for (const file of paths) {
    files.push(file);
  }
}

export function createMemoryFileScope(
  workspaceDir: string,
  extraPaths?: MemoryExtraPath[],
  multimodal?: MemoryMultimodalSettings,
  excludePaths?: readonly string[],
): (absPath: string) => boolean {
  const memoryDir = path.join(workspaceDir, "memory");
  const rootFiles = new Set(
    [MEMORY_HOST_ROOT_FILENAME, "USER.md"].map((name) => path.join(workspaceDir, name)),
  );
  const entries = normalizeExtraMemoryPathEntries(workspaceDir, extraPaths);
  const skipped = (absPath: string) =>
    shouldSkipRootMemoryAuxiliaryPath({ workspaceDir, absPath }) ||
    shouldSkipMemorySearchPath({ workspaceDir, absPath, excludePaths });
  const reachable = (root: string, absPath: string) => {
    if (absPath === root || !isPathInside(root, absPath) || skipped(root)) {
      return false;
    }
    let dir = root;
    return path
      .relative(root, path.dirname(absPath))
      .split(path.sep)
      .filter(Boolean)
      .every((name) => {
        dir = path.join(dir, name);
        return name !== ".openclaw-repair" && !skipped(dir);
      });
  };
  return (absPath) => {
    if (skipped(absPath)) {
      return false;
    }
    if (rootFiles.has(absPath)) {
      return true;
    }
    if (reachable(memoryDir, absPath) && isAllowedMemoryFilePath(absPath)) {
      return true;
    }
    return entries.some((entry) =>
      absPath === entry.path
        ? isExplicitExtraMarkdownFilePath(absPath) || isAllowedMemoryFilePath(absPath, multimodal)
        : reachable(entry.path, absPath) &&
          isAllowedMemoryFilePath(absPath, multimodal) &&
          matchesExtraMemoryPathEntry(entry, absPath),
    );
  };
}

export async function listMemoryFiles(
  workspaceDir: string,
  extraPaths?: MemoryExtraPath[],
  multimodal?: MemoryMultimodalSettings,
  onSkippedSymlinkRoot?: (root: string) => void,
  excludePaths?: readonly string[] | false,
  discovery?: MemoryFileDiscovery,
): Promise<string[]> {
  const result: string[] = [];
  const memoryDir = path.join(workspaceDir, "memory");
  const lstat = async (filePath: string): Promise<MemoryDiscoveryStat> => {
    if (discovery) {
      return discovery.stat(filePath, false);
    }
    const stat = await fs.lstat(filePath);
    return {
      isFile: stat.isFile(),
      isDirectory: stat.isDirectory(),
      isSymbolicLink: stat.isSymbolicLink(),
    };
  };

  const shouldSkipWorkspaceMemoryPath = (absPath: string): boolean =>
    shouldSkipRootMemoryAuxiliaryPath({ workspaceDir, absPath }) ||
    (excludePaths !== false && shouldSkipMemorySearchPath({ workspaceDir, absPath, excludePaths }));

  const addMarkdownFile = async (absPath: string) => {
    if (shouldSkipWorkspaceMemoryPath(absPath)) {
      return;
    }
    try {
      const stat = await scanMemorySource(absPath, () => lstat(absPath));
      if (stat.isFile && !stat.isSymbolicLink && absPath.endsWith(".md")) {
        result.push(absPath);
      }
    } catch (error) {
      if (!isFileMissingError(error)) {
        throw error;
      }
    }
  };

  const memoryFile = await scanMemorySource(workspaceDir, () =>
    resolveCanonicalRootMemoryFile(
      workspaceDir,
      discovery
        ? async (directory) =>
            (await discovery.listDirectory(directory)).map((entry) => ({
              name: entry.name,
              isFile: () => entry.isFile,
              isSymbolicLink: () => entry.isSymbolicLink,
            }))
        : undefined,
    ),
  );
  if (memoryFile) {
    await addMarkdownFile(memoryFile);
  }
  await addMarkdownFile(path.join(workspaceDir, "USER.md"));
  try {
    if (!shouldSkipWorkspaceMemoryPath(memoryDir)) {
      const dirStat = await scanMemorySource(memoryDir, () => lstat(memoryDir));
      if (!dirStat.isSymbolicLink && dirStat.isDirectory) {
        await collectMemoryFilesFromDir(
          memoryDir,
          result,
          undefined,
          shouldSkipWorkspaceMemoryPath,
          undefined,
          discovery,
        );
      }
    }
  } catch (error) {
    if (!isFileMissingError(error)) {
      throw error;
    }
  }

  const extraPathsByRoot = new Map<string, NormalizedExtraMemoryPath[]>();
  for (const entry of normalizeExtraMemoryPathEntries(workspaceDir, extraPaths)) {
    const entries = extraPathsByRoot.get(entry.path) ?? [];
    entries.push(entry);
    extraPathsByRoot.set(entry.path, entries);
  }
  for (const [inputPath, entries] of extraPathsByRoot) {
    if (shouldSkipWorkspaceMemoryPath(inputPath)) {
      continue;
    }
    try {
      const stat = await scanMemorySource(inputPath, () => lstat(inputPath));
      if (stat.isSymbolicLink) {
        onSkippedSymlinkRoot?.(inputPath);
        continue;
      }
      if (stat.isDirectory) {
        await collectMemoryFilesFromDir(
          inputPath,
          result,
          multimodal,
          shouldSkipWorkspaceMemoryPath,
          entries,
          discovery,
        );
        continue;
      }
      if (
        stat.isFile &&
        (isExplicitExtraMarkdownFilePath(inputPath) ||
          isAllowedMemoryFilePath(inputPath, multimodal))
      ) {
        result.push(inputPath);
      }
    } catch (error) {
      if (!isFileMissingError(error)) {
        throw error;
      }
    }
  }
  if (result.length <= 1) {
    return result;
  }
  const canonicalPaths = discovery
    ? await scanMemorySource(workspaceDir, () => discovery.realpaths(result))
    : await runWithConcurrency(
        result.map((entry) => () => fs.realpath(entry).catch(() => entry)),
        4,
      );
  if (canonicalPaths.length !== result.length) {
    throw new MemorySourceScanError(workspaceDir, new Error("Incomplete canonical memory paths"));
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const [index, entry] of result.entries()) {
    const key = canonicalPaths[index]!;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(entry);
  }
  return deduped;
}

async function readIndexingFile(params: Parameters<typeof readRegularFile>[0], label: string) {
  try {
    return await retryTransientMemoryRead(() => readRegularFile(params), label);
  } catch (error) {
    if (isFileMissingError(error)) {
      return null;
    }
    if (error instanceof FsSafeError && error.code === "path-mismatch") {
      const missing = await fs.lstat(params.filePath).then(() => false, isFileMissingError);
      if (missing) {
        return null;
      }
    }
    throw error;
  }
}

export async function buildFileEntry(
  absPath: string,
  workspaceDir: string,
  multimodal?: MemoryMultimodalSettings,
): Promise<MemoryFileEntry | null> {
  const admission = await statEnumerableMemoryFile(absPath);
  if (!admission) {
    return null;
  }
  const normalizedPath = path.relative(workspaceDir, absPath).replace(/\\/g, "/");
  const multimodalSettings = multimodal ?? DISABLED_MULTIMODAL_SETTINGS;
  const modality = classifyMemoryMultimodalPath(absPath, multimodalSettings);
  if (modality && admission.size > multimodalSettings.maxFileBytes) {
    return null;
  }
  const read = await readIndexingFile(
    {
      filePath: absPath,
      maxBytes: modality ? multimodalSettings.maxFileBytes : undefined,
    },
    modality ? `read multimodal memory file ${absPath}` : `read memory index file ${absPath}`,
  );
  if (!read) {
    return null;
  }
  const { buffer, stat } = read;
  if (modality) {
    const mimeType = await detectMime({ buffer: buffer.subarray(0, 512), filePath: absPath });
    if (!mimeType || !mimeType.startsWith(`${modality}/`)) {
      return null;
    }
    const contentText = buildMemoryMultimodalLabel(modality, normalizedPath);
    const dataHash = sha256Hex(buffer);
    const chunkHash = sha256Hex(
      JSON.stringify({
        path: normalizedPath,
        contentText,
        mimeType,
        dataHash,
      }),
    );
    return {
      path: normalizedPath,
      absPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      hash: chunkHash,
      dataHash,
      kind: "multimodal",
      contentText,
      modality,
      mimeType,
    };
  }
  return {
    path: normalizedPath,
    absPath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    hash: sha256Hex(isUtf8(buffer) ? buffer : buffer.toString("utf-8")),
    kind: "markdown",
  };
}

export async function buildMultimodalChunkForIndexing(
  entry: Pick<
    MemoryFileEntry,
    "absPath" | "contentText" | "mimeType" | "kind" | "hash" | "size" | "dataHash"
  >,
): Promise<MultimodalMemoryChunk | null> {
  if (entry.kind !== "multimodal" || !entry.contentText || !entry.mimeType) {
    return null;
  }
  const regularFile = await statRegularFile(entry.absPath);
  if (regularFile.missing) {
    return null;
  }
  if (regularFile.stat.size !== entry.size) {
    return null;
  }
  const read = await readIndexingFile(
    { filePath: entry.absPath, maxBytes: entry.size },
    `read multimodal indexing file ${entry.absPath}`,
  );
  if (!read) {
    return null;
  }
  const { buffer } = read;
  const dataHash = sha256Hex(buffer);
  if (entry.dataHash && entry.dataHash !== dataHash) {
    return null;
  }
  const embeddingInput: EmbeddingInput = {
    text: entry.contentText,
    parts: [
      { type: "text", text: entry.contentText },
      {
        type: "inline-data",
        mimeType: entry.mimeType,
        data: buffer.toString("base64"),
      },
    ],
  };
  return {
    chunk: {
      startLine: 1,
      endLine: 1,
      text: entry.contentText ?? embeddingInput.text,
      hash: entry.hash,
      embeddingInput,
    },
    structuredInputBytes: estimateStructuredEmbeddingInputBytes(embeddingInput),
  };
}

export {
  extractProjectKeysFromCuratedEntry,
  INVALID_PROJECT_ANNOTATION_KEY,
  normalizeProjectAnnotationKey,
  stripMemoryAnnotationCarriers,
} from "./curated-annotations.js";

export { runWithConcurrency };
