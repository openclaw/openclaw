import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { safeRealpathSync } from "@openclaw/fs-safe/path";
import { walkDirectorySync } from "@openclaw/fs-safe/walk";
import { openRootFileSync } from "../infra/boundary-file-read.js";
import { formatErrorMessage } from "../infra/errors.js";
import { hashFileDescriptorSync } from "../infra/file-descriptor.js";
import { isPluginSourceEntry } from "./plugin-source-file.js";

const MAX_RUNTIME_ARTIFACT_DEPTH = 64;
const MAX_RUNTIME_ARTIFACT_ENTRIES = 50_000;
const MAX_RUNTIME_ARTIFACT_FILE_BYTES = 256 * 1024 * 1024;
const MAX_RUNTIME_ARTIFACT_TOTAL_BYTES = 512 * 1024 * 1024;
const isRuntimeArtifactEntry = (name: string) =>
  isPluginSourceEntry(name) && name !== ".hg" && name !== ".svn";

export type BundledPluginRuntimeIdentity = Readonly<{
  root: string;
  digest?: string;
  warning?: string;
}>;

export function captureBundledPluginRuntimeIdentity(
  pluginId: string,
  rootDir: string,
): BundledPluginRuntimeIdentity {
  const root = safeRealpathSync(rootDir) ?? path.resolve(rootDir);
  try {
    return {
      root,
      digest: fingerprintPluginRuntimeArtifactFiles({
        pluginId,
        rootRealPath: resolvePluginRuntimeArtifactRoot(pluginId, root),
        sourceRelativePath: null,
      }),
    };
  } catch (error) {
    // Observability must not prevent an otherwise valid plugin from starting.
    return { root, warning: formatErrorMessage(error) };
  }
}

export function resolvePluginRuntimeArtifactRoot(pluginId: string, rootDir: string): string {
  const rootRealPath = safeRealpathSync(path.resolve(rootDir));
  if (!rootRealPath) {
    throw new Error(`plugin runtime root is unavailable: ${pluginId}`);
  }
  return rootRealPath;
}

function normalizeRelativePath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

function listRuntimeArtifactFiles(rootDir: string): string[] {
  const scan = walkDirectorySync(rootDir, {
    maxDepth: MAX_RUNTIME_ARTIFACT_DEPTH,
    maxEntries: MAX_RUNTIME_ARTIFACT_ENTRIES,
    symlinks: "include",
    descend: (entry) => isRuntimeArtifactEntry(entry.name),
    include: (entry) => entry.kind !== "directory" && isRuntimeArtifactEntry(entry.name),
  });
  if (scan.truncated) {
    throw new Error("plugin runtime artifact exceeds the bounded file scan");
  }
  if ((scan.failedDirs?.length ?? 0) > 0) {
    throw new Error("plugin runtime artifact contains an unreadable directory");
  }
  return scan.entries
    .map((entry) => {
      if (entry.kind !== "file") {
        throw new Error(`plugin runtime artifact contains unsupported ${entry.kind} entry`);
      }
      return normalizeRelativePath(entry.relativePath);
    })
    .toSorted();
}

function sameOpenedFileMetadata(before: fs.Stats, after: fs.Stats): boolean {
  return (
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

function hashRuntimeArtifactFile(params: {
  rootDir: string;
  rootRealPath: string;
  relativePath: string;
}): { hash: string; size: number; mode: number } {
  const absolutePath = path.join(params.rootDir, params.relativePath);
  const opened = openRootFileSync({
    absolutePath,
    rootPath: params.rootDir,
    rootRealPath: params.rootRealPath,
    boundaryLabel: "plugin runtime artifact",
    maxBytes: MAX_RUNTIME_ARTIFACT_FILE_BYTES,
    rejectHardlinks: false,
  });
  if (!opened.ok) {
    throw new Error(`plugin runtime artifact file is not readable: ${params.relativePath}`);
  }
  const changedMessage = `plugin runtime artifact file changed while reading: ${params.relativePath}`;
  try {
    const hashed = hashFileDescriptorSync(opened.fd, opened.stat.size);
    const after = fs.fstatSync(opened.fd);
    const identity = fs.fstatSync(opened.fd, { bigint: true });
    if (
      hashed.sizeBytes !== opened.stat.size ||
      !sameFileIdentity(opened.exactIdentity, identity) ||
      !sameOpenedFileMetadata(opened.stat, after)
    ) {
      throw new Error(changedMessage);
    }
    return { hash: hashed.sha256, size: opened.stat.size, mode: opened.stat.mode };
  } catch (error) {
    if (error instanceof FsSafeError && error.code === "too-large") {
      throw new Error(changedMessage, { cause: error });
    }
    throw error;
  } finally {
    fs.closeSync(opened.fd);
  }
}

/**
 * Hashes plugin-owned files only. Dependency stores and VCS metadata are
 * separate runtime owners; plugin installs/updates must replace this digest.
 */
export function fingerprintPluginRuntimeArtifactFiles({
  pluginId,
  rootRealPath,
  sourceRelativePath,
  embeddedImage,
}: {
  pluginId: string;
  rootRealPath: string;
  sourceRelativePath: string | null;
  embeddedImage?: string;
}): string {
  const beforeFiles = listRuntimeArtifactFiles(rootRealPath);
  if (
    embeddedImage === undefined &&
    sourceRelativePath !== null &&
    !beforeFiles.includes(normalizeRelativePath(sourceRelativePath))
  ) {
    throw new Error(`plugin runtime entry is unavailable: ${pluginId}`);
  }
  const hash = crypto.createHash("sha256");
  hash.update("openclaw-plugin-runtime-artifact-v1\0");
  hash.update(sourceRelativePath ? normalizeRelativePath(sourceRelativePath) : "<no-source>");
  hash.update("\0");
  if (embeddedImage !== undefined) {
    hash.update(embeddedImage);
    hash.update("\0");
  }
  let totalBytes = 0;
  for (const relativePath of beforeFiles) {
    const file = hashRuntimeArtifactFile({ rootDir: rootRealPath, rootRealPath, relativePath });
    totalBytes += file.size;
    if (totalBytes > MAX_RUNTIME_ARTIFACT_TOTAL_BYTES) {
      throw new Error("plugin runtime artifact exceeds the bounded content scan");
    }
    hash.update(relativePath);
    hash.update("\0");
    hash.update(String(file.mode));
    hash.update("\0");
    hash.update(String(file.size));
    hash.update("\0");
    hash.update(file.hash);
    hash.update("\0");
  }
  const afterFiles = listRuntimeArtifactFiles(rootRealPath);
  if (
    beforeFiles.length !== afterFiles.length ||
    beforeFiles.some((file, i) => file !== afterFiles[i])
  ) {
    throw new Error("plugin runtime artifact changed while reading");
  }
  return hash.digest("hex");
}
