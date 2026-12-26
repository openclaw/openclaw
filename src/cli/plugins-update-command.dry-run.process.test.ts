import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runManagedCommand } from "../../scripts/lib/managed-child-process.mts";
import { DEFAULT_VITEST_TEST_TIMEOUT_MS } from "../../test/vitest/vitest.timeouts.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";

let original: Awaited<ReturnType<typeof createOpenClawTestState>>;

function childOptions(script: string, env: NodeJS.ProcessEnv = process.env) {
  return {
    nodeArgs: [
      "--import",
      path.resolve("scripts/tsx.mjs"),
      "--input-type=module",
      "--eval",
      script,
    ],
    env: { ...env, VITEST: undefined, VITEST_POOL_ID: undefined, VITEST_WORKER_ID: undefined },
  };
}

beforeAll(async () => {
  original = await createOpenClawTestState({
    label: "plugin-update-preview-original",
    applyEnv: false,
    env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined, NODE_NO_WARNINGS: "1" },
  });
  const child = childOptions(
    `
import { setupCommand } from "./src/commands/setup.ts";
import { cleanupSessionStateForTest } from "./src/test-utils/session-state-cleanup.ts";
try {
  await setupCommand({ workspace: ${JSON.stringify(original.workspaceDir)} });
} finally {
  await cleanupSessionStateForTest(${JSON.stringify({ stateDir: original.stateDir, rootPath: original.root })});
}
`,
    original.env,
  );
  const code = await runManagedCommand({
    bin: process.execPath,
    args: child.nodeArgs,
    env: child.env,
    timeoutMs: DEFAULT_VITEST_TEST_TIMEOUT_MS,
    requireProcessTreeExit: process.platform !== "win32",
  });
  expect(code).toBe(0);
});

afterAll(async () => original?.cleanup());

it.each([
  "CLI startup",
  "hooks CLI startup",
  "cold handler",
  "invalid CLI startup",
  "invalid hooks CLI startup",
  "missing include CLI entry",
  "missing include hooks CLI entry",
])(
  "does not change copied config or state during plugin update preview through %s",
  async (entrypoint) => {
    const result = await runCliProcessChild(
      childOptions(`
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Command } from "commander";
import { ExitError } from "./src/runtime.ts";
import { enableConsoleCapture } from "./src/logging/console.ts";
import { flushLogger } from "./src/logging/logger.ts";
import { listDirectoryTreeStrictSync } from "./src/infra/directory-walk.ts";
import { closeOpenClawStateDatabaseAsync } from "./src/state/openclaw-state-db.ts";
import { resolveOpenClawStateSqlitePath } from "./src/state/openclaw-state-db.paths.ts";
import { withOpenClawTestState } from "./src/test-utils/openclaw-test-state.ts";
import { registerPluginsCli } from "./src/cli/plugins-cli.ts";
import { registerHooksCli } from "./src/cli/hooks-cli.ts";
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
const original = ${JSON.stringify({ stateDir: original.stateDir, configPath: original.configPath })};
await withOpenClawTestState(options, async (copied) => {
  fs.cpSync(original.stateDir, copied.stateDir, { recursive: true });
  assert.deepEqual(fs.readFileSync(copied.configPath), fs.readFileSync(original.configPath));
  const invalid = ${JSON.stringify(entrypoint)}.startsWith("invalid");
  const missingInclude = ${JSON.stringify(entrypoint)}.startsWith("missing include");
  const config = JSON.parse(fs.readFileSync(copied.configPath, "utf8"));
  const logPath = copied.statePath("preview.log");
  const logBytes = "existing log must survive preview\\n";
  config.logging = { level: "info", file: logPath };
  if (invalid) {
    config.gateway.mode = "invalid-for-preview";
  }
  if (missingInclude) {
    config.$include = "missing-preview.json";
  }
  fs.writeFileSync(copied.configPath, JSON.stringify(config));
  fs.writeFileSync(logPath, logBytes);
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
  enableConsoleCapture();
  if (${JSON.stringify(entrypoint)} !== "cold handler") {
    const command = ${JSON.stringify(entrypoint)}.includes("hooks") ? "hooks" : "plugins";
    process.argv = [process.execPath, "openclaw", command, "update", "--all", "--dry-run"];
    if (missingInclude) {
      const { runMainOrRootHelp } = await import("./src/entry.ts");
      await runMainOrRootHelp(process.argv);
      assert.equal(process.exitCode, 1);
      process.exitCode = 0;
    } else {
      const program = new Command().name("openclaw").exitOverride();
      registerPreActionHooks(program, "0.0.0-test");
      if (command === "hooks") registerHooksCli(program);
      else registerPluginsCli(program);
      let refused = false;
      try {
        await program.parseAsync(process.argv);
      } catch (error) {
        if (!invalid || !(error instanceof ExitError)) throw error;
        assert.equal(error.code, 1);
        refused = true;
      }
      assert.equal(refused, invalid);
    }
  } else {
    await runPluginUpdateCommand({ ids: [], opts: { all: true, dryRun: true } });
  }
  await closeOpenClawStateDatabaseAsync();
  await flushLogger();
  assert.equal(fs.readFileSync(logPath, "utf8"), logBytes, "preview changed configured log");
  assert.deepEqual(stateBytes(copied.stateDir), before, "preview changed copied state");
});
`),
    );
    expect(result.code, result.stderr).toBe(0);
    if (entrypoint.startsWith("missing include")) {
      expect(result.stderr).toContain("missing-preview.json");
    } else if (entrypoint.startsWith("invalid")) {
      expect(result.stderr).toContain(
        "Cannot update plugins or hooks while the config is invalid.",
      );
      expect(result.stderr).toContain("openclaw.json");
      expect(result.stderr).toContain("gateway.mode");
      expect(result.stdout + result.stderr).not.toContain("doctor --fix");
    } else {
      expect(result.stdout).toContain("No tracked plugins or hook packs to update.");
    }
  },
);
