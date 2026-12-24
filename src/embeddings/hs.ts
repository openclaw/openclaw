import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { extractArchive } from "../infra/archive.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { withFileLock } from "../infra/file-lock.js";

const lock = {
  stale: 120000,
  staleRecovery: "remove-if-definitely-stale",
  retries: { retries: 900, factor: 1.5, minTimeout: 100, maxTimeout: 1000 },
} as const;
const repository = "hindsight-ai/hs-embed-1";
export const revision = "241c31fa81801ed1fedc5370a008b89d8ccba025";
export const model = repository + "@" + revision;

async function verified(path: string, expected: string) {
  const hash = createHash("sha256");
  try {
    for await (const bytes of createReadStream(path)) {
      hash.update(bytes);
    }
    return hash.digest("hex") === expected;
  } catch (error) {
    ignoreMissingPath(error);
    return false;
  }
}

export async function ensureAsset(
  dir: string,
  name: string,
  digest: string,
  maxBytes: number,
  signal?: AbortSignal,
  url = `https://huggingface.co/${repository}/resolve/${revision}/${name}`,
) {
  signal?.throwIfAborted();
  const path = join(dir, name);
  if (await verified(path, digest)) {
    return path;
  }
  return withFileLock(path, lock, async () => {
    if (await verified(path, digest)) {
      return path;
    }
    const tmp = path + ".part";
    await rm(tmp, { force: true });
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const controller = new AbortController();
      const stalled = setTimeout(() => controller.abort(), 90_000);
      try {
        const response = await fetch(url, {
          signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`Model download failed (HTTP ${response.status})`);
        }
        const hash = createHash("sha256");
        let size = 0;
        await pipeline(
          response.body,
          async function* (source) {
            for await (const chunk of source) {
              stalled.refresh();
              size += chunk.length;
              if (size > maxBytes) {
                throw new Error("Unexpected model file size");
              }
              hash.update(chunk);
              yield chunk;
            }
          },
          createWriteStream(tmp, { flags: "wx", mode: 0o600 }),
        );
        if (hash.digest("hex") !== digest) {
          throw new Error("Incorrect model digest");
        }
        signal?.throwIfAborted();
        await rename(tmp, path);
        return path;
      } catch (error) {
        await rm(tmp, { force: true });
        if (attempt) {
          throw error;
        }
      } finally {
        clearTimeout(stalled);
      }
    }
  });
}

const runtime = [
  [
    "@huggingface/tokenizers",
    "0.2.0",
    "2800014c83b8186b2e4210c20672f1fb65a12cef85d7e95e0f2003e022611b4a",
    87011,
  ],
  [
    "onnxruntime-common",
    "1.31.1",
    "967acac0c2a22122461e526aeda07305da7289d94f276920d8a6919483f07bfc",
    72322,
  ],
  [
    "onnxruntime-node",
    "1.31.1",
    "d7a3de2b1bba92614abc74af909cc0ba4f4dd5347735418794edeb58cfef2d22",
    115391311,
  ],
] as const;

const platform = process.platform + "/" + process.arch;
const fingerprints: Record<string, string> = {
  "darwin/arm64": "987541036b50bb42b24d03a9bc57bae95b81e349f6131ea238c2d322d429faf7",
  "linux/x64": "d02c3ea17c4ecab00251d3cfe7ecccfa78b7820581f3afbefe49e5b5e1cbf7ea",
  "linux/arm64": "b4390c535a5bdb7e82d86f606f3386d75fc340cc9ababa99fac05895e616c064",
  "win32/arm64": "08f1b896b2191ed0f933840c9d61ee7cb231805d46a83ffb44a552e684a85665",
  "win32/x64": "01bd517fcc758a40f8b8c94e2e591f45716a0c2238edd7f9f1b568aea4bd57d7",
};

async function verifyRuntime(root: string) {
  const paths: string[] = [];
  for (const { relativePath, dirent } of await listDirectoryTreeStrict(root)) {
    if (dirent.isDirectory()) {
      continue;
    }
    if (!dirent.isFile()) {
      return false;
    }
    paths.push(relativePath.split(sep).join("/"));
  }
  const digest = createHash("sha256");
  for (const file of paths.toSorted()) {
    const sum = createHash("sha256");
    for await (const bytes of createReadStream(join(root, file))) {
      sum.update(bytes);
    }
    digest.update(file + "\0" + sum.digest("hex"));
  }
  return digest.digest("hex") === fingerprints[platform];
}

async function prepareRuntime(dir: string, signal: AbortSignal) {
  const dest = join(dir, "node_modules");
  await withFileLock(dest, lock, async () => {
    if (existsSync(dest) && (await verifyRuntime(dest))) {
      return;
    }
    signal.throwIfAborted();
    await rm(dest, { recursive: true, force: true });
    const staging = dest + ".part";
    await rm(staging, { recursive: true, force: true });
    for (const [name, version, digest, size] of runtime) {
      const archive = name.split("/").at(-1) + "-" + version + ".tgz";
      const archivePath = await ensureAsset(
        dir,
        archive,
        digest,
        size,
        signal,
        `https://registry.npmjs.org/${name}/-/${archive}`,
      );
      const destDir = join(staging, name);
      await mkdir(destDir, { recursive: true, mode: 0o700 });
      await extractArchive({
        archivePath,
        destDir,
        stripComponents: 1,
        kind: "tar",
        tarGzip: true,
        durable: false,
        timeoutMs: 90000,
        limits: { maxExtractedBytes: 512 * 1024 * 1024, maxEntryBytes: 128 * 1024 * 1024 },
        onFiltered: "skip-entry",
        entryFilter: ({ path }) =>
          path.includes("bin/napi-v6/") && !path.includes(`bin/napi-v6/${platform}/`)
            ? "skip"
            : "extract",
      });
      await rm(archivePath);
    }
    signal.throwIfAborted();
    if (!(await verifyRuntime(staging))) {
      throw new Error("Incomplete ONNX runtime");
    }
    await rename(staging, dest);
  });
}

export async function prepareModel(cache: string, signal: AbortSignal) {
  if (!fingerprints[platform]) {
    throw new Error("Unsupported ONNX platform");
  }
  const dir = join(cache, revision, process.platform + "-" + process.arch);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await Promise.all([
    ensureAsset(
      dir,
      "tokenizer.json",
      "f34b44a6dc8a0eef651bfa10e8325057530152606a69d9c3b6ae02efb1558f0a",
      34363286,
      signal,
    ),
    ensureAsset(
      dir,
      "model.onnx",
      "ad880bb19889113774d139ca02c20d4eeda936ebefb3e0d647492b20968ce432",
      152245964,
      signal,
      `https://huggingface.co/${repository}/resolve/${revision}/onnx/model.onnx`,
    ),
    prepareRuntime(dir, signal),
  ]);
  return dir;
}
