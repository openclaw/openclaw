import "./test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../test/helpers/temp-dir.js";
import {
  createBuiltRuntime,
  runBuiltRuntime,
} from "./commands/doctor-config-preflight.process.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("runs a converted installation's selected launcher instead of its old executable", async () => {
  const root = dirs.make("entry-release-forward-");
  const runtime = createBuiltRuntime(root);
  const launcher = path.join(root, "launcher.mjs");
  fs.writeFileSync(
    launcher,
    'console.log("selected release", ...process.argv.slice(2)); process.exitCode = 17;',
  );
  fs.writeFileSync(path.join(runtime, ".openclaw-launcher"), launcher);

  const result = await runBuiltRuntime(
    runtime,
    {
      ...process.env,
      OPENCLAW_RELEASE_LAUNCHER_FORWARDED: undefined,
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
    },
    ["--version"],
    15_000,
  );
  expect(result.stdout.trim(), result.stderr).toBe("selected release --version");
  expect(result.code).toBe(17);
});
