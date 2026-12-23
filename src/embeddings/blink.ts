import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, openSync, readSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { ignoreMissingPath } from "../infra/errno.js";
import { withFileLock } from "../infra/file-lock.js";
import { loadTokenizer } from "./blink-tokenizer.js";

const repository = "minishlab/blink-multilingual-64M-int8";
export const revision = "6221f95907a4522e78e9e7663ec65bf86edcffa7";
export const model = repository + "@" + revision;
export const dimensions = 256;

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
) {
  signal?.throwIfAborted();
  const path = join(dir, name);
  if (await verified(path, digest)) {
    return path;
  }
  return withFileLock(
    path,
    {
      stale: 120000,
      staleRecovery: "remove-if-definitely-stale",
      retries: { retries: 900, factor: 1.5, minTimeout: 100, maxTimeout: 1000 },
    },
    async () => {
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
          const response = await fetch(
            `https://huggingface.co/${repository}/resolve/${revision}/${name}`,
            { signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal },
          );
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
    },
  );
}

export async function prepareModel(cache: string, signal: AbortSignal) {
  const dir = join(cache, revision);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await Promise.all([
    ensureAsset(
      dir,
      "tokenizer.json",
      "ef35c27d219591f17dede1e0c14f4c5b9ccf5240faad4b1bb24bcbf51470b97d",
      12 * 1024 * 1024,
      signal,
    ),
    ensureAsset(
      dir,
      "model.safetensors",
      "728507cfe6788644c6186c18d883c3804468cd14fa317d938a596c12b34df88d",
      64000088,
      signal,
    ),
  ]);
  return dir;
}

export function load(dir: string) {
  const encode = loadTokenizer(join(dir, "tokenizer.json"));
  const fd = openSync(join(dir, "model.safetensors"), "r");
  const row = new Int8Array(dimensions);
  return (text: string) => {
    const summed = new Float32Array(dimensions);
    const ids = encode(text).filter((id) => id !== 1);
    if (ids.length > 512) {
      ids.splice(511, ids.length - 512);
    }
    for (const id of ids) {
      if (
        id < 0 ||
        id >= 250000 ||
        readSync(fd, row, 0, dimensions, 88 + id * dimensions) !== dimensions
      ) {
        throw new Error("Invalid Blink row");
      }
      for (let i = 0; i < dimensions; i++) {
        summed[i] = summed[i]! + row[i]!;
      }
    }
    const length = Math.hypot(...summed) || 1;
    return summed.map((x) => x / length);
  };
}
