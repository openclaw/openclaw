import { CANCEL_SYMBOL } from "@clack/core";
import { Command } from "commander";
import { afterAll, aroundEach, describe, expect, it, vi } from "vitest";
import { createSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createCommandResult as commandResult } from "../test-utils/npm-spec-install-test-helpers.js";
import * as channelContext from "../update/channel-context.js";
import * as release from "../update/cli.js";
import { withConsoleLogsRoutedToStderrForJson } from "./json-output-mode.js";
import * as check from "./update-cli-assertions.test-support.js";
import { createUpdateCliFixture } from "./update-cli-fixture.test-support.js";
import * as mocks from "./update-cli-mocks.test-support.js";
import * as cli from "./update-cli-modules.test-support.js";

// Keep channel-inference cases independent of the version of the build running this suite.
vi.mock("../version.js", async (original) => ({
  ...(await original<typeof import("../version.js")>()),
  VERSION: "2026.12.1",
}));

await vi.hoisted(() => import("./update-cli-mocks.test-support.js"));

const {
  defaultRuntime: runtime,
  runCommandWithTimeout: runCommand,
  updateCommand: runUpdate,
  updateGitRelease: gitUpdate,
} = cli;

describe("update-cli", () => {
  // Reuse native reader imports; each request still captures fresh state and admission.
  const inspectionWorkers = createSqliteReadOnlyWorkerScope();
  aroundEach((runTest) => inspectionWorkers.run(runTest));
  afterAll(() => inspectionWorkers.close());
  const {
    createCaseDir,
    mockPackageInstallAtCaseDir,
    setTty,
    setupNonInteractiveDowngrade,
    configSnapshot,
  } = createUpdateCliFixture();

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
      vi.mocked(cli.readConfigFileSnapshot).mockResolvedValue(
        configSnapshot(sourceConfig, { valid: false }),
      );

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
      expect(cli.readSourceConfigBestEffort).not.toHaveBeenCalled();
      expect(cli.readConfigFileSnapshot).toHaveBeenCalledOnce();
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

  it("omits internal identity authority from update status JSON", async () => {
    vi.mocked(cli.checkUpdateStatus).mockResolvedValue({
      root: "/fixture",
      installKind: "git",
      packageManager: "pnpm",
      git: {
        root: "/fixture",
        sha: null,
        tag: "v2026.12.1",
        branch: "HEAD",
        identityKnown: true,
        error: "later metadata unavailable",
        upstream: null,
        dirty: false,
        ahead: null,
        behind: null,
        fetchOk: null,
      },
    });
    await cli.updateStatusCommand({ json: true });
    const output = check.requireValue(check.lastWriteJsonCall(), "update status JSON output");
    expect(output).toMatchObject({
      channel: { value: "stable" },
      update: { git: { tag: "v2026.12.1" } },
    });
    expect(JSON.stringify(output)).not.toContain("identityKnown");
  });

  it.each(["package", "unknown", "host", "immutable", "missing Git"] as const)(
    "does not offer Keep after a captured Git context becomes %s",
    async (kind) => {
      vi.spyOn(channelContext, "readUpdateChannelContext").mockResolvedValue({
        installKind: "git",
        root: "/fixture/serving",
        currentVersion: "2026.12.1",
        installation: undefined,
      });
      vi.mocked(cli.resolveUpdateInstallIdentity).mockResolvedValue({
        installKind: kind === "missing Git" ? "git" : kind,
      });
      setTty(true);
      mocks.select.mockResolvedValue(CANCEL_SYMBOL);
      const command = await import("./update-cli/update-command.js");
      const updateCommand = vi.spyOn(command, "updateCommand");
      await cli.updateWizardCommand();
      const options = mocks.select.mock.lastCall?.[0].options;
      expect(options).toBeDefined();
      expect(options?.some(({ value }: { value: unknown }) => value === "keep")).toBe(false);
      expect(runtime.log).toHaveBeenCalledWith(
        expect.stringContaining("Choose a channel explicitly"),
      );
      expect(updateCommand).not.toHaveBeenCalled();
    },
  );

  it("uses the serving channel context for the wizard and update status", async () => {
    const context = vi.spyOn(channelContext, "readUpdateChannelContext").mockResolvedValue({
      installKind: "git",
      root: "/fixture/serving",
      currentVersion: "2026.12.3-beta.1",
      installation: { root: "/fixture/serving", version: "2026.12.3-beta.1" },
    });
    vi.mocked(cli.resolveUpdateInstallIdentity).mockResolvedValue({
      installKind: "git",
      git: { tag: "v2026.12.1", branch: "HEAD", identityKnown: true },
    });
    setTty(true);
    mocks.select.mockResolvedValue(CANCEL_SYMBOL);
    await cli.updateWizardCommand();
    expect(cli.resolveUpdateInstallIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ root: "/fixture/serving" }),
    );
    expect(mocks.select).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.arrayContaining([
          expect.objectContaining({ value: "keep", label: "Keep current (beta)" }),
        ]),
      }),
    );
    vi.mocked(cli.checkUpdateStatus).mockResolvedValue({
      root: "/fixture/serving",
      installKind: "git",
      packageManager: "pnpm",
      registry: { latestVersion: "2026.12.2" },
      git: {
        root: "/fixture/serving",
        sha: null,
        tag: "v2026.12.1",
        branch: "HEAD",
        identityKnown: true,
        upstream: null,
        dirty: false,
        ahead: null,
        behind: null,
        fetchOk: null,
      },
    });
    await cli.updateStatusCommand({ json: true });
    expect(cli.checkUpdateStatus).toHaveBeenCalledWith(
      expect.objectContaining({ root: "/fixture/serving" }),
    );
    expect(check.lastWriteJsonCall()).toMatchObject({
      currentVersion: "2026.12.3-beta.1",
      channel: { value: "beta" },
      availability: { available: false },
    });
    expect(context).toHaveBeenCalledTimes(2);
    expect(new Set(context.mock.calls.map(([params]) => params.root)).size).toBe(1);
    expect(context.mock.calls[0]?.[0].root).not.toBe("/fixture/serving");
  });

  it("shows an unknown channel and requires an explicit wizard choice after Git inference fails", async () => {
    setTty(true);
    vi.mocked(cli.resolveUpdateInstallIdentity).mockResolvedValue({
      installKind: "git",
      git: { tag: null, branch: null, error: "Git inspection failed" },
    });
    mocks.select.mockResolvedValue(CANCEL_SYMBOL);
    await cli.updateWizardCommand();
    expect(mocks.select).toHaveBeenCalledWith(
      expect.objectContaining({
        initialValue: "stable",
        options: expect.not.arrayContaining([expect.objectContaining({ value: "keep" })]),
      }),
    );
    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("Git inspection failed"));
  });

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
});
