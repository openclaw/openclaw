import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as gitCommit from "../../infra/git-commit.js";
import { readPackageReleaseIdentity } from "../../infra/package-release-slot.js";
import * as updateCheck from "../../infra/update-check.js";
import * as gitRuntime from "../../infra/update-git-runtime.js";
import { readPreferredGitChannelTarget } from "../../infra/update-runner-git-target.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import * as processExec from "../../process/exec.js";
import { createCommandResult } from "../../test-utils/process-result.js";
import * as installationIdentity from "../../update/installation-identity.js";
import { writeLauncher } from "../../update/launcher.js";
import { resolvePrefix } from "../../update/store.js";
import * as shared from "./shared.js";
import * as releaseInspection from "./status-releases.js";
import { updateStatusCommand } from "./status.js";
import { cleanupUpdateCommandTest } from "./update-command-cleanup.test-support.js";

const runtime = vi.hoisted(() => ({
  log: vi.fn(),
  error: vi.fn(),
  writeJson: vi.fn(),
  exit: vi.fn(),
}));
vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: runtime,
}));
vi.mock("../../version.js", async (original) => ({
  ...(await original<typeof import("../../version.js")>()),
  VERSION: "2026.9.1",
}));
vi.mock("../../gateway/call.js", async (original) => ({
  ...(await original<typeof import("../../gateway/call.js")>()),
  callGateway: async () => {
    throw new Error("Gateway unavailable");
  },
}));
vi.mock("../../daemon/service.js", () => ({
  resolveGatewayService: () => ({ readCommand: async () => null }),
}));

afterEach(cleanupUpdateCommandTest);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.each(["checkout", "linked", "bare"] as const)(
  "reports fresh native release preferences from a %s without changing it",
  async (kind) => {
    const resolveLoaded = gitCommit.resolveLoadedCommitHash;
    const account = os.userInfo();
    const base = tempDirs.make(
      "openclaw-status-channel-target-",
      account.uid === 0 ? account.homedir : undefined,
    );
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(base, "state"));
    const checkout = path.join(base, "installed");
    let root = checkout;
    const source = path.join(base, "source");
    const git = async (cwd: string, ...args: string[]) => {
      const result = await runCommandWithTimeout(["git", "-C", cwd, ...args], { timeoutMs: 5000 });
      expect(result.code, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    await git(base, "init", "--initial-branch=main", source);
    await git(source, "config", "user.name", "OpenClaw Test");
    await git(source, "config", "user.email", "test@openclaw.invalid");
    await fs.writeFile(path.join(source, "tracked.txt"), "unchanged\n");
    await fs.writeFile(
      path.join(source, "package.json"),
      '{"name":"openclaw","version":"2026.9.1"}',
    );
    await git(source, "add", "tracked.txt", "package.json");
    await git(source, "commit", "--allow-empty", "-m", "original release");
    await git(source, "tag", "v2026.9.1");
    await git(source, "commit", "--allow-empty", "-m", "corrected release");
    const sha = await git(source, "rev-parse", "HEAD");
    const loaded = vi.spyOn(gitCommit, "resolveLoadedCommitHash").mockReturnValue(sha);
    await fs.writeFile(
      path.join(source, "package.json"),
      '{"name":"openclaw","version":"2026.9.2"}',
    );
    await git(source, "add", "package.json");
    await git(source, "commit", "--allow-empty", "-m", "next release");
    const nextSha = await git(source, "rev-parse", "HEAD");
    if (kind === "bare") {
      const bare = path.join(base, "bare", ".git");
      await fs.mkdir(path.dirname(bare));
      await git(base, "clone", "--bare", "--origin", "upstream", source, bare);
      await git(bare, "config", "extensions.worktreeConfig", "true");
      await git(bare, "config", "--worktree", "core.bare", "true");
      await git(bare, "config", "--unset", "core.bare");
      await git(bare, "worktree", "add", "--detach", checkout, sha);
      await git(
        checkout,
        "config",
        "remote.upstream.fetch",
        "+refs/heads/*:refs/remotes/upstream/*",
      );
      await git(checkout, "config", "branch.main.remote", "upstream");
      await git(checkout, "config", "branch.main.merge", "refs/heads/main");
    } else {
      await git(base, "clone", "--origin", "upstream", source, checkout);
    }
    await git(checkout, "checkout", "--detach", sha);
    let serving = root;
    if (kind !== "checkout") {
      const alternate = path.join(base, "alternate.git");
      await git(base, "clone", "--bare", source, alternate);
      await git(alternate, "tag", "v2099.1.1", nextSha);
      await git(checkout, "remote", "add", "alternate", alternate);
      await git(checkout, "config", "extensions.worktreeConfig", "true");
      serving = path.join(base, "release");
      await git(checkout, "worktree", "add", "--detach", serving, sha);
      await git(serving, "config", "--worktree", "branch.main.remote", "alternate");
      if (kind === "linked") {
        root = serving;
      } else {
        vi.spyOn(installationIdentity, "readGitUpdateInstallation").mockResolvedValue({
          root: serving,
          version: "2026.9.1",
          isCurrentProcess: true,
        });
      }
    }
    await git(serving, "checkout", "-b", "serving-attached", sha);
    await git(
      serving,
      "config",
      "--worktree",
      "branch.serving-attached.remote",
      kind === "checkout" ? "upstream" : "alternate",
    );
    await git(serving, "config", "--worktree", "branch.serving-attached.merge", "refs/heads/main");
    // Refresh a moved annotated tag privately; the installed tag stays unchanged.
    await git(source, "tag", "-f", "-a", "v2026.9.1", sha, "-m", "corrected release");
    vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(root);
    const checkUpdateStatus = updateCheck.checkUpdateStatus;
    vi.spyOn(updateCheck, "checkUpdateStatus").mockImplementation((options) =>
      checkUpdateStatus({ ...options, includeRegistry: false }),
    );
    const configPath = path.join(base, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    const read = async (config: object, json = true) => {
      await fs.writeFile(configPath, JSON.stringify(config));
      const oldTime = new Date(1_234_567_890_000);
      await fs.utimes(path.join(serving, "tracked.txt"), oldTime, oldTime);
      const bookkeeping = await Promise.all(
        [...new Set([root, serving, checkout])].map(async (cwd) => {
          const fetchHead = await git(
            cwd,
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "FETCH_HEAD",
          );
          const bytes = `retained FETCH_HEAD for ${path.basename(cwd)}\n`;
          await fs.writeFile(fetchHead, bytes);
          const indexPath = await git(
            cwd,
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "index",
          );
          return {
            cwd,
            indexPath,
            index: await fs.readFile(indexPath),
            fetchHead,
            bytes,
            refs: await git(cwd, "show-ref"),
            config: await git(cwd, "config", "--show-origin", "--list"),
          };
        }),
      );
      runtime.log.mockClear();
      await updateStatusCommand({ json });
      for (const snapshot of bookkeeping) {
        expect(await git(snapshot.cwd, "show-ref")).toBe(snapshot.refs);
        expect(await git(snapshot.cwd, "config", "--show-origin", "--list")).toBe(snapshot.config);
        expect(await fs.readFile(snapshot.fetchHead, "utf8")).toBe(snapshot.bytes);
        expect(await fs.readFile(snapshot.indexPath)).toEqual(snapshot.index);
      }
      expect(await git(root, "rev-parse", "HEAD")).toBe(sha);
      return json ? runtime.writeJson.mock.lastCall?.[0] : runtime.log.mock.calls.flat().join("\n");
    };
    const expectNoTarget = async (config: object = { update: { channel: "stable" } }) => {
      const status = await read(config);
      expect(status).not.toHaveProperty("update.git.preferredTarget");
      expect(status).toMatchObject({ availability: { available: false } });
    };
    const expectTarget = async (channel: string, tag: string, targetSha: string) => {
      const status = await read({ update: { channel } });
      expect(status).toHaveProperty("update.git.preferredTarget", {
        channel,
        tag,
        sha: targetSha,
      });
      expect(status).toMatchObject({
        availability: { available: true, hasGitUpdate: true, hasRegistryUpdate: false },
      });
    };
    for (const channel of ["stable", "beta"] as const) {
      expect(await read({ update: { channel } })).toMatchObject({
        channel: { config: channel, value: channel },
        update: {
          git: {
            branch: "serving-attached",
            behind: null,
            preferredTarget: { channel, tag: "v2026.9.1", sha },
          },
        },
        availability: { hasGitUpdate: false },
      });
    }
    await git(root, "checkout", "--detach", nextSha);
    await expect(
      readPreferredGitChannelTarget({ root, channel: "stable", sha, timeoutMs: 5000 }),
    ).resolves.toBeUndefined();
    await git(root, "checkout", "--detach", sha);
    await git(source, "tag", "v2026.9.2-beta.1", nextSha);
    await expectTarget("beta", "v2026.9.2-beta.1", nextSha);
    await git(source, "tag", "v2026.9.2", nextSha);
    for (const channel of ["stable", "beta"] as const) {
      await expectTarget(channel, "v2026.9.2", nextSha);
    }
    const built = vi.spyOn(gitRuntime, "readBuiltRuntimeCommit").mockResolvedValue(nextSha);
    const owner = vi.spyOn(installationIdentity, "readGitUpdateInstallation");
    try {
      await owner.withImplementation(
        async () => ({ root: serving, version: "2026.9.1" }),
        async () => {
          const liveOlder = await read({ update: { channel: "stable" } });
          expect(liveOlder).toMatchObject({
            update: { git: { sha, builtSha: nextSha } },
            availability: { available: true, hasGitUpdate: true },
          });
        },
      );
      const selection = vi.spyOn(releaseInspection, "readSelectedUpdateRelease").mockResolvedValue({
        release: { path: serving, identity: "fixture", version: "2026.9.1", build: "newer" },
        selection: { root: serving, version: "2026.9.1", buildId: "newer" },
      });
      try {
        await owner.withImplementation(
          async () => ({ root: serving, version: "2026.9.1", buildId: "older" }),
          async () => {
            expect(await read({ update: { channel: "stable" } })).toMatchObject({
              availability: { available: true, hasGitUpdate: true },
            });
          },
        );
      } finally {
        selection.mockRestore();
      }
      loaded.mockClear();
      await owner.withImplementation(
        async () => ({ root: serving, version: "2026.9.1", isCurrentProcess: true as const }),
        async () => {
          const currentProcess = await read({ update: { channel: "stable" } });
          expect(currentProcess).toMatchObject({
            update: { git: { sha, builtSha: nextSha } },
            availability: { available: true, hasGitUpdate: true },
          });
        },
      );
      expect(loaded).toHaveBeenCalledOnce();
      const artifactRoot = path.join(base, "loaded-artifact");
      const dist = path.join(artifactRoot, "dist");
      await fs.mkdir(dist, { recursive: true });
      await fs.writeFile(path.join(dist, "build-info.json"), JSON.stringify({ commit: nextSha }));
      const artifactModule = pathToFileURL(path.join(dist, "entry.js")).href;
      loaded.mockClear();
      try {
        for (const [buildHead, runtimeHead, available] of [
          [nextSha, nextSha, false],
          [sha, sha, true],
          [nextSha, sha, true],
        ] as const) {
          await fs.writeFile(path.join(dist, ".buildstamp"), JSON.stringify({ head: buildHead }));
          await fs.writeFile(
            path.join(dist, ".runtime-postbuildstamp"),
            JSON.stringify({ head: runtimeHead }),
          );
          await loaded.withImplementation(
            () => resolveLoaded({ moduleUrl: artifactModule, env: {} }),
            async () => {
              await owner.withImplementation(
                async () => undefined,
                async () => {
                  expect(await read({ update: { channel: "stable" } })).toMatchObject({
                    availability: { available, hasGitUpdate: available },
                  });
                },
              );
            },
          );
        }
        const sourceModule = pathToFileURL(path.join(checkout, "src", "entry.ts")).href;
        await loaded.withImplementation(
          () => resolveLoaded({ moduleUrl: sourceModule, env: {} }),
          async () => {
            await owner.withImplementation(
              async () => undefined,
              async () => {
                expect(await read({ update: { channel: "stable" } })).toMatchObject({
                  availability: { available: true, hasGitUpdate: true },
                });
              },
            );
          },
        );
        expect(loaded).toHaveBeenCalledTimes(4);
      } finally {
        await fs.rm(artifactRoot, { recursive: true, force: true });
      }
    } finally {
      built.mockRestore();
    }
    const selected = path.join(base, "selected-unversioned");
    await fs.mkdir(selected, { recursive: true });
    await fs.writeFile(path.join(selected, "package.json"), '{"name":"openclaw"}');
    const selectedIdentity = await readPackageReleaseIdentity(selected);
    expect(selectedIdentity.version).toBeNull();
    // Observe the selected release without installing a foreign owner into this fixture's slot.
    const unknownSelection = vi
      .spyOn(releaseInspection, "readSelectedUpdateRelease")
      .mockResolvedValue({ release: selectedIdentity, selection: undefined });
    try {
      const unreadableSelection = await read({ update: { channel: "stable" } });
      expect(unreadableSelection).toMatchObject({
        update: { git: { root: serving, sha, dirty: false } },
        availability: { available: false },
        inspectionErrors: expect.arrayContaining([
          {
            section: "Git target",
            message: expect.stringContaining("selected release version could not be read"),
          },
        ]),
      });
      expect(unreadableSelection).toHaveProperty("releaseStatus.selectedRelease.version", null);
      expect(unreadableSelection).not.toHaveProperty("releaseStatus.selectedRelease.selection");
      expect(unreadableSelection).not.toHaveProperty("update.git.preferredTarget");
    } finally {
      unknownSelection.mockRestore();
      await fs.rm(selected, { recursive: true, force: true });
    }
    const selectedFailure = vi
      .spyOn(releaseInspection, "readSelectedUpdateRelease")
      .mockRejectedValue(new Error("Selected release inspection failed"));
    const selectionCommands = vi.spyOn(processExec, "runCommandWithTimeout");
    try {
      const unavailable = await read({ update: { channel: "stable" } });
      expect(unavailable).toMatchObject({
        update: { git: { root: serving, sha, dirty: false } },
        availability: { available: false },
        inspectionErrors: expect.arrayContaining([
          {
            section: "resident release",
            message: expect.stringContaining("Selected release inspection failed"),
          },
        ]),
      });
      expect(unavailable).not.toHaveProperty("update.git.preferredTarget");
      expect(
        selectionCommands.mock.calls.filter(([argv]) => argv.includes("ls-remote")),
      ).toHaveLength(0);
      expect(await read({ update: { channel: "stable" } }, false)).toContain(
        "Selected release inspection failed",
      );
    } finally {
      selectedFailure.mockRestore();
      selectionCommands.mockRestore();
    }
    await expectTarget("stable", "v2026.9.2", nextSha);
    const servingBranch = await git(serving, "rev-parse", "--abbrev-ref", "HEAD");
    const launcher = await writeLauncher(resolvePrefix());
    const marker = path.join(serving, ".openclaw-launcher");
    await fs.writeFile(marker, `${launcher}\n`);
    const markerBefore = await fs.readFile(marker);
    await expectTarget("stable", "v2026.9.2", nextSha);
    expect(await fs.readFile(marker)).toEqual(markerBefore);
    const observe = processExec.runCommandWithTimeout;
    let failedIdentity = false;
    let targetQueries = 0;
    const identityFailure = vi
      .spyOn(processExec, "runCommandWithTimeout")
      .mockImplementation((argv, options) => {
        if (argv.includes("ls-remote")) {
          targetQueries += 1;
        }
        if (argv.includes("describe")) {
          failedIdentity = true;
          return Promise.reject(new Error("fixture identity unavailable"));
        }
        return observe(argv, options);
      });
    try {
      for (const owned of [true, false]) {
        await fs.writeFile(marker, `${launcher}${owned ? "" : ".foreign"}\n`);
        const status = await read({ update: { channel: "stable" } });
        expect(failedIdentity).toBe(true);
        expect(status).toMatchObject({
          update: {
            git: {
              root: serving,
              sha,
              dirty: !owned,
              error: expect.stringContaining("tag identity"),
            },
          },
          availability: { available: false },
        });
        expect(status.update.git).not.toHaveProperty("identityKnown");
        expect(status).not.toHaveProperty("update.git.preferredTarget");
        expect(targetQueries).toBe(0);
        if (!owned) {
          expect(status.update.git.error).toContain("forwarding marker");
        }
      }
    } finally {
      identityFailure.mockRestore();
    }
    await fs.writeFile(marker, `${launcher}.foreign\n`);
    const foreign = await read({ update: { channel: "stable" } });
    expect(foreign).toMatchObject({
      update: {
        git: {
          root: serving,
          sha,
          branch: servingBranch,
          dirty: true,
          error: expect.stringContaining("forwarding marker"),
        },
      },
      availability: { available: false },
    });
    expect(foreign).not.toHaveProperty("update.git.preferredTarget");
    await fs.writeFile(marker, `${launcher}\n`);
    await git(serving, "add", ".openclaw-launcher");
    await expectNoTarget();
    await git(serving, "reset", "HEAD", "--", ".openclaw-launcher");
    await fs.rm(marker);
    for (const [tag, channel] of [
      ["v2026.9.1-1", "stable"],
      ["v2026.9.1-beta.1", "beta"],
    ] as const) {
      await git(serving, "tag", tag, sha);
      expect(await read({})).toMatchObject({
        channel: { value: channel },
        update: { git: { preferredTarget: { channel, tag: "v2026.9.2", sha: nextSha } } },
        availability: { available: true, hasGitUpdate: true },
      });
      await git(serving, "tag", "-d", tag);
    }
    expect(await read({ update: { channel: "stable" } }, false)).toContain("update v2026.9.2");
    for (const versions of [
      { currentVersion: "2026.9.3" },
      { currentVersion: "2026.9.1", selectedVersion: "2026.9.3" },
      { currentVersion: null, selectedVersion: "2026.9.3" },
    ]) {
      expect(
        await readPreferredGitChannelTarget({
          root: serving,
          sourceFallback: root,
          channel: "stable",
          sha,
          timeoutMs: 5000,
          ...versions,
        }),
      ).toMatchObject({ tag: "v2026.9.2", sha: nextSha, eligible: false });
    }
    expect(
      await readPreferredGitChannelTarget({
        root: serving,
        sourceFallback: root,
        channel: "stable",
        sha,
        timeoutMs: 5000,
        currentVersion: null,
      }),
    ).toMatchObject({ eligible: true });
    await git(source, "tag", "v2026.9.3", sha);
    expect(
      await readPreferredGitChannelTarget({
        root: serving,
        sourceFallback: root,
        channel: "stable",
        sha,
        timeoutMs: 5000,
        currentVersion: "2026.9.2",
      }),
    ).toMatchObject({ tag: "v2026.9.3", sha, eligible: false });
    await git(source, "tag", "-d", "v2026.9.3");
    await git(root, "tag", "v2026.9.3", sha);
    await expectTarget("stable", "v2026.9.2", nextSha);
    await git(root, "tag", "-d", "v2026.9.3");
    await git(source, "tag", "v2099.1.1", `${nextSha}^{tree}`);
    await expectNoTarget();
    await git(source, "tag", "-d", "v2099.1.1");
    await fs.writeFile(path.join(serving, "dirty"), "uncommitted");
    await expectNoTarget();
    await fs.rm(path.join(serving, "dirty"));
    if (root !== serving) {
      await fs.writeFile(path.join(root, "dirty"), "invoking-only");
      await expectTarget("stable", "v2026.9.2", nextSha);
      await fs.rm(path.join(root, "dirty"));
    }
    for (const config of [
      {},
      { update: { channel: "dev" } },
      { update: { channel: "extended-stable" } },
      { update: { channel: "stable" }, $include: "missing.json" },
    ]) {
      const status = await read(config);
      expect(status).not.toHaveProperty("update.git.preferredTarget");
      if (config.update?.channel === "dev") {
        expect(status).toMatchObject({
          update: { git: { upstream: "upstream/main", upstreamSha: nextSha } },
        });
        if (kind === "linked") {
          expect(await git(root, "show-ref")).not.toContain("refs/remotes/alternate/main");
        }
      }
    }
    let attempts = 0;
    const actual = processExec.runCommandWithTimeout;
    const retry = vi
      .spyOn(processExec, "runCommandWithTimeout")
      .mockImplementation(async (argv, options) => {
        if (argv.includes("fetch") && argv.some((arg) => arg.startsWith("--git-dir="))) {
          attempts += 1;
          if (typeof options === "number") {
            throw new Error("Expected command options for the private fetch");
          }
          expect(options.killProcessTree).toBe(true);
          if (attempts === 1) {
            return createCommandResult({ code: 128, stderr: "connection reset by peer" });
          }
        }
        return actual(argv, options);
      });
    try {
      const recovered = await read({ update: { channel: "dev" } });
      expect(attempts).toBe(2);
      expect(recovered).toMatchObject({ update: { git: { fetchOk: true, upstreamSha: nextSha } } });
    } finally {
      retry.mockRestore();
    }
    for (const probe of ["remote", "preferred"] as const) {
      const inspectCommand = processExec.runCommandWithTimeout;
      let reached = false;
      const command = vi
        .spyOn(processExec, "runCommandWithTimeout")
        .mockImplementation((argv, options) => {
          if (
            probe === "remote"
              ? argv.at(-1) === "remote"
              : argv.includes("--get") && argv.at(-1) === "branch.main.remote"
          ) {
            reached = true;
            return Promise.resolve(
              createCommandResult({ code: 128, stderr: "fixture source read failed" }),
            );
          }
          return inspectCommand(argv, options);
        });
      try {
        const failed = await read({ update: { channel: "stable" } });
        expect(reached).toBe(true);
        expect(failed).toMatchObject({
          update: { git: { root: serving, sha, dirty: false } },
          availability: { available: false },
          inspectionErrors: expect.arrayContaining([
            {
              section: "Git target",
              message: expect.stringContaining("source could not be inspected"),
            },
          ]),
        });
        expect(failed).not.toHaveProperty("update.git.preferredTarget");
      } finally {
        command.mockRestore();
      }
    }
    for (const probe of ["HEAD", "status"] as const) {
      const finalProbeCommand = processExec.runCommandWithTimeout;
      let advertised = false;
      let rejected = false;
      const command = vi
        .spyOn(processExec, "runCommandWithTimeout")
        .mockImplementation((argv, options) => {
          advertised ||= argv.includes("ls-remote");
          if (
            advertised &&
            !rejected &&
            argv[argv.indexOf("-C") + 1] === serving &&
            (probe === "HEAD"
              ? argv.at(-1) === "HEAD" && argv.includes("rev-parse")
              : argv.includes("--porcelain"))
          ) {
            rejected = true;
            return Promise.resolve(
              createCommandResult({ code: 128, stderr: "fixture final inspection failed" }),
            );
          }
          return finalProbeCommand(argv, options);
        });
      try {
        const failed = await read({ update: { channel: "stable" } });
        expect(rejected).toBe(true);
        expect(failed).toMatchObject({
          availability: { available: false },
          inspectionErrors: expect.arrayContaining([
            { section: "Git target", message: expect.stringContaining("could not be rechecked") },
          ]),
        });
        expect(failed).not.toHaveProperty("update.git.preferredTarget");
      } finally {
        command.mockRestore();
      }
    }
    await git(checkout, "config", "--unset", "branch.main.remote");
    await git(checkout, "remote", "add", "second-release", source);
    try {
      const ambiguous = await read({ update: { channel: "stable" } });
      expect(ambiguous).toMatchObject({
        availability: { available: false },
        inspectionErrors: expect.arrayContaining([
          { section: "Git target", message: expect.stringContaining("Set branch.main.remote") },
        ]),
      });
      expect(ambiguous).not.toHaveProperty("update.git.preferredTarget");
    } finally {
      await git(checkout, "remote", "remove", "second-release");
      await git(checkout, "config", "branch.main.remote", "upstream");
    }
    await git(root, "remote", "set-url", "upstream", path.join(base, "missing-remote"));
    const failedRelease = await read({ update: { channel: "stable" } });
    expect(failedRelease).toMatchObject({
      availability: { available: false },
      inspectionErrors: expect.arrayContaining([
        { section: "Git target", message: expect.stringContaining("could not be fetched") },
      ]),
    });
    expect(failedRelease).not.toHaveProperty("update.git.preferredTarget");
    const failedDev = await read({ update: { channel: "dev" } });
    expect(failedDev).toMatchObject({
      update: { git: { root: serving, sha, fetchOk: false }, error: { status: "failed" } },
      availability: { available: false },
    });
    await git(root, "remote", "set-url", "upstream", source);
    for (const [key, code] of [
      ["branch.main.remote", 1],
      ["branch.main.remote", 128],
      ["branch.main.merge", 128],
      ["remote.upstream.fetch", 128],
    ] as const) {
      const invoke = processExec.runCommandWithTimeout;
      let reached = false;
      let fetches = 0;
      const command = vi
        .spyOn(processExec, "runCommandWithTimeout")
        .mockImplementation((argv, options) => {
          const privateRoot = argv.some((arg) => arg.startsWith("--git-dir="));
          if (privateRoot && argv.includes("fetch")) {
            fetches += 1;
          }
          if (privateRoot && argv.includes("config") && argv.at(-1) === key) {
            reached = true;
            return Promise.resolve(
              createCommandResult({ code, stderr: code === 1 ? "" : "fixture unreadable config" }),
            );
          }
          return invoke(argv, options);
        });
      try {
        const result = await read({ update: { channel: "dev" } });
        expect(reached).toBe(true);
        expect(fetches).toBe(0);
        expect(result).toMatchObject({
          update: { git: { root: serving, sha, dirty: false } },
          availability: { available: false },
        });
        if (code === 1) {
          expect(result.update.git.error).toBeUndefined();
        } else {
          expect(result.update.git.error).toContain("source configuration could not be inspected");
        }
      } finally {
        command.mockRestore();
      }
    }
    for (const phase of ["snapshot", "fetch"] as const) {
      let entered = false;
      const inspectCommand = processExec.runCommandWithTimeout;
      const command = vi
        .spyOn(processExec, "runCommandWithTimeout")
        .mockImplementation(async (argv, options) => {
          const snapshot = argv.includes("--format=%(objectname) %(refname)");
          const fetch = argv.includes("fetch") && argv.some((arg) => arg.startsWith("--git-dir="));
          if (!entered && (phase === "snapshot" ? snapshot : fetch)) {
            entered = true;
            throw new Error(`fixture ${phase} launch failed`);
          }
          return inspectCommand(argv, options);
        });
      try {
        const failed = await read({ update: { channel: "dev" } });
        expect(entered).toBe(true);
        expect(failed).toMatchObject({
          update: {
            git: {
              root: serving,
              sha,
              dirty: false,
              error: expect.stringContaining("source inspection"),
            },
          },
          availability: { available: false },
        });
      } finally {
        command.mockRestore();
      }
    }
    const tags = (await git(source, "show-ref", "--tags")).split("\n").map((line) => {
      const separator = line.indexOf(" ");
      return { oid: line.slice(0, separator), ref: line.slice(separator + 1) };
    });
    for (const absent of [false, true]) {
      if (absent) {
        for (const { ref } of tags) {
          await git(source, "update-ref", "-d", ref);
        }
      }
      const remove = fs.rm.bind(fs);
      const retained = new Set<string>();
      const cleanup = vi.spyOn(fs, "rm").mockImplementation(async (entry, options) => {
        const directory = String(entry);
        if (path.basename(directory).startsWith("openclaw-git-admission-")) {
          retained.add(directory);
          throw new Error("fixture-private-cleanup");
        }
        return remove(entry, options);
      });
      try {
        const failed = await read({ update: { channel: "stable" } });
        expect(retained.size).toBeGreaterThan(0);
        for (const directory of retained) {
          expect((await fs.stat(directory)).isDirectory()).toBe(true);
        }
        expect(failed).toMatchObject({
          update: { git: { root: serving, sha, dirty: false } },
          availability: { available: false },
          inspectionErrors: expect.arrayContaining([
            {
              section: "Git target",
              message: expect.stringContaining("inspection cleanup did not complete"),
            },
          ]),
        });
        expect(failed).not.toHaveProperty("update.git.preferredTarget");
        expect(JSON.stringify(failed)).not.toContain("fixture-private-cleanup");
      } finally {
        cleanup.mockRestore();
        for (const directory of retained) {
          await remove(directory, { recursive: true, force: true });
        }
        if (absent) {
          for (const { oid, ref } of tags) {
            await git(source, "update-ref", ref, oid);
          }
        }
      }
    }
    await git(root, "remote", "remove", "upstream");
    if (kind !== "checkout") {
      await git(root, "remote", "remove", "alternate");
    }
    await expectNoTarget();
    const packageRoot = tempDirs.make("openclaw-status-package-");
    await fs.writeFile(path.join(packageRoot, "package.json"), '{"name":"openclaw"}');
    vi.mocked(shared.resolveUpdateRoot).mockResolvedValue(packageRoot);
    const packaged = await read({ update: { channel: "stable" } });
    expect(packaged).toMatchObject({ update: { installKind: "package", git: undefined } });
  },
);

it("distinguishes a dangling selected-release link from an absent slot", async () => {
  const base = tempDirs.make("openclaw-selected-slot-");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(base, "state"));
  const slot = path.join(resolvePrefix(), "openclaw");
  await expect(releaseInspection.readSelectedUpdateRelease()).resolves.toBeUndefined();
  const target = path.join(base, "missing-selection");
  await fs.mkdir(target);
  await fs.mkdir(path.dirname(slot), { recursive: true });
  await fs.symlink(target, slot, process.platform === "win32" ? "junction" : "dir");
  await fs.rm(target, { recursive: true });
  await expect(releaseInspection.readSelectedUpdateRelease()).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect((await fs.lstat(slot)).isSymbolicLink()).toBe(true);
});

it.each([true, false])(
  "qualifies only the managed selected release for build comparison (%s)",
  async (managed) => {
    const base = tempDirs.make("openclaw-serving-build-");
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(base, "state"));
    const prefix = resolvePrefix();
    const slot = path.join(prefix, "openclaw");
    const selected = managed
      ? path.join(prefix, "releases", "selected", "openclaw")
      : path.join(base, "external");
    await fs.mkdir(selected, { recursive: true });
    await fs.mkdir(path.dirname(slot), { recursive: true });
    await fs.writeFile(
      path.join(selected, "package.json"),
      '{"name":"openclaw","version":"2026.9.2"}',
    );
    await fs.symlink(selected, slot, process.platform === "win32" ? "junction" : "dir");
    const observed = await releaseInspection.readSelectedUpdateRelease();
    expect(observed?.release.version).toBe("2026.9.2");
    expect(Boolean(observed?.selection)).toBe(managed);
    const sha = "a".repeat(40);
    expect(
      installationIdentity.resolveServingBuild(
        { root: selected, version: "2026.9.2" },
        {
          selection: observed?.selection ? { ...observed.selection, sha } : undefined,
          loadedSha: "b".repeat(40),
        },
      ),
    ).toEqual({ knownBuild: managed, sha: managed ? sha : null });
  },
);

it("compares the loaded commit for a self owner without a selected release", () => {
  const sha = "a".repeat(40);
  expect(
    installationIdentity.resolveServingBuild(
      { root: "/checkout", version: "2026.9.1", isCurrentProcess: true },
      { loadedSha: sha },
    ),
  ).toEqual({ knownBuild: true, sha });
});

it.each([
  { live: "same", selected: "same", known: true },
  { live: "older", selected: "newer", known: false },
  { live: undefined, selected: "newer", known: true },
  { live: "same", selected: undefined, known: true },
])(
  "uses positive build-ID agreement without rejecting missing legacy IDs (%j)",
  ({ live, selected, known }) => {
    const sha = "a".repeat(40);
    expect(
      installationIdentity.resolveServingBuild(
        { root: "/selected", version: "2026.9.1", buildId: live },
        {
          selection: { root: "/selected", version: "2026.9.1", sha, buildId: selected },
          loadedSha: "b".repeat(40),
        },
      ),
    ).toEqual({ knownBuild: known, sha: known ? sha : null });
  },
);

it.each(["blob:none", "tree:0"] as const)(
  "hydrates only the preferred release root manifest privately (%s)",
  async (filter) => {
    const base = tempDirs.make("preferred-filtered-manifest-");
    const source = path.join(base, "source");
    const checkout = path.join(base, "checkout");
    const command = processExec.runCommandWithTimeout;
    const git = async (cwd: string, ...args: string[]) => {
      const result = await command(["git", "-C", cwd, ...args], { timeoutMs: 5000 });
      expect(result.code, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    await git(base, "init", "-b", "main", source);
    await git(source, "config", "user.name", "Manifest Fixture");
    await git(source, "config", "user.email", "manifest@example.invalid");
    await git(source, "config", "uploadpack.allowFilter", "true");
    await fs.writeFile(path.join(source, "package.json"), '{"version":"2026.9.1"}');
    await git(source, "add", ".");
    await git(source, "commit", "-m", "installed");
    const sha = await git(source, "rev-parse", "HEAD");
    await git(source, "tag", "v2026.9.1");
    await git(base, "clone", `--filter=${filter}`, pathToFileURL(source).href, checkout);
    await git(checkout, "checkout", "--detach", sha);
    await git(checkout, "tag", "operator-only");
    await fs.writeFile(path.join(source, "package.json"), '{"version":"2026.9.2"}');
    await fs.mkdir(path.join(source, "nested"));
    await fs.writeFile(path.join(source, "nested", "decoy"), "not part of status inspection");
    await git(source, "add", ".");
    await git(source, "commit", "-m", "preferred");
    const target = await git(source, "rev-parse", "HEAD");
    const tree = await git(source, "rev-parse", "HEAD^{tree}");
    const manifest = await git(source, "rev-parse", "HEAD:package.json");
    const decoy = await git(source, "rev-parse", "HEAD:nested/decoy");
    await git(source, "tag", "v2026.9.2");
    const refs = await git(checkout, "show-ref");
    const configPath = path.join(checkout, ".git", "config");
    const config = await fs.readFile(configPath);
    const fetchHead = path.join(checkout, ".git", "FETCH_HEAD");
    await fs.writeFile(fetchHead, "retained fetch head\n");
    const fetchedObjects: string[] = [];
    const fetch = vi
      .spyOn(processExec, "runCommandWithTimeout")
      .mockImplementation(async (argv, options) => {
        if (argv.includes("fetch.negotiationAlgorithm=noop")) {
          expect(argv.some((arg) => arg.startsWith("--git-dir="))).toBe(true);
          fetchedObjects.push(argv.at(-1)!);
        }
        return command(argv, options);
      });
    try {
      await expect(
        readPreferredGitChannelTarget({
          root: checkout,
          channel: "stable",
          sha,
          currentVersion: "2026.9.1",
          timeoutMs: 5000,
        }),
      ).resolves.toMatchObject({ tag: "v2026.9.2", sha: target, eligible: true });
      expect(fetchedObjects).toEqual(filter === "tree:0" ? [tree, manifest] : [manifest]);
    } finally {
      fetch.mockRestore();
    }
    expect(await git(checkout, "show-ref")).toBe(refs);
    expect(await fs.readFile(configPath)).toEqual(config);
    expect(await fs.readFile(fetchHead, "utf8")).toBe("retained fetch head\n");
    for (const oid of [manifest, decoy]) {
      const missing = await command(
        ["git", "--no-lazy-fetch", "-C", checkout, "cat-file", "-e", oid],
        { timeoutMs: 5000 },
      );
      expect(missing.code).not.toBe(0);
    }
  },
);
