import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const [project, directory] = process.argv.slice(2);
const suffix = {
  darwin: "darwin-arm64",
  linux: "linux-x64-gnu",
  win32: "win32-x64-msvc",
}[process.platform];
assert(suffix, "unsupported proof platform");
const require = createRequire(path.join(path.resolve(project), "package.json"));
const main = require.resolve("@openclaw/fs-safe/package.json");
const mainDir = path.dirname(main);
const native = createRequire(main).resolve(`@openclaw/fs-safe-${suffix}`);
const source = path.join(directory, "packages", suffix, "fs-safe-native.node");
const content = await fs.readFile(source);
await fs.rm(path.join(mainDir, "dist"), { recursive: true, force: true });
await fs.cp(path.join(directory, "dist"), path.join(mainDir, "dist"), { recursive: true });
await fs.unlink(native);
await fs.writeFile(native, content);
assert.deepEqual(await fs.readFile(native), content);
const hash = createHash("sha256").update(content).digest("hex");
console.log(`Installed ${suffix} native dependency ${hash}`);
