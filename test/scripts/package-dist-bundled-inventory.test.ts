import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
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
  await write(path.join(root, "package.json"), JSON.stringify({ bundleDependencies: ["dep"] }));
  await write(path.join(root, "dist", "index.js"), "export {};\n");
  await write(path.join(store, "native.js"), "export const patched = true;\n");
  await write(path.join(store, "node_modules", "transitive", "index.js"), "export {};\n");
  await fs.mkdir(path.join(root, "node_modules"));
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
  expect(
    JSON.parse(
      await fs.readFile(path.join(root, "dist/postinstall-content-inventory.json"), "utf8"),
    ),
  ).toContainEqual(expect.objectContaining({ path: "dist/bundled-content-inventory.json" }));
});
