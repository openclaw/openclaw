import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { gunzipSync, gzipSync } from "node:zlib";
import { readBoundedRegularFile } from "./actions-artifact-archive.mjs";
import { isBundledDevelopmentFile } from "./bundled-development-files.mjs";

// pnpm packs the real dependency tree. Trim the disposable archive, never the workspace.
export function trimBundledDevelopmentFiles(path, maxBytes = 192 * 1024 * 1024) {
  const packed = readBoundedRegularFile(path, { label: path, maxBytes });
  const limits = { maxOutputLength: 512 * 1024 * 1024 };
  const tar = gunzipSync(packed, limits);
  // Keep metadata-only harness commands usable without installed dependencies.
  const require = createRequire(import.meta.url);
  const { Parser } = require("tar/raw");
  const parser = new Parser({ strict: true });
  parser.push(tar);
  parser.end();
  const seen = new Set();
  const candidates = [];
  let listed;
  let entryStart = 0;
  for (let event = parser.next(); event; event = parser.next()) {
    if (event.type !== "entry") {
      continue;
    }
    const { path: name, type, size, ignore } = event.entry;
    if (ignore || seen.has(name)) {
      throw new Error(`Unsupported or duplicate tar entry: ${name}`);
    }
    seen.add(name);
    // offset points at the body; include any preceding PAX/long-name headers with this file.
    const end = parser.offset + Math.ceil(size / 512) * 512;
    if (type === "File" && name.startsWith("package/")) {
      const file = name.slice("package/".length);
      if (file === "dist/bundled-content-inventory.json") {
        const inventory = JSON.parse(tar.toString("utf8", parser.offset, parser.offset + size));
        listed = new Set(inventory.map((entry) => entry.path));
      } else if (isBundledDevelopmentFile(file)) {
        candidates.push({ file, start: entryStart, end });
      }
    }
    entryStart = end;
  }
  if (!listed) {
    return;
  }
  const retained = [];
  let cursor = 0;
  for (const { file, start, end } of candidates) {
    if (!listed.has(file)) {
      retained.push(tar.subarray(cursor, start));
      cursor = end;
    }
  }
  if (!cursor) {
    return;
  }
  const expected = Buffer.concat([...retained, tar.subarray(cursor)]);
  const optimized = gzipSync(expected);
  if (!gunzipSync(optimized, limits).equals(expected)) {
    throw new Error(`Recompression changed core tarball entries in ${path}`);
  }
  const { replaceFileAtomicSync } = require("@openclaw/fs-safe/atomic");
  replaceFileAtomicSync({
    filePath: path,
    content: optimized,
    mode: lstatSync(path).mode & 0o777,
    dirMode: "preserve",
  });
}
