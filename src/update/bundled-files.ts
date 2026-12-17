import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { assertNoSymlinkParents } from "@openclaw/fs-safe/advanced";
import {
  BUNDLED_REPAIR_HEADER_BYTES,
  BUNDLED_REPAIR_MAX_BYTES,
  LEGACY_PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH,
  PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH,
  PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH,
} from "../../scripts/lib/package-dist-inventory-contract.mts";
import { isMissingPathError } from "../infra/errno.js";
import { resolveZstdCodec } from "../infra/zstd-codec.js";

type BundledFile = { path: string; sha256: string };

type RepairEntry = { bytes: Buffer; mode: number };

async function readRepair(
  root: string,
  inventory: BundledFile[],
): Promise<Map<string, RepairEntry>> {
  const packed = await fs
    .readFile(path.join(root, PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH))
    .catch((error: unknown) => {
      if (!isMissingPathError(error)) {
        throw error;
      }
      return undefined;
    });
  const entries = new Map<string, RepairEntry>();
  if (!packed) {
    const legacy: Record<string, { base64: string; mode: number }> = JSON.parse(
      gunzipSync(
        await fs.readFile(path.join(root, LEGACY_PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH)),
        { maxOutputLength: BUNDLED_REPAIR_MAX_BYTES },
      ).toString("utf8"),
    );
    for (const [name, entry] of Object.entries(legacy)) {
      if (typeof entry?.base64 === "string") {
        entries.set(name, { bytes: Buffer.from(entry.base64, "base64"), mode: entry.mode });
      }
    }
    return entries;
  }
  const data = resolveZstdCodec().decompress(packed, BUNDLED_REPAIR_MAX_BYTES);
  let offset = 0;
  for (const file of inventory) {
    const size = data.readUInt32LE(offset);
    const mode = data.readUInt16LE(offset + 4);
    offset += BUNDLED_REPAIR_HEADER_BYTES;
    if (offset + size > data.length) {
      throw new Error("Truncated bundled repair payload at " + file.path);
    }
    entries.set(file.path, { bytes: data.subarray(offset, offset + size), mode });
    offset += size;
  }
  if (offset !== data.length) {
    throw new Error("Unexpected trailing bundled repair data");
  }
  return entries;
}

export async function restoreBundledFiles(root: string): Promise<number> {
  let inventory: BundledFile[];
  try {
    inventory = JSON.parse(
      await fs.readFile(path.join(root, PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH), "utf8"),
    );
  } catch (error) {
    if (isMissingPathError(error)) {
      return 0;
    }
    throw error;
  }
  const seen = new Set<string>();
  for (const file of inventory) {
    if (
      !file.path.startsWith("node_modules/") ||
      /[\\:\0]/u.test(file.path) ||
      file.path.split("/").some((part) => !part || part === "." || part === "..") ||
      seen.has(file.path)
    ) {
      throw new Error("Invalid bundled file path: " + file.path);
    }
    seen.add(file.path);
  }
  const changed = (
    await Promise.all(
      inventory.map(async (file) => {
        const bytes = await fs.readFile(path.join(root, file.path)).catch(() => undefined);
        return bytes && createHash("sha256").update(bytes).digest("hex") === file.sha256
          ? null
          : file;
      }),
    )
  ).filter((file) => file !== null);
  if (!changed.length) {
    return 0;
  }
  const repair = await readRepair(root, inventory);
  const replacements = changed.map((file) => {
    const entry = repair.get(file.path);
    if (
      !entry ||
      !Number.isInteger(entry.mode) ||
      entry.mode < 0 ||
      entry.mode > 0o777 ||
      createHash("sha256").update(entry.bytes).digest("hex") !== file.sha256
    ) {
      throw new Error("the bundled repair payload does not match " + file.path);
    }
    return { target: path.join(root, file.path), ...entry };
  });
  for (const { target } of replacements) {
    await assertNoSymlinkParents({
      rootDir: root,
      targetPath: target,
      allowMissing: true,
      messagePrefix: "Bundled repair destination",
    });
  }
  const work = await fs.mkdtemp(path.join(root, ".bundled-restore-"));
  try {
    for (const [index, { target, bytes, mode }] of replacements.entries()) {
      const temp = path.join(work, String(index));
      await fs.writeFile(temp, bytes, { mode });
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(temp, target);
    }
    return changed.length;
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}
