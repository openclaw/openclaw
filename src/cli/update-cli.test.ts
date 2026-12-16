import { CANCEL_SYMBOL } from "@clack/core";
import { Command } from "commander";
import { afterAll, aroundEach, describe, expect, it, vi } from "vitest";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { createSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createCommandResult as commandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import * as release from "../update/cli.js";
import { withConsoleLogsRoutedToStderrForJson } from "./json-output-mode.js";
import * as check from "./update-cli-assertions.test-support.js";
import { createUpdateCliFixture } from "./update-cli-fixture.test-support.js";
import * as mocks from "./update-cli-mocks.test-support.js";
import * as cli from "./update-cli-modules.test-support.js";

await vi.hoisted(() => import("./update-cli-mocks.test-support.js"));

const {
  defaultRuntime: runtime,
  runCommandWithTimeout: runCommand,
  updateCommand: runUpdate,
  updateGitRelease: gitUpdate,
} = cli;

describe("update-cli", () => {
  const inspectionWorkers = createSqliteReadOnlyWorkerScope();
  aroundEach((runTest) => inspectionWorkers.run(runTest));
  afterAll(() => inspectionWorkers.close());
  const { createCaseDir, mockPackageInstallAtCaseDir, setTty, setupNonInteractiveDowngrade } =
    createUpdateCliFixture();

  it("disarms legacy launchd updater jobs before refusing mutating updates in Nix mode", async () => {
    await withEnvAsync({ OPENCLAW_NIX_MODE: "1" }, async () => {
      await expect(runUpdate({ yes: true })).rejects.toThrow("OPENCLAW_NIX_MODE=1");
    });

    expect(
      mocks.launchdUpdateCleanupMocks.disableCurrentOpenClawUpdateLaunchdJob,
    ).toHaveBeenCalledOnce();
    check.expectNoSideEffects(gitUpdate, cli.replaceConfigFile, mocks.updateNpmInstalledPlugins);
  });

  it("delegates mutating updates when an external supervisor owns gateway lifecycle", async () => {
    await withEnvAsync({ OPENCLAW_SUPERVISOR_MODE: "external" }, async () => {
      await cli.invokeUpdateCli({ yes: true });
    });

    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(mocks.runtimeCapture.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "Use the external supervisor's update workflow so it can stop the gateway",
      ),
    );
    check.expectNoSideEffects(
      gitUpdate,
      cli.readConfigFileSnapshot,
      cli.replaceConfigFile,
      mocks.updateNpmInstalledPlugins,
    );
  });

  it("logs friendly hint with manual refresh command when completion cache write times out", async () => {
    const root = createCaseDir("openclaw-completion-timeout-msg");
    mocks.pathExists.mockResolvedValue(true);
    vi.mocked(runCommand).mockResolvedValueOnce(
      commandResult({ code: 124, killed: true, termination: "timeout" }),
    );
    vi.mocked(mocks.runtimeCapture.log).mockClear();

    await cli.updateCliShared.tryWriteCompletionCache(root, false);

    const logOutput = check.getLogOutput();
    expect(logOutput).toContain("timed out after 30s");
    expect(logOutput).toContain("openclaw completion --write-state");
  });

  it.each([false, true])(
    "renders update status before invalid config warnings with json=%s",
    async (json) => {
      const sourceConfig = {
        update: { channel: "dev" as const },
        meta: { lastTouchedVersion: "2026.7.35", lastTouchedAt: "2026-07-31T12:00:00.000Z" },
      };
      vi.mocked(cli.readSourceConfigBestEffort).mockResolvedValue(sourceConfig);

      await cli.updateStatusCommand({ json });

      const issue = 'meta: Unrecognized key: "lastTouchedAt"';
      if (json) {
        expect(
          check.requireValue(check.lastWriteJsonCall(), "update status JSON output"),
        ).toMatchObject({
          channel: { value: "dev", config: "dev" },
          configWarnings: expect.arrayContaining([
            expect.stringContaining(issue),
            expect.stringContaining("openclaw doctor --fix"),
          ]),
        });
      } else {
        const output = check.getLogOutput();
        expect(output).toContain("OpenClaw update status");
        expect(output).toContain(`Warning: ${issue}`);
        expect(output).toContain("openclaw doctor --fix");
        expect(output.indexOf(`Warning: ${issue}`)).toBeGreaterThan(output.indexOf("Channel"));
      }
      expect(cli.checkUpdateStatus).toHaveBeenCalledWith(
        expect.objectContaining({ useDetachedDevUpstream: true }),
      );
      expect(cli.readSourceConfigBestEffort).toHaveBeenCalledOnce();
      expect(cli.readConfigFileSnapshot).not.toHaveBeenCalled();
      expect(sourceConfig.meta.lastTouchedAt).toBe("2026-07-31T12:00:00.000Z");
    },
  );

  it.each([
    {
      name: "update status command invalid timeout",
      argv: ["update", "status", "--timeout", "invalid"],
      requireTty: false,
      expectedError: "--timeout must be a positive integer (seconds)",
    },
    {
      name: "update repair invalid timeout",
      argv: ["update", "repair", "--timeout", "invalid"],
      requireTty: false,
      expectedError: "--timeout must be a positive integer (seconds)",
    },
    {
      name: "update wizard requires a TTY",
      argv: ["update", "wizard"],
      requireTty: false,
      expectedError:
        "Update wizard requires a TTY. Use `openclaw update --channel <stable|extended-stable|beta|dev>` instead.",
    },
  ] as const)(
    "validates update command invocation errors: $name",
    async ({ argv, requireTty, expectedError }) => {
      setTty(requireTty);
      vi.mocked(runtime.error).mockClear();
      vi.mocked(runtime.exit).mockClear();
      const runsBefore = cli.listUpdateRuns();
      const program = new Command();
      cli.registerUpdateCli(program);

      await program.parseAsync([...argv], { from: "user" });

      expect(vi.mocked(runtime.error).mock.calls).toEqual([[expectedError]]);
      expect(vi.mocked(runtime.exit).mock.calls).toEqual([[1]]);
      expect(cli.listUpdateRuns()).toEqual(runsBefore);
      check.expectNoSideEffects(
        cli.readConfigFileSnapshot,
        cli.runDaemonInstall,
        cli.runDaemonRestart,
      );
    },
  );

  it("routes an invalid wizard timeout to the outer JSON error owner", async () => {
    setTty(true);
    const previousArgv = process.argv;
    process.argv = ["node", "openclaw", "update", "--json", "wizard", "--timeout", "invalid"];
    const program = new Command();
    cli.registerUpdateCli(program);
    const runsBefore = cli.listUpdateRuns();
    try {
      await expect(
        withConsoleLogsRoutedToStderrForJson(process.argv, () => program.parseAsync(process.argv)),
      ).rejects.toThrow("--timeout must be a positive integer (seconds)");
    } finally {
      process.argv = previousArgv;
    }

    expect(cli.listUpdateRuns()).toEqual(runsBefore);
    check.expectNoSideEffects(
      runtime.error,
      runtime.exit,
      runtime.writeJson,
      cli.readConfigFileSnapshot,
      cli.runDaemonInstall,
      cli.runDaemonRestart,
    );
  });

  it.each([false, true])("passes downgrade consent to the release owner (yes=%s)", async (yes) => {
    await setupNonInteractiveDowngrade();
    const runsBefore = cli.listUpdateRuns();
    const runRelease = vi.spyOn(release, "runReleaseUpdateCli").mockResolvedValue(undefined);
    await runUpdate({ yes });
    expect(runRelease).toHaveBeenCalledWith(expect.objectContaining({ yes }));
    expect(cli.listUpdateRuns()).toEqual(runsBefore);
    check.expectNoSideEffects(runtime.exit, gitUpdate, cli.runDaemonInstall, cli.runDaemonRestart);
  });

  it.each(["channel", "restart"])(
    "cancels the wizard at %s without inspecting update freshness",
    async (prompt) => {
      setTty(true);
      if (prompt === "channel") {
        mocks.select.mockResolvedValue(CANCEL_SYMBOL);
      } else {
        mocks.confirm.mockResolvedValue(CANCEL_SYMBOL);
      }
      vi.mocked(cli.checkUpdateStatus).mockRejectedValue(
        new Error("Freshness inspection unavailable"),
      );

      await cli.updateWizardCommand();

      expect(mocks.select).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Update channel" }),
      );
      expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("Update cancelled."));
      check.expectNoSideEffects(gitUpdate, mocks.sourceRuntimeCompletion);
    },
  );

  it("update wizard forwards explicit consent before the subcommand", async () => {
    await mockPackageInstallAtCaseDir();
    setTty(true);
    mocks.select.mockResolvedValue("beta");
    mocks.confirm.mockResolvedValueOnce(true);
    const runRelease = vi.spyOn(release, "runReleaseUpdateCli").mockResolvedValue(undefined);
    const program = new Command();
    program.exitOverride();
    cli.registerUpdateCli(program);

    await program.parseAsync(["node", "openclaw", "update", "--accept-capabilities", "wizard"]);

    expect(runRelease).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "beta", acceptCapabilities: true }),
    );
    expect(runtime.exit).not.toHaveBeenCalledWith(1);
  });

  it("describes release updates in the update help", () => {
    const program = new Command();
    cli.registerUpdateCli(program);
    const update = check.requireValue(
      program.commands.find((command) => command.name() === "update"),
      "update command",
    );

    let helpOutput = "";
    update.configureOutput({
      writeOut: (str) => {
        helpOutput += str;
      },
    });
    update.outputHelp();

    const help = stripAnsi(helpOutput);
    expect(help).not.toContain("Update a source checkout (git)");
    expect(help).not.toContain("fetches, rebases, installs deps, builds, and runs doctor");
    expect(help).not.toContain("updates via detected package manager");
    expect(help).not.toContain("Skips update if the working directory has uncommitted changes");
    expect(help).not.toContain("For global installs: auto-updates via detected package manager");
    expect(help).toContain("Update OpenClaw (git or global package)");
    expect(help).toContain("detached release worktree");
    expect(help).toContain("npm/pnpm/Bun global installs");
    expect(help).toContain("private directory");
    expect(help).toContain("rollback-protected launcher trial (activated on restart)");
    expect(help).toContain("uncommitted changes and HEAD untouched");
    expect(help).toContain(
      "Normal forward release updates run plugin maintenance after the new core is ready",
    );
    expect(help).toContain("Downgrades require confirmation");
  });
});
