import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const [project] = process.argv.slice(2);
const suffix = {
  darwin: `darwin-${process.arch}`,
  linux: `linux-${process.arch}-gnu`,
  win32: `win32-${process.arch}-msvc`,
}[process.platform];
assert(suffix, "unsupported proof platform");
const require = createRequire(path.join(path.resolve(project), "package.json"));
const main = require.resolve("@openclaw/fs-safe/package.json");
const metadata = require(main);
assert.equal(metadata.version, "0.32.0");
const nativeName = `@openclaw/fs-safe-${suffix}`;
assert.equal(metadata.optionalDependencies[nativeName], "0.32.0");
const nativeRequire = createRequire(main);
const native = nativeRequire.resolve(nativeName);
assert.equal(nativeRequire(`${nativeName}/package.json`).version, "0.32.0");
const binding = nativeRequire(native);
assert.equal(typeof binding, "object");
const hash = createHash("sha256").update(await fs.readFile(native)).digest("hex");
console.log(`Verified published fs-safe ${metadata.version} and ${nativeName} ${hash}`);
