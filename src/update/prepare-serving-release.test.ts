import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isReleaseLauncherPathEligible } from "../../release-launcher-forward.mjs";
import { writePackageDistInventory } from "../../scripts/lib/package-dist-inventory.ts";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { stopChildProcess } from "../../test/helpers/stop-child-process.js";
import * as healthProbe from "../cli/daemon-cli/restart-health-probe.js";
import * as shared from "../cli/update-cli/shared.js";
import { tryRunReleaseUpdateCommand } from "../cli/update-cli/update-command-admission-report.js";
import { prepareUpdateCommand } from "../cli/update-cli/update-command-run.js";
import * as configMutation from "../config/mutate.js";
import * as nodeService from "../daemon/node-service.js";
import * as gatewayService from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import * as serviceFiles from "../daemon/systemd-service-files.js";
import * as gatewayCall from "../gateway/call.js";
import * as diskSpace from "../infra/disk-space.js";
import { ignoreMissingPath } from "../infra/errno.js";
import * as fsSafe from "../infra/fs-safe.js";
import * as gatewayLockProcess from "../infra/gateway-lock-process.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import * as gatewayProcessArgv from "../infra/gateway-process-argv.js";
import * as gitCommit from "../infra/git-commit.js";
import { normalizeGitPathForFilesystem } from "../infra/git-exec.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import { resolveEffectiveUpdateChannel } from "../infra/update-channels.js";
import { checkUpdateStatus } from "../infra/update-check.js";
import * as gitMetadata from "../infra/update-git-metadata.js";
import * as macosGit from "../infra/update-macos-git.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { renderUpdateRunSummary } from "../infra/update-run-notice.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import { toPublicUpdateRun } from "../infra/update-run-record.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import * as updateWrites from "../infra/update-run-write.async.js";
import {
  isolateGitIdentity,
  writeFixtureFiles,
} from "../infra/update-runner-git-candidate.test-support.js";
import * as gitTargetOwner from "../infra/update-runner-git-target.js";
import * as gitTransfer from "../infra/update-runner-git-transfer.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import * as processExec from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { runReleaseUpdateCli } from "./cli.js";
import * as serviceConversion from "./convert-service.js";
import * as installationIdentity from "./installation-identity.js";
import { writeLauncher } from "./launcher.js";
import * as prepareGitModule from "./prepare-git.js";
import { bin, node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";
import * as servingReleaseModule from "./serving-release.js";
import { readTrial, readUpdateLock, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as updateStore from "./store.js";
import * as targets from "./target.js";
import { failTrialPublication } from "./trial-publication.test-support.js";

const exec = promisify(execFile);
const servingVersion = "2026.11.20";
const targetVersion = "2026.11.21";

it.each(["build", "support", "cleanup"] as const)(
  "retains imported objects and reports cleanup uncertainty before success (%s)",
  async (phase) => {
    const fixture = await selectedRelease();
    await fixture.git("tag", `v${targetVersion}`, fixture.targetSha);
    await fixture.git("push", "origin", "--tags");
    await fixture.git("tag", "-d", `v${targetVersion}`);
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
      root: fixture.serving,
      version: phase === "cleanup" ? "2026.12.1" : servingVersion,
    });
    const failure = new CommandProcessCleanupError();
    const resolve = targets.resolveTarget;
    let retained: { root: string; keep: gitTransfer.GitCandidateTransferKeep } | undefined;
    vi.spyOn(targets, "resolveTarget").mockImplementation(async (params) => {
      const target = await resolve(params);
      if (target.kind === "git" && target.tagRefresh) {
        retained = { root: target.checkout, keep: target.tagRefresh.keep };
      }
      return target;
    });
    const command = processExec.runCommandWithTimeout;
    let reached = false;
    let candidateCwd: string | undefined;
    if (phase !== "cleanup") {
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
        if (
          (phase === "build" && argv.includes("install") && argv.includes("--frozen-lockfile")) ||
          (phase === "support" && argv.some((arg) => arg.endsWith(":src/update/check-release.ts")))
        ) {
          reached = true;
          if (phase === "build") {
            assert(typeof options === "object");
            candidateCwd = options.cwd;
          }
          throw failure;
        }
        return command(argv, options);
      });
    }
    const release = gitTransfer.releaseGitCandidateTransferKeep;
    const cleanup =
      phase === "cleanup"
        ? vi.spyOn(gitTransfer, "releaseGitCandidateTransferKeep").mockImplementation(async () => {
            reached = true;
            throw failure;
          })
        : undefined;
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    try {
      expect(
        await prepareUpdate({
          runId,
          runningRoot: fixture.serving,
          admittedInstallKind: "git",
          runningVersion: servingVersion,
          channel: "stable",
          node,
        }),
      ).toMatchObject({ status: "failed", reason: "update-failed" });
      expect(reached).toBe(true);
      expect((await getUpdateRunAsync(runId))?.steps).toContainEqual(
        expect.objectContaining({
          step: "outcome",
          status: "failed",
          detail: expect.stringContaining(failure.message),
        }),
      );
      assert(retained);
      const keepPath = (
        await fixture.git(
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          `objects/pack/pack-${retained.keep.hash}.keep`,
        )
      ).stdout.trim();
      expect(await fs.readFile(keepPath, "utf8")).toBe(`${retained.keep.message}\n`);
      if (phase === "build") {
        assert(candidateCwd);
        expect((await fs.stat(candidateCwd)).isDirectory()).toBe(true);
        expect((await fs.stat(path.join(candidateCwd, "package.json"))).isFile()).toBe(true);
        const registered = (await fixture.git("worktree", "list", "--porcelain", "-z")).stdout
          .split("\0")
          .filter((line) => line.startsWith("worktree "));
        const canonicalRoots = await Promise.all(
          registered.map((line) =>
            fs.realpath(normalizeGitPathForFilesystem(line.slice("worktree ".length))),
          ),
        );
        expect(canonicalRoots).toContain(await fs.realpath(candidateCwd));
      } else {
        expect(candidateCwd).toBeUndefined();
      }
    } finally {
      cleanup?.mockRestore();
      if (retained) {
        await release({
          keep: retained.keep,
          probeTimeoutMs: 10_000,
          target: {
            cwd: retained.root,
            argv: [],
            name: "fixture-cleanup",
            runCommand: command,
            timeoutMs: 10_000,
            stepIndex: 0,
            totalSteps: 1,
          },
        });
      }
      if (candidateCwd) {
        await command(
          ["git", "-C", fixture.checkout, "worktree", "remove", "--force", candidateCwd],
          { timeoutMs: 10_000 },
        );
        await fs.rm(path.dirname(candidateCwd), { recursive: true, force: true });
      }
    }
  },
);

it("preserves the object-volume capacity refusal before importing or changing the slot", async () => {
  const fixture = await selectedRelease();
  await fixture.git("tag", `v${targetVersion}`, fixture.targetSha);
  await fixture.git("push", "origin", "--tags");
  await fixture.git("tag", "-d", `v${targetVersion}`);
  const objectDirectory = (
    await fixture.git("rev-parse", "--path-format=absolute", "--git-path", "objects")
  ).stdout.trim();
  const refs = (await fixture.git("show-ref")).stdout;
  const config = await fs.readFile(path.join(fixture.checkout, ".git", "config"));
  const fetchPath = path.join(fixture.checkout, ".git", "FETCH_HEAD");
  const fetchHead = await fs.readFile(fetchPath).catch(ignoreMissingPath);
  const selected = await fs.realpath(path.join(fixture.prefix, "openclaw"));
  const readSpace = diskSpace.tryReadDiskSpace;
  let denied = 0;
  vi.spyOn(diskSpace, "tryReadDiskSpace").mockImplementation((targetPath) => {
    if (targetPath === objectDirectory) {
      denied++;
      return { targetPath, checkedPath: targetPath, availableBytes: 1, totalBytes: 1 };
    }
    return readSpace(targetPath);
  });
  const command = processExec.runCommandWithTimeout;
  let imported = false;
  vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation((argv, options) => {
    imported ||= argv.includes("index-pack");
    return command(argv, options);
  });
  const { runId } = await createUpdateRunAsync({ trigger: "cli" });
  const outcome = await prepareUpdate({
    runId,
    runningRoot: fixture.serving,
    admittedInstallKind: "git",
    runningVersion: servingVersion,
    channel: "stable",
    node,
  });
  expect(outcome).toMatchObject({ status: "failed", reason: "snapshot-capacity-insufficient" });
  assert(outcome.status === "failed");
  expect(outcome.message).toMatch(/need \d+ bytes/u);
  expect(outcome.message).toContain("1 bytes available");
  expect(outcome.message).toContain("Free space on this volume and retry");
  const homePaths = Array.from(
    new Set([root, await fs.realpath(root)].flatMap((home) => [home, home.replaceAll("\\", "/")])),
  ).toSorted((a, b) => b.length - a.length);
  const nextAction = homePaths.reduce(
    (message, home) => message.replaceAll(home, "~"),
    outcome.message,
  );
  const recorded = await getUpdateRunAsync(runId);
  expect(recorded).toMatchObject({
    status: "failed",
    reason: "snapshot-capacity-insufficient",
    origin: { nextAction },
  });
  for (const home of homePaths) {
    expect(recorded?.origin.nextAction).not.toContain(home);
  }
  expect(denied).toBe(1);
  expect(imported).toBe(false);
  expect((await fixture.git("show-ref")).stdout).toBe(refs);
  expect(await fs.readFile(path.join(fixture.checkout, ".git", "config"))).toEqual(config);
  expect(await fs.readFile(fetchPath).catch(ignoreMissingPath)).toEqual(fetchHead);
  expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(selected);
  expect(await readTrial()).toBeNull();
});

it.each(["refused", "current", "pending"] as const)(
  "reports retained-pack cleanup advice without changing the %s outcome",
  async (phase) => {
    const fixture = await selectedRelease();
    const selectedSha = phase === "current" ? fixture.servingSha : fixture.targetSha;
    await fixture.git("tag", "v2026.12.1", selectedSha);
    await fixture.git("push", "origin", "--tags");
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
      root: fixture.serving,
      version: phase === "refused" ? "2027.1.1" : servingVersion,
      buildId: "serving-build",
    });
    if (phase === "current") {
      await fs.writeFile(
        path.join(fixture.serving, "openclaw.mjs"),
        'console.log(JSON.stringify({status:"ok",changed:false,warnings:[],sync:{changed:false,switchedToBundled:[],switchedToNpm:[],warnings:[],errors:[]},npm:{changed:false,outcomes:[]}}));',
      );
    }
    let retained: { root: string; keep: gitTransfer.GitCandidateTransferKeep } | undefined;
    let keepPath: string | undefined;
    const resolve = targets.resolveTarget;
    vi.spyOn(targets, "resolveTarget").mockImplementation(async (params) => {
      const target = await resolve(params);
      if (target.kind === "git" && target.tagRefresh) {
        retained = { root: target.checkout, keep: target.tagRefresh.keep };
        keepPath = (
          await fixture.git(
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            `objects/pack/pack-${retained.keep.hash}.keep`,
          )
        ).stdout.trim();
      }
      return target;
    });
    const unlink = fs.unlink;
    let denied = 0;
    const remove = vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
      if (file === keepPath) {
        denied++;
        throw Object.assign(new Error("retained pack fixture denied"), { code: "EACCES" });
      }
      return unlink(file);
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    try {
      const outcome = await prepareUpdate({
        runId,
        runningRoot: fixture.serving,
        admittedInstallKind: "git",
        runningVersion: servingVersion,
        channel: "stable",
        node,
      });
      expect(outcome.status).toBe(phase === "refused" ? "failed" : phase);
      if (phase === "refused") {
        expect(outcome).toMatchObject({ reason: "downgrade-confirmation-required" });
      }
      expect(denied).toBe(1);
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("Release tag object retention could not be cleaned up"),
      );
      assert(keepPath);
      expect((await fs.stat(keepPath)).isFile()).toBe(true);
    } finally {
      remove.mockRestore();
      if (retained) {
        await gitTransfer.releaseGitCandidateTransferKeep({
          keep: retained.keep,
          probeTimeoutMs: 5000,
          target: {
            cwd: retained.root,
            argv: [],
            name: "fixture-cleanup",
            runCommand: processExec.runCommandWithTimeout,
            timeoutMs: 5000,
            stepIndex: 0,
            totalSteps: 1,
          },
        });
      }
    }
  },
);

it.each(["live", "selected"] as const)(
  "preserves serving tags and retry channel after a %s downgrade refusal",
  async (authority) => {
    const fixture = await selectedRelease({ serving: "2026.11.22", target: "2026.11.20" });
    const tag = "v2026.11.22";
    await fixture.git("tag", tag, fixture.servingSha);
    await fixture.git("push", "origin", `refs/tags/${tag}`);
    const remote = (await fixture.git("remote", "get-url", "origin")).stdout.trim();
    await exec("git", ["--git-dir", remote, "update-ref", `refs/tags/${tag}`, fixture.targetSha]);
    const refs = (await fixture.git("show-ref")).stdout;
    const config = await fs.readFile(path.join(fixture.checkout, ".git", "config"));
    const fetchPath = path.join(fixture.checkout, ".git", "FETCH_HEAD");
    const fetchHead = await fs.readFile(fetchPath).catch(() => null);
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
      root: fixture.serving,
      version: authority === "live" ? "2026.11.23" : "2026.11.1",
    });
    const build = vi.spyOn(prepareGitModule, "prepareGit");
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    expect(
      await prepareUpdate({
        runId,
        runningRoot: fixture.serving,
        admittedInstallKind: "git",
        runningVersion: "2026.11.22",
        channel: "stable",
        node,
      }),
    ).toMatchObject({
      status: "failed",
      reason: "downgrade-confirmation-required",
    });
    expect(build).not.toHaveBeenCalled();
    expect((await fixture.git("show-ref")).stdout).toBe(refs);
    expect(await fs.readFile(path.join(fixture.checkout, ".git", "config"))).toEqual(config);
    expect(await fs.readFile(fetchPath).catch(() => null)).toEqual(fetchHead);
    const status = await checkUpdateStatus({
      root: fixture.serving,
      includeRegistry: false,
      fetchGit: false,
    });
    expect(resolveEffectiveUpdateChannel({ ...status, currentVersion: "2026.11.22" }).channel).toBe(
      "stable",
    );
    expect(await readTrial()).toBeNull();
  },
);

it.each([false, true])(
  "publishes accepted tag objects only after current success (conflict=%s)",
  async (conflict) => {
    const fixture = await selectedRelease();
    await fixture.git("tag", "v2026.12.1", fixture.servingSha);
    await fixture.git("tag", "-a", "v2026.11.1", fixture.servingSha, "-m", "previous");
    await fixture.git("push", "origin", "--tags");
    const remote = (await fixture.git("remote", "get-url", "origin")).stdout.trim();
    await exec("git", [
      "--git-dir",
      remote,
      "update-ref",
      "refs/tags/v2026.11.1",
      fixture.targetSha,
    ]);
    const old = (await fixture.git("rev-parse", "refs/tags/v2026.11.1")).stdout.trim();
    await fs.writeFile(
      path.join(fixture.serving, "openclaw.mjs"),
      'console.log(JSON.stringify({status:"ok",changed:false,warnings:[],sync:{changed:false,switchedToBundled:[],switchedToNpm:[],warnings:[],errors:[]},npm:{changed:false,outcomes:[]}}));',
    );
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
      root: fixture.serving,
      version: servingVersion,
      buildId: "serving-build",
    });
    const publish = gitTargetOwner.publishGitTagUpdates;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const sync = vi
      .spyOn(gitTargetOwner, "publishGitTagUpdates")
      .mockImplementation(async (params) => {
        expect((await getUpdateRunAsync(runId))?.status).toBe("skipped");
        expect((await fixture.git("rev-parse", "refs/tags/v2026.11.1")).stdout.trim()).toBe(old);
        if (conflict) {
          await fixture.git("update-ref", "refs/tags/v2026.11.1", fixture.servingSha);
        }
        return publish(params);
      });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: fixture.serving,
      admittedInstallKind: "git",
      runningVersion: servingVersion,
      channel: "stable",
      node,
    });
    expect(outcome).toMatchObject({ status: "current" });
    expect(sync).toHaveBeenCalledOnce();
    expect((await fixture.git("rev-parse", "refs/tags/v2026.11.1")).stdout.trim()).toBe(
      conflict ? fixture.servingSha : fixture.targetSha,
    );
    if (conflict) {
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("accepted Git tags could not be refreshed"),
      );
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
    expect(
      (await fs.readdir(path.join(fixture.checkout, ".git", "objects", "pack"))).filter((name) =>
        name.endsWith(".keep"),
      ),
    ).toEqual([]);
  },
);

async function observeMarkerCreates(failAt?: string) {
  const failedPath = failAt
    ? path.join(await fs.realpath(path.dirname(failAt)), path.basename(failAt))
    : undefined;
  const creates: string[] = [];
  const makeRoot = fsSafe.root;
  vi.spyOn(fsSafe, "root").mockImplementation(async (...args) => {
    const owner = await makeRoot(...args);
    const create = owner.create.bind(owner);
    vi.spyOn(owner, "create").mockImplementation(async (...input) => {
      const file = path.join(args[0], input[0]);
      creates.push(file);
      if (file === failedPath) {
        throw new Error("frontend marker write failed");
      }
      return Reflect.apply(create, owner, input);
    });
    return owner;
  });
  return creates;
}

async function selectedRelease(versions = { serving: servingVersion, target: targetVersion }) {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const fixture = await repository(false, ">=1", true, undefined, undefined, versions.serving);
  const git = (...args: string[]) => exec("git", ["-C", fixture.checkout, ...args]);
  await git("config", "user.email", "prepare@example.invalid");
  await git("config", "user.name", "Prepare Fixture");
  await fs.writeFile(
    path.join(fixture.checkout, ".gitignore"),
    "dist/\nsteps.txt\nui-builds.txt\n",
  );
  await git("add", ".gitignore");
  await git("commit", "-m", "ignore generated build files");
  const servingSha = (await git("rev-parse", "HEAD")).stdout.trim();
  const prefix = resolvePrefix();
  let serving = path.join(prefix, "releases", "serving", "openclaw");
  await fs.mkdir(path.dirname(serving), { recursive: true });
  await git("worktree", "add", "--detach", serving, servingSha);
  serving = await fs.realpath(serving);
  await fs.mkdir(path.join(serving, "dist"));
  await fs.writeFile(
    path.join(serving, "dist", "build-info.json"),
    JSON.stringify({ commit: servingSha, buildId: "serving-build" }),
  );
  const packagePath = path.join(fixture.checkout, "package.json");
  const metadata = JSON.parse(await fs.readFile(packagePath, "utf8"));
  await fs.writeFile(packagePath, JSON.stringify({ ...metadata, version: versions.target }));
  await git("add", "package.json");
  await git("commit", "-m", "next release");
  const targetSha = (await git("rev-parse", "HEAD")).stdout.trim();
  await git("push", "origin", "HEAD:main");
  let updater = path.join(root, "updater");
  await git("worktree", "add", "--detach", updater, targetSha);
  updater = await fs.realpath(updater);
  await fs.mkdir(path.join(updater, "dist"));
  await fs.writeFile(
    path.join(updater, "dist", "build-info.json"),
    JSON.stringify({ commit: targetSha, buildId: "updater-build" }),
  );
  await switchLink(path.relative(prefix, serving));
  // These belong to the repository owner, not the selected running release.
  await fs.appendFile(packagePath, "\n ");
  await fs.writeFile(path.join(fixture.checkout, "local-work.txt"), "uncommitted owner work\n");
  openOpenClawStateDatabase({ env: process.env });
  return { ...fixture, git, packagePath, prefix, serving, servingSha, updater, targetSha };
}

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
});

it.each(
  (["git", "package"] as const).flatMap((kind) =>
    (
      [
        "committed",
        "rolled-back",
        "foreign",
        "marker-failure",
        "foreign-marker",
        "tracked-marker",
      ] as const
    ).map((outcome) => ({
      kind,
      outcome,
    })),
  ),
)(
  "retains the invoking Git frontend through $kind update ($outcome)",
  async ({ kind, outcome }) => {
    const fixture = await selectedRelease();
    await fs.unlink(path.join(fixture.prefix, "openclaw"));
    const serving = kind === "git" ? fixture.checkout : path.join(root, "serving-checkout");
    if (kind === "package") {
      await fixture.git("worktree", "move", fixture.serving, serving);
    } else {
      await fixture.git("reset", "--hard", fixture.servingSha);
      await fs.rm(path.join(serving, "local-work.txt"));
      await fs.mkdir(path.join(serving, "dist"), { recursive: true });
      await fs.writeFile(
        path.join(serving, "dist", "build-info.json"),
        JSON.stringify({
          version: servingVersion,
          commit: fixture.servingSha,
          buildId: "serving-build",
        }),
      );
    }
    const frontend =
      outcome === "foreign"
        ? path.join(root, "foreign-checkout")
        : kind === "git"
          ? fixture.updater
          : fixture.checkout;
    if (outcome === "foreign") {
      await fs.mkdir(frontend);
      await exec("git", ["init", "--template=", frontend]);
      await fs.writeFile(
        path.join(frontend, "package.json"),
        '{"name":"openclaw","version":"2026.11.20"}',
      );
    }
    const frontendMarker =
      (kind === "git" && outcome !== "foreign") ||
      outcome === "foreign-marker" ||
      outcome === "tracked-marker"
        ? path.join(frontend, ".openclaw-launcher")
        : path.join(frontend, ".git", "openclaw-launcher");
    const servingMarker =
      kind === "git"
        ? path.join(serving, ".git", "openclaw-launcher")
        : path.join(serving, ".openclaw-launcher");
    const entry = path.join(frontend, "frontend.mjs");
    await fs.copyFile(
      new URL("../../release-launcher-forward.mjs", import.meta.url),
      path.join(frontend, "release-launcher-forward.mjs"),
    );
    await fs.writeFile(
      entry,
      'import { forwardToReleaseLauncher } from "./release-launcher-forward.mjs"; if (!(await forwardToReleaseLauncher(new URL("./", import.meta.url)))) console.log("old-frontend");',
    );
    if (kind === "package") {
      await fs.writeFile(path.join(serving, "openclaw.mjs"), 'console.log("serving-release");');
    }
    await fs.writeFile(path.join(serving, "dist", "entry.js"), 'console.log("serving-release");');
    await fs.writeFile(
      path.join(serving, "dist", "index.js"),
      'process.on("message", m => { if (m.type === "openclaw.stop") process.exit(0); }); console.log("serving-ready"); setInterval(() => {}, 1000);',
    );
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(
      createMockGatewayService({
        hasInstalledDefinition: async () => true,
        readCommand: async () => ({
          programArguments: [node, path.join(serving, "openclaw.mjs"), "gateway", "run"],
          environment: { OPENCLAW_STATE_DIR: path.dirname(fixture.prefix) },
        }),
      }),
    );
    const stageService = vi
      .spyOn(serviceConversion, "stageReleaseService")
      .mockImplementation(async ({ runningRoot }) => {
        expect(runningRoot).toBe(serving);
      });
    const packed = path.join(root, "packed", "package");
    await fs.mkdir(path.join(packed, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(packed, "package.json"),
      JSON.stringify({ name: "openclaw", version: targetVersion, type: "module" }),
    );
    await fs.writeFile(
      path.join(packed, "openclaw.mjs"),
      'console.log(process.argv.includes("check-release") ? JSON.stringify({ok:true,surfaces:[]}) : "candidate-release");',
    );
    await fs.writeFile(path.join(packed, "dist", "entry.js"), 'console.log("candidate-release");');
    await fs.writeFile(path.join(packed, "dist", "build-info.json"), '{"buildId":"package-build"}');
    await fs.writeFile(
      path.join(packed, "dist", "index.js"),
      outcome === "committed"
        ? 'process.on("message", m => { if (m.type === "openclaw.stop") process.exit(0); if (m.type === "openclaw.trial" && m.trial?.phase === "committed") console.log("candidate-ready"); }); process.send({type:"openclaw.ready",buildId:"package-build"}); setInterval(() => {},1000);'
        : "process.exit(78);",
    );
    for (const name of ["check-release", "gateway-trial"]) {
      await fs.writeFile(path.join(packed, "dist", `${name}-fixture.mjs`), "");
    }
    const archive = path.join(root, "candidate.tgz");
    await exec("tar", ["-czf", archive, "-C", path.dirname(packed), "package"]);
    await fs.symlink(requireNodeTool("npm"), path.join(bin, "npm"));
    let targetSha: string | undefined;
    if (kind === "package") {
      vi.spyOn(targets, "resolveTarget").mockResolvedValue({
        kind: "package",
        version: targetVersion,
        spec: archive,
        engines: {},
      });
    } else {
      const sourceGit = async (...args: string[]) =>
        (await exec("git", ["-C", fixture.source, ...args])).stdout.trim();
      await sourceGit("fetch", path.join(root, "remote.git"), "main");
      await sourceGit("reset", "--hard", "FETCH_HEAD");
      const manifest = JSON.parse(
        await fs.readFile(path.join(fixture.source, "package.json"), "utf8"),
      );
      await fs.writeFile(
        path.join(fixture.source, "package.json"),
        JSON.stringify({ ...manifest, type: "module", version: targetVersion }),
      );
      const runtimeFiles: Record<string, string> = {};
      for (const file of await fs.readdir(path.join(packed, "dist"))) {
        runtimeFiles[file] = await fs.readFile(path.join(packed, "dist", file), "utf8");
      }
      await fs.copyFile(
        path.join(packed, "openclaw.mjs"),
        path.join(fixture.source, "openclaw.mjs"),
      );
      await fs.writeFile(
        path.join(fixture.source, "build.cjs"),
        `const fs=require('node:fs'); fs.mkdirSync('dist',{recursive:true}); for(const [file,content] of Object.entries(${JSON.stringify(runtimeFiles)})) fs.writeFileSync('dist/'+file,content);`,
      );
      await sourceGit("add", "package.json", "openclaw.mjs", "build.cjs");
      await sourceGit("commit", "-m", "candidate runtime");
      await sourceGit("push", path.join(root, "remote.git"), "HEAD:main");
      targetSha = await sourceGit("rev-parse", "HEAD");
    }
    if (outcome === "marker-failure") {
      await observeMarkerCreates(frontendMarker);
    }
    let preservedMarker: string | undefined;
    if (outcome === "foreign-marker" || outcome === "tracked-marker") {
      const foreignLauncher = path.join(root, "foreign-launcher.mjs");
      await fs.writeFile(foreignLauncher, 'console.log("foreign-frontend");');
      preservedMarker = `${foreignLauncher}\n`;
      await fs.writeFile(frontendMarker, preservedMarker);
      if (outcome === "tracked-marker") {
        await exec("git", ["-C", frontend, "add", ".openclaw-launcher"]);
        await exec("git", ["-C", frontend, "commit", "-m", "track operator marker"]);
      }
    }
    const update = runReleaseUpdateCli({
      runningRoot: frontend,
      channel: kind === "git" ? "dev" : "stable",
      ...(targetSha ? { sha: targetSha } : {}),
      yes: true,
      json: true,
      restart: false,
    });
    const exitCode = process.exitCode;
    try {
      if (outcome === "foreign") {
        await expect(update).rejects.toThrow("installation");
        expect(await readTrial()).toBeNull();
        expect(stageService).not.toHaveBeenCalled();
        await expect(fs.access(frontendMarker)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.access(servingMarker)).rejects.toMatchObject({ code: "ENOENT" });
        return;
      }
      await update;
      const [record] = await listUpdateRunsAsync();
      if (outcome === "marker-failure" || preservedMarker) {
        expect(record).toMatchObject({ status: "failed", reason: "update-failed" });
        expect(JSON.stringify(record)).toContain(
          preservedMarker ? "was preserved" : "frontend marker write failed",
        );
        expect(renderUpdateRunSummary(record!)).toContain("The update could not be completed");
        expect(await readTrial()).toBeNull();
        if (preservedMarker) {
          expect(stageService).not.toHaveBeenCalled();
          await expect(fs.lstat(path.join(fixture.prefix, "openclaw"))).rejects.toMatchObject({
            code: "ENOENT",
          });
          await expect(fs.lstat(servingMarker)).rejects.toMatchObject({ code: "ENOENT" });
          expect(await fs.readFile(frontendMarker, "utf8")).toBe(preservedMarker);
          const env = Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCLAW_")),
          );
          expect((await exec(node, [entry, "--version"], { env })).stdout.trim()).toBe(
            "foreign-frontend",
          );
          if (outcome === "tracked-marker") {
            expect(
              (await exec("git", ["-C", frontend, "show", "HEAD:.openclaw-launcher"])).stdout,
            ).toBe(preservedMarker);
          }
        }
        return;
      }
      expect(record).toMatchObject({
        status: "running",
        phase: "activating",
        before: { version: servingVersion },
      });
      expect(stageService).toHaveBeenCalledTimes(kind === "package" ? 1 : 0);
      expect(await fs.readFile(frontendMarker, "utf8")).toBe(
        `${path.join(fixture.prefix, "openclaw-launcher.mjs")}\n`,
      );
      expect(path.resolve(fixture.prefix, (await readTrial())!.previous)).toBe(serving);
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCLAW_")),
      );
      const launcher = path.join(fixture.prefix, "openclaw-launcher.mjs");
      expect(isReleaseLauncherPathEligible(launcher, await fs.realpath(launcher))).toBe(true);
      expect((await exec(node, [entry, "--version"], { env })).stdout.trim()).toBe(
        "serving-release",
      );
      const gateway = spawn(node, [entry, "gateway", "run"], {
        env: { ...env, OPENCLAW_STATE_DIR: path.dirname(fixture.prefix) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      try {
        const [output] = await once(gateway.stdout!, "data", {
          signal: AbortSignal.timeout(10_000),
        });
        expect(String(output)).toContain(
          outcome === "committed" ? "candidate-ready" : "serving-ready",
        );
        expect(await readTrial()).toMatchObject({ phase: outcome });
        expect((await exec(node, [entry, "--version"], { env })).stdout.trim()).toBe(
          outcome === "committed" ? "candidate-release" : "serving-release",
        );
      } finally {
        await stopChildProcess(gateway, 5_000);
      }
    } finally {
      process.exitCode = exitCode;
    }
  },
);

it.each([false, true])(
  "preserves a pending release during plugin-only maintenance (pending=%s)",
  async (pending) => {
    const fixture = await selectedRelease();
    const plugins = {
      status: "ok",
      changed: true,
      warnings: [],
      sync: { changed: true, switchedToBundled: [], switchedToNpm: [], warnings: [], errors: [] },
      npm: { changed: false, outcomes: [] },
    };
    await fs.writeFile(
      path.join(fixture.serving, "openclaw.mjs"),
      `console.log(${JSON.stringify(JSON.stringify(plugins))});`,
    );
    const earlier = await createUpdateRunAsync({ trigger: "cli" });
    if (pending) {
      await writeTrial({
        v: 2,
        runId: earlier.runId,
        phase: "pending",
        target: path.relative(fixture.prefix, fixture.updater),
        previous: path.relative(fixture.prefix, fixture.serving),
        version: targetVersion,
        createdAt: 0,
        attempts: 0,
      });
    }
    const trial = await readTrial();
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: fixture.serving,
      admittedInstallKind: "git",
      runningVersion: servingVersion,
      channel: "dev",
      sha: fixture.servingSha,
      node,
    });
    expect(outcome).toMatchObject({
      status: "current",
      pluginsChanged: true,
      restartRequired: !pending,
    });
    expect(await readTrial()).toEqual(trial);
    expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.serving);
    if (pending) {
      expect((await getUpdateRunAsync(earlier.runId))?.status).toBe("running");
      expect((await getUpdateRunAsync(runId))?.origin.nextAction).toContain("pending release");
    }
  },
);

it.each(["current", "failed", "failed-after-edit"] as const)(
  "owns an explicit local channel change through %s preparation",
  async (result) => {
    const fixture = await selectedRelease();
    const configPath = path.join(root, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(configPath, JSON.stringify({ update: { channel: "stable" } }));
    const competingConfig = '{\n  // operator edit\n  update: { channel: "beta", },\n}\n';
    vi.spyOn(prepareGitModule, "prepareGit").mockImplementation(async () => {
      expect((await readUpdateLock())?.runId).toBe(runId);
      expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe("dev");
      if (result === "failed-after-edit") {
        await fs.writeFile(configPath, competingConfig);
      }
      return { ok: false, reason: "fixture-build-stopped", stderrTail: "expected stop" };
    });
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: fixture.serving,
      admittedInstallKind: "git",
      runningVersion: servingVersion,
      channel: "dev",
      requestedChannel: "dev",
      sha: result === "current" ? fixture.servingSha : fixture.targetSha,
      node,
    });
    expect(outcome).toMatchObject(
      result === "current"
        ? { status: "current" }
        : { status: "failed", reason: "fixture-build-stopped" },
    );
    const saved = await fs.readFile(configPath, "utf8");
    if (result === "failed-after-edit") {
      expect(saved).toBe(competingConfig);
    } else {
      expect(JSON.parse(saved).update.channel).toBe(result === "current" ? "dev" : "stable");
    }
  },
);

it.each([false, true])(
  "records preparation and channel restoration failures (throw=%s)",
  async (throws) => {
    const fixture = await selectedRelease();
    const configPath = path.join(root, "state", "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(configPath, JSON.stringify({ update: { channel: "stable" } }));
    vi.spyOn(prepareGitModule, "prepareGit").mockImplementation(async () => {
      if (throws) {
        throw new Error("fixture preparation failure");
      }
      return {
        ok: false,
        reason: "fixture-build-stopped",
        stderrTail: "fixture preparation failure",
      };
    });
    const mutate = configMutation.mutateConfigFileWithRetry;
    let writes = 0;
    let statusBeforeRestore: string | undefined;
    vi.spyOn(configMutation, "mutateConfigFileWithRetry").mockImplementation(async (params) => {
      if (++writes === 2) {
        statusBeforeRestore = (await listUpdateRunsAsync())[0]?.status;
        throw new Error("fixture channel restoration failure");
      }
      return mutate(params);
    });
    const finish = vi.spyOn(updateWrites, "finishUpdateRunAsync");
    const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    const exitCode = process.exitCode;
    await runReleaseUpdateCli({
      json: true,
      restart: false,
      runningRoot: fixture.serving,
      channel: "dev",
      sha: fixture.targetSha,
    })
      .then(() => {
        expect(process.exitCode).toBe(1);
      })
      .finally(() => {
        process.exitCode = exitCode;
      });
    const [record] = await listUpdateRunsAsync();
    expect(statusBeforeRestore).toBe("running");
    expect(finish).toHaveBeenCalledOnce();
    expect(record).toMatchObject({ status: "failed", reason: "update-failed" });
    expect(output).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
    for (const rendered of [JSON.stringify(record), renderUpdateRunSummary(record!)]) {
      expect(rendered).toContain("fixture preparation failure");
      expect(rendered).toContain("fixture channel restoration failure");
      expect(rendered).toContain("saved update channel");
      expect(rendered).not.toContain("before anything changed");
    }
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe("dev");
    expect(await readUpdateLock()).toBeNull();
    expect(await readTrial()).toBeNull();
  },
);

it.each([undefined, "stable"] as const)(
  "preserves a competing channel edit after RPC restoration (previous=%s)",
  async (previous) => {
    const fixture = await selectedRelease();
    const configPath = path.join(root, "state", "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(configPath, JSON.stringify({ update: { channel: previous } }));
    vi.spyOn(gatewayCall, "prepareLocalGatewayRestartConnection").mockResolvedValue(undefined);
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    const observe = installationIdentity.readGitUpdateInstallation;
    let edited = false;
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockImplementation(
      async (...args) => {
        if (!edited) {
          expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe(previous);
          edited = true;
          await configMutation.mutateConfigFileWithRetry({
            base: "source",
            afterWrite: { mode: "auto" },
            mutate: (next) => {
              next.update = { ...next.update, channel: "beta" };
            },
          });
        }
        return observe(...args);
      },
    );
    const build = vi.spyOn(prepareGitModule, "prepareGit").mockResolvedValue({
      ok: false,
      reason: "fixture-build-stopped",
      stderrTail: "Unexpected staging",
    });
    const exitCode = process.exitCode;
    await runReleaseUpdateCli({
      json: true,
      restart: true,
      yes: true,
      runningRoot: fixture.updater,
      channel: "dev",
      storedChannel: previous,
    })
      .then(() => {
        expect(process.exitCode).toBe(1);
      })
      .finally(() => {
        process.exitCode = exitCode;
      });
    const [run] = await listUpdateRunsAsync();
    expect(run).toMatchObject({ status: "failed", reason: "update-failed" });
    expect(run?.origin.nextAction).toContain("channel changed");
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).update.channel).toBe("beta");
    expect(build).not.toHaveBeenCalled();
    expect(await readTrial()).toBeNull();
  },
);

it.each([
  { phase: "rename", implicit: false, tagFailure: false },
  { phase: "directory-sync", implicit: false, tagFailure: false },
  { phase: "rename", implicit: true, tagFailure: false },
  { phase: "directory-sync", implicit: true, tagFailure: false },
  { phase: "directory-sync", implicit: true, tagFailure: true },
] as const)(
  "keeps publication ownership at the Git trial writer ($phase, implicit=$implicit, tagFailure=$tagFailure)",
  async ({ phase, implicit, tagFailure }) => {
    const fixture = await selectedRelease();
    if (implicit) {
      await fixture.git("tag", `v${targetVersion}`, fixture.targetSha);
      await fixture.git("push", "origin", "--tags");
      await fixture.git("tag", "-d", `v${targetVersion}`);
    }
    const earlier = await createUpdateRunAsync({ trigger: "cli" });
    if (phase === "rename") {
      await writeTrial({
        v: 2,
        runId: earlier.runId,
        phase: "pending",
        target: path.relative(fixture.prefix, fixture.serving),
        previous: path.relative(fixture.prefix, fixture.serving),
        version: servingVersion,
        createdAt: 0,
        attempts: 0,
      });
    }
    const prior = await readTrial();
    const fault = failTrialPublication(fixture.prefix, phase);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const publish = gitTargetOwner.publishGitTagUpdates;
    const tagSync = vi
      .spyOn(gitTargetOwner, "publishGitTagUpdates")
      .mockImplementation(async (params) => {
        expect(fault.published()).toBe(true);
        if (tagFailure) {
          throw new Error("tag publication unavailable");
        }
        return publish(params);
      });
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const read = updateStore.readTrial;
    const readTrialSpy = vi.spyOn(updateStore, "readTrial").mockImplementation(async (...args) => {
      if (fault.published()) {
        throw new Error("published trial was read again during cleanup");
      }
      return read(...args);
    });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: fixture.serving,
      admittedInstallKind: "git",
      runningVersion: servingVersion,
      channel: implicit ? "stable" : "dev",
      ...(implicit ? {} : { sha: fixture.targetSha }),
      node,
    });
    readTrialSpy.mockRestore();
    expect(outcome.status).toBe(phase === "rename" ? "failed" : "pending");
    expect(tagSync).toHaveBeenCalledTimes(implicit && phase !== "rename" ? 1 : 0);
    if (tagFailure) {
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("accepted Git tags could not be refreshed"),
      );
    }
    const trial = await readTrial();
    if (phase === "rename") {
      expect(trial).toEqual(prior);
      expect((await getUpdateRunAsync(earlier.runId))?.status).toBe("running");
      expect(fault.published()).toBe(false);
    } else {
      expect(trial).toMatchObject({ runId, phase: "pending" });
      expect(fault.published()).toBe(true);
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("directory sync could not be confirmed"),
      );
    }
    await expect(fs.stat(path.resolve(fixture.prefix, trial!.target))).resolves.toBeDefined();
    expect((await getUpdateRunAsync(runId))?.status).toBe(
      phase === "rename" ? "failed" : "running",
    );
  },
);

it.each([true, false])(
  "keeps loaded commit identity only for the current process (self=%s)",
  async (self) => {
    const fixture = await selectedRelease();
    await fs.unlink(path.join(fixture.prefix, "openclaw"));
    vi.spyOn(gitCommit, "resolveLoadedCommitHash").mockReturnValue(fixture.servingSha);
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
      root: fixture.serving,
      version: servingVersion,
      ...(self ? { isCurrentProcess: true as const } : {}),
    });
    const build = vi.spyOn(prepareGitModule, "prepareGit").mockResolvedValue({
      ok: false,
      reason: "fixture-build-stopped",
      stderrTail: "Foreign process build is not assumed current",
    });
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: fixture.serving,
      admittedInstallKind: "git",
      runningVersion: servingVersion,
      channel: "dev",
      sha: fixture.servingSha,
      node,
    });
    expect(outcome).toMatchObject(
      self
        ? { status: "current", version: servingVersion }
        : { status: "failed", reason: "fixture-build-stopped" },
    );
    expect(build).toHaveBeenCalledTimes(self ? 0 : 1);
  },
);

it("uses the admitted Git tag's serving owner when a later kind probe is inconclusive", async () => {
  const fixture = await selectedRelease();
  const tag = `v${servingVersion}`;
  await fixture.git("tag", tag, fixture.servingSha);
  await fixture.git("push", "origin", `refs/tags/${tag}`);
  const owner = vi
    .spyOn(installationIdentity, "readGitUpdateInstallation")
    .mockResolvedValue({ root: fixture.serving, version: targetVersion });
  const detect = vi
    .spyOn(installationIdentity, "detectUpdateInstall")
    .mockResolvedValue({ kind: "package" });
  const allocate = vi.spyOn(updateStore, "allocateStaging");
  const { runId } = await createUpdateRunAsync({ trigger: "cli" });
  const outcome = await prepareUpdate({
    runId,
    runningRoot: fixture.updater,
    admittedInstallKind: "git",
    runningVersion: "2026.11.1",
    channel: "dev",
    gitPin: { tag, json: true },
    node,
  });
  expect(outcome).toMatchObject({ status: "failed", reason: "downgrade-confirmation-required" });
  expect(owner).toHaveBeenCalledWith(
    await fs.realpath(fixture.updater),
    expect.any(Object),
    expect.any(Function),
    expect.any(AbortSignal),
  );
  expect(detect).not.toHaveBeenCalled();
  expect(allocate).not.toHaveBeenCalled();
  expect(await readTrial()).toBeNull();
});

it.each(["stable", "beta"] as const)(
  "retains admitted Git owner before an implicit %s target despite weaker discovery",
  async (channel) => {
    const fixture = await selectedRelease();
    const version = channel === "stable" ? servingVersion : `${servingVersion}-beta.1`;
    await fixture.git("tag", `v${version}`, fixture.servingSha);
    await fixture.git("push", "origin", "--tags");
    let observed = false;
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockImplementation(async () => {
      observed = true;
      return { root: fixture.serving, version: targetVersion };
    });
    const actualDetect = installationIdentity.detectUpdateInstall;
    vi.spyOn(installationIdentity, "detectUpdateInstall").mockImplementation(async (...args) => {
      if (!observed) {
        return { kind: "package" };
      }
      return actualDetect(...args);
    });
    const build = vi.spyOn(prepareGitModule, "prepareGit");
    const allocate = vi.spyOn(updateStore, "allocateStaging");
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: fixture.updater,
      admittedInstallKind: "git",
      runningVersion: "2026.11.1",
      channel,
      node,
    });
    expect(observed).toBe(true);
    expect(outcome).toMatchObject({ status: "failed", reason: "downgrade-confirmation-required" });
    expect((await getUpdateRunAsync(runId))?.before.version).toBe(targetVersion);
    expect(allocate).toHaveBeenCalledOnce();
    expect(build).not.toHaveBeenCalled();
    expect(await readTrial()).toBeNull();
    expect(
      (await fs.readdir(path.join(fixture.prefix, "releases"))).filter((name) =>
        name.startsWith(".staging"),
      ),
    ).toEqual([]);
  },
);

it.each([false, true])(
  "refuses loss of the serving Git classification with its known cause (%s)",
  async (missingGit) => {
    const fixture = await selectedRelease();
    const missingMessage = "Fixture Git requires developer tools; run xcode-select --install.";
    let captured = false;
    if (missingGit) {
      const capture = servingReleaseModule.captureServingRelease;
      vi.spyOn(servingReleaseModule, "captureServingRelease").mockImplementation(async (params) => {
        const result = await capture(params);
        captured = true;
        return result;
      });
      // Only the late prerequisite disappears; earlier slot/serving identity stays valid.
      vi.spyOn(macosGit, "describeUnavailableMacosSystemGit").mockImplementation(async () =>
        captured ? missingMessage : null,
      );
    }
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
      root: fixture.serving,
      version: targetVersion,
    });
    const source = vi.spyOn(gitMetadata, "resolveGitReleaseCheckout");
    if (!missingGit) {
      source.mockRejectedValue(
        new UpdatePreMutationError("git-target-lookup-failed", "common checkout unavailable"),
      );
    }
    const target = vi.spyOn(targets, "resolveTarget");
    const allocate = vi.spyOn(updateStore, "allocateStaging");
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: fixture.updater,
      admittedInstallKind: "git",
      runningVersion: servingVersion,
      channel: "stable",
      node,
    });
    expect(outcome).toMatchObject({
      status: "failed",
      reason: missingGit ? "git-version-unsupported" : "git-target-lookup-failed",
    });
    if (missingGit) {
      expect(captured).toBe(true);
      expect(outcome).toMatchObject({ message: missingMessage });
      expect(macosGit.describeUnavailableMacosSystemGit).toHaveBeenCalled();
      expect(source).not.toHaveBeenCalled();
    } else {
      expect(source).toHaveBeenCalledExactlyOnceWith(
        fixture.serving,
        fixture.updater,
        expect.any(Number),
      );
    }
    expect(target).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
    expect(await readTrial()).toBeNull();
  },
);

it.each([false, true])(
  "bounds the locked owner read without losing cleanup uncertainty (%s)",
  async (cleanupUncertain) => {
    const fixture = await selectedRelease();
    const now = Date.now;
    const owner = vi
      .spyOn(installationIdentity, "readGitUpdateInstallation")
      .mockImplementation(async (_root, _env, remainingMs, signal) => {
        assert(remainingMs && signal);
        expect(remainingMs()).toBeGreaterThan(0);
        expect(remainingMs()).toBeLessThanOrEqual(60_000);
        vi.spyOn(Date, "now").mockImplementation(() => now() + 60_001);
        try {
          remainingMs();
        } catch (error) {
          if (cleanupUncertain) {
            throw new CommandProcessCleanupError({ cause: error });
          }
          throw error;
        }
        throw new Error("Expired owner read continued");
      });
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: fixture.updater,
      admittedInstallKind: "git",
      runningVersion: servingVersion,
      channel: "stable",
      timeoutMs: 60_000,
      node,
    });
    expect(owner).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({
      status: "failed",
      reason: cleanupUncertain ? "update-failed" : "timeout",
    });
    if (cleanupUncertain) {
      expect(
        (await getUpdateRunAsync(runId))?.steps.find(({ step }) => step === "outcome")?.detail,
      ).toContain("Command cleanup could not confirm");
    }
    expect(await readUpdateLock()).toBeNull();
    expect(await readTrial()).toBeNull();
  },
);

it.each([null, "2026.12.1"])(
  "uses the locked serving version %s independently of loaded and artifact versions",
  async (version) => {
    const fixture = await selectedRelease();
    await fixture.git("tag", `v${targetVersion}`, fixture.targetSha);
    await fixture.git("push", "origin", "--tags");
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockImplementation(async () => {
      expect((await readUpdateLock())?.runId).toBe(runId);
      return { root: fixture.serving, version };
    });
    const build = vi.spyOn(prepareGitModule, "prepareGit").mockResolvedValue({
      ok: false,
      reason: "fixture-build-stopped",
      stderrTail: "Live version admitted preparation",
    });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: fixture.updater,
      admittedInstallKind: "git",
      runningVersion: "2099.1.1",
      channel: "stable",
      node,
    });
    expect(outcome).toMatchObject({
      status: "failed",
      reason: version === null ? "fixture-build-stopped" : "downgrade-confirmation-required",
    });
    expect((await getUpdateRunAsync(runId))?.before.version).toBe(version);
    expect(build).toHaveBeenCalledTimes(version === null ? 1 : 0);
  },
);

it("prepares a stable correction newer than the serving legacy beta", async () => {
  const fixture = await selectedRelease({ serving: "2026.11.20.beta.1", target: "2026.11.20-2" });
  await fixture.git("tag", "v2026.11.20-2", fixture.targetSha);
  await fixture.git("push", "origin", "--tags");
  const build = vi.spyOn(prepareGitModule, "prepareGit").mockResolvedValue({
    ok: false,
    reason: "fixture-build-stopped",
    stderrTail: "Correction reached preparation",
  });
  const { runId } = await createUpdateRunAsync({ trigger: "cli" });
  expect(
    await prepareUpdate({
      runId,
      runningRoot: fixture.updater,
      admittedInstallKind: "git",
      runningVersion: "2026.11.20-2",
      channel: "beta",
      node,
    }),
  ).toMatchObject({ status: "failed", reason: "fixture-build-stopped" });
  expect(build).toHaveBeenCalledOnce();
});

it.each([false, true, "older"] as const)(
  "keeps the selected Git release when its tag is withdrawn (unknown live=%s)",
  async (unknownLive) => {
    const fixture = await selectedRelease();
    await fixture.git("tag", `v${servingVersion}`, fixture.servingSha);
    await fixture.git("tag", `v${targetVersion}`, fixture.targetSha);
    await fixture.git("push", "origin", "--tags");
    await fixture.git("push", "origin", `:refs/tags/v${targetVersion}`);
    const selected = path.join(fixture.prefix, "releases", "newer", "openclaw");
    await fs.mkdir(path.dirname(selected), { recursive: true });
    await fixture.git("worktree", "add", "--detach", selected, fixture.targetSha);
    await fs.mkdir(path.join(selected, "dist"));
    await fs.copyFile(
      path.join(fixture.updater, "dist", "build-info.json"),
      path.join(selected, "dist", "build-info.json"),
    );
    await switchLink(path.relative(fixture.prefix, selected));
    expect(readPackageReleaseSlotSync(path.join(fixture.prefix, "openclaw"))).toMatchObject({
      releaseRoot: selected,
    });
    if (unknownLive) {
      vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
        root: selected,
        version: unknownLive === "older" ? "2026.11.19" : null,
      });
    }
    const build = vi.spyOn(prepareGitModule, "prepareGit");
    if (unknownLive !== "older") {
      build.mockResolvedValue({
        ok: false,
        reason: "fixture-build-stopped",
        stderrTail: "Explicit target reached preparation",
      });
    }
    for (const channel of ["stable", "beta"] as const) {
      const { runId } = await createUpdateRunAsync({ trigger: "cli" });
      const outcome = await prepareUpdate({
        runId,
        runningRoot: fixture.updater,
        admittedInstallKind: "git",
        runningVersion: targetVersion,
        channel,
        node,
      });
      expect(outcome).toMatchObject({
        status: "failed",
        reason: "downgrade-confirmation-required",
      });
      expect(await getUpdateRunAsync(runId)).toMatchObject({
        before: {
          version: unknownLive === "older" ? "2026.11.19" : unknownLive ? null : targetVersion,
        },
        origin: {
          nextAction: expect.stringContaining(`openclaw update --sha ${fixture.servingSha}`),
        },
      });
      if (unknownLive) {
        expect(outcome).toHaveProperty(
          "message",
          expect.stringContaining(`selected release ${targetVersion}`),
        );
      }
      expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(selected);
      expect(await readTrial(fixture.prefix)).toBeNull();
      expect(build).not.toHaveBeenCalled();
    }
    build.mockResolvedValue({
      ok: false,
      reason: "fixture-build-stopped",
      stderrTail: "Explicit target reached preparation",
    });
    for (const explicit of [
      { gitPin: { tag: `v${servingVersion}`, yes: true, json: true } },
      { sha: fixture.servingSha },
    ]) {
      const { runId } = await createUpdateRunAsync({ trigger: "cli" });
      expect(
        await prepareUpdate({
          runId,
          runningRoot: fixture.updater,
          admittedInstallKind: "git",
          runningVersion: targetVersion,
          channel: "stable",
          node,
          ...explicit,
        }),
      ).toMatchObject({ status: "failed", reason: "fixture-build-stopped" });
    }
    expect(build).toHaveBeenCalledTimes(2);
    expect((await fixture.git("rev-parse", `v${targetVersion}^{commit}`)).stdout.trim()).toBe(
      fixture.targetSha,
    );
  },
);

it.each([
  "admitted",
  "refused",
  "no-inventory",
  "published-before-error",
  "committed-package",
  "restored-package",
] as const)(
  "retains only an admitted first dev worktree under the original run (%s)",
  async (publication) => {
    const admit = publication !== "refused";
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    if (publication === "published-before-error") {
      failTrialPublication(resolvePrefix(), "directory-sync");
    }
    // This fixture runs the CLI without a registered service, regardless of the test host.
    const uninstalled = createMockGatewayService({ hasInstalledDefinition: async () => false });
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(uninstalled);
    vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(uninstalled);
    const { checkout, sha } = await repository(false, ">=1", { ok: admit, surfaces: [] });
    const prefix = resolvePrefix();
    const selectedPackage =
      publication === "committed-package" || publication === "restored-package";
    const serving = selectedPackage
      ? path.join(prefix, "releases", "package", "openclaw")
      : path.join(root, "npm-package");
    await fs.mkdir(serving, { recursive: true });
    await fs.writeFile(
      path.join(serving, "package.json"),
      JSON.stringify({ name: "openclaw", version: servingVersion }),
    );
    const overridden = "dist/operator.cjs";
    const added = "dist/operator-extra.cjs";
    const shippedBytes = "module.exports = 'shipped';\n";
    const localBytes = "module.exports = require('./operator-extra.cjs');\n";
    const candidateBytes =
      publication === "published-before-error" ? "module.exports = 'upstream';\n" : shippedBytes;
    await fs.mkdir(path.join(serving, "dist"));
    await fs.writeFile(path.join(serving, overridden), shippedBytes);
    if (publication !== "no-inventory") {
      await writePackageDistInventory(serving);
    }
    await fs.writeFile(path.join(serving, overridden), localBytes);
    await fs.writeFile(path.join(serving, added), "module.exports = 'local';\n");
    let releaseRoot = "";
    const git = (...args: string[]) => exec("git", ["-C", checkout, ...args]);
    openOpenClawStateDatabase({ env: process.env });
    if (selectedPackage) {
      const { runId } = await createUpdateRunAsync({ trigger: "cli", target: { kind: "package" } });
      await switchLink(serving);
      await writeTrial({
        v: 2,
        runId,
        phase: publication === "restored-package" ? "rolled-back" : "committed",
        target:
          publication === "restored-package"
            ? "releases/failed/openclaw"
            : path.relative(prefix, serving),
        previous:
          publication === "restored-package"
            ? path.relative(prefix, serving)
            : path.join(root, "npm-package"),
        version: servingVersion,
        createdAt: 0,
        attempts: 1,
      });
    }
    vi.stubEnv("OPENCLAW_GIT_DIR", checkout);
    const { runId } = await createUpdateRunAsync({
      trigger: "cli",
      before: { version: servingVersion },
    });
    const built = vi.spyOn(prepareGitModule, "prepareGit").mockImplementation(async (params) => {
      expect(params).toMatchObject({ checkout, sha, runningRoot: await fs.realpath(serving) });
      expect(await readUpdateLock(prefix)).toMatchObject({ runId });
      releaseRoot = path.join(params.staging, "openclaw");
      await git("worktree", "add", "--detach", releaseRoot, sha);
      await fs.mkdir(path.join(releaseRoot, "dist"));
      await fs.writeFile(path.join(releaseRoot, overridden), candidateBytes);
      return { ok: true, releaseRoot, version: targetVersion, buildId: "walker-build" };
    });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: serving,
      admittedInstallKind: "package",
      runningVersion: servingVersion,
      channel: "dev",
      firstDevSwitch: { reapplyLocalOverrides: true },
      node,
    });
    expect(built).toHaveBeenCalledOnce();
    const trial = await readTrial(prefix);
    if (trial) {
      releaseRoot = path.resolve(prefix, trial.target);
    }
    const record = await getUpdateRunAsync(runId);
    expect(record?.target).toMatchObject({ kind: "git", sha, version: targetVersion });
    const registered = (await git("worktree", "list", "--porcelain")).stdout;
    if (admit) {
      expect(outcome).toMatchObject({
        status: "pending",
        record: { runId, phase: "activating" },
      });
      expect(trial).toMatchObject({
        runId,
        phase: "pending",
        previous: await fs.realpath(serving),
        target: path.relative(prefix, releaseRoot),
        buildId: "walker-build",
      });
      expect(record?.after).toMatchObject({ sha, version: targetVersion, buildId: "walker-build" });
      assert(trial, "Missing pending trial");
      const selected = path.resolve(prefix, trial.target);
      expect(await fs.readFile(path.join(selected, overridden), "utf8")).toBe(
        publication === "no-inventory" || publication === "published-before-error"
          ? candidateBytes
          : localBytes,
      );
      if (publication === "published-before-error" || publication === "no-inventory") {
        const settled = await settleTrialHistory({
          ...trial,
          phase: "committed",
          outcome: { status: "succeeded", at: Date.now() },
        });
        expect(settled?.status).toBe("succeeded");
        assert(settled, "Missing settled run");
        const summary = renderUpdateRunSummary(toPublicUpdateRun(settled));
        expect(summary).toContain(
          publication === "no-inventory" ? "no content inventory" : overridden,
        );
        expect(summary).toContain("Recovery bundle:");
        await expect(fs.stat(path.join(selected, added))).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        const { stdout } = await exec(node, ["-p", "require('./dist/operator.cjs')"], {
          cwd: selected,
        });
        expect(stdout.trim()).toBe("local");
      }
      expect(await fs.readFile(path.join(serving, overridden), "utf8")).toBe(localBytes);
      const recovery = path.join(root, "state", "update-recovery");
      const [bundle] = await fs.readdir(recovery);
      assert(bundle, "Missing recovery bundle");
      expect(await fs.readFile(path.join(recovery, bundle, "files", overridden), "utf8")).toBe(
        localBytes,
      );
      expect(registered).toContain(`worktree ${releaseRoot}\n`);
    } else {
      expect(outcome).toMatchObject({ status: "failed", reason: "release-check-failed" });
      expect(trial).toBeNull();
      expect(registered).not.toContain(releaseRoot);
      await expect(fs.stat(releaseRoot)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it("refuses full integrity on a forward switch without publishing or replaying edits", async () => {
  const serving = path.join(root, "npm-package");
  const state = path.join(root, "state");
  const config = path.join(root, "openclaw.json");
  const savedConfig = JSON.stringify({ update: { channel: "stable" } });
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", config);
  await fs.writeFile(config, savedConfig);
  await fs.mkdir(path.join(serving, "dist"), { recursive: true });
  await writeFixtureFiles(serving, {
    "package.json": JSON.stringify({ name: "openclaw", version: servingVersion }),
    "dist/local.cjs": "trusted edit",
  });
  const service = createMockGatewayService({ hasInstalledDefinition: async () => false });
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(service);
  vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(service);
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(serving);
  await repository(false, ">=1", true);
  const releaseRoot = path.join(resolvePrefix(), "releases");
  openOpenClawStateDatabase({ env: process.env });
  const before = await listUpdateRunsAsync();
  for (const reapplyLocalOverrides of [false, true]) {
    const opts = {
      channel: "dev",
      yes: true,
      restart: false,
      fullIntegrityCheck: true,
      reapplyLocalOverrides,
    };
    const error = await tryRunReleaseUpdateCommand(opts, await prepareUpdateCommand(opts)).catch(
      (cause: unknown) => cause,
    );
    assert(error instanceof Error, "Expected the forward switch to refuse full integrity");
    expect(error.message).toContain("Retry without --full-integrity-check");
    if (reapplyLocalOverrides) {
      expect(error.message).toContain("keep --reapply-local-overrides");
    }
    expect(error.message).toMatch(
      /after the dev Gateway starts.*openclaw doctor --fix --full-integrity-check.*remaining migrations/is,
    );
    expect(error.message).toContain("already-current database");
    expect(await listUpdateRunsAsync()).toEqual(before);
    expect(await fs.readFile(config, "utf8")).toBe(savedConfig);
    expect(await fs.readFile(path.join(serving, "dist/local.cjs"), "utf8")).toBe("trusted edit");
    expect(await readTrial()).toBeNull();
    for (const absent of [
      releaseRoot,
      path.join(state, "update-recovery"),
      path.join(resolvePrefix(), "openclaw"),
    ]) {
      await expect(fs.stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }
});

it.each(["unbuildable", "older-schema"] as const)(
  "refuses a first dev switch to an %s target without walking back or publishing",
  async (failure) => {
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    const service = createMockGatewayService({ hasInstalledDefinition: async () => false });
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(service);
    vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(service);
    const { checkout } = await repository(
      failure === "unbuildable",
      ">=1",
      true,
      failure === "older-schema" ? { state: 1, agent: 1 } : undefined,
    );
    vi.stubEnv("OPENCLAW_GIT_DIR", checkout);
    const serving = path.join(root, "npm-package");
    await fs.mkdir(serving);
    await writeFixtureFiles(serving, {
      "package.json": JSON.stringify({ name: "openclaw", version: servingVersion }),
    });
    openOpenClawStateDatabase({ env: process.env });
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    const outcome = await prepareUpdate({
      runId,
      runningRoot: serving,
      admittedInstallKind: "package",
      runningVersion: servingVersion,
      channel: "dev",
      firstDevSwitch: {},
      node,
    });
    expect(outcome).toMatchObject(
      failure === "unbuildable"
        ? {
            status: "failed",
            message: expect.stringContaining("Run `openclaw update --channel dev` again"),
          }
        : { status: "failed", reason: "database-schema-preflight" },
    );
    expect(await readTrial()).toBeNull();
    expect(await fs.readdir(path.join(resolvePrefix(), "releases"))).toEqual([]);
  },
);

it("replaces an unstarted first dev switch when the package switches to dev again", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  const service = createMockGatewayService({ hasInstalledDefinition: async () => false });
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(service);
  vi.spyOn(nodeService, "resolveNodeService").mockReturnValue(service);
  const { checkout, sha } = await repository(false, ">=1", true);
  vi.stubEnv("OPENCLAW_GIT_DIR", checkout);
  const serving = path.join(root, "npm-package");
  await fs.mkdir(serving);
  await writeFixtureFiles(serving, {
    "package.json": JSON.stringify({ name: "openclaw", version: servingVersion }),
  });
  openOpenClawStateDatabase({ env: process.env });
  vi.spyOn(prepareGitModule, "prepareGit").mockImplementation(async (params) => {
    const releaseRoot = path.join(params.staging, "openclaw");
    await exec("git", ["-C", checkout, "worktree", "add", "--detach", releaseRoot, sha]);
    return { ok: true, releaseRoot, version: targetVersion, buildId: params.staging };
  });
  const runs = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const { runId } = await createUpdateRunAsync({ trigger: "cli" });
    runs.push(runId);
    expect(
      await prepareUpdate({
        runId,
        runningRoot: serving,
        admittedInstallKind: "package",
        runningVersion: servingVersion,
        channel: "dev",
        firstDevSwitch: {},
        node,
      }),
    ).toMatchObject({ status: "pending" });
  }
  expect(await readTrial()).toMatchObject({ runId: runs[1], phase: "pending" });
  expect(await getUpdateRunAsync(runs[0]!)).toMatchObject({
    status: "failed",
    reason: "interrupted",
  });
});

describe("preparing the selected Git release", () => {
  it.each(["committed", "rolled-back"] as const)(
    "settles a %s trial before replacing its only receipt",
    async (phase) => {
      const fixture = await selectedRelease();
      const committed = phase === "committed";
      const previous = await createUpdateRunAsync({
        trigger: "cli",
        after: { version: committed ? servingVersion : targetVersion, buildId: "candidate-build" },
      });
      await writeTrial({
        v: 2,
        runId: previous.runId,
        phase,
        target: path.relative(fixture.prefix, committed ? fixture.serving : fixture.updater),
        previous: path.relative(fixture.prefix, fixture.serving),
        version: committed ? servingVersion : targetVersion,
        buildId: committed ? "serving-build" : "candidate-build",
        createdAt: 0,
        attempts: 1,
        reported: true,
        outcome: {
          status: committed ? "succeeded" : "rolled-back",
          reason: committed ? undefined : "candidate failed to start",
          stderrTail: committed ? undefined : "candidate startup failed",
          at: Date.now(),
        },
      });
      const run = await createUpdateRunAsync({ trigger: "cli" });

      expect(
        await prepareUpdate({
          runId: run.runId,
          runningRoot: fixture.updater,
          admittedInstallKind: "git",
          runningVersion: targetVersion,
          channel: "dev",
          sha: fixture.targetSha,
          node,
        }),
      ).toMatchObject({ status: "pending" });

      expect(await readTrial()).toMatchObject({ runId: run.runId, phase: "pending" });
      const finished = await getUpdateRunAsync(previous.runId);
      expect(finished).toMatchObject({
        status: committed ? "succeeded" : "failed",
        phase: "finished",
        after: {
          version: committed ? servingVersion : targetVersion,
          buildId: committed ? "serving-build" : "candidate-build",
        },
      });
      expect(finished?.verification.booted).toBeUndefined();
      expect(finished?.verification.serviceRunning).toBeUndefined();
      expect(finished?.verification.coreReady).toBeUndefined();
      if (!committed) {
        expect(finished?.reason).toContain("candidate failed to start");
        expect(finished?.steps).toContainEqual(
          expect.objectContaining({
            step: "diagnostic:startup",
            detail: "candidate startup failed",
          }),
        );
      }
      expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.serving);
      expect(await fs.readFile(path.join(fixture.checkout, "local-work.txt"), "utf8")).toBe(
        "uncommitted owner work\n",
      );
    },
  );

  it.each(["implicit", "merge", "conflicting tip", "pinned"] as const)(
    "prepares the %s dev target without rewriting local branches",
    async (selection) => {
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const { checkout, source, sha: base } = await repository(false, ">=999", true);
      const git = async (cwd: string, ...args: string[]) =>
        (await exec("git", ["-C", cwd, ...args])).stdout.trim();
      await fs.writeFile(path.join(source, "upstream.txt"), "upstream change");
      await git(source, "add", ".");
      await git(source, "commit", "-m", "upstream change");
      const candidate = await git(source, "rev-parse", "HEAD");
      await git(checkout, "config", "user.name", "Prepare Fixture");
      await git(checkout, "config", "user.email", "prepare@example.invalid");
      if (selection === "conflicting tip") {
        // Upstream recorded the first local commit as merged but kept its own manifest.
        // The tip and its first parent have identical blobs but replay different patches.
        const manifest = path.join(checkout, "package.json");
        const metadata = JSON.parse(await fs.readFile(manifest, "utf8"));
        await fs.writeFile(manifest, JSON.stringify({ ...metadata, engines: { node: ">=2" } }));
        vi.stubEnv("GIT_COMMITTER_DATE", "2020-01-01T00:00:00Z");
        await git(checkout, "commit", "-am", "first local engine change");
        await git(source, "fetch", checkout, "main");
        await git(
          source,
          "merge",
          "--no-ff",
          "-s",
          "ours",
          "-m",
          "keep upstream engine",
          "FETCH_HEAD",
        );
      }
      await git(source, "push", path.join(root, "remote.git"), "HEAD:main");
      const upstream = await git(source, "rev-parse", "HEAD");

      await git(checkout, "config", "rebase.updateRefs", "true");
      const manifest = path.join(checkout, "package.json");
      const metadata = JSON.parse(await fs.readFile(manifest, "utf8"));
      await fs.writeFile(manifest, JSON.stringify({ ...metadata, engines: { node: ">=1" } }));
      await fs.appendFile(
        path.join(checkout, "build.cjs"),
        ";fs.copyFileSync('upstream.txt', 'dist/combined');" +
          "fs.writeFileSync('dist/build-info.json', JSON.stringify({buildId:'fixture-build'," +
          "commit:process.env.GIT_COMMIT}));",
      );
      await git(checkout, "commit", "-am", "local main build");
      if (selection === "merge") {
        await git(checkout, "switch", "-c", "side", base);
        await fs.writeFile(path.join(checkout, "side.txt"), " + side");
        await git(checkout, "add", "side.txt");
        await git(checkout, "commit", "-m", "side customization");
        await git(checkout, "switch", "main");
        await git(checkout, "merge", "--no-ff", "--no-commit", "side");
        // Neither parent contains the build customization introduced by this merge.
        await fs.appendFile(
          path.join(checkout, "build.cjs"),
          "fs.appendFileSync('dist/combined', fs.readFileSync('side.txt') + ' + merge only');",
        );
        await git(checkout, "commit", "-am", "integrate side customization into the build");
      }
      await git(checkout, "switch", "-c", "private");
      await fs.writeFile(path.join(checkout, "private.txt"), "not part of the update");
      await git(checkout, "add", ".");
      await git(checkout, "commit", "-m", "private work");
      const ownerRefs = await git(checkout, "show-ref", "--heads");
      const noIdentity = selection === "merge" || selection === "implicit";
      isolateGitIdentity();
      vi.stubEnv("EMAIL", undefined);
      if (noIdentity) {
        vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "empty-gitconfig"));
        vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
        await git(checkout, "config", "--unset", "user.name");
        await git(checkout, "config", "--unset", "user.email");
        await git(checkout, "config", "user.useConfigOnly", "true");
        await expect(git(checkout, "var", "GIT_COMMITTER_IDENT")).rejects.toMatchObject({
          code: 128,
        });
      }

      // An upstream-only build is not current if local main adds a patch.
      vi.stubEnv("GIT_COMMIT", selection === "pinned" ? base : upstream);
      vi.stubEnv("GIT_COMMITTER_DATE", "2026-11-29T01:00:00Z");
      openOpenClawStateDatabase({ env: process.env });
      const run = await createUpdateRunAsync({ trigger: "cli" });
      const update = {
        runningRoot: checkout,
        admittedInstallKind: "git" as const,
        runningVersion: targetVersion,
        channel: "dev" as const,
        node,
      };
      const result = await prepareUpdate({
        ...update,
        runId: run.runId,
        ...(selection === "pinned" ? { sha: upstream } : {}),
      });
      expect(await git(checkout, "show-ref", "--heads")).toBe(ownerRefs);
      expect(await git(checkout, "status", "--porcelain")).toBe("");
      if (selection === "pinned") {
        // The exact target has the incompatible upstream engine, not the local override.
        expect(result).toMatchObject({ status: "failed", reason: "node-engine-mismatch" });
        expect((await getUpdateRunAsync(run.runId))?.target?.sha).toBe(upstream);
        expect(await readTrial()).toBeNull();
        return;
      }
      expect(result.status).toBe("pending");
      const release = path.resolve(resolvePrefix(), (await readTrial())!.target);
      expect(await fs.readFile(path.join(release, "dist", "combined"), "utf8")).toBe(
        selection === "merge" ? "upstream change + side + merge only" : "upstream change",
      );
      await expect(fs.access(path.join(release, "private.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const head = await git(release, "rev-parse", "HEAD");
      expect(await git(release, "show", "-s", "--format=%cn <%ce>", head)).toBe(
        noIdentity ? "OpenClaw <openclaw@localhost>" : "Prepare Fixture <prepare@example.invalid>",
      );
      if (noIdentity) {
        await expect(git(checkout, "var", "GIT_COMMITTER_IDENT")).rejects.toMatchObject({
          code: 128,
        });
      }
      if (selection !== "conflicting tip") {
        expect(await git(release, "rev-parse", "HEAD^1")).toBe(candidate);
      }
      if (selection === "merge") {
        expect(await git(release, "rev-parse", "HEAD^2")).toBe(
          await git(checkout, "rev-parse", "main"),
        );
      }
      if (selection === "conflicting tip") {
        expect(await git(release, "merge-base", upstream, head)).toBe(candidate);
      }
      expect((await getUpdateRunAsync(run.runId))?.target?.sha).toBe(head);

      if (selection !== "implicit") {
        return;
      }

      // A later replay can assign a different commit ID to the very same built tree.
      vi.stubEnv("GIT_COMMITTER_DATE", "2026-11-30T01:00:00Z");
      const trial = (await readTrial())!;
      await switchLink(trial.target);
      await writeTrial({ ...trial, phase: "committed" });
      const repeat = await createUpdateRunAsync({ trigger: "cli" });
      expect(await prepareUpdate({ ...update, runId: repeat.runId })).toMatchObject({
        status: "current",
      });
      const repeated = await getUpdateRunAsync(repeat.runId);
      expect(repeated?.target.sha).not.toBe(head);
      expect(repeated?.steps.some(({ step }) => step === "prepare:install")).toBe(false);
    },
  );

  it.each(["switched", "unreadable", "confirmed", "late answer", "slow channel write"])(
    "decides Git pin consent after the locked tag lookup (%s)",
    async (scenario) => {
      const fixture = await selectedRelease();
      const configPath = path.join(root, "state", "openclaw.json");
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      await fs.writeFile(configPath, JSON.stringify({ update: { channel: "stable" } }));
      const tag = `v${servingVersion}`;
      await fixture.git("tag", tag, fixture.servingSha);
      await fixture.git("push", "origin", `refs/tags/${tag}`);
      const next = path.join(fixture.prefix, "releases", "next", "openclaw");
      let lockedRunId: string | undefined;
      const timeoutMs = 60_000;
      const now = Date.now;
      const expire = () => vi.spyOn(Date, "now").mockImplementation(() => now() + timeoutMs + 1);
      const mutate = configMutation.mutateConfigFileWithRetry;
      const channelWrite = vi.spyOn(configMutation, "mutateConfigFileWithRetry");
      if (scenario === "late answer") {
        vi.spyOn(shared, "requestUpdateDowngradeConfirmation").mockImplementationOnce(async () => {
          expire();
          return "confirmed";
        });
      } else if (scenario === "slow channel write") {
        channelWrite.mockImplementationOnce(async (...args) => {
          const result = await mutate(...args);
          expire();
          return result;
        });
      }
      const actual = processExec.runCommandWithTimeout;
      if (scenario === "switched") {
        await fixture.git("worktree", "add", "--detach", next, fixture.targetSha);
      } else {
        vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
          root: fixture.serving,
          version: null,
        });
      }
      const allocate = vi.spyOn(updateStore, "allocateStaging");
      vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation(async (...args) => {
        const result = await actual(...args);
        if (args[0].includes("ls-remote")) {
          lockedRunId = (await readUpdateLock())?.runId;
          if (scenario === "switched") {
            await switchLink(next);
          }
        }
        return result;
      });
      const exitCode = process.exitCode;
      try {
        await runReleaseUpdateCli({
          runningRoot: fixture.checkout,
          channel: "dev",
          storedChannel: "stable",
          gitTag: tag,
          yes: scenario === "confirmed" || scenario === "slow channel write",
          json: true,
          restart: false,
          timeoutMs,
        });
      } finally {
        process.exitCode = exitCode;
      }
      assert(lockedRunId, "Expected the release tag lookup to hold the update lock");
      if (scenario === "confirmed") {
        expect(await readTrial()).toMatchObject({ runId: lockedRunId, phase: "pending" });
        return;
      }
      if (scenario === "slow channel write") {
        const config = JSON.parse(await fs.readFile(configPath, "utf8"));
        expect(config.update.channel).toBe("stable");
      } else {
        expect(channelWrite).not.toHaveBeenCalled();
      }
      expect(allocate).not.toHaveBeenCalled();
      expect((await getUpdateRunAsync(lockedRunId))?.reason).toBe(
        scenario === "late answer" || scenario === "slow channel write"
          ? "timeout"
          : "downgrade-confirmation-required",
      );
      expect(await readTrial()).toBeNull();
    },
  );

  it.each(["serving", "updater", "checkout"] as const)(
    "preserves the dirty repository and running release when invoked by %s",
    async (invoker) => {
      const fixture = await selectedRelease();
      vi.stubEnv("GIT_COMMIT", invoker === "serving" ? fixture.servingSha : fixture.targetSha);
      const entry = path.join(fixture.checkout, "dist", "entry.mjs");
      if (invoker === "checkout") {
        await fs.mkdir(path.dirname(entry));
        await fs.copyFile(
          new URL("../../release-launcher-forward.mjs", import.meta.url),
          path.join(fixture.checkout, "release-launcher-forward.mjs"),
        );
        await fs.writeFile(
          entry,
          'import { forwardToReleaseLauncher } from "../release-launcher-forward.mjs";\n' +
            'if (!(await forwardToReleaseLauncher(new URL("../", import.meta.url)))) console.log("source-checkout");\n',
        );
        await fs.writeFile(
          path.join(fixture.serving, "dist", "entry.js"),
          'console.log("selected-release");\n',
        );
      }
      const ownerContents = await fs.readFile(fixture.packagePath);
      const ownerStatus = (await fixture.git("status", "--porcelain")).stdout;
      const run = await createUpdateRunAsync({
        trigger: "cli",
        before: { version: invoker === "serving" ? servingVersion : targetVersion },
      });

      const creates = await observeMarkerCreates();
      const result = await prepareUpdate({
        runId: run.runId,
        runningRoot: fixture[invoker],
        admittedInstallKind: "git",
        runningVersion: invoker === "serving" ? servingVersion : targetVersion,
        channel: "dev",
        sha: fixture.targetSha,
        node,
      });

      expect(result.status).toBe("pending");
      expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.serving);
      const trial = await readTrial();
      expect(trial).toMatchObject({ phase: "pending", version: targetVersion });
      expect(path.resolve(fixture.prefix, trial!.previous)).toBe(fixture.serving);
      expect((await getUpdateRunAsync(run.runId))?.before).toMatchObject({
        version: servingVersion,
        sha: fixture.servingSha,
        buildId: "serving-build",
      });
      expect(await fs.readFile(fixture.packagePath)).toEqual(ownerContents);
      expect((await fixture.git("status", "--porcelain")).stdout).toBe(ownerStatus);
      expect(await fs.readFile(path.join(fixture.checkout, "local-work.txt"), "utf8")).toBe(
        "uncommitted owner work\n",
      );
      const worktrees = (await fixture.git("worktree", "list", "--porcelain")).stdout;
      expect(worktrees).toContain(`worktree ${fixture.serving}\n`);
      expect(worktrees).toContain(`worktree ${fixture.updater}\n`);
      if (invoker === "checkout") {
        const marker = path.join(await fs.realpath(fixture.checkout), ".git", "openclaw-launcher");
        expect(creates.filter((file) => file === marker)).toHaveLength(1);
        expect((await exec(node, [entry, "--version"])).stdout.trim()).toBe("selected-release");
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "refuses a release-pinned systemd ExecStart before preparing until the launcher is restored",
    async () => {
      const { prefix, serving, updater, targetSha } = await selectedRelease();
      const stateAlias = path.join(root, "state-alias");
      await fs.symlink(path.dirname(prefix), stateAlias);
      vi.stubEnv("OPENCLAW_STATE_DIR", stateAlias);
      const launcher = path.join(resolvePrefix(), "openclaw-launcher.mjs");
      await fs.writeFile(launcher, "// resident launcher fixture\n");
      const current = path.relative(prefix, serving);
      await writeTrial({
        v: 2,
        runId: "prior",
        phase: "committed",
        target: current,
        previous: current,
        version: servingVersion,
        createdAt: 1,
        attempts: 1,
      });
      const previousTrial = await readTrial();
      const releases = path.join(prefix, "releases");
      const previousReleases = await fs.readdir(releases);
      const pinned = path.join(serving, "dist", "index.js");
      await fs.writeFile(pinned, "");
      const alias = path.join(root, "gateway-entry");
      await fs.symlink(pinned, alias);
      const sourcePath = path.join(root, ".config/systemd/user/openclaw-gateway.service");
      const dropIn = sourcePath + ".d/operator.conf";
      const override = `[Service]\nExecStart=\nExecStart=${node} ${alias} gateway\n`;
      await fs.mkdir(path.dirname(dropIn), { recursive: true });
      const baseUnit = `[Service]\nExecStart=${node} ${launcher} gateway\n`;
      await fs.writeFile(sourcePath, baseUnit);
      await fs.writeFile(dropIn, override);
      const readLocation = vi.spyOn(serviceFiles, "readSystemdServiceCommandLocation");
      const update = async (entry: string) => {
        readLocation.mockResolvedValue({
          kind: "command",
          command: { sourcePath, programArguments: [node, entry, "gateway"] },
        });
        const { runId } = await createUpdateRunAsync({ trigger: "cli" });
        const result = await prepareUpdate({
          runId,
          runningRoot: updater,
          admittedInstallKind: "git",
          runningVersion: targetVersion,
          channel: "dev",
          sha: targetSha,
          node,
        });
        return { result, record: await getUpdateRunAsync(runId) };
      };
      const blocked = await update(alias);
      expect(blocked.result).toMatchObject({ status: "failed", reason: "service-pins-release" });
      expect(blocked.record).toMatchObject({
        status: "failed",
        phase: "finished",
        origin: { nextAction: expect.stringContaining("ExecStart") },
      });
      expect(blocked.result).toMatchObject({ message: expect.stringContaining(launcher) });
      expect(blocked.record?.origin.nextAction).toContain(
        "~/state-alias/git-install/openclaw-launcher.mjs",
      );
      expect(blocked.record?.origin.nextAction).toContain("drop-in");
      expect(blocked.record?.steps.filter(({ step }) => step.startsWith("prepare:"))).toEqual([]);
      expect(await fs.readdir(releases)).toEqual(previousReleases);
      expect(await readTrial()).toEqual(previousTrial);
      expect(await fs.readFile(sourcePath, "utf8")).toBe(baseUnit);
      expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(serving);
      expect(await fs.readFile(dropIn, "utf8")).toBe(override);
      expect((await update(launcher)).result.status).toBe("pending");
      expect(await readTrial()).toMatchObject({
        phase: "pending",
        attempts: 0,
        version: targetVersion,
      });
    },
  );

  it("refuses changes in the selected running release", async () => {
    const fixture = await selectedRelease();
    vi.stubEnv("GIT_COMMIT", fixture.targetSha);
    await fs.appendFile(path.join(fixture.serving, "package.json"), "\n ");
    const run = await createUpdateRunAsync({ trigger: "cli", before: { version: targetVersion } });

    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: fixture.updater,
        admittedInstallKind: "git",
        runningVersion: targetVersion,
        channel: "dev",
        sha: fixture.targetSha,
        node,
      }),
    ).toMatchObject({ status: "failed", reason: "dirty" });
    expect(await readTrial()).toBeNull();
    expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.serving);
  });

  it.each([
    "owned-marker",
    "owned-alias",
    "owned-whitespace",
    "tracked-marker",
    "foreign-marker",
    "missing-slot",
  ] as const)("handles a source rollback with %s without adopting the updater", async (state) => {
    const fixture = await selectedRelease();
    vi.stubEnv("GIT_COMMIT", fixture.targetSha);
    let restored = path.join(root, "restored");
    await fixture.git("worktree", "add", "--detach", restored, fixture.servingSha);
    restored = await fs.realpath(restored);
    const launcher = await writeLauncher(fixture.prefix);
    let markerTarget =
      state === "foreign-marker" ? path.join(fixture.prefix, "other-launcher.mjs") : launcher;
    if (state === "owned-alias") {
      const alias = path.join(root, "launcher-alias");
      await fs.symlink(fixture.prefix, alias, "junction");
      markerTarget = path.join(alias, "openclaw-launcher.mjs");
    }
    const markerPath = path.join(restored, ".openclaw-launcher");
    const markerBytes =
      state === "owned-whitespace" ? ` \t${markerTarget}\n\n` : `${markerTarget}\n`;
    await fs.writeFile(markerPath, markerBytes);
    const markerBefore = await fs.stat(markerPath);
    if (state === "tracked-marker") {
      await exec("git", ["-C", restored, "add", ".openclaw-launcher"]);
    }
    await switchLink(path.relative(fixture.prefix, restored));
    await writeTrial({
      v: 2,
      runId: "rolled-back-update",
      phase: "rolled-back",
      target: path.relative(fixture.prefix, fixture.serving),
      previous: path.relative(fixture.prefix, restored),
      version: targetVersion,
      createdAt: 0,
      attempts: 1,
    });
    const previousTrial = await readTrial();
    if (state === "missing-slot") {
      await fs.unlink(path.join(fixture.prefix, "openclaw"));
    }
    const run = await createUpdateRunAsync({
      trigger: "cli",
      before: { version: targetVersion },
    });

    const result = await prepareUpdate({
      runId: run.runId,
      runningRoot: fixture.updater,
      admittedInstallKind: "git",
      runningVersion: targetVersion,
      channel: "dev",
      sha: fixture.targetSha,
      node,
    });

    expect(await fs.readFile(markerPath, "utf8")).toBe(markerBytes);
    expect((await fs.stat(markerPath)).ino).toBe(markerBefore.ino);
    if (state.startsWith("owned-")) {
      expect(result.status).toBe("pending");
      expect(path.resolve(fixture.prefix, (await readTrial())!.previous)).toBe(restored);
    } else {
      expect(result).toMatchObject({
        status: "failed",
        reason:
          state === "foreign-marker" || state === "tracked-marker" ? "dirty" : "update-failed",
      });
      expect(await readTrial()).toEqual(previousTrial);
    }
    if (state !== "missing-slot") {
      expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(restored);
    } else {
      expect(await fs.lstat(path.join(fixture.prefix, "openclaw")).catch(() => null)).toBeNull();
    }
  });

  it("preserves an external selection change instead of publishing a stale rollback target", async () => {
    const fixture = await selectedRelease();
    vi.stubEnv("GIT_COMMIT", fixture.targetSha);
    const rename = fs.rename.bind(fs);
    let switched = false;
    vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
      if (!switched && path.basename(String(source)).startsWith(".staging-")) {
        switched = true;
        await switchLink(path.relative(fixture.prefix, fixture.updater));
      }
      return rename(source, destination);
    });
    const run = await createUpdateRunAsync({ trigger: "cli", before: { version: targetVersion } });

    expect(
      await prepareUpdate({
        runId: run.runId,
        runningRoot: fixture.updater,
        admittedInstallKind: "git",
        runningVersion: targetVersion,
        channel: "dev",
        sha: fixture.targetSha,
        node,
      }),
    ).toMatchObject({ status: "failed", reason: "update-failed" });
    expect(switched).toBe(true);
    expect(await readTrial()).toBeNull();
    expect(await fs.realpath(path.join(fixture.prefix, "openclaw"))).toBe(fixture.updater);
  });
});

it("retains a contradictory live build ID and prepares the selected commit again", async () => {
  const fixture = await selectedRelease();
  vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue({
    pid: process.pid + 1,
    port: 18789,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  vi.spyOn(gatewayLockProcess, "readGatewayLockProcessCmdline").mockReturnValue([
    "node",
    path.join(fixture.serving, "openclaw.mjs"),
  ]);
  vi.spyOn(gatewayProcessArgv, "classifyOpenClawArgv").mockReturnValue({
    kind: "openclaw",
    packageIdentity: {
      root: fixture.serving,
      entrypoint: path.join(fixture.serving, "openclaw.mjs"),
    },
  });
  vi.spyOn(healthProbe, "confirmGatewayReachable").mockResolvedValue({
    reachable: true,
    gatewayVersion: servingVersion,
    gatewayBuildId: "previous-serving-build",
    activatedPluginErrors: [],
    unavailablePlugins: [],
    channelProbeErrors: [],
  });
  expect(await installationIdentity.readGitUpdateInstallation(fixture.serving)).toMatchObject({
    version: servingVersion,
    buildId: "previous-serving-build",
  });
  const build = vi.spyOn(prepareGitModule, "prepareGit").mockResolvedValue({
    ok: false,
    reason: "fixture-build-stopped",
    stderrTail: "Conflicting live build must prepare",
  });
  const { runId } = await createUpdateRunAsync({ trigger: "cli" });
  const outcome = await prepareUpdate({
    runId,
    runningRoot: fixture.serving,
    admittedInstallKind: "git",
    runningVersion: servingVersion,
    channel: "dev",
    sha: fixture.servingSha,
    node,
  });
  expect(outcome).toMatchObject({ status: "failed", reason: "fixture-build-stopped" });
  expect(build).toHaveBeenCalledOnce();
  expect((await getUpdateRunAsync(runId))?.before.sha).toBeNull();
});
