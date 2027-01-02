import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import * as tar from "tar/raw";
import { sha256File } from "../infra/directory-durability.js";
import { hasErrnoCode } from "../infra/errors.js";
import { root as fsSafeRoot } from "../infra/fs-safe.js";
import {
  compareWorkerBundlePaths,
  hashWorkerBundleManifest,
  WORKER_BUNDLE_ARTIFACT_MODE,
  type WorkerBundleHashEntry,
} from "./worker-bundle-hash.js";

export { DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS } from "./worker-bundle-limits.js";

const MAX_ENTRY_PATH_LENGTH = 1024;
const MAX_ARCHIVE_DEPTH = 64;
export const MAX_WORKER_BUNDLE_DECOMPRESSION_RATIO = 64;

type WorkerBundleArchiveLimits = {
  maxEntries: number;
  maxExpandedBytes: number;
};

function requireArchivePath(value: string): string {
  if (
    !value ||
    value.length > MAX_ENTRY_PATH_LENGTH ||
    value.split("/").length > MAX_ARCHIVE_DEPTH ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.startsWith("/") ||
    path.posix.normalize(value) !== value ||
    value === ".." ||
    value.startsWith("../")
  ) {
    throw new Error(`Invalid worker bundle archive path: ${value}`);
  }
  return value;
}

export async function readWorkerBundleArchiveManifest(
  tarballPath: string,
  limits: WorkerBundleArchiveLimits,
): Promise<WorkerBundleHashEntry[]> {
  const pending: Array<{
    path: string;
    mode: number | undefined;
    headerSize: number;
    actualSize: number;
    type: string;
    sha256?: string;
  }> = [];
  const paths = new Set<string>();
  let expandedBytes = 0;
  let decompressedBytes = 0;
  let compressedBytes = 0;
  const input = fsSync.createReadStream(tarballPath, { highWaterMark: 16 * 1024 * 1024 });
  async function* compressedInput(): AsyncGenerator<Uint8Array> {
    try {
      for await (const chunk of input) {
        compressedBytes += chunk.byteLength;
        yield chunk;
      }
    } finally {
      if (!input.closed) {
        input.destroy();
        await finished(input).catch(() => undefined);
      }
    }
  }
  await tar.list({
    input: compressedInput(),
    strict: true,
    maxDecompressionRatio: MAX_WORKER_BUNDLE_DECOMPRESSION_RATIO,
    async onEntry(entry) {
      const entryPath = requireArchivePath(entry.path);
      if (paths.has(entryPath)) {
        throw new Error(`Duplicate worker bundle archive path: ${entryPath}`);
      }
      paths.add(entryPath);
      if (paths.size > limits.maxEntries) {
        throw new Error("Worker bundle archive exceeds its entry limit");
      }
      if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw new Error(`Invalid worker bundle archive size: ${entryPath}`);
      }
      expandedBytes += entry.size;
      if (!Number.isSafeInteger(expandedBytes) || expandedBytes > limits.maxExpandedBytes) {
        throw new Error("Worker bundle archive exceeds its expanded byte limit");
      }
      const hash = createHash("sha256");
      const item = {
        path: entryPath,
        mode: entry.mode,
        headerSize: entry.size,
        actualSize: 0,
        type: entry.type,
      } as (typeof pending)[number];
      pending.push(item);
      for await (const chunk of entry.body) {
        decompressedBytes += chunk.byteLength;
        if (decompressedBytes > MAX_WORKER_BUNDLE_DECOMPRESSION_RATIO * compressedBytes) {
          throw new Error("Worker bundle archive exceeds its decompression ratio limit");
        }
        item.actualSize += chunk.byteLength;
        hash.update(chunk);
      }
      item.sha256 = hash.digest("hex");
    },
  });
  return pending
    .map((entry): WorkerBundleHashEntry => {
      if (
        entry.type !== "File" ||
        entry.mode === undefined ||
        entry.actualSize !== entry.headerSize ||
        entry.sha256 === undefined
      ) {
        throw new Error(`Invalid worker bundle tar entry: ${entry.path}`);
      }
      return {
        path: entry.path,
        mode: process.platform === "win32" ? WORKER_BUNDLE_ARTIFACT_MODE : entry.mode,
        size: entry.actualSize,
        sha256: entry.sha256,
      };
    })
    .toSorted((left, right) => compareWorkerBundlePaths(left.path, right.path));
}

export async function readWorkerBundleDirectoryManifest(params: {
  root: string;
  limits: WorkerBundleArchiveLimits;
  ignoreTopLevel?: ReadonlySet<string>;
}): Promise<WorkerBundleHashEntry[]> {
  const root = await fsSafeRoot(params.root);
  const entries: WorkerBundleHashEntry[] = [];
  let totalBytes = 0;
  const visit = async (directory: string, relativeRoot: string): Promise<void> => {
    const children = await fs.readdir(directory, { withFileTypes: true });
    for (const child of children) {
      if (!relativeRoot && params.ignoreTopLevel?.has(child.name)) {
        continue;
      }
      const relative = requireArchivePath(
        relativeRoot ? `${relativeRoot}/${child.name}` : child.name,
      );
      const absolute = path.join(directory, child.name);
      const stats = await fs.lstat(absolute);
      if (stats.isSymbolicLink()) {
        throw new Error(`Worker bundle contains a symbolic link: ${relative}`);
      }
      if (stats.isDirectory()) {
        await visit(absolute, relative);
        continue;
      }
      if (!stats.isFile()) {
        throw new Error(`Worker bundle contains an unsupported entry: ${relative}`);
      }
      const opened = await root.open(absolute, { symlinks: "reject", hardlinks: "allow" });
      try {
        totalBytes += opened.stat.size;
        if (
          entries.length >= params.limits.maxEntries ||
          !Number.isSafeInteger(totalBytes) ||
          totalBytes > params.limits.maxExpandedBytes
        ) {
          throw new Error("Worker bundle directory exceeds its limits");
        }
        const hash = await sha256File(opened.handle, { maxBytes: opened.stat.size });
        if (hash.bytes !== opened.stat.size) {
          throw new Error(`Worker bundle file changed while hashing: ${relative}`);
        }
        entries.push({
          path: relative,
          mode:
            process.platform === "win32" ? WORKER_BUNDLE_ARTIFACT_MODE : opened.stat.mode & 0o777,
          size: opened.stat.size,
          sha256: hash.digest,
        });
      } finally {
        await opened.handle.close();
      }
    }
  };
  await visit(root.rootReal, "");
  return entries.toSorted((left, right) => compareWorkerBundlePaths(left.path, right.path));
}

export type WorkerBundlePackageFile = {
  path: string;
  source: string;
  size: number;
  sha256: string;
};

/** Reads the listed package files from the installed package, verified against the list. */
export async function readWorkerBundlePackageFiles(params: {
  packageRoot: string;
  listPath: string;
}): Promise<(WorkerBundleHashEntry & { buffer: Buffer })[]> {
  let listed: unknown;
  try {
    listed = JSON.parse(await fs.readFile(params.listPath, "utf8"));
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
  if (!Array.isArray(listed)) {
    throw new Error("Packaged worker bundle file list is invalid. Reinstall OpenClaw.");
  }
  const packageRoot = await fsSafeRoot(params.packageRoot, { maxBytes: Infinity });
  return await Promise.all(
    listed.map(async ({ path: entryPath, source, size, sha256 }: WorkerBundlePackageFile) => {
      const { buffer } = await packageRoot
        .read(source, { symlinks: "reject", hardlinks: "allow" })
        .catch((error: unknown) => {
          throw new Error(`OpenClaw package file ${source} is missing. Reinstall OpenClaw.`, {
            cause: error,
          });
        });
      if (
        buffer.byteLength !== size ||
        createHash("sha256").update(buffer).digest("hex") !== sha256
      ) {
        throw new Error(
          `OpenClaw package file ${source} does not match the worker bundle. Reinstall OpenClaw.`,
        );
      }
      return { path: entryPath, mode: WORKER_BUNDLE_ARTIFACT_MODE, size, sha256, buffer };
    }),
  );
}

export async function extractWorkerBundleArchive(params: {
  tarballPath: string;
  destination: string;
  expectedBundleHash: string;
  limits: WorkerBundleArchiveLimits;
}): Promise<void> {
  const manifest = await readWorkerBundleArchiveManifest(params.tarballPath, params.limits);
  if (hashWorkerBundleManifest(manifest) !== params.expectedBundleHash) {
    throw new Error("Worker bundle archive manifest does not match its expected hash");
  }
  const allowed = new Set(manifest.map((entry) => entry.path));
  await fs.mkdir(params.destination, { recursive: true, mode: 0o700 });
  await tar.extract({
    cwd: params.destination,
    file: params.tarballPath,
    strict: true,
    preservePaths: false,
    preserveOwner: false,
    noMtime: true,
    chmod: true,
    processUmask: 0o077,
    maxDepth: MAX_ARCHIVE_DEPTH,
    maxDecompressionRatio: MAX_WORKER_BUNDLE_DECOMPRESSION_RATIO,
    filter: (entryPath) => allowed.has(entryPath),
  });
  const extracted = await readWorkerBundleDirectoryManifest({
    root: params.destination,
    limits: params.limits,
  });
  if (hashWorkerBundleManifest(extracted) !== params.expectedBundleHash) {
    throw new Error("Extracted worker bundle does not match its expected hash");
  }
}
