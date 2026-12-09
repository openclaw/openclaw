import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { gunzipSync } from "node:zlib";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import * as tar from "tar/raw";
import { hasErrnoCode, isMissingPathError } from "../infra/errors.js";
import { FsSafeError, root as fsSafeRoot, type Root } from "../infra/fs-safe.js";
import { DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS as limits } from "../shared/worker-bundle-archive.js";
import {
  compareWorkerBundlePaths,
  hashWorkerBundleManifest,
  WORKER_BUNDLE_ARTIFACT_MODE,
  type WorkerBundleHashEntry,
} from "../shared/worker-bundle-hash.js";
import { MAX_WORKER_BUNDLE_ARCHIVE_BYTES } from "../shared/worker-bundle-limits.js";

export type WorkerBundleRepresentation =
  | { kind: "manifest" }
  | { kind: "files"; selection: Buffer };

async function copyVerifiedFile(
  source: AsyncIterable<Uint8Array> | Uint8Array,
  destination: string,
  entry: WorkerBundleHashEntry,
  signal?: AbortSignal,
): Promise<boolean> {
  const output = await fs.open(destination, "wx", 0o600);
  let matched = false;
  try {
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of source instanceof Uint8Array ? [source] : source) {
      signal?.throwIfAborted();
      bytes += chunk.length;
      if (bytes > entry.size) {
        break;
      }
      hash.update(chunk);
      await output.writeFile(chunk);
    }
    matched = bytes === entry.size && hash.digest("hex") === entry.sha256;
    if (matched && process.platform !== "win32") {
      await output.chmod(entry.mode);
    }
    return matched;
  } finally {
    await output.close();
    if (!matched) {
      await fs.rm(destination, { force: true });
    }
  }
}

/** Retained trees and archives supply bytes, never an inventory or an installation receipt. */
export async function assembleNodeWorkerBundle(params: {
  bundlesRoot: string;
  packageRoots: readonly string[];
  destination: string;
  archivePath: string;
  bundleHash: string;
  signal?: AbortSignal;
  download: (
    destination: string,
    representation: WorkerBundleRepresentation,
  ) => Promise<"archive" | "representation">;
}): Promise<"assembled" | "archive" | undefined> {
  const retained: Root[] = [];
  const archives: { root: Root; relative: string }[] = [];
  for (const entry of await fs.readdir(params.bundlesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/u.test(entry.name)) {
      continue;
    }
    try {
      retained.push(
        await fsSafeRoot(path.join(params.bundlesRoot, entry.name), { symlinks: "reject" }),
      );
    } catch (error) {
      if (!(error instanceof FsSafeError) && !isMissingPathError(error)) {
        throw error;
      }
    }
  }
  for (const packageRoot of params.packageRoots) {
    try {
      const root = await fsSafeRoot(packageRoot);
      const directory = await root.resolve("worker-artifacts");
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.isFile() && /^[a-f0-9]{64}\.tgz$/u.test(entry.name)) {
          archives.push({ root, relative: `worker-artifacts/${entry.name}` });
        }
      }
    } catch (error) {
      if (
        !(error instanceof FsSafeError) &&
        !isMissingPathError(error) &&
        !hasErrnoCode(error, "EACCES") &&
        !hasErrnoCode(error, "EPERM")
      ) {
        throw error;
      }
    }
  }
  if (!retained.length && !archives.length) {
    return undefined;
  }
  // Older Gateways can return the pinned complete archive for this representation request.
  if ((await params.download(params.archivePath, { kind: "manifest" })) === "archive") {
    return "archive";
  }
  const inventory: unknown = JSON.parse(
    gunzipSync(await fs.readFile(params.archivePath), {
      maxOutputLength: 64 * 1024 * 1024,
    }).toString(),
  );
  await fs.rm(params.archivePath);
  if (!Array.isArray(inventory) || inventory.length > limits.maxEntries) {
    throw new Error("Worker bundle file inventory cannot be read. Rebuild the Gateway.");
  }
  const paths = new Set<string>();
  let expanded = 0;
  const manifest: WorkerBundleHashEntry[] = inventory.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      typeof entry.path !== "string" ||
      !entry.path ||
      entry.path.length > 1024 ||
      entry.path.split("/").length > 64 ||
      entry.path.startsWith("/") ||
      /[\\\0\r\n]/u.test(entry.path) ||
      entry.path.split("/").some((part) => !part || part === "." || part === "..") ||
      paths.has(entry.path) ||
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      typeof entry.mode !== "number" ||
      !Number.isSafeInteger(entry.mode) ||
      entry.mode < 0 ||
      entry.mode > 0o777 ||
      typeof entry.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(entry.sha256)
    ) {
      throw new Error("Worker bundle file inventory contains unsafe entries. Rebuild the Gateway.");
    }
    paths.add(entry.path);
    expanded += entry.size;
    return { path: entry.path, mode: entry.mode, size: entry.size, sha256: entry.sha256 };
  });
  const sort = (entries: WorkerBundleHashEntry[]) =>
    entries.toSorted((a, b) => compareWorkerBundlePaths(a.path, b.path));
  if (
    expanded > limits.maxExpandedBytes ||
    hashWorkerBundleManifest(sort(manifest)) !== params.bundleHash
  ) {
    throw new Error("Worker bundle inventory differs from its pinned digest. Rebuild the Gateway.");
  }
  await fs.mkdir(params.destination, { mode: 0o700 });
  const missing = new Map(manifest.map((entry) => [entry.path, entry]));
  for (let start = 0; start < manifest.length; start += 8) {
    const outcomes = await Promise.allSettled(
      manifest.slice(start, start + 8).map(async (entry) => {
        params.signal?.throwIfAborted();
        const destination = path.join(params.destination, entry.path);
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        for (const source of retained) {
          let input;
          try {
            input = await source.open(path.join(source.rootReal, entry.path), {
              symlinks: "reject",
              hardlinks: "allow",
            });
          } catch (error) {
            if (error instanceof FsSafeError) {
              continue;
            }
            throw error;
          }
          try {
            if (
              input.stat.size === entry.size &&
              (await copyVerifiedFile(
                input.handle.createReadStream({ autoClose: false, signal: params.signal }),
                destination,
                entry,
                params.signal,
              ))
            ) {
              missing.delete(entry.path);
              return;
            }
          } finally {
            await input.handle.close();
          }
        }
      }),
    );
    const failure = outcomes.find((outcome) => outcome.status === "rejected");
    if (failure) {
      throw failure.reason;
    }
  }
  for (const archive of archives) {
    if (!missing.size) {
      break;
    }
    let opened;
    let copyError: Error | undefined;
    try {
      opened = await archive.root.open(archive.relative, {
        symlinks: "reject",
        hardlinks: "allow",
      });
      if (opened.stat.size > MAX_WORKER_BUNDLE_ARCHIVE_BYTES) {
        continue;
      }
      let count = 0;
      let expandedBytes = 0;
      await tar.list({
        input: opened.handle.createReadStream({ autoClose: false, signal: params.signal }),
        strict: true,
        maxDecompressionRatio: 64,
        async onEntry(entry) {
          params.signal?.throwIfAborted();
          expandedBytes += entry.size;
          if (++count > limits.maxEntries || expandedBytes > limits.maxExpandedBytes) {
            throw new Error("Retained worker archive exceeds its limits");
          }
          const expected = missing.get(entry.path);
          if (expected && entry.type === "File" && entry.size === expected.size) {
            try {
              if (
                await copyVerifiedFile(
                  entry.body,
                  path.join(params.destination, expected.path),
                  expected,
                  params.signal,
                )
              ) {
                missing.delete(expected.path);
              }
            } catch (error) {
              copyError = error instanceof Error ? error : new Error(String(error));
              throw copyError;
            }
          } else {
            for await (const chunk of entry.body) {
              void chunk;
            }
          }
        },
      });
    } catch {
      params.signal?.throwIfAborted();
      if (copyError) {
        throw copyError;
      }
      // A damaged optional archive supplies only the individual bytes already verified above.
    } finally {
      await opened?.handle.close();
    }
  }
  if (missing.size) {
    const selection = Buffer.alloc(Math.ceil(manifest.length / 8));
    manifest.forEach((entry, index) => {
      if (missing.has(entry.path)) {
        selection[index >> 3]! |= 1 << (index & 7);
      }
    });
    await params.download(params.archivePath, { kind: "files", selection });
    // The pinned inventory already owns names and digests; verify bytes while writing once.
    const copies: Promise<void>[] = [];
    const settleCopies = async () => {
      const outcomes = await Promise.allSettled(copies);
      copies.length = 0;
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (failure) {
        throw failure.reason;
      }
    };
    try {
      await tar.list({
        input: createReadStream(params.archivePath, { signal: params.signal }),
        strict: true,
        maxDecompressionRatio: 64,
        async onEntry(entry) {
          params.signal?.throwIfAborted();
          const expected = missing.get(entry.path);
          const mode = process.platform === "win32" ? WORKER_BUNDLE_ARTIFACT_MODE : entry.mode;
          if (
            !expected ||
            entry.type !== "File" ||
            entry.size !== expected.size ||
            mode !== expected.mode
          ) {
            throw new Error("Worker bundle archive manifest does not match its expected hash");
          }
          // Buffer at most eight small bodies (2 MiB); stream large entries without buffering.
          const small = expected.size <= 256 * 1024;
          if (!small) {
            await settleCopies();
          }
          const source = small ? await buffer(entry.body) : entry.body;
          const copy = copyVerifiedFile(
            source,
            path.join(params.destination, expected.path),
            expected,
            params.signal,
          ).then((matched) => {
            if (!matched) {
              throw new Error("Worker bundle archive manifest does not match its expected hash");
            }
          });
          copies.push(copy);
          void copy.catch(() => undefined);
          if (!small || copies.length === 8) {
            await settleCopies();
          }
          missing.delete(entry.path);
        },
      });
    } finally {
      // No staged writer may outlive failure cleanup or atomic publication.
      await settleCopies();
    }
    if (missing.size) {
      throw new Error("Worker bundle archive manifest does not match its expected hash");
    }
  }
  // Every staged byte now matches the pinned manifest; the caller atomically publishes this tree.
  params.signal?.throwIfAborted();
  return "assembled";
}
