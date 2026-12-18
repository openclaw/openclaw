import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { assertNoSymlinkParents } from "@openclaw/fs-safe/advanced";
import { replaceFileAtomic } from "@openclaw/fs-safe/atomic";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import * as contract from "../../scripts/lib/package-dist-inventory-contract.mts";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveZstdCodec } from "../infra/zstd-codec.js";

export async function restoreBundledFiles(rootDir: string): Promise<number> {
  const read = (name: string) => fs.readFile(path.join(rootDir, name));
  const optional = (name: string) => read(name).catch(ignoreMissingPath);
  const index = await optional(contract.PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH);
  const files: { path: string; sha256: string }[] = JSON.parse(index?.toString() ?? "[]");
  const seen = new Set<string>();
  for (const { path: name } of files) {
    const invalid = /[\\:\0]|\/\.{0,2}(?:\/|$)/u.test(name);
    if (!name.startsWith("node_modules/") || invalid || seen.has(name)) {
      throw new Error("Invalid bundled file path: " + name);
    }
    seen.add(name);
  }
  const digest = (name: string) => read(name).then(sha256Hex, () => null);
  const hashes = await Promise.all(files.map((file) => digest(file.path)));
  const changed = files.map((file, i) => hashes[i] === null || file.sha256 !== hashes[i]);
  if (!changed.some(Boolean)) {
    return 0;
  }
  const packed = await optional(contract.PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH);
  const maxOutputLength = contract.BUNDLED_REPAIR_MAX_BYTES;
  const data = packed && resolveZstdCodec().decompress(packed, maxOutputLength);
  let legacy: Record<string, { base64: string; mode: number }> = {};
  if (!data) {
    const gzip = await read(contract.LEGACY_PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH);
    legacy = JSON.parse(gunzipSync(gzip, { maxOutputLength }).toString());
  }
  const replacements = [];
  let offset = 0;
  const messagePrefix = "Bundled repair destination";
  for (const [i, { path: name, sha256 }] of files.entries()) {
    const entry = legacy[name];
    const rawMode = data ? data.readUInt16LE(offset + 4) : entry?.mode;
    let content;
    if (data) {
      const size = data.readUInt32LE(offset);
      offset += contract.BUNDLED_REPAIR_HEADER_BYTES;
      content = data.subarray(offset, offset + size);
      offset += size;
    } else if (typeof entry?.base64 === "string") {
      content = Buffer.from(entry.base64, "base64");
    }
    if (changed[i]) {
      const mode = asSafeIntegerInRange(rawMode, { min: 0, max: 0o777 });
      if (!content || mode === undefined || sha256Hex(content) !== sha256) {
        throw new Error("the bundled repair payload does not match " + name);
      }
      const targetPath = path.join(rootDir, name);
      await assertNoSymlinkParents({ rootDir, targetPath, allowMissing: true, messagePrefix });
      replacements.push({ filePath: targetPath, content, mode });
    }
  }
  if (data && offset !== data.length) {
    throw new Error("Unexpected bundled repair payload length");
  }
  for (const file of replacements) {
    await fs.mkdir(path.dirname(file.filePath), { recursive: true });
    await replaceFileAtomic({ ...file, dirMode: "preserve" });
  }
  return replacements.length;
}
