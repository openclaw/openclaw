import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { writeLauncher } from "../../src/update/launcher.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("returns the Gateway's invalid-port error once through a resident launcher", async () => {
  const home = tempDirs.make("openclaw-invalid-port-");
  const prefix = path.join(home, "install");
  const launcher = await writeLauncher(prefix);
  await fs.symlink(path.resolve("."), path.join(prefix, "openclaw"), "junction");

  const result = await runCliProcessChild({
    nodeArgs: [launcher, "gateway", "run", "--port", "typo"],
    cwd: home,
    env: {
      PATH: path.dirname(process.execPath),
      HOME: home,
      USERPROFILE: home,
      OPENCLAW_STATE_DIR: path.join(home, "state"),
      NO_COLOR: "1",
    },
  });

  expect(result.stderr.match(/Invalid --port/g)).toHaveLength(1);
  expect(result.code, result.stderr).toBe(1);
});
