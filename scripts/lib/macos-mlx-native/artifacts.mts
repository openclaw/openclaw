import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { types } from "node:util";

export type Facts = Record<string, unknown>;
export function object(value: unknown, message = "Expected a JSON object"): Facts {
  assert(value && typeof value === "object" && !Array.isArray(value), message);
  return value as Facts;
}

export function parseObject(data: string | Buffer, message?: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      typeof data === "string" ? data : new TextDecoder("utf-8", { fatal: true }).decode(data),
    );
  } catch {
    throw new Error(message ?? "invalid JSON object");
  }
  return object(parsed, message);
}

export function sha256(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function gitBlob(bytes: Buffer) {
  return createHash("sha1")
    .update("blob " + bytes.length + "\0")
    .update(bytes)
    .digest("hex");
}

export function digest(file: string) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const block = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, block, 0, block.length, null);
      if (!n) {
        return hash.digest("hex");
      }
      hash.update(block.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
}

export const model = "mlx-community/Soprano-80M-bf16";
export const revision = "b7da048eff3dfd556409a44b78b9c61a9dd4ccfa";
export const configUrl =
  "https://huggingface.co/" + model + "/resolve/" + revision + "/config.json";
export const modelPins: Readonly<Record<string, readonly [number, string]>> = {
  "config.json": [680, "cfaff3fd177b291ecc244a181dceaa2168ef373a"],
  "model.safetensors": [
    217333883,
    "95e42d42bc879213d49d940e0884024eb153fb6daccf2229864cca0fbbbb268a",
  ],
  "model.safetensors.index.json": [20898, "339bb569f743d59229c4efa7191b57b6e8d9d93d"],
  "special_tokens_map.json": [158, "c17f7dea55ee6007de7886fc804602a15bcefe44"],
  "tokenizer.json": [1792331, "6b6ffca6f6732bd67cfeb7a6de883884d5ecc054"],
  "tokenizer_config.json": [1494887, "aa19994c965569c529847a4c6c92e07f1eae0fe7"],
};
export const modelDirectory = (hub: string) => path.join(hub, "mlx-audio", model.replace("/", "_"));
export const malformedConfig = Buffer.from("{ malformed config");
export const configBlob = modelPins["config.json"]![1];
export const stable = "847611dcaa3bf0e2783335f961dd1fd0580e4d9f";
export const bad = "6d3c68afc27ba52972a76deb2cee0e483d6e1b4f";

function inside(root: string, file: string) {
  const target = fs.realpathSync(file);
  assert(target === root || target.startsWith(root + path.sep), "cache entry escapes owned root");
}

function walkCache(root: string, mode: "measure" | "inventory", visit: (file: string) => void) {
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const ordered =
      mode === "inventory"
        ? entries.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        : entries;
    for (const entry of ordered) {
      const file = path.join(dir, entry.name);
      try {
        inside(root, file);
        visit(file);
        if (entry.isDirectory()) {
          walk(file);
        }
      } catch (error) {
        if (
          mode !== "measure" ||
          !types.isNativeError(error) ||
          !("code" in error) ||
          error.code !== "ENOENT" ||
          fs.lstatSync(file, { throwIfNoEntry: false })
        ) {
          throw error;
        }
      }
    }
  };
  walk(root);
}

type Entry = {
  path: string;
  mode: number;
  type: "symlink" | "directory" | "file";
  bytes: number;
  sha256: string | null;
  target?: string;
};
export type Inventory = { population: string; entries: Entry[]; sha256: string };

function inventoryDigest(rows: Entry[]) {
  const encode = (value: unknown) =>
    JSON.stringify(value).replace(
      /[^\x20-\x7e]/g,
      (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
    );
  const objects = rows.map(
    (row) =>
      "{" +
      Object.keys(row)
        .toSorted()
        .map((k) => encode(k) + ": " + encode(row[k as keyof Entry]))
        .join(", ") +
      "}",
  );
  return sha256("[" + objects.join(", ") + "]");
}

export class ModelCache {
  readonly root: string;
  readonly inventories: Record<string, Inventory> = {};
  readonly retired: string[] = [];
  readonly consumers = new Map<string, Set<{ joined(): boolean }>>();
  readonly result: Facts;
  readonly pins: typeof modelPins;
  constructor(scratch: string, result: Facts, pins = modelPins) {
    const root = path.join(scratch, "model-caches");
    fs.mkdirSync(root);
    this.root = fs.realpathSync(root);
    this.result = result;
    this.pins = pins;
  }

  measure() {
    let total = 0;
    walkCache(this.root, "measure", (file) => {
      const info = fs.statSync(file);
      if (info.isFile()) {
        total += info.size;
      }
      assert(total <= 2 * 1024 ** 3, "model cache exceeded 2 GiB");
    });
    this.result.maxCacheBytes = Math.max(Number(this.result.maxCacheBytes ?? 0), total);
  }

  verify(root: string) {
    const files: Facts = {};
    for (const [name, [size, expected]] of Object.entries(this.pins)) {
      const file = path.join(root, name);
      inside(this.root, file);
      const stat = fs.statSync(file);
      assert(stat.isFile() && stat.size === size, "model file size mismatch: " + name);
      const weights = name === "model.safetensors";
      const hash = weights ? digest(file) : gitBlob(fs.readFileSync(file));
      assert(hash === expected, "model file identity mismatch: " + name);
      files[name] = { bytes: size, digest: hash, algorithm: weights ? "sha256" : "git-blob-sha1" };
    }
    return files;
  }

  assertPopulation(hub: string) {
    assert(
      path.dirname(hub) === this.root &&
        fs.lstatSync(hub).isDirectory() &&
        fs.realpathSync(hub) === hub,
      "not an owned cache population",
    );
  }

  inventory(name: string, hub: string): Inventory {
    this.assertPopulation(hub);
    const rows: Entry[] = [];
    walkCache(hub, "inventory", (file) => {
      assert(rows.length < 512, "oversized cache inventory");
      const info = fs.lstatSync(file);
      assert(
        info.isDirectory() || info.isSymbolicLink() || info.isFile(),
        "unsupported cache inventory entry",
      );
      const target = info.isSymbolicLink() ? fs.readlinkSync(file) : undefined;
      assert(target === undefined || !path.isAbsolute(target), "absolute cache symlink");
      const stat = fs.statSync(file);
      assert(stat.isDirectory() || stat.isFile(), "unsupported cache target");
      const entry: Entry = {
        path: path.relative(hub, file),
        mode: info.mode & 0o7777,
        type: target !== undefined ? "symlink" : info.isDirectory() ? "directory" : "file",
        bytes: stat.isDirectory() ? 0 : info.size,
        sha256: stat.isFile() ? digest(file) : null,
      };
      if (target !== undefined) {
        entry.target = target;
      }
      rows.push(entry);
    });
    assert(rows.length, "empty cache inventory");
    this.measure();
    const result = { population: path.basename(hub), entries: rows, sha256: inventoryDigest(rows) };
    this.inventories[name] = result;
    this.result.cacheInventories = this.inventories;
    return result;
  }

  track(hub: string, child: { joined(): boolean }) {
    this.assertPopulation(hub);
    const consumers = this.consumers.get(hub) ?? new Set();
    consumers.add(child);
    this.consumers.set(hub, consumers);
  }

  retire(hub: string) {
    this.assertPopulation(hub);
    for (const child of this.consumers.get(hub) ?? []) {
      assert(child.joined(), "cache population still has an unjoined consumer");
    }
    fs.rmSync(hub, { recursive: true });
    this.retired.push(path.basename(hub));
    this.result.retiredCachePopulations = this.retired;
  }
}
