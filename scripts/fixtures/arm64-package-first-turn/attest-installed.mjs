import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const root = "/opt/consumer/lib/node_modules/openclaw";
const expected = JSON.parse(fs.readFileSync("/input/candidate.json", "utf8"));
assert.equal(process.platform, "linux");
assert.equal(process.arch, "arm64");
assert.equal(process.version, "v24.22.1");
assert.equal(process.getuid(), 1000);
assert.equal(process.env.NODE_PATH, undefined);
assert.equal(fs.existsSync("/app"), false);
assert.equal(fs.realpathSync(root), root);
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
assert.equal(manifest.name, "openclaw");
assert.equal(manifest.version, expected.version);
const info = JSON.parse(fs.readFileSync(path.join(root, "dist/build-info.json"), "utf8"));
assert.equal(info.commit, expected.commit);
assert.equal(info.buildId, expected.buildId);
assert(fs.statSync(path.join(root, "dist/control-ui/index.html")).isFile());
const requirePackage = createRequire(path.join(root, "package.json"));
for (const name of ["@openclaw/fs-safe", "@openclaw/proc-safe", "@openclaw/ai", "ws", "esbuild"]) {
  assert(fs.realpathSync(requirePackage.resolve(name)).startsWith(root + path.sep));
}
for (const relative of expected.requiredFiles)
  assert(fs.statSync(path.join(root, relative)).isFile());
console.log(
  JSON.stringify({
    installed: true,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    uid: process.getuid(),
    commit: info.commit,
    buildId: info.buildId,
  }),
);
