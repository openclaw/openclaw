import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import {
  CommandProcessCleanupError,
  hasCommandProcessCleanupError,
  recordCommandProcessFailure,
} from "../process/exec-result.js";
import * as processExec from "../process/exec.js";
import { resolveSessionRunError } from "../sessions/session-run-error-format.js";
import {
  cloneProjectCheckout,
  ProjectCloneError,
  readProjectCheckoutRemoteHead,
  refreshProjectCheckout,
  unshallowProjectCheckout,
} from "./project-clone-runtime.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  await flushLogger();
  setLoggerOverride(null);
  resetLogger();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const projectUrl = "https://github.com/example/project.git";
const pinnedCommit = "a".repeat(40);
const remoteRef = `refs/remotes/origin/main ${pinnedCommit}`;
const refUpdate = `update ${remoteRef}\n`;
const failedClone: processExec.SpawnResult = {
  code: 128,
  stdout: "",
  stderr: "fatal: unable to access repository: The requested URL returned error: 503",
  termination: "exit",
  signal: null,
  killed: false,
};
const successfulGit: processExec.SpawnResult = { ...failedClone, code: 0, stderr: "" };
const gitOutput = (stdout = "", uncertain = false): processExec.SpawnResult => ({
  ...successfulGit,
  stdout,
  cleanup: uncertain ? "uncertain" : undefined,
});
const brokenGraph = {
  ...failedClone,
  stderr: "which is in the commit graph file but not in the object database",
};
const capture = (pending: Promise<unknown>) => pending.catch((error: unknown) => error);
const mockGit = () => vi.spyOn(processExec, "runCommandWithTimeout");
const targetPath = () => path.join(dirs.make("openclaw-clone-"), "checkout");
const clone = (target: string, requiredCommit?: string) =>
  cloneProjectCheckout({ url: projectUrl, target, requiredCommit });
const expectFile = (file: string, content: string) =>
  expect(fs.readFile(file, "utf8")).resolves.toBe(content);
const expectMissing = (file: string) =>
  expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
async function writeArtifact(target: string, name: string, content: string, recursive = false) {
  await fs.mkdir(target, { recursive });
  await fs.writeFile(path.join(target, name), content);
}
function uncertainFailure() {
  return recordCommandProcessFailure(new Error("synthetic capture failure"), {
    code: null,
    termination: "signal",
    cleanup: "uncertain",
  });
}

async function localCheckout(prepare = true) {
  const root = dirs.make("openclaw-clone-fixture-");
  const source = path.join(root, "source");
  const target = path.join(root, "checkout");
  const git = promisify(execFile);
  await git("git", ["init", "-b", "main", source]);
  await git("git", [
    "-C",
    source,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  ]);
  if (prepare) {
    await cloneProjectCheckout({ url: source, target });
  }
  return { root, source, target };
}

it("clones current files and full history without downloading historical blobs", async () => {
  const { source, target } = await localCheckout(false);
  const command = promisify(execFile);
  const git = async (cwd: string, ...args: string[]) =>
    (await command("git", ["-C", cwd, ...args])).stdout.trim();
  await git(source, "config", "user.name", "Fixture");
  await git(source, "config", "user.email", "fixture@example.invalid");
  await git(source, "config", "uploadpack.allowFilter", "true");
  await git(source, "config", "uploadpack.allowAnySHA1InWant", "true");
  await fs.writeFile(path.join(source, "input.txt"), "old version\n");
  await git(source, "add", "input.txt");
  await git(source, "commit", "-m", "historical content");
  const historicalCommit = await git(source, "rev-parse", "HEAD");
  const historicalBlob = await git(source, "rev-parse", "HEAD:input.txt");
  await git(source, "branch", "archived-content");
  await fs.writeFile(path.join(source, "input.txt"), "current version\n");
  await git(source, "commit", "-am", "current content");

  await cloneProjectCheckout({ url: pathToFileURL(source).href, target });

  await expectFile(path.join(target, "input.txt"), "current version\n");
  expect(await git(target, "rev-list", "--count", "--all")).toBe("3");
  expect(await git(target, "rev-parse", "refs/remotes/origin/archived-content")).toBe(
    historicalCommit,
  );
  const objects = await git(target, "rev-list", "--objects", "--all", "--missing=print");
  expect(objects.split("\n"), "historical content was downloaded during initial clone").toContain(
    `?${historicalBlob}`,
  );
  expect(await git(target, "show", `${historicalCommit}:input.txt`)).toBe("old version");
});

it.each(["clone", "inventory", "publication"] as const)(
  "retains native Git diagnostics after %s failure",
  async (phase) => {
    const { root, source, target } = await localCheckout(phase !== "clone");
    const fault =
      phase === "clone" ? "GIT_CONFIG_COUNT" : phase === "inventory" ? "packed-refs" : "main.lock";
    const file = path.join(root, "gateway.log");
    const faultPath =
      phase === "inventory"
        ? path.join(target, ".git", fault)
        : path.join(target, ".git", "refs", "remotes", "origin", fault);
    if (phase !== "clone") {
      await fs.mkdir(path.dirname(faultPath), { recursive: true });
      await fs.writeFile(faultPath, phase === "inventory" ? "invalid packed ref\n" : "");
    }
    setLoggerOverride({ level: "warn", consoleLevel: "silent", file });
    const error = await capture(
      phase === "clone"
        ? cloneProjectCheckout({ url: source, target }, { env: { GIT_CONFIG_COUNT: "invalid" } })
        : refreshProjectCheckout({ url: source, target }),
    );
    if (!(error instanceof ProjectCloneError)) {
      throw error;
    }
    expect(error.failure).toBe("clone_failed");
    const summary = resolveSessionRunError({ error: String(error) }, "failed");
    expect(summary).not.toContain(" ... ");
    expect(summary).toContain(
      phase === "clone"
        ? "Git clone failed."
        : phase === "inventory"
          ? "Git could not read repository branches."
          : "Git could not update repository branches.",
    );
    expect(summary).toContain(phase === "clone" ? "Ask the Gateway operator" : "Send again");
    const diagnosticId = /Diagnostic ID: ([a-f0-9-]{36})/u.exec(error.message)?.[1];
    expect(diagnosticId).toBeDefined();
    expect(summary).toContain(`Diagnostic ID: ${diagnosticId}`);
    expect(error.message).not.toContain(phase === "clone" ? fault : target);
    await flushLogger();
    const records = await fs.readFile(file, "utf8");
    expect(records).toContain(diagnosticId);
    expect(records).toContain(fault);
    expect(records).toContain("exitCode");
    if (phase === "clone") {
      await expectMissing(target);
    } else {
      await fs.unlink(faultPath);
      await expect(refreshProjectCheckout({ url: source, target })).resolves.toBeUndefined();
    }
  },
);

it.each(["clone", "refresh", "denied"] as const)(
  "explains project Git %s failure without exposing transport output",
  async (operation) => {
    const { source: url, target } =
      operation !== "refresh"
        ? { source: projectUrl, target: targetPath() }
        : await localCheckout();
    const run = processExec.runCommandWithTimeout;
    mockGit().mockImplementation((argv, options) =>
      argv.includes(operation === "refresh" ? "fetch" : "clone")
        ? Promise.resolve({
            ...failedClone,
            stderr:
              operation === "denied"
                ? "remote: Write access to repository not granted. The requested URL returned error: 403"
                : "Receiving objects: 50%",
            termination: operation === "denied" ? "exit" : "timeout",
          })
        : run(argv, options),
    );
    const error = await capture(
      operation === "refresh"
        ? refreshProjectCheckout({ url, target })
        : cloneProjectCheckout({ url, target }, { timeoutMs: 60 }),
    );
    expect(error).toBeInstanceOf(ProjectCloneError);
    expect(error).toMatchObject({
      failure: operation === "denied" ? "auth_required" : "clone_failed",
      message:
        operation === "denied"
          ? "GitHub denied access to this repository. Ask the Gateway operator to check the configured GitHub credential and repository access before retrying."
          : `Git ${operation} did not finish within ${operation === "refresh" ? "10 minutes" : "60 ms"}. The repository may be too large to clone here; retry, or ask the Gateway operator to check projects/clone logs.`,
    });
    expect(String(error)).not.toContain("could not reach GitHub");
    if (operation === "denied") {
      await expectMissing(target);
    }
  },
);

it.each([
  {
    operation: "clone",
    stderr:
      "remote: Repository not found.\nfatal: repository 'https://github.com/example/project.git/' not found",
    message:
      "The repository was not found or is private; check the URL, configure a GitHub token, or enable gateway.projects.nativeGitHubSearch to use the Gateway host's GitHub sign-in. Set the token in gateway.controlUi.github.token or GH_TOKEN/GITHUB_TOKEN in the shared Gateway process environment.",
  },
  {
    operation: "clone",
    stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    message:
      "GitHub authentication is required; configure a GitHub token or enable gateway.projects.nativeGitHubSearch to use the Gateway host's GitHub sign-in. Set the token in gateway.controlUi.github.token or GH_TOKEN/GITHUB_TOKEN in the shared Gateway process environment.",
  },
  {
    operation: "refresh",
    stderr:
      "remote: Repository not found.\nfatal: repository 'https://github.com/example/project.git/' not found",
    message:
      "The repository was not found or is private; check the URL, configure a GitHub token, or enable gateway.projects.nativeGitHubSearch to use the Gateway host's GitHub sign-in. Set the token in gateway.controlUi.github.token or GH_TOKEN/GITHUB_TOKEN in the shared Gateway process environment.",
  },
] as const)(
  "offers the shared GitHub identity opt-in in the first sentence of a credentialless $operation failure",
  async ({ operation, stderr, message }) => {
    const { source: url, target } =
      operation === "clone" ? { source: projectUrl, target: targetPath() } : await localCheckout();
    const run = processExec.runCommandWithTimeout;
    mockGit().mockImplementation((argv, options) =>
      argv.includes(operation === "clone" ? "clone" : "fetch")
        ? Promise.resolve({ ...failedClone, stderr })
        : run(argv, options),
    );
    const options = { offerNativeGitHubSearch: true };
    const error = await capture(
      operation === "clone"
        ? cloneProjectCheckout({ url, target }, options)
        : refreshProjectCheckout({ url, target }, options),
    );
    expect(error).toMatchObject({ failure: "auth_required", message });
    const firstSentence = message.split(/(?<=[.!?])\s+/u, 1)[0] ?? "";
    expect(firstSentence).toContain("enable gateway.projects.nativeGitHubSearch");
    expect(firstSentence.length).toBeLessThanOrEqual(240);
  },
);

it.each(["inspection", 128, "throw"] as const)(
  "retains existing clone data after %s failure",
  async (outcome) => {
    const target = targetPath();
    const sentinel = path.join(target, "partial.txt");
    const failure = uncertainFailure();
    const command = mockGit().mockImplementation(async () => {
      await writeArtifact(target, "partial.txt", "owned clone data");
      if (outcome === "throw") {
        throw failure;
      }
      return { ...failedClone, cleanup: "uncertain" };
    });
    if (outcome === "inspection") {
      await writeArtifact(target, "partial.txt", "owned clone data");
      vi.spyOn(fs, "lstat").mockRejectedValueOnce(
        Object.assign(new Error("synthetic target inspection failure"), { code: "EACCES" }),
      );
    }
    const error = await capture(clone(target));
    await expectFile(sentinel, "owned clone data");
    if (outcome === "inspection") {
      expect(error).toBeInstanceOf(ProjectCloneError);
      expect(error).toMatchObject({ failure: "clone_failed" });
      expect(command).not.toHaveBeenCalled();
    } else {
      expect(command).toHaveBeenCalledOnce();
      expect(hasCommandProcessCleanupError(error)).toBe(true);
      if (outcome === "throw") {
        expect(error).toHaveProperty("cause", failure);
      }
    }
  },
);

it.each([false, true])(
  "retries only after partial cleanup settles (removal fails: %s)",
  async (fails) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const target = targetPath();
    const partial = path.join(target, "partial.txt");
    let attempts = 0;
    const command = mockGit().mockImplementation(async () => {
      if (attempts++ === 0) {
        await writeArtifact(target, "partial.txt", "partial clone", fails);
        return failedClone;
      }
      await expectMissing(target);
      await writeArtifact(target, "README.md", "retried checkout");
      return { ...failedClone, code: 0, stderr: "" };
    });
    const remove = fs.rm;
    const removed = Promise.withResolvers<void>();
    vi.spyOn(fs, "rm").mockImplementation(async (location, options) => {
      if (location === target && fails) {
        removed.resolve();
        throw Object.assign(new Error("synthetic cleanup failure"), { code: "EACCES" });
      }
      await remove(location, options);
      if (location === target) {
        removed.resolve();
      }
    });
    const pending = capture(clone(target));
    await removed.promise;
    await vi.runAllTimersAsync();
    const error = await pending;
    if (fails) {
      await expectFile(partial, "partial clone");
      expect(error).toBeInstanceOf(ProjectCloneError);
      expect(error).toMatchObject({
        failure: "clone_failed",
        message: expect.stringContaining("remove the partial checkout"),
      });
    } else {
      expect(error).toBeUndefined();
      await expectFile(path.join(target, "README.md"), "retried checkout");
      await expectMissing(partial);
    }
    expect(command).toHaveBeenCalledTimes(fails ? 1 : 2);
  },
);

it.each(["probe", "fetch", "repair", "uncertain", "auth"] as const)(
  "settles a pinned checkout after %s",
  async (phase) => {
    const target = targetPath();
    const sentinel = path.join(target, "partial.txt");
    const failure = phase === "uncertain" ? new CommandProcessCleanupError() : uncertainFailure();
    mockGit().mockImplementation(async (argv): Promise<processExec.SpawnResult> => {
      if (argv.includes("clone")) {
        await writeArtifact(target, "partial.txt", "pinned clone data");
        return successfulGit;
      }
      if (phase === "uncertain") {
        throw failure;
      }
      if (argv.includes("config")) {
        return { ...successfulGit, code: 1 };
      }
      if (phase === "auth") {
        return { ...failedClone, stderr: "Authentication failed" };
      }
      if (argv.includes("rev-list")) {
        return phase === "probe"
          ? gitOutput(pinnedCommit, true)
          : { ...failedClone, stderr: "missing commit" };
      }
      if (argv.includes("fetch")) {
        return phase === "fetch" ? { ...successfulGit, cleanup: "uncertain" } : brokenGraph;
      }
      if (argv.includes("for-each-ref")) {
        throw failure;
      }
      throw new Error("unexpected pinned Git command");
    });

    const error = await capture(clone(target, pinnedCommit));

    if (phase === "auth") {
      expect(error).toBeInstanceOf(ProjectCloneError);
      expect(error).toHaveProperty("failure", "auth_required");
      await expectMissing(target);
    } else {
      expect(hasCommandProcessCleanupError(error)).toBe(true);
      if (phase === "uncertain") {
        expect(error).toBe(failure);
      }
      if (phase === "repair") {
        expect(error).toHaveProperty("cause", failure);
      }
      await expectFile(sentinel, "pinned clone data");
    }
  },
);

it.each(["fetch", "repair", "inventory", "success", "auth failure", "cleanup failure"] as const)(
  "retains or cleans refresh staging after %s",
  async (phase) => {
    const root = dirs.make("openclaw-refresh-cleanup-");
    const target = path.join(root, "checkout");
    const objects = path.join(root, "objects");
    await fs.mkdir(target);
    await fs.mkdir(objects);
    vi.spyOn(os, "tmpdir").mockReturnValue(root);
    const failure = uncertainFailure();
    const cleanupFailure = new Error("synthetic staging removal failure");
    let staging = "";
    let managedInventories = 0;
    const published: (string | Uint8Array | undefined)[] = [];
    mockGit().mockImplementation(async (argv, options): Promise<processExec.SpawnResult> => {
      const cwd = argv[argv.indexOf("-C") + 1];
      if (argv.includes("--show-object-format")) {
        return gitOutput(`sha1\n${path.join(target, ".git", "shallow")}`);
      }
      if (argv.includes("--git-path")) {
        return gitOutput(objects);
      }
      if (argv.includes("config")) {
        return { ...successfulGit, code: 1 };
      }
      if (argv.includes("init") && cwd) {
        staging = cwd;
        await fs.writeFile(path.join(staging, "partial.txt"), "owned staging data");
        return successfulGit;
      }
      if (argv.includes("for-each-ref")) {
        if (cwd === target) {
          if (phase === "repair" && managedInventories++ > 0) {
            throw failure;
          }
          return gitOutput(phase === "repair" ? remoteRef : "");
        }
        return gitOutput(remoteRef, phase === "inventory");
      }
      if (argv.includes("update-ref")) {
        if (cwd === staging) {
          return brokenGraph;
        }
        published.push(typeof options === "number" ? undefined : options.input);
        return successfulGit;
      }
      if (argv.includes("fetch")) {
        if (phase === "auth failure") {
          return { ...failedClone, stderr: "Authentication failed" };
        }
        return gitOutput("", phase === "fetch");
      }
      throw new Error("unexpected refresh Git command");
    });
    const remove = fs.rm;
    vi.spyOn(fs, "rm").mockImplementation(async (location, options) => {
      if (phase === "cleanup failure" && location === staging) {
        throw cleanupFailure;
      }
      return remove(location, options);
    });

    const error = await capture(refreshProjectCheckout({ target, url: projectUrl }));

    if (!staging) {
      throw new Error("refresh did not initialize its staging directory");
    }
    if (phase === "fetch" || phase === "repair" || phase === "inventory") {
      expect(hasCommandProcessCleanupError(error)).toBe(true);
      if (phase === "repair") {
        expect(error).toHaveProperty("cause", failure);
      }
      expect(published).toEqual([]);
      await expectFile(path.join(staging, "partial.txt"), "owned staging data");
    } else if (phase === "cleanup failure") {
      expect(error).toBe(cleanupFailure);
      expect(published).toEqual([refUpdate]);
    } else {
      expect(published).toEqual(phase === "success" ? [refUpdate] : []);
      if (phase === "success") {
        expect(error).toBeUndefined();
      } else {
        expect(error).toBeInstanceOf(ProjectCloneError);
        expect(error).toHaveProperty("failure", "auth_required");
      }
      await expectMissing(staging);
    }
  },
);

it.each(["uncertain", "present", "absent"] as const)(
  "observes the remote head when its outcome is %s",
  async (outcome) => {
    const stdout = outcome === "absent" ? "" : `${pinnedCommit}\trefs/heads/main\n`;
    mockGit().mockResolvedValue(gitOutput(stdout, outcome === "uncertain"));
    const observed = readProjectCheckoutRemoteHead({
      target: dirs.make("openclaw-head-cleanup-"),
      url: projectUrl,
      branch: "main",
    });

    if (outcome === "uncertain") {
      await expect(observed).rejects.toBeInstanceOf(CommandProcessCleanupError);
    } else {
      await expect(observed).resolves.toBe(outcome === "present" ? pinnedCommit : undefined);
    }
  },
);

it.each(["success", "revoked", "uncertain"] as const)(
  "publishes repaired history only after admitted fetch completes (%s)",
  async (outcome) => {
    const target = dirs.make("openclaw-unshallow-");
    const objects = path.join(target, ".git", "objects");
    const shallow = path.join(target, ".git", "shallow");
    await fs.mkdir(objects, { recursive: true });
    await fs.writeFile(shallow, pinnedCommit);
    vi.spyOn(os, "tmpdir").mockReturnValue(target);
    let staging = "";
    let fetched = false;
    const revoked = new Error("synthetic lease revoked");
    const token = "synthetic-admitted-token";
    const admitted = vi.fn();
    mockGit().mockImplementation(async (argv, options) => {
      if (argv.includes("--show-object-format")) {
        return gitOutput(`sha1\n${path.join(target, ".git", "shallow")}`);
      }
      if (argv.includes("--git-path")) {
        return gitOutput(objects);
      }
      if (argv.includes("init")) {
        staging = argv[argv.indexOf("-C") + 1]!;
      }
      if (argv.includes("fetch")) {
        await expectFile(shallow, pinnedCommit);
        await expectFile(`${shallow}.lock`, "");
        expect(argv).not.toContain(token);
        expect(typeof options === "number" ? undefined : options.env).toMatchObject({
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        });
        await fs.unlink(path.join(staging, "shallow"));
        fetched = true;
        return gitOutput("", outcome === "uncertain");
      }
      return successfulGit;
    });
    const error = await capture(
      unshallowProjectCheckout(
        { target, url: projectUrl },
        {
          token,
          async startRun<T>(run: () => T): Promise<Awaited<T>> {
            admitted();
            return await run();
          },
          assertCurrent() {
            if (fetched && outcome === "revoked") {
              throw revoked;
            }
          },
        },
      ),
    );
    expect(admitted).toHaveBeenCalled();
    await expectMissing(`${shallow}.lock`);
    if (outcome === "success") {
      expect(error).toBeUndefined();
      await expectMissing(shallow);
    } else {
      await expectFile(shallow, pinnedCommit);
      if (outcome === "revoked") {
        expect(error).toBe(revoked);
      } else {
        expect(hasCommandProcessCleanupError(error)).toBe(true);
      }
    }
    if (outcome === "uncertain") {
      expect((await fs.stat(staging)).isDirectory()).toBe(true);
    } else {
      await expectMissing(staging);
    }
  },
);
