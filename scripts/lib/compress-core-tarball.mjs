import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { readBoundedRegularFile } from "./actions-artifact-archive.mjs";
import { isBundledDevelopmentFile } from "./bundled-development-files.mjs";

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function coreTarInventory(tar, ranges) {
  const { Parser } = createRequire(import.meta.url)("tar/raw");
  const parser = new Parser({ strict: true });
  parser.push(tar);
  parser.end();
  const entries = new Map();
  let start = 0;
  for (let event = parser.next(); event; event = parser.next()) {
    if (event.type !== "entry") {
      continue;
    }
    const { path, type, mode, size, linkpath, ignore } = event.entry;
    if (ignore) {
      throw new Error(`Unsupported tar entry: ${path}`);
    }
    if (entries.has(path)) {
      throw new Error(`Duplicate tar entry: ${path}`);
    }
    // Keep preceding PAX and long-name headers with the entry they describe.
    const end = parser.offset + Math.ceil(size / 512) * 512;
    ranges?.set(path, { start, body: parser.offset, end });
    start = end;
    const sha256 = hash(tar.subarray(parser.offset, parser.offset + size));
    entries.set(path, { type, mode, size, linkpath, sha256 });
  }
  return entries;
}

// pnpm packs files in name order with its default gzip. Placing identical files next to each
// other lets gzip store the repeats almost for free. Entries move whole, so contents never change.
export function compressCoreTarball(path, tarballName, gzip) {
  const packed = readBoundedRegularFile(path, { label: tarballName, maxBytes: 192 * 1024 * 1024 });
  const limits = { maxOutputLength: 512 * 1024 * 1024 };
  const tar = gunzipSync(packed, limits);
  const ranges = new Map();
  const expected = coreTarInventory(tar, ranges);
  const inventoryPath = "package/dist/bundled-content-inventory.json";
  const inventory = expected.get(inventoryPath);
  const originalSize = expected.size;
  if (inventory?.type === "File") {
    if (inventory.size > 1024 * 1024) {
      throw new Error(`Oversized bundled inventory in ${tarballName}`);
    }
    const { body } = ranges.get(inventoryPath);
    const files = JSON.parse(tar.toString("utf8", body, body + inventory.size));
    // Older release branches still require listed files for offline repair.
    const listed = new Set(files.map((file) => `package/${file.path}`));
    for (const [name, entry] of expected) {
      if (
        entry.type === "File" &&
        name.startsWith("package/") &&
        isBundledDevelopmentFile(name.slice("package/".length)) &&
        !listed.has(name)
      ) {
        expected.delete(name);
      }
    }
  }
  const trimmed = expected.size !== originalSize;
  // Docker only needs trimming, not the release compression pass.
  if (!gzip && !trimmed) {
    return;
  }
  const groups = new Map();
  let trailer = 0;
  for (const [name, { start, end }] of ranges) {
    trailer = end;
    const entry = expected.get(name);
    if (!entry) {
      continue;
    }
    const key = gzip && entry.type === "File" ? entry.sha256 : `entry ${end}`;
    const group = groups.get(key) ?? [];
    group.push(tar.subarray(start, end));
    groups.set(key, group);
  }
  const ordered = Buffer.concat([...[...groups.values()].flat(), tar.subarray(trailer)]);
  const optimized = gzip ? gzip(ordered) : gzipSync(ordered);
  if (!trimmed && optimized.length >= packed.length) {
    return;
  }
  const verified = gunzipSync(optimized, limits);
  if (!isDeepStrictEqual(expected, coreTarInventory(verified)) || !verified.equals(ordered)) {
    throw new Error(`Recompression changed core tarball entries in ${tarballName}`);
  }
  const { replaceFileAtomicSync } = createRequire(import.meta.url)("@openclaw/fs-safe/atomic");
  replaceFileAtomicSync({
    filePath: path,
    content: optimized,
    mode: lstatSync(path).mode & 0o777,
    dirMode: "preserve",
  });
}
