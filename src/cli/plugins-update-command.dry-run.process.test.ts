import path from "node:path";
import { expect, it } from "vitest";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";

it.each(["CLI startup", "cold handler", "invalid CLI startup"])(
  "does not change copied config or state during plugin update preview through %s",
  async (entrypoint) => {
    const result = await runCliProcessChild({
      nodeArgs: [
        "--import",
        path.resolve("scripts/tsx.mjs"),
        "--input-type=module",
        "--eval",
        `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Command } from "commander";
import { ExitError } from "./src/runtime.ts";
import { setupCommand } from "./src/commands/setup.ts";
import { listDirectoryTreeStrictSync } from "./src/infra/directory-walk.ts";
import { closeOpenClawStateDatabaseAsync } from "./src/state/openclaw-state-db.ts";
import { resolveOpenClawStateSqlitePath } from "./src/state/openclaw-state-db.paths.ts";
import { withOpenClawTestState } from "./src/test-utils/openclaw-test-state.ts";
import { registerPluginsCli } from "./src/cli/plugins-cli.ts";
import { runPluginUpdateCommand } from "./src/cli/plugins-update-command.ts";
import { registerPreActionHooks } from "./src/cli/program/preaction.ts";

function stateBytes(root) {
  return Object.fromEntries(
    listDirectoryTreeStrictSync(root)
      .filter(({ dirent }) => dirent.isFile())
      .map(({ relativePath }) => [
        relativePath,
        createHash("sha256").update(fs.readFileSync(path.join(root, relativePath))).digest("hex"),
      ]),
  );
}

const options = {
  label: "plugin-update-preview",
  env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined, NODE_NO_WARNINGS: "1" },
};
await withOpenClawTestState(options, async (original) => {
  await setupCommand({ workspace: original.workspaceDir });
  await closeOpenClawStateDatabaseAsync();
  await withOpenClawTestState(options, async (copied) => {
    fs.cpSync(original.stateDir, copied.stateDir, { recursive: true });
    assert.deepEqual(fs.readFileSync(copied.configPath), fs.readFileSync(original.configPath));
    const invalid = ${JSON.stringify(entrypoint)} === "invalid CLI startup";
    if (invalid) {
      const config = JSON.parse(fs.readFileSync(copied.configPath, "utf8"));
      config.gateway.mode = "invalid-for-preview";
      fs.writeFileSync(copied.configPath, JSON.stringify(config));
    }
    const before = stateBytes(copied.stateDir);
    const inspectionPath = copied.path("health-inspection.sqlite");
    fs.copyFileSync(resolveOpenClawStateSqlitePath(copied.env), inspectionPath);
    const inspection = new DatabaseSync(inspectionPath, { readOnly: true });
    try {
      assert.deepEqual(
        inspection.prepare("SELECT config_path FROM config_health_entries").all().map(row => row.config_path),
        [original.configPath],
      );
    } finally {
      inspection.close();
    }
    if (${JSON.stringify(entrypoint)} !== "cold handler") {
      process.argv = [process.execPath, "openclaw", "plugins", "update", "--all", "--dry-run"];
      const program = new Command().name("openclaw").exitOverride();
      registerPreActionHooks(program, "0.0.0-test");
      registerPluginsCli(program);
      let refused = false;
      try {
        await program.parseAsync(process.argv);
      } catch (error) {
        if (!invalid || !(error instanceof ExitError)) throw error;
        assert.equal(error.code, 1);
        refused = true;
      }
      assert.equal(refused, invalid);
    } else {
      await runPluginUpdateCommand({ ids: [], opts: { all: true, dryRun: true } });
    }
    await closeOpenClawStateDatabaseAsync();
    assert.deepEqual(stateBytes(copied.stateDir), before, "preview changed copied state");
  });
});
`,
      ],
      env: {
        ...process.env,
        VITEST: undefined,
        VITEST_POOL_ID: undefined,
        VITEST_WORKER_ID: undefined,
      },
    });
    expect(result.code, result.stderr).toBe(0);
    if (entrypoint === "invalid CLI startup") {
      expect(result.stderr).toContain(
        "Cannot update plugins or hooks while the config is invalid.",
      );
      expect(result.stdout + result.stderr).not.toContain("doctor --fix");
    } else {
      expect(result.stdout).toContain("No tracked plugins or hook packs to update.");
    }
  },
);
