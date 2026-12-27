import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export async function verifyReleaseCli(cli: string, commit: string) {
  assert(path.isAbsolute(cli), "Expected an absolute public launcher path");
  assert.equal(path.basename(cli), "openclaw.mjs");
  assert.match(commit, /^[0-9a-f]{40}$/u, "Expected the screened candidate revision");
  const packageRoot = path.dirname(cli);
  // openclaw.mjs selects different compile-cache and package lifecycle paths
  // in a source tree. Record the mode actually exercised by the driver.
  const layout =
    existsSync(path.join(packageRoot, ".git")) || existsSync(path.join(packageRoot, "src/entry.ts"))
      ? "built-source"
      : "package";
  // The public launcher consults both update markers before importing its own
  // dist entry. A converted install cannot establish which build this case ran.
  for (const marker of [".openclaw-launcher", ".git/openclaw-launcher"]) {
    assert(
      !existsSync(path.join(packageRoot, marker)),
      `Release launcher forwarding marker: ${marker}`,
    );
  }
  if (layout === "package") {
    for (const marker of [".openclaw-lifecycle-pending", "dist/openclaw-install-guard"]) {
      assert(!existsSync(path.join(packageRoot, marker)), `Unsettled package lifecycle: ${marker}`);
    }
  }
  const files = [
    "openclaw.mjs",
    "package.json",
    "dist/entry.js",
    "dist/build-info.json",
    "dist/plugin-sdk/sandbox.js",
  ];
  // A linked dist or launcher could execute a different checkout from the
  // screened candidate. Bind every consumed artifact to its physical location.
  for (const file of files) {
    const absolute = path.join(packageRoot, file);
    assert((await fs.lstat(absolute)).isFile(), `Expected regular file ${file}`);
    assert.equal(
      path.relative(absolute, await fs.realpath(absolute)),
      "",
      `Linked artifact ${file}`,
    );
  }
  const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8"));
  const info = JSON.parse(
    await fs.readFile(path.join(packageRoot, "dist/build-info.json"), "utf8"),
  );
  assert.equal(manifest.name, "openclaw");
  assert.equal(manifest.bin.openclaw, "openclaw.mjs");
  assert.equal(manifest.exports["./plugin-sdk/sandbox"].default, "./dist/plugin-sdk/sandbox.js");
  assert.match(manifest.version, /\S/u);
  assert.equal(info.version, manifest.version);
  assert.equal(info.commit, commit, "Release build revision differs from the screened candidate");
  return { cli: await fs.realpath(cli), commit, version: String(info.version), layout, files };
}
