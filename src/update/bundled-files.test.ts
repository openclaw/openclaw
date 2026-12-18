import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  LEGACY_PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH,
  PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH,
  PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH,
} from "../../scripts/lib/package-dist-inventory-contract.mts";
import { writePackageDistInventory } from "../../scripts/lib/package-dist-inventory.ts";
import { restoreBundledFiles } from "./bundled-files.js";

const INDEX = "node_modules/dep/index.js";
const NATIVE = "node_modules/dep/lib/native.js";
const INDEX_BYTES = "export * from './lib/native.js';\n";
const NATIVE_BYTES = "export const patched = true;\n";
let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-bundled-files-"));
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ bundleDependencies: ["dep"] }),
  );
  await fs.mkdir(path.dirname(path.join(root, NATIVE)), { recursive: true });
  await fs.writeFile(path.join(root, INDEX), INDEX_BYTES);
  await fs.writeFile(path.join(root, NATIVE), NATIVE_BYTES, { mode: 0o755 });
  await writePackageDistInventory(root);
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

it("leaves unpackaged and intact releases alone without reading a repair payload", async () => {
  await fs.rm(path.join(root, PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH));
  await expect(restoreBundledFiles(root)).resolves.toBe(0);
  await fs.rm(path.join(root, PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH));
  await expect(restoreBundledFiles(root)).resolves.toBe(0);
});

it("restores bundled bytes and executable permissions without the original archive", async () => {
  await fs.rm(path.join(root, NATIVE));
  await fs.writeFile(path.join(root, INDEX), "export {};\n");

  await expect(restoreBundledFiles(root)).resolves.toBe(2);
  expect(await fs.readFile(path.join(root, INDEX), "utf8")).toBe(INDEX_BYTES);
  expect(await fs.readFile(path.join(root, NATIVE), "utf8")).toBe(NATIVE_BYTES);
  if (process.platform !== "win32") {
    expect((await fs.stat(path.join(root, NATIVE))).mode & 0o111).toBe(0o111);
  }
  expect((await fs.readdir(root)).toSorted()).toEqual(["dist", "node_modules", "package.json"]);
});

it.each(["bytes", "mode", "truncated", "trailing", "checksum"])(
  "rejects %s damage before applying any replacement",
  async (invalid) => {
    const payload = path.join(root, PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH);
    const packed = await fs.readFile(payload);
    let data = zstdDecompressSync(packed);
    if (invalid === "mode") {
      data.writeUInt16LE(0o1777, 6 + INDEX_BYTES.length + 4);
    } else if (invalid === "truncated") {
      data = data.subarray(0, -1);
    } else if (invalid === "trailing") {
      data = Buffer.concat([data, Buffer.alloc(1)]);
    } else if (invalid === "checksum") {
      packed.writeUInt32LE(0, packed.length - 4);
    } else {
      data.writeUInt8(0, data.length - 1);
    }
    await fs.writeFile(payload, invalid === "checksum" ? packed : zstdCompressSync(data));
    await fs.rm(path.join(root, NATIVE));
    await fs.writeFile(path.join(root, INDEX), "damaged");
    await expect(restoreBundledFiles(root)).rejects.toThrow();
    expect(await fs.readFile(path.join(root, INDEX), "utf8")).toBe("damaged");
    await expect(fs.stat(path.join(root, NATIVE))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("skips intact records and recreates a missing dependency directory", async () => {
  await fs.rm(path.dirname(path.join(root, NATIVE)), { recursive: true });
  await expect(restoreBundledFiles(root)).resolves.toBe(1);
  expect(await fs.readFile(path.join(root, NATIVE), "utf8")).toBe(NATIVE_BYTES);
  await expect(restoreBundledFiles(root)).resolves.toBe(0);
});

it.each([
  "node_modules/../package.json",
  "node_modules/dep/./index.js",
  "node_modules//dep/index.js",
  "node_modules/dep/",
  "node_modules/dep\\index.js",
  "node_modules/dep/index.js:stream",
  INDEX,
])("refuses invalid or duplicate inventory path %s", async (name) => {
  const inventory = path.join(root, PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH);
  await fs.writeFile(inventory, JSON.stringify([{ path: INDEX }, { path: name }]));
  await expect(restoreBundledFiles(root)).rejects.toThrow("Invalid bundled file path");
});

it("refuses redirected repair parents before replacing other files", async () => {
  const redirected = path.join(root, "redirected");
  const parent = path.dirname(path.join(root, NATIVE));
  await fs.rename(parent, redirected);
  await fs.symlink(redirected, parent, "junction");
  await fs.rm(path.join(root, NATIVE));
  await fs.writeFile(path.join(root, INDEX), "damaged");
  await expect(restoreBundledFiles(root)).rejects.toThrow("Bundled repair destination");
  expect(await fs.readFile(path.join(root, INDEX), "utf8")).toBe("damaged");
});

it("restores an older staged release from its gzip payload", async () => {
  await fs.rm(path.join(root, PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH));
  await fs.writeFile(
    path.join(root, LEGACY_PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH),
    gzipSync(
      JSON.stringify({
        [NATIVE]: { base64: Buffer.from(NATIVE_BYTES).toString("base64"), mode: 0o755 },
      }),
    ),
  );
  await fs.rm(path.join(root, NATIVE));
  await expect(restoreBundledFiles(root)).resolves.toBe(1);
  expect(await fs.readFile(path.join(root, NATIVE), "utf8")).toBe(NATIVE_BYTES);
});

it.each(["bytes", "mode", "missing"])(
  "refuses invalid repair %s before replacing any bundled file",
  async (invalid) => {
    await fs.rm(path.join(root, PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH));
    await fs.writeFile(
      path.join(root, LEGACY_PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH),
      gzipSync(
        JSON.stringify({
          [INDEX]: { base64: Buffer.from(INDEX_BYTES).toString("base64"), mode: 0o644 },
          ...(invalid === "missing"
            ? {}
            : {
                [NATIVE]: {
                  base64: Buffer.from(invalid === "bytes" ? "wrong bytes" : NATIVE_BYTES).toString(
                    "base64",
                  ),
                  mode: invalid === "mode" ? 0o1777 : 0o755,
                },
              }),
        }),
      ),
    );
    await fs.rm(path.join(root, NATIVE));
    await fs.writeFile(path.join(root, INDEX), "export {};\n");

    await expect(restoreBundledFiles(root)).rejects.toThrow(
      "the bundled repair payload does not match " + NATIVE,
    );
    expect(await fs.readFile(path.join(root, INDEX), "utf8")).toBe("export {};\n");
    await expect(fs.stat(path.join(root, NATIVE))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.readdir(root)).toSorted()).toEqual(["dist", "node_modules", "package.json"]);
  },
);
