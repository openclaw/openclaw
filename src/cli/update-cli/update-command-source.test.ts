import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveStatusRegistryUpdateChannel } from "../../commands/status.update.js";
import * as gitExec from "../../infra/git-exec.js";
import * as updateCheck from "../../infra/update-check.js";
import { readCommandProcessFailure } from "../../process/exec-result.js";
import * as processExec from "../../process/exec.js";
import { createCommandResult } from "../../test-utils/process-result.js";
import * as installationIdentity from "../../update/installation-identity.js";
import { readTrial, resolvePrefix, switchLink, writeTrial } from "../../update/store.js";
import * as shared from "./shared.js";
import { cleanupUpdateCommandTest } from "./update-command-cleanup.test-support.js";
import { inspectGitDryRunTargetSchemaVersions } from "./update-command-git.js";
import { prepareUpdateCommand } from "./update-command-run.js";
import { resolveUpdateCommandTarget } from "./update-command-target.js";

vi.mock("../../version.js", async (original) => ({
  ...(await original<typeof import("../../version.js")>()),
  VERSION: "2026.9.1",
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(cleanupUpdateCommandTest);

it("keeps Doctor's source update on dev while preserving saved extended-stable policy", async () => {
  const channel = "extended-stable";
  const home = dirs.make("doctor-source-target-");
  const root = path.join(home, "source");
  const configPath = path.join(home, "openclaw.json");
  fs.mkdirSync(root);
  execFileSync("git", ["init", "--quiet", root]);
  fs.writeFileSync(path.join(root, "package.json"), '{"name":"openclaw","version":"2026.9.4"}');
  const config = JSON.stringify({ update: { channel } });
  fs.writeFileSync(configPath, config);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  vi.stubEnv("OPENCLAW_SUPERVISOR_MODE", undefined);
  vi.stubEnv("OPENCLAW_UPDATE_RUN_HANDOFF", undefined);
  vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", undefined);
  vi.stubEnv("OPENCLAW_UPDATE_POST_CORE", undefined);
  vi.stubEnv("OPENCLAW_UPDATE_DEV_TARGET_REF", "invalid\nref");
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(path.join(home, "other-install"));
  const observe = vi
    .spyOn(installationIdentity, "readGitUpdateInstallation")
    .mockRejectedValue(new Error("Source updates keep their explicit checkout"));
  const opts = { sourceUpdate: { root }, timeout: "1200", dryRun: true };
  const prepared = await prepareUpdateCommand(opts);
  expect(prepared).toMatchObject({
    discoveredRoot: root,
    installKind: "git",
    requestedChannel: null,
  });
  const target = await resolveUpdateCommandTarget(
    opts,
    { triageTarget: { env: process.env } },
    undefined,
    prepared,
    {
      enter: async () => {
        throw new Error("Source target selection must remain read-only");
      },
    },
    1200_000,
  );
  expect(target).toMatchObject({
    root,
    channel: "dev",
    storedChannel: channel,
    updateInstallKind: "git",
    switchToPackage: false,
    devTarget: undefined,
  });
  expect(observe).not.toHaveBeenCalled();
  expect(fs.readFileSync(configPath, "utf8")).toBe(config);
  expect(fs.existsSync(path.join(home, "state"))).toBe(false);
});

it.each([
  { channel: "stable", ownerVersion: undefined },
  { channel: "beta", ownerVersion: undefined },
  { channel: "dev", ownerVersion: undefined },
  { channel: "stable", ownerVersion: "2026.9.1" },
  { channel: "stable", ownerVersion: "2026.9.1", pending: true },
  { channel: "beta", ownerVersion: "2026.9.2-beta.1" },
  { channel: "stable", ownerVersion: null },
  { channel: "stable", ownerVersion: null, selected: true },
  { channel: "stable", ownerVersion: "2026.9.1", selected: true, buildId: "serving-build" },
  {
    channel: "stable",
    ownerVersion: "2026.9.1",
    selected: true,
    buildId: "previous-serving-build",
  },
  { channel: "dev", ownerVersion: "2026.9.1" },
  { channel: "dev", ownerVersion: "2026.9.1", failCommon: true },
  { channel: "dev", ownerVersion: "2026.9.1", failCommon: "reject" },
  { channel: "dev", ownerVersion: "2026.9.1", bare: true },
  { channel: "stable", ownerVersion: "2026.9.1", bare: true },
] as const)(
  "infers configless $channel from the serving Git installation (version=$ownerVersion)",
  async (scenario) => {
    const { channel, ownerVersion } = scenario;
    const selected = "selected" in scenario;
    const home = dirs.make("git-channel-target-");
    let root = path.join(home, "source");
    const runGit = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
    fs.mkdirSync(root);
    runGit("init", "--quiet", "--initial-branch=main");
    runGit("config", "user.name", "OpenClaw Test");
    runGit("config", "user.email", "test@openclaw.invalid");
    fs.writeFileSync(path.join(root, "package.json"), '{"name":"openclaw","version":"2026.9.1"}');
    runGit("add", "package.json");
    runGit("-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    if ("bare" in scenario) {
      const bare = path.join(home, "repository.git");
      execFileSync("git", ["clone", "--bare", root, bare]);
      execFileSync("git", ["-C", bare, "config", "extensions.worktreeConfig", "true"]);
      execFileSync("git", ["-C", bare, "config", "--worktree", "core.bare", "true"]);
      execFileSync("git", ["-C", bare, "config", "--unset", "core.bare"]);
      root = path.join(home, "admitted");
      execFileSync("git", ["-C", bare, "worktree", "add", "--detach", root, "HEAD"]);
      runGit("config", "user.name", "OpenClaw Test");
      runGit("config", "user.email", "test@openclaw.invalid");
    }
    let servingRoot = root;
    if (channel !== "dev") {
      runGit("tag", channel === "beta" ? "v2026.9.2-beta.1" : "v2026.9.1");
      runGit("checkout", "--detach");
    }
    if (ownerVersion !== undefined) {
      servingRoot = selected
        ? path.join(home, "state", "git-install", "releases", "selected", "openclaw")
        : path.join(home, "serving");
      fs.mkdirSync(path.dirname(servingRoot), { recursive: true });
      runGit("worktree", "add", "--detach", servingRoot);
      if (channel === "dev") {
        runGit("branch", "serving-dev");
        runGit("config", "extensions.worktreeConfig", "true");
        const ownerGit = (...args: string[]) => execFileSync("git", ["-C", servingRoot, ...args]);
        ownerGit("config", "--worktree", "branch.main.remote", ".");
        ownerGit("config", "--worktree", "branch.main.merge", "refs/heads/serving-dev");
      }
      runGit("checkout", "main");
      fs.writeFileSync(path.join(root, "package.json"), '{"name":"openclaw","version":"2026.9.3"}');
      runGit("add", "package.json");
      runGit("-c", "commit.gpgsign=false", "commit", "-m", "unserved source");
      if (channel === "dev") {
        runGit("config", "--worktree", "branch.main.remote", ".");
        runGit("config", "--worktree", "branch.main.merge", "refs/heads/main");
      }
    }
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue(
      ownerVersion === undefined
        ? undefined
        : {
            root: servingRoot,
            version: ownerVersion,
            ...("buildId" in scenario ? { buildId: scenario.buildId } : {}),
          },
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(home, "openclaw.json"));
    vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", undefined);
    vi.stubEnv("OPENCLAW_UPDATE_RUN_HANDOFF", undefined);
    vi.stubEnv("OPENCLAW_UPDATE_POST_CORE", undefined);
    vi.stubEnv("OPENCLAW_SUPERVISOR_MODE", undefined);
    vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(root);
    if ("buildId" in scenario) {
      fs.mkdirSync(path.join(servingRoot, "dist"));
      fs.writeFileSync(
        path.join(servingRoot, "dist", "build-info.json"),
        JSON.stringify({
          commit: execFileSync("git", ["-C", servingRoot, "rev-parse", "HEAD"], {
            encoding: "utf8",
          }).trim(),
          buildId: "serving-build",
        }),
      );
    }
    if (selected) {
      await switchLink(path.relative(resolvePrefix(), servingRoot));
    }
    if ("pending" in scenario) {
      await writeTrial({
        v: 2,
        runId: "pending-preview",
        phase: "pending",
        target: "releases/pending/openclaw",
        previous: "releases/previous/openclaw",
        version: "2026.9.4",
        createdAt: 1,
        attempts: 0,
      });
    }
    const trialBefore = await readTrial();
    const stateExisted = fs.existsSync(path.join(home, "state"));
    const failCommon = "failCommon" in scenario;
    const opts = {
      dryRun: true,
      ...(failCommon ? { sha: runGit("rev-parse", "HEAD").toString().trim() } : {}),
    };
    const prepared = await prepareUpdateCommand(opts);
    const indexPath = runGit("rev-parse", "--path-format=absolute", "--git-path", "index")
      .toString()
      .trim();
    const index = fs.readFileSync(indexPath);
    const stale = new Date(1_234_567_890_000);
    fs.utimesSync(path.join(root, "package.json"), stale, stale);
    if (failCommon) {
      const run = processExec.runCommandWithTimeout;
      const failed = vi
        .spyOn(processExec, "runCommandWithTimeout")
        .mockImplementation(async (argv, options) => {
          if (argv.includes("--git-common-dir") && argv.includes(servingRoot)) {
            if ("failCommon" in scenario && scenario.failCommon === "reject") {
              throw Object.assign(new Error("common checkout could not start"), { code: "ENOENT" });
            }
            return createCommandResult({ code: 1, stderr: "common checkout unavailable" });
          }
          return run(argv, options);
        });
      await expect(
        resolveUpdateCommandTarget(
          opts,
          { triageTarget: { env: process.env } },
          undefined,
          prepared,
          {
            enter: async () => {
              throw new Error("No mutation");
            },
          },
          5000,
        ),
      ).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
      expect(failed).toHaveBeenCalledWith(
        expect.arrayContaining(["--git-common-dir"]),
        expect.anything(),
      );
      const status = await updateCheck.checkUpdateStatus({
        root: servingRoot,
        timeoutMs: 5000,
        fetchGit: true,
        includeRegistry: false,
        preparationSourceRoot: root,
        resolveRegistryChannel: (identity) =>
          resolveStatusRegistryUpdateChannel({ ...identity, currentVersion: ownerVersion }),
      });
      expect(status.git).toMatchObject({
        root: servingRoot,
        sha: runGit("rev-parse", "serving-dev").toString().trim(),
        branch: "HEAD",
        dirty: false,
        identityKnown: true,
        error: expect.stringContaining("common directory"),
      });
      expect(status.git?.upstreamSha).toBeNull();
      expect(fs.existsSync(path.join(home, "state"))).toBe(false);
      return;
    }
    const target = await resolveUpdateCommandTarget(
      opts,
      { triageTarget: { env: process.env } },
      undefined,
      prepared,
      {
        enter: async () => {
          throw new Error("Preview cannot enter mutable execution");
        },
      },
      5_000,
    );
    expect(target).toMatchObject({
      root,
      channel,
      storedChannel: null,
      updateInstallKind: "git",
    });
    if (ownerVersion !== undefined) {
      expect(target).toHaveProperty("gitUpdateInstallation", {
        root: servingRoot,
        version: ownerVersion,
        ...("buildId" in scenario ? { buildId: scenario.buildId } : {}),
      });
    }
    expect(target?.selectedGitVersion).toBe(selected ? "2026.9.1" : undefined);
    expect(target).toHaveProperty("servingGitSha");
    expect(target?.pendingGitTrial).toBe("pending" in scenario ? true : undefined);
    expect(await readTrial()).toEqual(trialBefore);
    if ("buildId" in scenario && scenario.buildId === "serving-build") {
      expect(target?.servingGitSha).toBe(
        execFileSync("git", ["-C", servingRoot, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim(),
      );
    } else if (ownerVersion !== undefined) {
      expect(target?.servingGitSha).toBeNull();
    }
    if (ownerVersion !== undefined && channel === "dev") {
      const status = await updateCheck.checkUpdateStatus({
        root: servingRoot,
        timeoutMs: 5000,
        fetchGit: true,
        includeRegistry: false,
        preparationSourceRoot: root,
        resolveRegistryChannel: (identity) =>
          resolveStatusRegistryUpdateChannel({ ...identity, currentVersion: ownerVersion }),
      });
      expect(status.git).toMatchObject({
        root: servingRoot,
        branch: "HEAD",
        sha: runGit("rev-parse", "serving-dev").toString().trim(),
        upstreamSha: runGit("rev-parse", "main").toString().trim(),
        behind: 1,
        dirty: false,
      });
      await expect(
        inspectGitDryRunTargetSchemaVersions({ root: target!.root, channel, timeoutMs: 5000 }),
      ).resolves.toMatchObject({
        sha: execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim(),
        version: "2026.9.3",
      });
    }
    expect(fs.readFileSync(indexPath)).toEqual(index);
    expect(fs.existsSync(path.join(home, "state"))).toBe(stateExisted);
  },
);

it.each(["stable", "beta"] as const)(
  "refuses a Git SHA with explicit package channel %s before discovery",
  async (channel) => {
    const discover = vi
      .spyOn(shared, "resolveUpdateRoot")
      .mockRejectedValue(new Error("discovery"));
    for (const dryRun of [true, false]) {
      await expect(prepareUpdateCommand({ sha: "a".repeat(40), channel, dryRun })).rejects.toThrow(
        "--sha cannot be combined",
      );
    }
    expect(discover).not.toHaveBeenCalled();
  },
);

it.each(["main", "a".repeat(7), "a".repeat(41), "a".repeat(64), "a".repeat(65)])(
  "refuses non-exact --sha %s before installation admission",
  async (sha) => {
    const discover = vi
      .spyOn(shared, "resolveUpdateRoot")
      .mockRejectedValue(new Error("installation admission"));
    for (const dryRun of [false, true]) {
      await expect(prepareUpdateCommand({ sha, dryRun, restart: false })).rejects.toThrow(
        /40-character|SHA-1/u,
      );
    }
    expect(discover).not.toHaveBeenCalled();
  },
);

it.each(["a".repeat(40), "A".repeat(40)])(
  "admits full --sha %s before inspecting its installation",
  async (sha) => {
    const discover = vi
      .spyOn(shared, "resolveUpdateRoot")
      .mockRejectedValue(new Error("installation admission"));
    await expect(prepareUpdateCommand({ sha, dryRun: true })).rejects.toThrow(
      "installation admission",
    );
    expect(discover).toHaveBeenCalledOnce();
  },
);

it.each(["sha1", "sha256"] as const)(
  "requires the full commit for a %s checkout before preview or update admission",
  async (format) => {
    const home = dirs.make("git-full-pin-");
    const root = path.join(home, "source");
    fs.mkdirSync(root);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    git("init", "--quiet", "--initial-branch=main", `--object-format=${format}`);
    git("config", "user.name", "OpenClaw Test");
    git("config", "user.email", "test@openclaw.invalid");
    fs.writeFileSync(path.join(root, "package.json"), '{"name":"openclaw","version":"2026.9.1"}');
    git("add", "package.json");
    git("-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    const sha = git("rev-parse", "HEAD");
    const mismatched = format === "sha256" ? sha.slice(0, 40) : sha + "a".repeat(24);
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(home, "openclaw.json"));
    vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", undefined);
    vi.stubEnv("OPENCLAW_UPDATE_RUN_HANDOFF", undefined);
    vi.stubEnv("OPENCLAW_UPDATE_POST_CORE", undefined);
    vi.stubEnv("OPENCLAW_SUPERVISOR_MODE", undefined);
    vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(root);
    for (const dryRun of [true, false]) {
      await expect(
        prepareUpdateCommand({ sha: mismatched, dryRun, restart: false }),
      ).rejects.toThrow("SHA-1");
      expect(fs.existsSync(path.join(home, "state"))).toBe(false);
    }
    if (format === "sha256") {
      await expect(prepareUpdateCommand({ sha, dryRun: true, restart: false })).rejects.toThrow(
        "SHA-1 checkout",
      );
    } else {
      await expect(
        prepareUpdateCommand({ sha, dryRun: true, restart: false }),
      ).resolves.toMatchObject({
        discoveredRoot: root,
        installKind: "git",
      });
    }
    expect(fs.existsSync(path.join(home, "state"))).toBe(false);
    if (format === "sha1") {
      const execute = gitExec.executeGitCommand;
      for (const incomplete of [
        { stdoutTruncatedBytes: 1 },
        { stderrTruncatedBytes: 1 },
        { outputLimitExceeded: true },
        { killed: true },
        { termination: "timeout" as const },
      ]) {
        const probe = vi
          .spyOn(gitExec, "executeGitCommand")
          .mockImplementation((commandRoot, args, options) =>
            args.includes("--show-object-format")
              ? Promise.resolve({
                  ...createCommandResult({ stdout: "sha1\n", ...incomplete }),
                  timeoutMs: options?.timeoutMs ?? 5000,
                })
              : execute(commandRoot, args, options),
          );
        try {
          for (const dryRun of [false, true]) {
            await expect(
              prepareUpdateCommand({ sha, dryRun, restart: false }),
            ).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
            expect(fs.existsSync(path.join(home, "state"))).toBe(false);
          }
        } finally {
          probe.mockRestore();
        }
      }
    }
    if (format === "sha1") {
      const execute = gitExec.executeGitCommand;
      const probe = vi
        .spyOn(gitExec, "executeGitCommand")
        .mockImplementation((commandRoot, args, options) =>
          args.includes("--show-object-format")
            ? Promise.resolve({
                ...createCommandResult({
                  code: null,
                  termination: "signal",
                  signal: "SIGTERM",
                  killed: true,
                }),
                timeoutMs: options?.timeoutMs ?? 5000,
              })
            : execute(commandRoot, args, options),
        );
      try {
        for (const dryRun of [true, false]) {
          const failure = await prepareUpdateCommand({ sha, dryRun, restart: false }).catch(
            (error: unknown) => error,
          );
          expect(readCommandProcessFailure(failure)?.termination).toBe("signal");
          expect(fs.existsSync(path.join(home, "state"))).toBe(false);
        }
      } finally {
        probe.mockRestore();
      }
    }
    if (format === "sha256") {
      const execute = gitExec.executeGitCommand;
      vi.spyOn(gitExec, "executeGitCommand").mockImplementation((commandRoot, args, options) =>
        args.includes("--show-object-format")
          ? Promise.resolve({
              ...createCommandResult({ stdout: "unknown-format\n" }),
              timeoutMs: options?.timeoutMs ?? 5000,
            })
          : execute(commandRoot, args, options),
      );
      await expect(prepareUpdateCommand({ sha: mismatched, dryRun: true })).rejects.toThrow(
        "Could not determine the Git object format",
      );
      expect(fs.existsSync(path.join(home, "state"))).toBe(false);
    }
  },
);

it.each([
  "implicit",
  "sha",
  "tag",
  "package-tag",
  "package-identity",
  "unknown-identity",
  "sha-package-identity",
  "tag-package-identity",
] as const)("handles failed preview identity for %s without deriving dev", async (kind) => {
  const home = dirs.make("unknown-git-channel-");
  const root = path.join(home, "source");
  fs.mkdirSync(root);
  execFileSync("git", ["init", "--quiet", root]);
  fs.writeFileSync(path.join(root, "package.json"), '{"name":"openclaw","version":"2026.9.1"}');
  execFileSync("git", ["-C", root, "add", "package.json"]);
  execFileSync("git", [
    "-C",
    root,
    "-c",
    "user.name=OpenClaw Test",
    "-c",
    "user.email=test@openclaw.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  ]);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(home, "openclaw.json"));
  vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", undefined);
  vi.stubEnv("OPENCLAW_UPDATE_RUN_HANDOFF", undefined);
  vi.stubEnv("OPENCLAW_UPDATE_POST_CORE", undefined);
  vi.stubEnv("OPENCLAW_SUPERVISOR_MODE", undefined);
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(root);
  vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue(undefined);
  vi.spyOn(updateCheck, "resolveUpdateInstallIdentity").mockResolvedValue(
    kind.includes("-identity")
      ? { installKind: kind.startsWith("unknown") ? "unknown" : "package" }
      : { installKind: "git", git: { tag: null, branch: null, error: "incomplete Git response" } },
  );
  const opts = {
    dryRun: true,
    ...(kind.startsWith("sha")
      ? { sha: "a".repeat(40) }
      : kind.startsWith("tag")
        ? { tag: "v2026.9.1" }
        : kind === "package-tag"
          ? { tag: "next" }
          : {}),
  };
  const prepared = await prepareUpdateCommand(opts);
  const enter = vi.fn(async () => {
    throw new Error("preview is read-only");
  });
  const pending = resolveUpdateCommandTarget(
    opts,
    { triageTarget: { env: process.env } },
    undefined,
    prepared,
    { enter },
    5000,
  );
  if (kind.includes("-identity")) {
    await expect(pending).rejects.toMatchObject({ reason: "installation-mismatch" });
  } else if (!kind.startsWith("sha") && !kind.startsWith("tag")) {
    await expect(pending).rejects.toMatchObject({ reason: "git-target-lookup-failed" });
  } else {
    await expect(pending).resolves.toMatchObject({
      channel: kind.startsWith("sha") ? "dev" : "stable",
    });
  }
  expect(enter).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(home, "state"))).toBe(false);
  expect(fs.existsSync(path.join(home, "openclaw.json"))).toBe(false);
});
