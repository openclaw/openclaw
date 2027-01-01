import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  describeStandaloneRuntime,
  sha256File,
} from "../../scripts/lib/bun-standalone-contract.mjs";

const verify = fileURLToPath(
  new URL("../../scripts/aot-artifact/verify-output.mjs", import.meta.url),
);
const stem = "openclaw-aot-js-darwin-arm64-macos27-only";

for (const options of [[], ["--timeout-ms", "150000"]]) {
  await test(
    `AOT output preserves isolated smoke, executable mode and relative links (${options.join(" ") || "default"})`,
    { skip: process.platform !== "darwin" },
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifact with spaces-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const join = (...parts) => path.join(root, ...parts);
      for (const dir of ["tmp", "evidence", "output/runtime", "unpacked"]) {
        fs.mkdirSync(join(dir), { recursive: true });
      }
      const pins = {
        bunCommit: "b".repeat(40),
        webkitCommit: "c".repeat(40),
        executableSha256: "d".repeat(64),
      };
      const env = {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        AOT_ROOT: root,
        TEST_NODE: process.execPath,
        TEST_VERIFY: verify,
        SOURCE_SHA: "a".repeat(40),
        OPENCLAW_BUILD_TIMESTAMP: "2026-12-01T00:00:00.000Z",
        OPENCLAW_MACOS_DEPLOYMENT_TARGET: "27.0",
      };
      const launch = (...args) =>
        spawnSync(process.execPath, [verify, ...args], { env, cwd: root, encoding: "utf8" });
      const binary = join("output/openclaw");
      fs.writeFileSync(
        binary,
        [
          "#!/bin/bash",
          "set -eu",
          'test "$(pwd -P)" = "$(cd "$HOME" && pwd -P)"',
          'test -z "${AOT_ROOT-}"',
          'test "$OPENCLAW_NO_RESPAWN" = 1',
          'test "$OPENCLAW_CONFIG_PATH" = "$HOME/config.json"',
          'test "$OPENCLAW_STATE_DIR" = "$HOME/state"',
          'if [ -f "$HOME/../delay" ]; then exec /bin/sleep 4; fi',
          'echo "$1"',
        ].join("\n") + "\n",
        { mode: 0o755 },
      );
      fs.writeFileSync(
        join("helper"),
        [
          "#!/bin/bash",
          "set -eu",
          'test "$1" = inspect-output',
          'if [ -e "$AOT_ROOT/overlap" ]; then',
          '  /bin/mv "$AOT_ROOT/overlap" "$AOT_ROOT/entered"',
          '  if "$TEST_NODE" "$TEST_VERIFY" 2>"$AOT_ROOT/contender"; then exit 2; fi',
          '  test -d "$AOT_ROOT/smoke-home"',
          "fi",
          'echo \'{"minimumOperatingSystem":"27.0","sdk":"27.2"}\' > "$AOT_ROOT/evidence/output-mach-o.json"',
          `echo '${JSON.stringify(pins)}'`,
        ].join("\n") + "\n",
        { mode: 0o755 },
      );
      const compiler = (data) =>
        fs.writeFileSync(join("evidence/compiler.json"), JSON.stringify(data));
      compiler(pins);
      const resource = join("output/runtime/output-resource");
      fs.writeFileSync(resource, "original");
      fs.symlinkSync("output-resource", join("output/runtime/link"));
      const manifest = {
        mode: "aot",
        target: { platform: "darwin", arch: "arm64" },
        openclaw: { commit: env.SOURCE_SHA },
        macos: { entitlements: { "com.apple.security.cs.disable-library-validation": true } },
        executable: { path: "openclaw", sha256: await sha256File(binary) },
        runtime: await describeStandaloneRuntime(join("output/runtime")),
      };
      const save = (value) => fs.writeFileSync(join("output/manifest.json"), JSON.stringify(value));
      const archive = join(stem + ".tar.gz");
      const smokeHomes = () => fs.readdirSync(root).filter((name) => name.startsWith("smoke-home"));
      for (const change of [
        { mode: "jit" },
        { openclaw: { commit: "e".repeat(40) } },
        { target: { platform: "darwin", arch: "x64" } },
        { macos: { entitlements: {} } },
        { executable: { path: "openclaw", sha256: "f".repeat(64) } },
        { runtime: { ...manifest.runtime, symlinkCount: 0 } },
      ]) {
        save({ ...manifest, ...change });
        const result = launch();
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /\[aot-artifact\] FAILED \(exit 1\)/u);
        assert.equal(fs.existsSync(archive), false);
        assert.deepEqual(smokeHomes(), []);
      }
      save(manifest);
      for (const key of ["OPENCLAW_BUILD_TIMESTAMP", "OPENCLAW_MACOS_DEPLOYMENT_TARGET"]) {
        const value = env[key];
        delete env[key];
        const result = launch();
        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes(key));
        assert.equal(fs.existsSync(archive), false);
        env[key] = value;
      }
      for (const key of Object.keys(pins)) {
        compiler({ ...pins, [key]: "0".repeat(pins[key].length) });
        const result = launch();
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /Compiler identity/u);
        assert.equal(fs.existsSync(archive), false);
      }
      compiler({ ...pins, revision: "verified" });
      assert.equal(fs.existsSync(join("evidence/smoke.log")), false);
      for (const invalid of ["0", "1s", "2147483648"]) {
        const result = launch("--timeout-ms", invalid);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /--timeout-ms/u);
        assert.deepEqual(smokeHomes(), []);
      }
      fs.writeFileSync(join("delay"), "");
      const slow = launch("--timeout-ms", "80");
      assert.equal(slow.status, 1);
      assert.match(slow.stderr, /ETIMEDOUT/u);
      assert.equal(fs.existsSync(archive), false);
      fs.unlinkSync(join("delay"));
      assert.deepEqual(smokeHomes(), []);
      fs.writeFileSync(join("overlap"), "");
      const result = launch(...options);
      assert.equal(result.status, 0, result.stderr);
      assert.match(fs.readFileSync(join("contender"), "utf8"), /EEXIST.*smoke-home/u);
      assert.deepEqual(smokeHomes(), []);
      assert.equal(fs.readFileSync(join("evidence/smoke.log"), "utf8"), "--version\n--help\n");
      execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", join("unpacked")]);
      const out = join("unpacked", stem);
      assert.deepEqual(fs.readdirSync(join("unpacked")), [stem]);
      assert.equal(fs.readlinkSync(path.join(out, "runtime/link")), "output-resource");
      assert.equal(fs.readFileSync(path.join(out, "runtime/link"), "utf8"), "original");
      fs.accessSync(path.join(out, "openclaw"), fs.constants.X_OK);
      const descriptor = JSON.parse(
        fs.readFileSync(path.join(out, "experimental-artifact.json"), "utf8"),
      );
      assert.equal(descriptor.signed, false);
      assert.equal(descriptor.notarized, false);
      assert.equal(descriptor.sourceSha, env.SOURCE_SHA);
      assert.equal(descriptor.buildTimestamp, env.OPENCLAW_BUILD_TIMESTAMP);
      assert.equal(descriptor.requestedDeploymentTarget, env.OPENCLAW_MACOS_DEPLOYMENT_TARGET);
      assert.equal(descriptor.bunCommit, pins.bunCommit);
      assert.equal(descriptor.webkitCommit, pins.webkitCommit);
      assert.equal(descriptor.compilerSha256, pins.executableSha256);
      const receipt = JSON.parse(fs.readFileSync(join("evidence/output.json"), "utf8"));
      assert.equal(receipt.archiveSha256, await sha256File(archive));
      assert.equal(receipt.archiveBytes, fs.statSync(archive).size);

      const evidence = () =>
        [
          archive,
          join("output/experimental-artifact.json"),
          join("evidence/output.json"),
          join("evidence/output-mach-o.json"),
          join("evidence/smoke.log"),
        ].map((file) => fs.readFileSync(file));
      const completed = evidence();
      fs.writeFileSync(join("delay"), "");
      const repeated = launch("--timeout-ms", "80");
      assert.equal(repeated.status, 1);
      assert.match(repeated.stderr, /fresh AOT_ROOT/u);
      assert.deepEqual(evidence(), completed);
      assert.deepEqual(smokeHomes(), []);
    },
  );
}
