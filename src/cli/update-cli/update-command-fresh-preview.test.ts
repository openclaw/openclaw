import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import * as updateCheck from "../../infra/update-check.js";
import { checkUpdateStatus } from "../../infra/update-check.js";
import * as devUpdateTarget from "../../infra/update-dev-target.js";
import { createManagedHandoffLeaseStore } from "../../infra/update-managed-service-handoff-lease.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "../../infra/update-npm-prefix.js";
import * as processExec from "../../process/exec.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { markForwarding } from "../../update/attach-launcher.js";
import * as installationIdentity from "../../update/installation-identity.js";
import { resolvePrefix, writeTrial } from "../../update/store.js";
import { invokeUpdateCli } from "../update-cli-invocation.test-support.js";
import { registerUpdateCli } from "../update-cli.js";
import { resolveGlobalManager } from "./shared.js";
import {
  expectFreshStatePreserved,
  installFreshUpdateFixture,
  writeFreshJson,
} from "./update-command-fresh.test-support.js";
import * as commandRun from "./update-command-run.js";
import { updateCommand } from "./update-command.js";

const account = os.userInfo();
const { fixture } = installFreshUpdateFixture(account.uid === 0 ? account.homedir : undefined);
const inheritedRunIds = ["  1c5a25f3-f46a-408b-a87f-a0f0d1f80ee7  ", " \t "] as const;

function writeConfig(config: unknown) {
  const configPath = process.env.OPENCLAW_CONFIG_PATH!;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  return writeFreshJson(configPath, config);
}

function writeStoredChannel(channel: "stable" | "beta" | "dev") {
  return writeConfig({ update: { channel } });
}

function expectJson(result: unknown) {
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(expect.objectContaining(result));
}

function prepareGitPreviewFixture() {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", fixture.root, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "OpenClaw Test");
  git("config", "user.email", "test@openclaw.invalid");
  git("add", "package.json");
  git("-c", "commit.gpgsign=false", "commit", "-m", "fixture");
  const prepare = vi.mocked(commandRun.prepareUpdateCommand).getMockImplementation()!;
  vi.mocked(commandRun.prepareUpdateCommand).mockImplementation(async (opts) => ({
    ...(await prepare(opts)),
    installKind: "git",
  }));
  writeStoredChannel("stable");
  return { git, sha: git("rev-parse", "HEAD") };
}

describe("update command admission with fresh state", () => {
  it.each(
    [false, true].flatMap((json) =>
      ["git-target-lookup-failed", "installation-mismatch"].map((reason) => ({ json, reason })),
    ),
  )(
    "renders $reason through the command without creating state (JSON=$json)",
    async ({ reason, json }) => {
      const { git } = prepareGitPreviewFixture();
      writeConfig({});
      const before = git("rev-parse", "HEAD");
      vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
        root: fixture.root,
        version: "2026.9.3",
      });
      vi.spyOn(updateCheck, "resolveUpdateInstallIdentity").mockResolvedValue(
        reason === "installation-mismatch"
          ? { installKind: "package" }
          : {
              installKind: "git",
              git: { branch: null, tag: null, error: "Git metadata unavailable" },
            },
      );
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
      await expect(updateCommand({ dryRun: true, json, restart: false })).rejects.toMatchObject({
        code: 1,
      });
      if (json) {
        expectJson({ status: "error", reason });
      } else {
        expect(log.mock.calls.flat().join("\n")).toContain(
          reason === "installation-mismatch" ? "installation changed" : "Git metadata unavailable",
        );
      }
      expect(git("rev-parse", "HEAD")).toBe(before);
      expect(fs.existsSync(fixture.databasePath)).toBe(false);
    },
  );
  it("keeps explicit Git-to-package preview outside Git serving observation", async () => {
    const { git } = prepareGitPreviewFixture();
    const head = git("rev-parse", "HEAD");
    const observe = vi
      .spyOn(installationIdentity, "readGitUpdateInstallation")
      .mockRejectedValue(new Error("Package preview must not inspect a Git serving owner"));
    await updateCommand({ channel: "stable", dryRun: true, json: true, restart: false });
    expectJson({ switchToPackage: true, updateInstallKind: "package" });
    expect(observe).not.toHaveBeenCalled();
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(fs.existsSync(fixture.databasePath)).toBe(false);
  });
  it.each([
    { phase: "trial", cached: true },
    { phase: "trial", cached: false },
    { phase: "restoring", cached: true },
    { phase: "restoring", cached: false },
  ] as const)(
    "reports active $phase as JSON without changing it (candidate cached=$cached)",
    async ({ phase, cached }) => {
      const { sha: cachedSha } = prepareGitPreviewFixture();
      const sha = cached ? cachedSha : "a".repeat(40);
      await writeTrial({
        v: 2,
        runId: "active-trial",
        phase,
        target: "releases/new/openclaw",
        previous: "releases/old/openclaw",
        version: "2026.9.3",
        createdAt: 1,
        attempts: 1,
      });
      const trialPath = path.join(resolvePrefix(), "releases", ".trial");
      const trial = fs.readFileSync(trialPath, "utf8");
      const commands = vi.spyOn(processExec, "runCommandWithTimeout");
      await expect(
        updateCommand({ sha, dryRun: true, json: true, restart: false }),
      ).rejects.toMatchObject({ code: 1 });
      expectJson({ reason: "update-running", status: "error" });
      expect(commands.mock.calls.some(([argv]) => argv.includes("cat-file"))).toBe(false);
      expect(fs.readFileSync(trialPath, "utf8")).toBe(trial);
      expect(fs.existsSync(fixture.databasePath)).toBe(false);
    },
  );
  it.each(["release-selection-mismatch", "installation-mismatch"] as const)(
    "reports %s through JSON admission without changing the release",
    async (reason) => {
      const { git, sha } = prepareGitPreviewFixture();
      const prefix = resolvePrefix();
      const selected = path.join(prefix, "releases", "selected", "openclaw");
      const other = path.join(prefix, "releases", "other", "openclaw");
      fs.mkdirSync(path.dirname(selected), { recursive: true });
      if (reason === "installation-mismatch") {
        fs.mkdirSync(selected);
        writeFreshJson(path.join(selected, "package.json"), {
          name: "openclaw",
          version: "2026.9.3",
        });
      } else {
        git("worktree", "add", "--detach", selected, sha);
        fs.mkdirSync(path.dirname(other), { recursive: true });
        git("worktree", "add", "--detach", other, sha);
      }
      const slot = path.join(prefix, "openclaw");
      fs.symlinkSync(selected, slot, "junction");
      await writeTrial({
        v: 2,
        runId: "completed-trial",
        phase: "committed",
        target: path.relative(prefix, other),
        previous: path.relative(prefix, selected),
        version: "2026.9.3",
        createdAt: 1,
        attempts: 1,
      });
      const trialPath = path.join(prefix, "releases", ".trial");
      const trial = fs.readFileSync(trialPath, "utf8");
      await expect(
        updateCommand({ sha, dryRun: true, json: true, restart: false }),
      ).rejects.toMatchObject({ code: 1 });
      expectJson({ reason, status: "error" });
      expect(fs.readFileSync(trialPath, "utf8")).toBe(trial);
      expect(fs.readlinkSync(slot)).toBe(selected);
      expect(fs.existsSync(fixture.databasePath)).toBe(false);
    },
  );
  it("reports an invalid dev preview without creating runtime state", async () => {
    const config = writeStoredChannel("dev");
    const configBytes = fs.readFileSync(config, "utf8");
    const packagePath = path.join(fixture.root, "package.json");
    const packageBytes = fs.readFileSync(packagePath, "utf8");
    vi.spyOn(devUpdateTarget, "readDevUpdateTarget").mockImplementation(() => {
      throw new Error("fixture invalid dev target");
    });
    const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });

    await expect(
      invokeUpdateCli({
        tag: "2026.9.2",
        yes: true,
        json: true,
        restart: false,
        dryRun: true,
      }),
    ).rejects.toMatchObject({ code: 1 });

    expect(defaultRuntime.error).toHaveBeenCalledExactlyOnceWith("fixture invalid dev target");
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expectFreshStatePreserved(fixture);
    expect(exit).not.toHaveBeenCalled();
    expect(createManagedHandoffLeaseStore().read(fixture.root).kind).toBe("absent");
    expect(fs.readFileSync(config, "utf8")).toBe(configBytes);
    expect(fs.readFileSync(packagePath, "utf8")).toBe(packageBytes);
  });

  it("registered update CLI reports the installed version for fresh saved-dev previews", async () => {
    writeStoredChannel("dev");
    vi.stubEnv("OPENCLAW_GIT_DIR", path.join(fixture.root, "missing-checkout"));
    const program = new Command();
    registerUpdateCli(program);

    await program.parseAsync(["update", "--dry-run", "--json", "--no-restart"], { from: "user" });

    expectJson({
      currentVersion: "2026.9.3",
      targetVersion: null,
      targetVersionReason: expect.stringContaining("Git"),
      switchToGit: true,
    });
    expect(vi.mocked(defaultRuntime.writeJson).mock.calls[0]?.[0]).toHaveProperty("run", undefined);
    expectFreshStatePreserved(fixture);
  });

  it("previews an older stable without runtime state despite an inherited run", async () => {
    vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", inheritedRunIds[0]);
    await updateCommand({ tag: "2026.9.2", dryRun: true, json: true, restart: false });

    expectJson({
      dryRun: true,
      currentVersion: "2026.9.3",
      targetVersion: "2026.9.2",
      downgradeRisk: true,
    });
    expectFreshStatePreserved(fixture);
  });

  it("previews a converted installation without changing its release ownership", async () => {
    const prefix = resolvePrefix();
    const selected = path.join(prefix, "releases", "selected", "openclaw");
    fs.mkdirSync(selected, { recursive: true });
    const manifest = writeFreshJson(path.join(selected, "package.json"), {
      name: "openclaw",
      version: "2026.9.3",
    });
    fixture.root = selected;
    vi.mocked(resolveGlobalManager).mockRestore();
    const npmPrefix = path.join(path.dirname(prefix), "npm");
    vi.stubEnv("npm_config_prefix", npmPrefix);
    const frontend = path.join(
      resolveNpmGlobalPrefixLayoutFromPrefix(npmPrefix).globalRoot,
      "openclaw",
    );
    fs.mkdirSync(frontend, { recursive: true });
    writeFreshJson(path.join(frontend, "package.json"), { name: "openclaw", version: "2026.9.1" });
    const launcher = path.join(prefix, "openclaw-launcher.mjs");
    fs.writeFileSync(launcher, "");
    await markForwarding(frontend, launcher, prefix);
    const bytes = fs.readFileSync(manifest);
    const slot = path.join(prefix, "openclaw");
    fs.symlinkSync(selected, slot, "junction");
    const status = () => checkUpdateStatus({ root: slot, includeRegistry: false });
    await expect(status()).resolves.toMatchObject({
      root: slot,
      installKind: "package",
      packageManager: "npm",
      deps: { manager: "npm" },
    });

    await updateCommand({ tag: "2026.9.2", dryRun: true, json: true, restart: false });

    expectJson({
      dryRun: true,
      mode: "npm",
      currentVersion: "2026.9.3",
      targetVersion: "2026.9.2",
    });
    expectFreshStatePreserved(fixture);
    expect(fs.readlinkSync(slot)).toBe(selected);
    expect(fs.readFileSync(manifest)).toEqual(bytes);
    expect(fs.existsSync(path.join(prefix, "releases", ".trial"))).toBe(false);
    writeFreshJson(manifest, { name: "openclaw", version: "2026.9.2" });
    await updateCommand({ dryRun: true, json: true });
    expectJson({
      actions: [
        expect.stringMatching(/already current.*plugin/i),
        expect.stringMatching(/restart.*only if plugins change/i),
      ],
    });

    fs.writeFileSync(path.join(frontend, ".openclaw-launcher"), `${manifest}\n`);
    await expect(status()).resolves.toMatchObject({ packageManager: "unknown" });
    fs.unlinkSync(path.join(frontend, ".openclaw-launcher"));
    await expect(updateCommand({ dryRun: true, json: true })).rejects.toMatchObject({ code: 0 });
    expectJson({ status: "skipped", mode: "unknown" });
  });
});
