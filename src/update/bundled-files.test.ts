import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as tar from "tar/raw";
import { afterEach, beforeEach, expect, it } from "vitest";
import { restoreBundledFiles } from "./bundled-files.js";

const FILES = {
  "node_modules/dep/index.js": "export * from './lib/native.js';\n",
  "node_modules/dep/lib/native.js": "export const patched = true;\n",
};

let dir: string;
let root: string;
let env: NodeJS.ProcessEnv;

async function writeTree(base: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(base, file)), { recursive: true });
    await fs.writeFile(path.join(base, file), text);
  }
}

async function packArchive(files: Record<string, string>): Promise<string> {
  const source = path.join(dir, "archive");
  await writeTree(path.join(source, "package"), {
    "package.json": JSON.stringify({ name: "openclaw-fixture", version: "1.0.0" }),
    ...files,
  });
  const archive = path.join(dir, "openclaw-fixture-1.0.0.tgz");
  await tar.c({ cwd: source, file: archive, gzip: true }, ["package"]);
  return archive;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-bundled-files-"));
  root = path.join(dir, "staging", "openclaw");
  await writeTree(root, {
    "package.json": JSON.stringify({ name: "openclaw-fixture", version: "1.0.0" }),
    "dist/bundled-content-inventory.json": JSON.stringify(
      Object.entries(FILES).map(([file, text]) => ({
        path: file,
        sha256: createHash("sha256").update(text).digest("hex"),
      })),
    ),
    ...FILES,
  });
  // npm reads the archive through its cache; keep the developer's cache untouched.
  env = { ...process.env, npm_config_cache: path.join(dir, "npm-cache") };
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

it("leaves a matching release alone without fetching its archive", async () => {
  env.OPENCLAW_UPDATE_PACKAGE_SPEC = path.join(dir, "missing.tgz");
  await expect(restoreBundledFiles({ root, env, timeoutMs: 60_000 })).resolves.toBe(0);
});

it("restores files an npm project install dropped or replaced", async () => {
  env.OPENCLAW_UPDATE_PACKAGE_SPEC = await packArchive(FILES);
  await fs.rm(path.join(root, "node_modules/dep/lib"), { recursive: true });
  await fs.writeFile(path.join(root, "node_modules/dep/index.js"), "export {};\n");

  await expect(restoreBundledFiles({ root, env, timeoutMs: 60_000 })).resolves.toBe(2);
  for (const [file, text] of Object.entries(FILES)) {
    expect(await fs.readFile(path.join(root, file), "utf8")).toBe(text);
  }
  expect((await fs.readdir(root)).toSorted()).toEqual(["dist", "node_modules", "package.json"]);
});

it("refuses an archive that is not this release and changes nothing", async () => {
  env.OPENCLAW_UPDATE_PACKAGE_SPEC = await packArchive({
    ...FILES,
    "node_modules/dep/lib/native.js": "export const patched = false;\n",
  });
  await fs.rm(path.join(root, "node_modules/dep/lib"), { recursive: true });
  await fs.writeFile(path.join(root, "node_modules/dep/index.js"), "export {};\n");

  await expect(restoreBundledFiles({ root, env, timeoutMs: 60_000 })).rejects.toThrow(
    "does not contain this release's node_modules/dep/lib/native.js",
  );
  expect(await fs.readFile(path.join(root, "node_modules/dep/index.js"), "utf8")).toBe(
    "export {};\n",
  );
  expect((await fs.readdir(root)).toSorted()).toEqual(["dist", "node_modules", "package.json"]);
});

it("reports why the archive could not be fetched", async () => {
  env.OPENCLAW_UPDATE_PACKAGE_SPEC = path.join(dir, "missing.tgz");
  await fs.rm(path.join(root, "node_modules/dep/lib"), { recursive: true });

  await expect(restoreBundledFiles({ root, env, timeoutMs: 60_000 })).rejects.toThrow(
    /^npm pack .*missing\.tgz failed: /,
  );
});
