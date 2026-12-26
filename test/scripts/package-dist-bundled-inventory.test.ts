import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { writePackageDistInventory } from "../../scripts/lib/package-dist-inventory.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function write(file: string, text: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

it("lists each bundled package's own files through pnpm links, without nested node_modules", async () => {
  const root = tempDirs.make("openclaw-bundled-inventory-");
  const store = path.join(root, "store", "dep");
  await write(
    path.join(root, "package.json"),
    JSON.stringify({ bundleDependencies: ["dep", "playwright-core"] }),
  );
  await write(path.join(root, "dist", "index.js"), "export {};\n");
  await write(path.join(store, "native.js"), "export const patched = true;\n");
  await write(path.join(store, "native.d.ts"), "export declare const patched: true;\n");
  await write(path.join(store, "native.js.map"), "{}\n");
  await write(path.join(store, "node_modules", "transitive", "index.js"), "export {};\n");
  await write(path.join(root, "node_modules/playwright-core/lib/vite/traceViewer/index.html"), "");
  await fs.symlink(store, path.join(root, "node_modules", "dep"), "junction");

  const inventory = await writePackageDistInventory(root);

  expect(
    JSON.parse(await fs.readFile(path.join(root, "dist/bundled-content-inventory.json"), "utf8")),
  ).toEqual([
    {
      path: "node_modules/dep/native.js",
      sha256: createHash("sha256").update("export const patched = true;\n").digest("hex"),
    },
  ]);
  expect(inventory).toContain("dist/bundled-content-inventory.json");
  expect(inventory).toContain("dist/bundled-content-repair.v1.zst");
  const payload = path.join(root, "dist/bundled-content-repair.v1.zst");
  const packed = await fs.readFile(payload);
  const data = zstdDecompressSync(packed);
  expect(data.readUInt32LE()).toBe(data.length - 6);
  expect(data.readUInt16LE(4)).toBe((await fs.stat(path.join(store, "native.js"))).mode & 0o777);
  expect(data.subarray(6).toString()).toBe("export const patched = true;\n");
  await write(path.join(root, "dist/bundled-content-repair.json.gz"), "stale");
  expect(await writePackageDistInventory(root)).not.toContain(
    "dist/bundled-content-repair.json.gz",
  );
  expect(await fs.readFile(payload)).toEqual(packed);
  expect(
    JSON.parse(
      await fs.readFile(path.join(root, "dist/postinstall-content-inventory.json"), "utf8"),
    ),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: "dist/bundled-content-inventory.json" }),
      expect.objectContaining({ path: "dist/bundled-content-repair.v1.zst" }),
    ]),
  );

  await fs.writeFile(path.join(root, "package.json"), "{}");
  const withoutBundles = await writePackageDistInventory(root);
  expect(withoutBundles).not.toContain("dist/bundled-content-repair.v1.zst");
  await expect(
    fs.stat(path.join(root, "dist/bundled-content-inventory.json")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await expect(
    fs.stat(path.join(root, "dist/bundled-content-repair.v1.zst")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});
