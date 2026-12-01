import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.each(["--verify", "--dry-run"])(
  "local config-only backup %s reports how to preserve the malformed source before repair",
  async (mode) => {
    const root = tempDirs.make("openclaw-backup-config-recovery-");
    const stateDir = path.join(root, "state");
    const configPath = path.join(stateDir, "openclaw.json");
    const output = path.join(root, "backup.tar.gz");
    const malformed = "{\n  gateway: { mode: 'local' },\n";
    await fs.mkdir(stateDir);
    await fs.writeFile(configPath, malformed);

    const result = await runCliProcessChild({
      nodeArgs: [
        path.resolve("openclaw.mjs"),
        "backup",
        "create",
        "--only-config",
        mode,
        "--output",
        output,
        "--json",
      ],
      cwd: root,
      env: {
        PATH: path.dirname(process.execPath),
        HOME: root,
        USERPROFILE: root,
        OPENCLAW_HOME: root,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_NO_RESPAWN: "1",
        NODE_DISABLE_COMPILE_CACHE: "1",
        NO_COLOR: "1",
      },
    });

    expect(result.code, result.stderr).toBe(1);
    expect(result.signal).toBeNull();
    expect(await fs.readFile(configPath, "utf8")).toBe(malformed);
    await expect(fs.stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    const failure = JSON.parse(result.stdout);
    expect(failure).toEqual({
      ok: false,
      error: { type: "cli_error", message: expect.stringContaining("JSON5 parse failed") },
    });
    for (const diagnostic of [failure.error.message, result.stderr]) {
      expect(diagnostic).toContain("copy the active config file to a private location");
      expect(diagnostic).toContain("openclaw config validate");
    }
  },
);
