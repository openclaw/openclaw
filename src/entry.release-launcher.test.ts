import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../test/helpers/temp-dir.js";
import { runCliProcessChild } from "./cli/cli-process-child.test-helpers.js";
import { createBuiltRuntime } from "./commands/doctor-config-preflight.process.test-support.js";
import { resolveTestNodeExecPath } from "./test-utils/node-process.js";
import { writeLauncher } from "./update/launcher.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("runs CLI commands before activation and follows the selected release afterward", async () => {
  const root = dirs.make("entry-release-forward-");
  const runtime = createBuiltRuntime(root);
  const prefix = path.join(root, "git-install");
  const launcher = await writeLauncher(prefix);
  const slot = path.join(prefix, "openclaw");
  fs.symlinkSync(runtime, slot, "junction");
  const run = () =>
    runCliProcessChild({
      nodeExecutable: resolveTestNodeExecPath(),
      nodeArgs: [path.join(runtime, "dist", "entry.js"), "--version"],
      nodeArgsPolicy: "caller",
      cwd: runtime,
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        OPENCLAW_RELEASE_LAUNCHER_FORWARDED: undefined,
        OPENCLAW_STATE_DIR: path.join(root, "state"),
        OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
      },
      timeoutMs: 15_000,
    });

  const unforwarded = await run();
  expect(unforwarded.code, unforwarded.stderr).toBe(0);
  fs.writeFileSync(path.join(runtime, ".openclaw-launcher"), launcher);
  const before = await run();
  expect(before.code, before.stderr).toBe(0);
  const { version } = JSON.parse(fs.readFileSync(path.join(runtime, "package.json"), "utf8"));
  expect(before.stdout).toContain(`OpenClaw ${version}`);

  const selected = path.join(prefix, "releases", "selected");
  fs.mkdirSync(path.join(selected, "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(selected, "dist", "entry.js"),
    'console.log("selected release", ...process.argv.slice(2)); process.exitCode = 17;',
  );
  fs.unlinkSync(slot);
  fs.symlinkSync(selected, slot, "junction");
  const after = await run();
  expect(after.stdout.trim(), after.stderr).toBe("selected release --version");
  expect(after.code).toBe(17);
});
