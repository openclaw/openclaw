import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { constants, createGzip, createZstdCompress } from "node:zlib";
import * as tar from "tar/raw";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import {
  WORKER_BUNDLE_ARTIFACT_MODE,
  type WorkerBundleHashEntry,
} from "../../shared/worker-bundle-hash.js";
import { DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS } from "../../shared/worker-bundle-limits.js";

/** A request-private representation of the already admitted, immutable archive. */
export async function prepareArtifactDelta(
  source: { handle: FileHandle; bytes: number; sha256: string },
  selection: Buffer | undefined,
  signal: AbortSignal,
  compression: "gzip" | "zstd" = "gzip",
) {
  const directory = await fs.mkdtemp(
    path.join(resolvePreferredOpenClawTmpDir(), "artifact-delta-"),
  );
  const file = path.join(directory, "body");
  const manifest: WorkerBundleHashEntry[] = [];
  const pack = selection
    ? new tar.Pack({ portable: true, noMtime: true, strict: true })
    : undefined;
  const output = pack
    ? pipeline(
        pack,
        compression === "zstd"
          ? createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: 6 } })
          : createGzip(),
        createWriteStream(file, { flags: "wx", mode: 0o600 }),
        { signal },
      )
    : undefined;
  void output?.catch(() => undefined);
  const archiveHash = createHash("sha256");
  const input = source.handle.createReadStream({ start: 0, autoClose: false, signal });
  let expanded = 0;
  let bytes = 0;
  let count = 0;
  async function* archive() {
    for await (const chunk of input) {
      bytes += chunk.length;
      archiveHash.update(chunk);
      yield chunk;
    }
  }
  try {
    await tar.list({
      input: archive(),
      strict: true,
      maxDecompressionRatio: 64,
      async onEntry(entry) {
        signal.throwIfAborted();
        expanded += entry.size;
        if (
          entry.type !== "File" ||
          entry.mode === undefined ||
          ++count > DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS.maxEntries ||
          expanded > DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS.maxExpandedBytes
        ) {
          throw new Error("Invalid artifact file inventory; rebuild the Gateway");
        }
        const selected = selection && selection[(count - 1) >> 3]! & (1 << ((count - 1) & 7));
        const hash = createHash("sha256");
        let consumed!: () => void;
        const done = new Promise<void>((resolve) => {
          consumed = resolve;
        });
        async function* body() {
          for await (const chunk of entry.body) {
            hash.update(chunk);
            yield chunk;
          }
          consumed();
        }
        const bodyStream = body();
        if (selected && pack) {
          pack.add(
            new tar.WriteEntry(
              { path: entry.path, size: entry.size, mode: entry.mode, type: "File" },
              bodyStream,
            ),
          );
          if (!entry.size) {
            for await (const chunk of bodyStream) {
              void chunk;
            }
          }
          await Promise.race([done, output]);
        } else {
          for await (const chunk of bodyStream) {
            void chunk;
          }
        }
        manifest.push({
          path: entry.path,
          size: entry.size,
          mode: process.platform === "win32" ? WORKER_BUNDLE_ARTIFACT_MODE : entry.mode,
          sha256: hash.digest("hex"),
        });
      },
    });
    if (bytes !== source.bytes || archiveHash.digest("hex") !== source.sha256) {
      throw new Error("Artifact archive failed integrity verification; rebuild the Gateway");
    }
    if (pack) {
      pack.end();
      await output;
    } else {
      await pipeline(
        [Buffer.from(JSON.stringify(manifest))],
        createGzip(),
        createWriteStream(file, { flags: "wx", mode: 0o600 }),
        { signal },
      );
    }
    const hash = createHash("sha256");
    const handle = await fs.open(file, "r");
    try {
      for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
        hash.update(chunk);
      }
      return {
        handle,
        bytes: (await handle.stat()).size,
        sha256: hash.digest("hex"),
        dispose: () => fs.rm(directory, { recursive: true, force: true }),
      };
    } catch (error) {
      await handle.close();
      throw error;
    }
  } catch (error) {
    await pack?.return().catch(() => undefined);
    await output?.catch(() => undefined);
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  } finally {
    input.destroy();
  }
}
