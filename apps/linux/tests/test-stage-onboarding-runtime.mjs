import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("./stage-onboarding-runtime.mjs", import.meta.url));
const content = fs.readFileSync(new URL("./fixtures/onboarding-cli.mjs", import.meta.url));
const entry = "package/node_modules/openclaw/openclaw.mjs";

function fixture(t, flavor, withPackage) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-onboarding-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = path.join(root, "target", "desktop-runtime");
  const copied = path.join(root, "target", "debug", "desktop-runtime");
  const bun = path.join(runtime, "bin", "bun");
  const old = path.join(runtime, "package", "old.js");
  fs.mkdirSync(copied, { recursive: true });
  fs.writeFileSync(path.join(copied, "stale.js"), "stale");
  fs.mkdirSync(path.dirname(bun), { recursive: true });
  fs.writeFileSync(bun, "pinned Bun");
  const files = { "bin/bun": "runtime-hash" };
  if (withPackage) {
    fs.mkdirSync(path.dirname(old));
    fs.writeFileSync(old, "old core");
    files["package/old.js"] = "old-hash";
  }
  const manifest = path.join(runtime, "manifest.json");
  const original = JSON.stringify({
    revision: "pinned",
    files,
    runtime: { flavor, executable: "bin/bun" },
  });
  fs.writeFileSync(manifest, original);
  return { runtime, copied, bun, old, manifest, original };
}

for (const withPackage of [false, true]) {
  const layout = withPackage ? "over an old package" : "in a runtime-only build";
  test(`stages the onboarding CLI ${layout}`, (t) => {
    const { runtime, copied, bun, old, manifest } = fixture(t, "jit", withPackage);
    const result = spawnSync(process.execPath, [helper, runtime], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(bun, "utf8"), "pinned Bun");
    assert.equal(fs.existsSync(copied), false);
    assert.equal(fs.existsSync(old), false);
    assert.deepEqual(
      fs.readFileSync(path.join(runtime, entry)),
      Buffer.concat([Buffer.from("OPENCLAW-BUN-RUNTIME-V1\n"), content]),
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest)), {
      revision: "pinned",
      files: {
        "bin/bun": "runtime-hash",
        [entry]: createHash("sha256").update(content).digest("hex"),
      },
      runtime: { flavor: "jit", executable: "bin/bun", entry },
    });
  });
}

test("rejects an AOT runtime before replacing resources", (t) => {
  const { runtime, copied, old, manifest, original } = fixture(t, "aot", true);
  const result = spawnSync(process.execPath, [helper, runtime], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires the JIT runtime/);
  assert.equal(fs.readFileSync(manifest, "utf8"), original);
  assert.equal(fs.readFileSync(old, "utf8"), "old core");
  assert.equal(fs.readFileSync(path.join(copied, "stale.js"), "utf8"), "stale");
  assert.equal(fs.existsSync(path.join(runtime, entry)), false);
});
