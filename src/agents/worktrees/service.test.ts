import { execFile } from "node:child_process";
import fsSync, { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { createWarnLogCapture } from "../../logging/test-helpers/warn-log-capture.js";
import * as commandRunner from "../../process/exec-runner.js";
import { isPidAlive } from "../../shared/pid-alive.js";
import { createCommandResult } from "../../test-utils/process-result.js";
import { killPidIfAlive } from "../../test-utils/process-tree.js";
import { InvalidWorktreeBaseRefError } from "./base-ref.js";
import {
  createWorktreeCapacityStatfs,
  useInProcessWorktreeCapacityTransport,
} from "./capacity.test-support.js";
import * as worktreeCheckout from "./checkout.js";
import { gitIdentity, isWorktreeAdd } from "./git-fixture.test-support.js";
import * as worktreeGit from "./git.js";
import { readPendingWorktrees } from "./pending-slots.js";
import * as worktreeRegistry from "./registry.js";
import {
  getRegistryWorktreeProvisionedPaths,
  getRegistryWorktreeProvisionedState,
  updateRegistryWorktree,
  WorktreeRemovalContentionError,
} from "./registry.js";
import { getRegistryWorktree, listRegistryWorktrees } from "./registry.test-support.js";
import { IDLE_GC_MS } from "./retention.js";
import { acquireWorktreeRunLease, claimWorktreeRemoval } from "./run-lease.js";
import { testing as runLeaseTesting } from "./run-lease.test-support.js";
import { ManagedWorktreeService } from "./service.js";
import {
  git,
  materializeManagedWorktreeFixture,
  useManagedWorktreeTestRepository,
} from "./service.test-support.js";
import { createSharedWorktreeStateFixture } from "./shared-state.test-support.js";

const execFileAsync = promisify(execFile);

function expectCheckoutTimeouts(
  commandSpy: MockInstance<typeof commandRunner.runCommandWithTimeout>,
  checkoutBases: [string, string],
  networkTimeouts: number[] = [],
) {
  const gitCommands = commandSpy.mock.calls
    .filter(([argv]) => argv[0] === "git")
    .map(([argv, options]) => ({
      checkout: isWorktreeAdd(argv) || (argv.includes("read-tree") && argv.includes("-u")),
      base: argv.at(-1),
      timeoutMs: typeof options === "number" ? options : options.timeoutMs,
      noOutputTimeoutMs: typeof options === "number" ? undefined : options.noOutputTimeoutMs,
    }));
  expect(gitCommands.filter((command) => command.checkout)).toEqual([
    { checkout: true, base: checkoutBases[0], timeoutMs: 300_000, noOutputTimeoutMs: undefined },
    { checkout: true, base: checkoutBases[1], timeoutMs: undefined, noOutputTimeoutMs: 300_000 },
  ]);
  expect(
    new Set(gitCommands.filter((command) => !command.checkout).map((command) => command.timeoutMs)),
  ).toEqual(new Set([120_000, ...networkTimeouts]));
}

async function gitWithInput(cwd: string, args: string[], input: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const child = execFile("git", ["-C", cwd, ...args], { encoding: "utf8" }, (error, stdout) => {
      if (error) {
        reject(new Error(error.message, { cause: error }));
      } else {
        resolve(stdout.trim());
      }
    });
    child.stdin?.end(input);
  });
}

async function addRemote(root: string, repo: string): Promise<string> {
  await git(path.join(root, "remote.git"), "symbolic-ref", "HEAD", "refs/heads/main");
  await git(repo, "push", "-u", "origin", "main");
  await git(repo, "remote", "set-head", "origin", "-a");
  return path.join(root, "remote.git");
}

describe("ManagedWorktreeService", () => {
  const initializeRepository = useManagedWorktreeTestRepository();
  const sharedState = createSharedWorktreeStateFixture("service-state-");
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterEach(async (ctx) => {
      vi.restoreAllMocks();
      runLeaseTesting.resetForTest();
      await sharedState.afterEach(env, ctx.task.result?.state === "fail");
      clearRuntimeConfigSnapshot();
      cleanup();
    }),
  );
  afterAll(() => sharedState.close(true));
  let stateDir: string;
  let root: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;
  let now: number;
  let service: ManagedWorktreeService;

  async function materializeDownstreamFixture(
    name: string,
    params: {
      ownerKind?: "manual" | "session" | "workboard";
      ownerId?: string;
      provisionedPaths?: readonly string[];
      repoRoot?: string;
    } = {},
  ) {
    return await materializeManagedWorktreeFixture({
      env,
      name,
      now,
      repoRoot: params.repoRoot ?? repo,
      stateDir,
      ...params,
    });
  }

  function expectCleanupTime(id: string, startedAt: number) {
    expect(getRegistryWorktree(env, id)?.runEndCleanup?.at).toBeGreaterThanOrEqual(startedAt);
    expect(getRegistryWorktree(env, id)?.runEndCleanup?.at).toBeLessThanOrEqual(Date.now());
  }

  beforeEach(async () => {
    root = await fs.realpath(tempDirs.make("openclaw-worktrees-"));
    repo = await initializeRepository(root);
    stateDir = await sharedState.beforeEach(root);
    env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    now = Date.now();
    service = new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeAcceleration: false }),
    });
  });

  it("does not remove a worktree owned by another caller", async () => {
    const created = await service.create({
      repoRoot: repo,
      name: "session-owned",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: "session-1",
    });

    await expect(
      service.removeIfLosslessByPath(created.path, {
        ownerKind: "workboard",
        ownerId: "card-1",
      }),
    ).resolves.toBe(false);
    await expect(fs.stat(created.path)).resolves.toBeDefined();
  });

  it("materializes plain Git checkouts with parallel checkout workers", async () => {
    const commandSpy = vi.spyOn(commandRunner, "runCommandWithTimeout");
    const created = await service.create({ repoRoot: repo, name: "parallel-checkout" });

    const checkouts = commandSpy.mock.calls
      .map(([argv]) => argv)
      .filter((argv) => argv[0] === "git" && argv.includes("read-tree") && argv.includes("-u"));
    expect(checkouts).toHaveLength(1);
    const configIndex = checkouts[0]!.indexOf("checkout.workers=0");
    expect(checkouts[0]![configIndex - 1]).toBe("-c");
    expect(configIndex).toBeLessThan(checkouts[0]!.indexOf("read-tree"));
    expect(await git(created.path, "status", "--porcelain")).toBe("");
  });

  it("keeps a repository's explicit checkout worker setting", async () => {
    await git(repo, "config", "checkout.workers", "1");
    const commandSpy = vi.spyOn(commandRunner, "runCommandWithTimeout");
    const created = await service.create({ repoRoot: repo, name: "serial-checkout" });

    const checkouts = commandSpy.mock.calls
      .map(([argv]) => argv)
      .filter((argv) => argv[0] === "git" && argv.includes("read-tree") && argv.includes("-u"));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]!.some((arg) => arg.startsWith("checkout.workers="))).toBe(false);
    expect(await git(created.path, "status", "--porcelain")).toBe("");
  });

  it.skipIf(process.platform !== "linux").each(["ls-remote", "fetch"] as const)(
    "recovers after %s times out with a transport child still running",
    async (operation) => {
      const remote = await addRemote(root, repo);
      const cached = await git(repo, "rev-parse", "HEAD");
      const proposed = await git(
        remote,
        ...gitIdentity,
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "new",
      );
      await git(remote, "update-ref", "refs/heads/main", proposed);

      const helper = path.join(root, "upload-pack");
      const childPid = path.join(root, "transport.pid");
      const attempts = path.join(root, "transport-attempts");
      await fs.writeFile(
        helper,
        `#!/bin/sh
n=0
if [ -e "$3" ]; then read -r n < "$3"; fi
n=$((n+1))
echo "$n" > "$3"
if [ "$n" = ${operation === "fetch" ? 2 : 1} ]; then
  sh -c 'trap "" TERM; echo "$$" > "$1"; exec sleep 60' sh "$2" &
  wait
fi
unset $(git rev-parse --local-env-vars)
exec git-upload-pack "$1"
`,
        { mode: 0o700 },
      );
      vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:ext");
      const endpoint = [helper, remote, childPid, attempts].map((arg) =>
        arg.replace(/[% ]/gu, "%$&"),
      );
      await git(repo, "remote", "set-url", "origin", `ext::${endpoint.join(" ")}`);
      const run = commandRunner.runCommandWithTimeout;
      vi.spyOn(commandRunner, "runCommandWithTimeout").mockImplementation(async (argv, options) =>
        run(
          argv,
          argv.includes(operation) && typeof options !== "number"
            ? { ...options, timeoutMs: 5_000 }
            : options,
        ),
      );

      try {
        const first = await service.create({ repoRoot: repo, name: "first" });
        const pid = Number(await fs.readFile(childPid, "utf8"));
        expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
        expect(isPidAlive(pid)).toBe(false);
        expect(await readPendingWorktrees(env)).toEqual([]);
        expect(await git(first.path, "rev-parse", "HEAD")).toBe(
          operation === "fetch" ? cached : proposed,
        );
        const second = await service.create({ repoRoot: repo, name: "second" });
        expect(await git(second.path, "rev-parse", "HEAD")).toBe(proposed);
      } finally {
        const pid = await fs.readFile(childPid, "utf8").then(Number, () => undefined);
        killPidIfAlive(pid);
        vi.unstubAllEnvs();
      }
    },
    25_000,
  );

  it("can retry the same worktree after unconfirmed base-refresh cleanup", async () => {
    await addRemote(root, repo);
    const run = commandRunner.runCommandWithTimeout;
    const command = vi.spyOn(commandRunner, "runCommandWithTimeout");
    command.mockImplementation(async (...args) => {
      const result = await run(...args);
      return args[0].includes("--symref") ? { ...result, cleanup: "uncertain" } : result;
    });
    const params = {
      repoRoot: repo,
      name: "retry-refresh",
      ownerKind: "session" as const,
      ownerId: "agent:main:retry-refresh",
    };
    await expect(service.create(params)).rejects.toMatchObject({
      code: "ERR_COMMAND_PROCESS_CLEANUP_UNCERTAIN",
    });
    command.mockRestore();
    await expect(service.create(params)).resolves.toMatchObject({ name: params.name });
  });

  it("creates a worktree from the origin branch when only remotes share its name", async () => {
    await addRemote(root, repo);
    await git(repo, "checkout", "-b", "remote-only");
    await fs.writeFile(path.join(repo, "remote-only.txt"), "remote\n");
    await git(repo, "add", "remote-only.txt");
    await git(repo, "commit", "-m", "remote only commit");
    await git(repo, "push", "origin", "remote-only");
    const remoteCommit = await git(repo, "rev-parse", "HEAD");
    await git(repo, "checkout", "main");
    await git(repo, "branch", "-D", "remote-only");

    await git(repo, "update-ref", "refs/remotes/upstream/remote-only", "main");
    const listed = await service.listRepositoryBranches(repo);
    const remoteRefs = listed.branches.filter((branch) => branch.kind === "remote");
    expect(remoteRefs).toEqual([{ name: "origin/remote-only", kind: "remote" }]);
    const created = await service.create({
      repoRoot: repo,
      name: "from-remote",
      baseRef: remoteRefs[0]?.name,
    });
    expect(await git(created.path, "rev-parse", "HEAD")).toBe(remoteCommit);
    expect(
      await git(created.path, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"),
    ).toBe("origin/remote-only");
  });

  describe("config lock", () => {
    const registrations = (command: MockInstance<typeof commandRunner.runCommandWithTimeout>) =>
      command.mock.calls
        .filter(([argv]) => isWorktreeAdd(argv))
        .map(([argv]) => (argv.includes("-b") ? "create" : "attach"));
    const branches = async () =>
      (await git(repo, "for-each-ref", "--format=%(refname)", "refs/heads")).split("\n");
    const upstreamOf = (checkout: string) =>
      git(checkout, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}").catch(
        () => undefined,
      );
    const holdLock = async () => {
      const lock = path.join(repo, ".git", "config.lock");
      await fs.writeFile(lock, "held\n", { flag: "wx" });
      return lock;
    };
    const afterLockedCreate = (onFailure: () => Promise<void>) => {
      const run = commandRunner.runCommandWithTimeout;
      return vi
        .spyOn(commandRunner, "runCommandWithTimeout")
        .mockImplementation(async (...args) => {
          const result = await run(...args);
          if (isWorktreeAdd(args[0]) && args[0].includes("-b") && result.code !== 0) {
            await onFailure();
          }
          return result;
        });
    };

    it("attaches the branch Git created when the config stays locked", async () => {
      await addRemote(root, repo);
      await git(repo, "config", "branch.openclaw/config-locked.old.remote", "origin");
      const before = await branches();
      const lock = await holdLock();
      const warnings = createWarnLogCapture("worktree-config-locked");
      const inheritedLocale = "POSIX";
      vi.stubEnv("LC_ALL", inheritedLocale);
      const run = commandRunner.runCommandWithTimeout;
      const locales: (string | undefined)[] = [];
      const command = vi
        .spyOn(commandRunner, "runCommandWithTimeout")
        .mockImplementation(async (argv, options) => {
          const result = await run(argv, options);
          if (isWorktreeAdd(argv)) {
            const commandEnv = typeof options === "number" ? undefined : options.env;
            locales.push(commandEnv?.LC_ALL);
            expect(commandEnv?.GIT_NO_LAZY_FETCH).toBe("1");
            if (argv.includes("-b") && commandEnv?.LC_ALL === inheritedLocale) {
              return {
                ...result,
                stderr: result.stderr.replace(
                  /could not lock config file (.*): File exists/u,
                  "Konnte Konfigurationsdatei $1 nicht sperren: Die Datei existiert bereits",
                ),
              };
            }
          }
          return result;
        });
      try {
        const created = await service.create({
          repoRoot: repo,
          name: "config-locked",
          baseRef: "origin/main",
        });
        expect(await git(created.path, "rev-parse", "HEAD")).toBe(
          await git(repo, "rev-parse", "origin/main"),
        );
        const ref = await git(created.path, "symbolic-ref", "HEAD");
        expect(ref).toBe("refs/heads/openclaw/config-locked");
        expect(await upstreamOf(created.path)).toBeUndefined();
        expect((await branches()).toSorted()).toEqual([...before, ref].toSorted());
        expect(registrations(command)).toEqual(["create", "attach"]);
        expect(locales).toEqual(["C", inheritedLocale]);
        expect(await warnings.findText("openclaw/config-locked was created while")).toContain(
          "config.lock was left in place",
        );
        expect(await fs.readFile(lock, "utf8")).toBe("held\n");
      } finally {
        vi.unstubAllEnvs();
        warnings.cleanup();
        await fs.rm(lock, { force: true });
      }
    });

    it("creates 8 concurrent worktrees while an outside writer holds the config for 300 ms", async () => {
      await addRemote(root, repo);
      const before = await branches();
      const lock = await holdLock();
      const warnings = createWarnLogCapture("worktree-config-busy");
      let release: Promise<void> | undefined;
      const run = commandRunner.runCommandWithTimeout;
      vi.spyOn(commandRunner, "runCommandWithTimeout").mockImplementation(async (...args) => {
        const result = await run(...args);
        if (isWorktreeAdd(args[0])) {
          release ??= sleep(300).then(() => fs.rm(lock, { force: true }));
        }
        return result;
      });
      try {
        const created = await Promise.all(
          Array.from({ length: 8 }, (_, index) =>
            service.create({ repoRoot: repo, name: `busy-${index}`, baseRef: "origin/main" }),
          ),
        );
        const refs: string[] = [];
        let attached = 0;
        for (const worktree of created) {
          const ref = await git(worktree.path, "symbolic-ref", "HEAD");
          refs.push(ref);
          const warning = await warnings.findText(
            `${ref.slice("refs/heads/".length)} was created while`,
          );
          attached += warning ? 1 : 0;
          expect(await upstreamOf(worktree.path)).toBe(warning ? undefined : "origin/main");
        }
        expect(attached).toBeGreaterThan(0);
        expect((await branches()).toSorted()).toEqual([...before, ...refs].toSorted());
      } finally {
        warnings.cleanup();
        await release;
        await fs.rm(lock, { force: true });
      }
    }, 20_000);

    it("attaches the previous branch base when tracking needs the locked config", async () => {
      await addRemote(root, repo);
      await git(repo, "checkout", "-b", "previous");
      await git(repo, "commit", "--allow-empty", "-m", "previous only");
      await git(repo, "checkout", "main");
      await git(repo, "config", "branch.autoSetupMerge", "always");
      expect(await git(repo, "rev-parse", "previous")).not.toBe(
        await git(repo, "rev-parse", "main"),
      );
      const lock = await holdLock();
      const command = vi.spyOn(commandRunner, "runCommandWithTimeout");
      try {
        const created = await service.create({
          repoRoot: repo,
          name: "config-previous",
          baseRef: "-",
        });
        expect(await git(created.path, "rev-parse", "HEAD")).toBe(
          await git(repo, "rev-parse", "previous"),
        );
        expect(registrations(command)).toEqual(["create", "attach"]);
      } finally {
        await fs.rm(lock, { force: true });
      }
    });

    it.each<[string, string[], [string, string][]]>([
      [
        "two merge entries",
        ["remote", "merge"],
        [
          ["remote", "origin"],
          ["merge", "refs/heads/main"],
          ["merge", "refs/heads/release"],
        ],
      ],
      [
        "the requested base as upstream",
        ["remote", "merge"],
        [
          ["remote", "origin"],
          ["merge", "refs/heads/main"],
        ],
      ],
      ["only pushRemote", ["pushremote"], [["pushRemote", "origin"]]],
      ["only rebase", ["rebase"], [["rebase", "true"]]],
    ])("keeps but does not attach a branch with %s saved", async (_, keys, settings) => {
      await addRemote(root, repo);
      for (const [key, value] of settings) {
        await git(repo, "config", "--add", `branch.openclaw/config-saved.${key}`, value);
      }
      const lock = await holdLock();
      const command = vi.spyOn(commandRunner, "runCommandWithTimeout");
      try {
        await expect(
          service.create({ repoRoot: repo, name: "config-saved", baseRef: "origin/main" }),
        ).rejects.toThrow(
          `it has saved settings (${keys.map((key) => `branch.openclaw/config-saved.${key}`).join(", ")})`,
        );
        expect(registrations(command)).toEqual(["create"]);
        expect(await git(repo, "rev-parse", "refs/heads/openclaw/config-saved")).toBe(
          await git(repo, "rev-parse", "origin/main"),
        );
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("config-saved");
        expect(await fs.readFile(lock, "utf8")).toBe("held\n");
      } finally {
        await fs.rm(lock, { force: true });
      }
    });

    it.each([0, 1])("refuses a truncated settings read with exit code %i", async (code) => {
      const lock = await holdLock();
      const run = commandRunner.runCommandWithTimeout;
      const command = vi
        .spyOn(commandRunner, "runCommandWithTimeout")
        .mockImplementation(async (...args) =>
          args[0].includes("^branch\\.")
            ? createCommandResult({
                code,
                stdout: "branch.main.remote\n",
                stdoutTruncatedBytes: 32,
              })
            : await run(...args),
        );
      await expect(
        service.create({ repoRoot: repo, name: "config-truncated", baseRef: "origin/main" }),
      ).rejects.toThrow(
        /could not lock config file[\s\S]*saved branch settings could not be read/u,
      );
      expect(registrations(command)).toEqual(["create"]);
      expect(await git(repo, "rev-parse", "refs/heads/openclaw/config-truncated")).toBe(
        await git(repo, "rev-parse", "origin/main"),
      );
      expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("config-truncated");
      expect(await fs.readFile(lock, "utf8")).toBe("held\n");
    });

    it("names the kept branch and a retry that works while the config stays locked", async () => {
      await addRemote(root, repo);
      await git(repo, "config", "branch.openclaw/config-kept.pushRemote", "origin");
      const lock = await holdLock();
      try {
        await expect(
          service.create({ repoRoot: repo, name: "config-kept", baseRef: "origin/main" }),
        ).rejects.toThrow(
          "Managed worktree branch openclaw/config-kept was created and kept, but not attached because it has saved settings (branch.openclaw/config-kept.pushremote). Retry with a different worktree name, or omit the name to generate one;",
        );
        await expect(
          service.create({ repoRoot: repo, name: "config-kept", baseRef: "origin/main" }),
        ).rejects.toThrow("branch already exists: openclaw/config-kept");
        const renamed = await service.create({
          repoRoot: repo,
          name: "config-kept-2",
          baseRef: "origin/main",
        });
        expect(await git(renamed.path, "symbolic-ref", "HEAD")).toBe(
          "refs/heads/openclaw/config-kept-2",
        );
        const generated = await service.create({ repoRoot: repo, baseRef: "origin/main" });
        expect(await git(generated.path, "rev-parse", "HEAD")).toBe(
          await git(repo, "rev-parse", "origin/main"),
        );
        expect(await fs.readFile(lock, "utf8")).toBe("held\n");
      } finally {
        await fs.rm(lock, { force: true });
      }
    });

    it("detaches and keeps a branch whose checkout loads onbranch settings", async () => {
      await addRemote(root, repo);
      await git(repo, "update-ref", "refs/remotes/origin/release", "HEAD");
      const include = path.join(root, "onbranch.gitconfig");
      await fs.writeFile(
        include,
        '[branch "openclaw/config-onbranch"]\n\tremote = origin\n\tmerge = refs/heads/release\n',
      );
      await git(repo, "config", "includeIf.onbranch:openclaw/config-onbranch.path", include);
      const lock = await holdLock();
      const command = vi.spyOn(commandRunner, "runCommandWithTimeout");
      try {
        await expect(
          service.create({ repoRoot: repo, name: "config-onbranch", baseRef: "origin/main" }),
        ).rejects.toThrow(
          "openclaw/config-onbranch was created and kept, but not attached because it has saved settings (branch.openclaw/config-onbranch.remote, branch.openclaw/config-onbranch.merge)",
        );
        expect(registrations(command)).toEqual(["create", "attach"]);
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("config-onbranch");
        expect(await git(repo, "rev-parse", "refs/heads/openclaw/config-onbranch")).toBe(
          await git(repo, "rev-parse", "origin/main"),
        );
        const renamed = await service.create({
          repoRoot: repo,
          name: "config-onbranch-2",
          baseRef: "origin/main",
        });
        expect(await upstreamOf(renamed.path)).toBeUndefined();
        expect(await fs.readFile(lock, "utf8")).toBe("held\n");
      } finally {
        await fs.rm(lock, { force: true });
      }
    });

    it("detaches a checkout whose own gitdir loads branch settings", async () => {
      await addRemote(root, repo);
      const include = path.join(root, "gitdir.gitconfig");
      await fs.writeFile(include, '[branch "openclaw/config-gitdir"]\n\tpushRemote = origin\n');
      await git(repo, "config", "includeIf.gitdir:**/worktrees/config-gitdir.path", include);
      expect(await git(repo, "config", "--get-regexp", "^branch\\.openclaw/").catch(() => "")).toBe(
        "",
      );
      const lock = await holdLock();
      try {
        await expect(
          service.create({ repoRoot: repo, name: "config-gitdir", baseRef: "origin/main" }),
        ).rejects.toThrow("it has saved settings (branch.openclaw/config-gitdir.pushremote)");
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("config-gitdir");
        expect(await git(repo, "rev-parse", "refs/heads/openclaw/config-gitdir")).toBe(
          await git(repo, "rev-parse", "origin/main"),
        );
      } finally {
        await fs.rm(lock, { force: true });
      }
    });

    it.each(process.platform === "win32" ? ["GIT_CONFIG", "Git_Config"] : ["GIT_CONFIG"])(
      "keeps a branch whose saved settings only %s hides from git config",
      async (configKey) => {
        await addRemote(root, repo);
        await git(repo, "update-ref", "refs/remotes/origin/release", "HEAD");
        const other = path.join(root, "other.gitconfig");
        await fs.copyFile(path.join(repo, ".git", "config"), other);
        await git(repo, "config", "branch.openclaw/config-env.remote", "origin");
        await git(repo, "config", "branch.openclaw/config-env.merge", "refs/heads/release");
        vi.stubEnv(configKey, other);
        const lock = await holdLock();
        const command = vi.spyOn(commandRunner, "runCommandWithTimeout");
        try {
          await expect(
            service.create({ repoRoot: repo, name: "config-env", baseRef: "origin/main" }),
          ).rejects.toThrow(
            "it has saved settings (branch.openclaw/config-env.remote, branch.openclaw/config-env.merge)",
          );
          expect(registrations(command)).toEqual(["create"]);
          expect(await git(repo, "rev-parse", "refs/heads/openclaw/config-env")).toBe(
            await git(repo, "rev-parse", "origin/main"),
          );
          expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("config-env");
          expect(await fs.readFile(lock, "utf8")).toBe("held\n");
        } finally {
          vi.unstubAllEnvs();
          await fs.rm(lock, { force: true });
        }
      },
    );

    it("detaches a checkout whose own config cannot be parsed and keeps the branch", async () => {
      await addRemote(root, repo);
      const include = path.join(root, "broken.gitconfig");
      await fs.writeFile(include, '[branch "x"\n');
      await git(repo, "config", "includeIf.onbranch:openclaw/config-broken.path", include);
      const lock = await holdLock();
      const command = vi.spyOn(commandRunner, "runCommandWithTimeout");
      try {
        await expect(
          service.create({ repoRoot: repo, name: "config-broken", baseRef: "origin/main" }),
        ).rejects.toThrow(
          "openclaw/config-broken was created and kept, but not attached because its saved branch settings could not be read",
        );
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("config-broken");
        const attach = command.mock.calls
          .map(([argv]) => argv)
          .find((argv) => isWorktreeAdd(argv) && !argv.includes("-b"));
        const destination = attach?.[attach.indexOf("--") + 1];
        expect(destination).toContain("config-broken");
        await expect(fs.lstat(destination ?? "")).rejects.toThrow("ENOENT");
        expect(await git(repo, "rev-parse", "refs/heads/openclaw/config-broken")).toBe(
          await git(repo, "rev-parse", "origin/main"),
        );
        const renamed = await service.create({
          repoRoot: repo,
          name: "config-broken-2",
          baseRef: "origin/main",
        });
        expect(await git(renamed.path, "symbolic-ref", "HEAD")).toBe(
          "refs/heads/openclaw/config-broken-2",
        );
      } finally {
        await fs.rm(lock, { force: true });
      }
    });

    it.each(["repository", "checkout"] as const)(
      "preserves caller cancellation during the %s settings read",
      async (probe) => {
        const lock = await holdLock();
        const controller = new AbortController();
        const cancelled = new Error("cancelled during the settings read");
        const add = vi.spyOn(worktreeCheckout, "addManagedWorktree");
        const run = commandRunner.runCommandWithTimeout;
        const stopAt = probe === "repository" ? 1 : 2;
        let reads = 0;
        const command = vi
          .spyOn(commandRunner, "runCommandWithTimeout")
          .mockImplementation(async (...args) => {
            const running = run(...args);
            if (args[0].includes("^branch\\.") && ++reads === stopAt) {
              controller.abort(cancelled);
              const result = await running;
              expect(result.termination).toBe("signal");
              return result;
            }
            return await running;
          });
        await expect(
          service.create({
            repoRoot: repo,
            name: "config-read-cancelled",
            baseRef: "origin/main",
            signal: controller.signal,
          }),
        ).rejects.toMatchObject({ code: "OPENCLAW_STATE_LEASE_ABORTED", cause: cancelled });
        expect(reads).toBe(stopAt);
        expect(registrations(command)).toEqual(
          probe === "repository" ? ["create"] : ["create", "attach"],
        );
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(
          "config-read-cancelled",
        );
        const ref = "refs/heads/openclaw/config-read-cancelled";
        if (probe === "repository") {
          expect(await git(repo, "rev-parse", ref)).toBe(
            await git(repo, "rev-parse", "origin/main"),
          );
        } else {
          expect(await branches()).not.toContain(ref);
        }
        expect(await fs.readFile(lock, "utf8")).toBe("held\n");
        await expect(add.mock.results[0]?.value).rejects.toBe(cancelled);
      },
    );

    it("keeps a branch moved by another writer and names the next step", async () => {
      await addRemote(root, repo);
      await git(repo, "config", "core.logAllRefUpdates", "false");
      const moved = await git(repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "moved");
      const ref = "refs/heads/openclaw/config-moved";
      const lock = await holdLock();
      const command = afterLockedCreate(async () => {
        await git(repo, "update-ref", ref, moved);
      });
      try {
        await expect(
          service.create({ repoRoot: repo, name: "config-moved", baseRef: "origin/main" }),
        ).rejects.toThrow(
          /could not lock config file[\s\S]*openclaw\/config-moved was created and kept, but not attached because it no longer points at the requested base\. Retry with a different worktree name/u,
        );
        expect(registrations(command)).toEqual(["create"]);
        expect(await git(repo, "rev-parse", ref)).toBe(moved);
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("config-moved");
      } finally {
        await fs.rm(lock, { force: true });
      }
    });

    it("returns the lock error when the branch Git created is gone", async () => {
      await addRemote(root, repo);
      const ref = "refs/heads/openclaw/config-gone";
      const lock = await holdLock();
      const command = afterLockedCreate(async () => {
        await git(repo, "update-ref", "-d", ref);
      });
      try {
        await expect(
          service.create({ repoRoot: repo, name: "config-gone", baseRef: "origin/main" }),
        ).rejects.toThrow("could not lock config file");
        expect(registrations(command)).toEqual(["create"]);
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("config-gone");
      } finally {
        await fs.rm(lock, { force: true });
      }
    });

    it("reports the failed attach outcome alongside the original config lock", async () => {
      const lock = await holdLock();
      const run = commandRunner.runCommandWithTimeout;
      const add = vi.spyOn(worktreeCheckout, "addManagedWorktree");
      const command = vi
        .spyOn(commandRunner, "runCommandWithTimeout")
        .mockImplementation(async (...args) =>
          isWorktreeAdd(args[0]) && !args[0].includes("-b")
            ? createCommandResult({
                code: null,
                signal: "SIGTERM",
                termination: "signal",
                cleanup: "forced",
                stderr: "attach interrupted\n",
              })
            : await run(...args),
        );
      await expect(
        service.create({ repoRoot: repo, name: "config-interrupted", baseRef: "origin/main" }),
      ).rejects.toThrow(
        /signal SIGTERM[\s\S]*could not lock config file[\s\S]*attach interrupted[\s\S]*different worktree name/u,
      );
      await expect(add.mock.results[0]?.value).resolves.toMatchObject({
        code: null,
        termination: "signal",
        cleanup: "forced",
      });
      expect(registrations(command)).toEqual(["create", "attach"]);
      expect(await git(repo, "rev-parse", "refs/heads/openclaw/config-interrupted")).toBe(
        await git(repo, "rev-parse", "origin/main"),
      );
      expect(await fs.readFile(lock, "utf8")).toBe("held\n");
    });

    it("registers nothing when the caller aborts as the locked create returns", async () => {
      await addRemote(root, repo);
      const lock = await holdLock();
      const controller = new AbortController();
      const command = afterLockedCreate(async () => {
        controller.abort(new Error("cancelled at the lock failure"));
      });
      try {
        await expect(
          service.create({
            repoRoot: repo,
            name: "config-cancelled",
            baseRef: "origin/main",
            signal: controller.signal,
          }),
        ).rejects.toThrow();
        expect(registrations(command)).toEqual(["create"]);
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain(
          "config-cancelled",
        );
      } finally {
        await fs.rm(lock, { force: true });
      }
    });

    it("rolls back the attached checkout when the caller aborts right after it", async () => {
      await addRemote(root, repo);
      const lock = await holdLock();
      const controller = new AbortController();
      const run = commandRunner.runCommandWithTimeout;
      const command = vi
        .spyOn(commandRunner, "runCommandWithTimeout")
        .mockImplementation(async (...args) => {
          const result = await run(...args);
          if (isWorktreeAdd(args[0]) && !args[0].includes("-b") && result.code === 0) {
            controller.abort(new Error("cancelled after attach"));
          }
          return result;
        });
      try {
        await expect(
          service.create({
            repoRoot: repo,
            name: "config-attached",
            baseRef: "origin/main",
            signal: controller.signal,
          }),
        ).rejects.toThrow();
        expect(registrations(command)).toEqual(["create", "attach"]);
        expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("config-attached");
      } finally {
        await fs.rm(lock, { force: true });
      }
    });

    it("returns other registration failures after one attempt", async () => {
      await addRemote(root, repo);
      const run = commandRunner.runCommandWithTimeout;
      const command = vi
        .spyOn(commandRunner, "runCommandWithTimeout")
        .mockImplementation(async (...args) =>
          isWorktreeAdd(args[0])
            ? createCommandResult({ code: 128, stderr: "fatal: simulated registration failure\n" })
            : await run(...args),
        );
      await expect(
        service.create({ repoRoot: repo, name: "other-failure", baseRef: "origin/main" }),
      ).rejects.toThrow("fatal: simulated registration failure");
      expect(registrations(command)).toEqual(["create"]);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "returns the error when the config lock cannot be created",
      async () => {
        await addRemote(root, repo);
        await service.create({ repoRoot: repo, name: "seed", baseRef: "origin/main" });
        const gitDir = path.join(repo, ".git");
        const command = vi.spyOn(commandRunner, "runCommandWithTimeout");
        await fs.chmod(gitDir, 0o555);
        try {
          await expect(
            service.create({ repoRoot: repo, name: "config-denied", baseRef: "origin/main" }),
          ).rejects.toThrow("Permission denied");
        } finally {
          await fs.chmod(gitDir, 0o755);
        }
        expect(registrations(command)).toEqual(["create"]);
      },
    );

    it("adds no Git calls to a healthy registration", async () => {
      await addRemote(root, repo);
      const command = vi.spyOn(commandRunner, "runCommandWithTimeout");
      const created = await service.create({
        repoRoot: repo,
        name: "healthy",
        baseRef: "origin/main",
      });
      expect(registrations(command)).toEqual(["create"]);
      expect(await upstreamOf(created.path)).toBe("origin/main");
      expect(
        command.mock.calls.filter(
          ([argv]) => argv.includes("rev-parse") && argv.includes("refs/heads/openclaw/healthy"),
        ),
      ).toEqual([]);
    });
  });

  it("normalizes dashed refs and revision expressions before creating branches", async () => {
    const initialCommit = await git(repo, "rev-parse", "HEAD");
    await fs.writeFile(path.join(repo, "history.txt"), "second\n");
    await git(repo, "add", "history.txt");
    await git(repo, "commit", "-m", "second commit");
    const secondCommit = await git(repo, "rev-parse", "HEAD");
    await fs.appendFile(path.join(repo, "history.txt"), "third\n");
    await git(repo, "add", "history.txt");
    await git(repo, "commit", "-m", "third commit");
    const thirdCommit = await git(repo, "rev-parse", "HEAD");
    await git(repo, "update-ref", "refs/tags/--force", thirdCommit);
    await git(repo, "reset", "--hard", initialCommit);

    const fromRef = await service.create({
      repoRoot: repo,
      name: "dashed-ref",
      baseRef: "--force",
    });
    const fromExpression = await service.create({
      repoRoot: repo,
      name: "dashed-expression",
      baseRef: "--force~1",
    });

    expect(fromRef.baseRef).toBe("--force");
    expect(await git(fromRef.path, "rev-parse", "HEAD")).toBe(thirdCommit);
    expect(fromExpression.baseRef).toBe("--force~1");
    expect(await git(fromExpression.path, "rev-parse", "HEAD")).toBe(secondCommit);
  });

  it("preserves Git's bare-dash previous-checkout shorthand", async () => {
    await git(repo, "checkout", "-b", "previous");
    await fs.writeFile(path.join(repo, "previous.txt"), "previous\n");
    await git(repo, "add", "previous.txt");
    await git(repo, "commit", "-m", "previous checkout commit");
    const previousCommit = await git(repo, "rev-parse", "HEAD");
    await git(repo, "checkout", "main");

    const created = await service.create({
      repoRoot: repo,
      name: "previous-checkout",
      baseRef: "-",
    });

    expect(created.baseRef).toBe("-");
    expect(await git(created.path, "rev-parse", "HEAD")).toBe(previousCommit);
  });

  it("rejects ambiguous dashed refs instead of choosing by ref precedence", async () => {
    const initialCommit = await git(repo, "rev-parse", "HEAD");
    await fs.writeFile(path.join(repo, "tag.txt"), "tag\n");
    await git(repo, "add", "tag.txt");
    await git(repo, "commit", "-m", "tag candidate");
    const tagCommit = await git(repo, "rev-parse", "HEAD");
    await git(repo, "reset", "--hard", initialCommit);
    await fs.writeFile(path.join(repo, "branch.txt"), "branch\n");
    await git(repo, "add", "branch.txt");
    await git(repo, "commit", "-m", "branch candidate");
    const branchCommit = await git(repo, "rev-parse", "HEAD");
    await git(repo, "update-ref", "refs/tags/--ambiguous", tagCommit);
    await git(repo, "update-ref", "refs/heads/--ambiguous", branchCommit);
    await git(repo, "config", "core.warnAmbiguousRefs", "false");

    await expect(
      service.create({
        repoRoot: repo,
        name: "ambiguous-ref",
        baseRef: "--ambiguous",
      }),
    ).rejects.toThrow(InvalidWorktreeBaseRefError);

    expect(await git(repo, "branch", "--list", "openclaw/ambiguous-ref")).toBe("");
    expect(await service.list()).toEqual([]);
  });

  it.each(["--orphan"])(
    "rejects absent dashed base %s without creating worktree state",
    async (baseRef) => {
      const before = await git(repo, "worktree", "list", "--porcelain");
      const name = baseRef.slice(2);

      await expect(service.create({ repoRoot: repo, name, baseRef })).rejects.toThrow(
        InvalidWorktreeBaseRefError,
      );

      expect(await git(repo, "worktree", "list", "--porcelain")).toBe(before);
      expect(await git(repo, "branch", "--list", `openclaw/${name}`)).toBe("");
      expect(await service.list()).toEqual([]);
      await expect(
        fs.readdir(path.join(env.OPENCLAW_STATE_DIR!, "worktrees")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("rejects name reuse across owners instead of adopting a foreign worktree", async () => {
    await service.create({
      repoRoot: repo,
      name: "shared-name",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: "agent:main:dashboard:one",
    });
    await expect(
      service.create({
        repoRoot: repo,
        name: "shared-name",
        baseRef: "HEAD",
        ownerKind: "session",
        ownerId: "agent:main:dashboard:two",
      }),
    ).rejects.toThrow(
      /already in use by session agent:main:dashboard:one: shared-name; choose an unused name, or omit it to generate one\./,
    );
    await expect(
      service.create({ repoRoot: repo, name: "shared-name", baseRef: "HEAD" }),
    ).rejects.toThrow(/already in use by session/);
    const reused = await service.create({
      repoRoot: repo,
      name: "shared-name",
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: "agent:main:dashboard:one",
    });
    expect(reused.ownerId).toBe("agent:main:dashboard:one");
  });

  it.each(["unavailable", "empty", "helper", "push-only"])(
    "refuses an %s remote default instead of silently using local HEAD",
    async (destination) => {
      if (destination === "helper" || destination === "push-only") {
        await git(repo, "config", "--unset-all", "remote.origin.url");
        await git(
          repo,
          "config",
          destination === "helper" ? "remote.origin.vcs" : "remote.origin.pushurl",
          "unavailable-worktree-fixture",
        );
      } else {
        await git(
          repo,
          "remote",
          "set-url",
          "origin",
          destination === "empty" ? "" : path.join(root, "missing.git"),
        );
      }
      await git(repo, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD").catch(
        () => undefined,
      );
      await expect(service.create({ repoRoot: repo, name: "offline" })).rejects.toThrow(
        "Remote default branch is unavailable. Repair origin or choose an explicit worktree base ref.",
      );
      expect(await git(repo, "branch", "--list", "openclaw/offline")).toBe("");
    },
  );

  it.each(["aborted", "closed"] as const)(
    "handles stale remote checkout with %s admission",
    async (admission) => {
      const remote = await addRemote(root, repo);
      const blob = await git(repo, "rev-parse", "HEAD:README.md");
      const tooLongForCheckout = "x".repeat(300);
      const tree = await gitWithInput(
        remote,
        ["mktree"],
        `100644 blob ${blob}\t${tooLongForCheckout}\n`,
      );
      const remoteCommit = await git(
        remote,
        ...gitIdentity,
        "commit-tree",
        tree,
        "-p",
        "HEAD",
        "-m",
        "bad remote",
      );
      await git(remote, "update-ref", "refs/heads/main", remoteCommit);
      const runCommand = commandRunner.runCommandWithTimeout;
      const commandSpy = vi.spyOn(commandRunner, "runCommandWithTimeout");
      const controller = new AbortController();
      const closed = new Error("admission closed");
      let authorityClosed = false;
      let checkoutFailed = false;
      commandSpy.mockImplementation(async (...args) => {
        const result = await runCommand(...args);
        if (args[0][0] === "git" && args[0].includes("read-tree") && result.code !== 0) {
          checkoutFailed = true;
          if (admission === "aborted") {
            controller.abort(closed);
          }
          authorityClosed = admission === "closed";
        }
        return result;
      });
      const creation = service.create({
        repoRoot: repo,
        name: "stale-remote",
        signal: controller.signal,
        commitGuard: () => {
          if (authorityClosed) {
            throw closed;
          }
        },
      });
      await expect(creation).rejects.toMatchObject(
        admission === "aborted" ? { code: "OPENCLAW_STATE_LEASE_ABORTED" } : closed,
      );
      expect(checkoutFailed).toBe(true);
      expectCheckoutTimeouts(
        commandSpy,
        ["refs/remotes/origin/main", remoteCommit],
        [30_000, 60_000],
      );
      expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("stale-remote");
      expect(await git(repo, "branch", "--list", "openclaw/stale-remote")).toBe("");
    },
  );

  it("copies included ignored regular files independently, including large literal-tilde paths and hardlinks, without following symlinks", async () => {
    await fs.writeFile(path.join(repo, ".gitignore"), "~/\nlinked\nlinked-dir/\n");
    await fs.writeFile(path.join(repo, ".worktreeinclude"), "~/*.txt\nlinked\nlinked-dir/**\n");
    await fs.mkdir(path.join(repo, "~"));
    const contents = Buffer.alloc(17 * 1024 * 1024, "x");
    await fs.writeFile(path.join(repo, "~", "keep.txt"), contents);
    await fs.chmod(path.join(repo, "~", "keep.txt"), 0o744);
    await fs.link(path.join(repo, "~", "keep.txt"), path.join(repo, "~", "linked.txt"));
    await fs.writeFile(path.join(repo, "~", "skip.bin"), "skip\n");
    const outside = path.join(root, "outside.txt");
    await fs.writeFile(outside, "outside\n");
    await fs.symlink(outside, path.join(repo, "linked"));
    const outsideDir = path.join(root, "outside-dir");
    await fs.mkdir(outsideDir);
    await fs.writeFile(path.join(outsideDir, "escape.txt"), "outside\n");
    await fs.symlink(outsideDir, path.join(repo, "linked-dir"));

    const created = await service.create({ repoRoot: repo, name: "includes", baseRef: "HEAD" });
    const copied = path.join(created.path, "~", "keep.txt");
    expect(Buffer.compare(await fs.readFile(copied), contents)).toBe(0);
    expect((await fs.stat(copied)).mode & 0o777).toBe(0o744);
    expect(await getRegistryWorktreeProvisionedPaths(env, created.id)).toEqual([
      "~/keep.txt",
      "~/linked.txt",
    ]);
    await fs.writeFile(copied, "worktree edit\n");
    expect(Buffer.compare(await fs.readFile(path.join(repo, "~", "keep.txt")), contents)).toBe(0);
    expect(
      Buffer.compare(await fs.readFile(path.join(created.path, "~", "linked.txt")), contents),
    ).toBe(0);
    await expect(fs.stat(path.join(created.path, "~", "skip.bin"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(fs.stat(path.join(created.path, "linked"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      fs.stat(path.join(created.path, "linked-dir", "escape.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rematerializes a named workboard snapshot with hidden edits and independent provisioned state", async () => {
    await fs.writeFile(path.join(repo, ".gitignore"), "ignored.txt\npresent.env\ndeleted.env\n");
    await fs.writeFile(path.join(repo, ".worktreeinclude"), "present.env\ndeleted.env\n");
    for (const file of ["assumed.txt", "skipped.txt", "deleted.txt", "tool.sh"]) {
      await fs.writeFile(path.join(repo, file), "original\n");
    }
    await git(repo, "add", ".");
    await git(repo, "update-index", "--chmod=+x", "tool.sh");
    await git(repo, "commit", "-m", "snapshot inputs");
    await git(repo, "config", "core.filemode", "false");
    for (const file of ["present.env", "deleted.env"]) {
      await fs.writeFile(path.join(repo, file), "source value\n");
    }
    const request = {
      repoRoot: repo,
      name: "roundtrip",
      baseRef: "HEAD",
      ownerKind: "workboard" as const,
      ownerId: "card",
    };
    const created = await service.create(request);
    const originalHead = await git(created.path, "rev-parse", "HEAD");
    await git(created.path, "update-index", "--assume-unchanged", "assumed.txt");
    await git(created.path, "update-index", "--skip-worktree", "skipped.txt", "deleted.txt");
    for (const file of [
      "README.md",
      "assumed.txt",
      "skipped.txt",
      "untracked.txt",
      "ignored.txt",
      "present.env",
    ]) {
      await fs.writeFile(path.join(created.path, file), `${file} local\n`);
    }
    await fs.chmod(path.join(created.path, "tool.sh"), 0o644);
    if (process.platform !== "win32") {
      await fs.chmod(path.join(created.path, "present.env"), 0o1644);
    }
    const mode = (await fs.stat(path.join(created.path, "present.env"))).mode & 0o7777;
    for (const file of ["deleted.txt", "deleted.env"]) {
      await fs.rm(path.join(created.path, file));
    }
    expect(await git(created.path, "status", "--porcelain")).not.toMatch(
      /assumed|skipped|deleted|tool/,
    );
    const removed = await service.remove({ id: created.id, reason: "run-end" });
    expect(removed).toMatchObject({ removed: true, snapshotRef: expect.any(String) });
    await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await getRegistryWorktreeProvisionedState(env, created.id)).toEqual([
      { path: "deleted.env", mode: null, chunks: 0 },
      { path: "present.env", mode, chunks: 1 },
    ]);
    expect(await git(repo, "ls-tree", "-r", "--name-only", removed.snapshotRef!)).not.toMatch(
      /ignored.txt|present.env|deleted.env/,
    );
    expect(await git(repo, "ls-tree", removed.snapshotRef!, "tool.sh")).toMatch(/^100644 /);
    await fs.writeFile(path.join(repo, "present.env"), "new source value\n");
    await updateRegistryWorktree(env, created.id, { removedAt: Date.now() - IDLE_GC_MS - 1 });
    const restoreStarted = Date.now();
    const commandSpy = vi.spyOn(commandRunner, "runCommandWithTimeout");
    const restored = await service.create({ ...request, baseRef: created.branch });
    expect(restored.id).toBe(created.id);
    expectCheckoutTimeouts(commandSpy, [
      originalHead,
      await git(repo, "rev-parse", removed.snapshotRef!),
    ]);
    expect(restored.removedAt).toBeUndefined();
    expect(restored.lastActiveAt).toBeGreaterThanOrEqual(restoreStarted);
    expect(restored.lastActiveAt).toBeLessThanOrEqual(Date.now());
    expect((await service.gc()).removed).toEqual([]);
    expect(await git(restored.path, "branch", "--show-current")).toBe(created.branch);
    expect(await git(restored.path, "rev-parse", "HEAD")).toBe(originalHead);
    expect(await git(restored.path, "log", "--format=%s", created.branch)).not.toContain(
      "OpenClaw worktree snapshot",
    );
    for (const file of [
      "README.md",
      "assumed.txt",
      "skipped.txt",
      "untracked.txt",
      "present.env",
    ]) {
      expect(await fs.readFile(path.join(restored.path, file), "utf8")).toBe(`${file} local\n`);
    }
    expect((await fs.stat(path.join(restored.path, "present.env"))).mode & 0o7777).toBe(mode);
    for (const file of ["ignored.txt", "deleted.txt", "deleted.env"]) {
      await expect(fs.stat(path.join(restored.path, file))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    expect(await git(restored.path, "diff", "--cached", "--name-only")).toBe("");
    expect(await git(restored.path, "diff", "--name-only")).toBe(
      "README.md\nassumed.txt\ndeleted.txt\nskipped.txt",
    );
    expect((await git(restored.path, "status", "--porcelain")).split("\n").at(-1)).toBe(
      "?? untracked.txt",
    );
  });

  it("rejects a snapshot hidden by the shallow clone boundary", async () => {
    await fs.writeFile(path.join(repo, "README.md"), "second commit\n");
    await git(repo, "commit", "-am", "second");
    const remote = await addRemote(root, repo);
    const clone = path.join(root, "shallow");
    await git(root, "clone", "--depth=1", pathToFileURL(remote).href, clone);
    const created = await materializeDownstreamFixture("shallow-restore", { repoRoot: clone });
    await fs.writeFile(path.join(created.path, "README.md"), "saved changes\n");
    const removed = await service.remove({ id: created.id, reason: "test" });
    const snapshotRef = removed.snapshotRef!;
    const snapshotCommit = await git(clone, "rev-parse", snapshotRef);
    await git(clone, "fetch", "--depth=1", pathToFileURL(clone).href, snapshotRef);
    await expect(git(clone, "rev-parse", `${snapshotRef}^`)).rejects.toThrow("unknown revision");
    await expect(service.restore({ id: created.id })).rejects.toThrow(
      `Cannot restore snapshot ${snapshotCommit} in ${clone}: shallow clone boundary; run \`git fetch --unshallow\` in ${clone}`,
    );
    expect(getRegistryWorktree(env, created.id)?.snapshotRef).toBe(snapshotRef);
    await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to overwrite a branch advanced after removal", async () => {
    const created = await materializeDownstreamFixture("restore-collision");
    await service.remove({ id: created.id, reason: "test" });
    await git(repo, "commit", "--allow-empty", "-m", "new branch state");
    await git(repo, "branch", created.branch, "HEAD");
    const branchTip = await git(repo, "rev-parse", created.branch);

    await expect(service.restore({ id: created.id })).rejects.toThrow("Recorded branch moved");

    expect(await git(repo, "rev-parse", created.branch)).toBe(branchTip);
    await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform === "win32")(
    "retains a provisioned file replaced with a symlink",
    async () => {
      await fs.writeFile(path.join(repo, ".gitignore"), ".env.local\n");
      await fs.writeFile(path.join(repo, ".worktreeinclude"), ".env.local\n");
      await git(repo, "add", ".gitignore", ".worktreeinclude");
      await git(repo, "commit", "-m", "provisioning");
      const source = path.join(repo, ".env.local");
      await fs.writeFile(source, "source\n");
      await addRemote(root, repo);
      const created = await materializeDownstreamFixture("linked-local", {
        provisionedPaths: [".env.local"],
      });
      await service.acquire(created.id);
      const copy = path.join(created.path, ".env.local");
      await fs.rm(copy);
      await fs.symlink(source, copy);
      expect(await git(created.path, "status", "--porcelain")).toBe("");
      expect(await service.removeIfLossless(created.id)).toBe(false);
      expect((await fs.lstat(copy)).isSymbolicLink()).toBe(true);
    },
  );

  describe("run-end cleanup", () => {
    beforeEach(() => {
      setRuntimeConfigSnapshot({});
      service = new ManagedWorktreeService({ env });
    });
    async function materialize(name: string) {
      return await materializeManagedWorktreeFixture({
        env,
        name,
        now,
        ownerKind: "workboard",
        ownerId: `card-${name}`,
        repoRoot: repo,
        stateDir,
      });
    }

    it("removes an allocated worktree when its commit guard closes during setup", async () => {
      const setup = path.join(repo, ".openclaw");
      await fs.mkdir(setup);
      const closed = path.join(setup, "authority-closed");
      await fs.writeFile(
        path.join(setup, "worktree-setup.sh"),
        '#!/bin/sh\ntouch "$OPENCLAW_SOURCE_TREE_PATH/.openclaw/authority-closed"\n',
        { mode: 0o755 },
      );
      await expect(
        service.create({
          repoRoot: repo,
          name: "closed-authority",
          baseRef: "HEAD",
          commitGuard: () => {
            if (existsSync(closed)) {
              throw new TypeError("authority closed");
            }
          },
        }),
      ).rejects.toThrow("authority closed");

      expect(existsSync(closed)).toBe(true);

      expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("closed-authority");
      expect(await git(repo, "branch", "--list", "openclaw/closed-authority")).toBe("");
      expect(listRegistryWorktrees(env)).toEqual([]);
    });

    it("preserves removal outcomes against late claims and post-abort writes", async () => {
      const created = await materialize("late-claim");
      await service.acquire(created.id);
      const staleRecord = getRegistryWorktree(env, created.id)!;

      const cleanupStarted = Date.now();
      await expect(service.removeIfLossless(created.id)).resolves.toBe(true);

      let contention: unknown;
      try {
        await claimWorktreeRemoval(env, {
          worktreeId: staleRecord.id,
          token: "late-remover",
        });
      } catch (error) {
        contention = error;
      }
      expect(contention).toBeInstanceOf(WorktreeRemovalContentionError);
      expect(contention).toMatchObject({ kind: "finalized" });
      const finalized = getRegistryWorktree(env, created.id)!;
      expect(finalized).toMatchObject({
        removedAt: expect.any(Number),
        runEndCleanup: { outcome: "removed-lossless", at: expect.any(Number) },
      });
      expect(finalized.removedAt).toBeGreaterThanOrEqual(cleanupStarted);
      expect(finalized.removedAt).toBeLessThanOrEqual(Date.now());
      expect(finalized.runEndCleanup?.at).toBeGreaterThanOrEqual(cleanupStarted);
      expect(finalized.runEndCleanup?.at).toBeLessThanOrEqual(Date.now());

      await updateRegistryWorktree(
        env,
        created.id,
        { runEndCleanup: { outcome: "retained-dirty", at: now + 1 } },
        { onlyIfLive: true },
      );

      expect(getRegistryWorktree(env, created.id)).toEqual(finalized);
    });

    it("rejects stale lifecycle writes and records a newer post-restore cleanup outcome", async () => {
      const created = await materialize("restore-generation");
      await service.acquire(created.id);
      const staleActiveAt = Date.now() + IDLE_GC_MS;
      await updateRegistryWorktree(env, created.id, { lastActiveAt: staleActiveAt });
      await expect(service.removeIfLossless(created.id)).resolves.toBe(true);
      expect(getRegistryWorktree(env, created.id)?.runEndCleanup).toMatchObject({
        outcome: "removed-lossless",
      });

      const restored = await service.restore({ id: created.id });
      expect(restored.lastActiveAt).toBe(staleActiveAt + 1);
      expect(restored.runEndCleanup).toBeUndefined();
      expect(getRegistryWorktree(env, created.id)?.runEndCleanup).toBeUndefined();

      await updateRegistryWorktree(
        env,
        created.id,
        { runEndCleanup: { outcome: "retained-dirty", at: now + 1 } },
        { onlyIfLive: true, onlyIfActiveAt: staleActiveAt },
      );

      expect(getRegistryWorktree(env, created.id)?.runEndCleanup).toBeUndefined();
      await fs.writeFile(path.join(restored.path, "untracked.txt"), "retain me\n");
      await service.acquire(created.id);
      const cleanupStarted = Date.now();
      await expect(service.removeIfLossless(created.id)).resolves.toBe(false);

      expect(getRegistryWorktree(env, created.id)).toMatchObject({
        runEndCleanup: { outcome: "retained-dirty", at: expect.any(Number) },
      });
      expectCleanupTime(created.id, cleanupStarted);
      expect(await fs.readFile(path.join(restored.path, "untracked.txt"), "utf8")).toBe(
        "retain me\n",
      );
    });

    it("retains an ignored nested linked repository at run end", async () => {
      await fs.writeFile(path.join(repo, ".gitignore"), "nested/\n");
      await git(repo, "add", ".gitignore");
      await git(repo, "commit", "-m", "ignore nested checkout state");
      await git(repo, "push", "origin", "main");

      const created = await materialize("nested-linked");
      const nested = path.join(created.path, "nested", "checkout");
      await fs.mkdir(path.dirname(nested), { recursive: true });
      await git(repo, "worktree", "add", "--detach", nested, "HEAD");
      const localState = path.join(nested, "local.txt");
      await fs.writeFile(localState, "keep nested checkout state\n");
      expect(await git(created.path, "status", "--porcelain")).toBe("");
      expect(await git(created.path, "log", "HEAD", "--not", "--remotes", "--oneline")).toBe("");
      await service.acquire(created.id);

      const cleanupStarted = Date.now();
      await expect(service.removeIfLossless(created.id)).resolves.toBe(false);

      expect(getRegistryWorktree(env, created.id)).toMatchObject({
        runEndCleanup: { outcome: "retained-dirty", at: expect.any(Number) },
      });
      expectCleanupTime(created.id, cleanupStarted);
      expect(getRegistryWorktree(env, created.id)?.removedAt).toBeUndefined();
      expect(await fs.readFile(localState, "utf8")).toBe("keep nested checkout state\n");
      expect(await git(repo, "worktree", "list", "--porcelain")).toContain(nested);
    });

    it("records unpushed retention", async () => {
      const created = await materialize("unpushed");
      await service.acquire(created.id);
      await fs.writeFile(path.join(created.path, "committed.txt"), "unpushed\n");
      await git(created.path, "add", "committed.txt");
      await git(created.path, "commit", "-m", "unpushed worktree commit");

      const cleanupStarted = Date.now();
      await expect(service.removeIfLossless(created.id)).resolves.toBe(false);

      const retained = getRegistryWorktree(env, created.id);
      expect(retained).toMatchObject({
        runEndCleanup: { outcome: "retained-unpushed", at: expect.any(Number) },
      });
      expectCleanupTime(created.id, cleanupStarted);
      expect(retained?.removedAt).toBeUndefined();
      await fs.access(created.path);
    });

    it("records busy retention while a run lease is live", async () => {
      const created = await materialize("busy");
      const lease = await acquireWorktreeRunLease(created.id, { env });

      const cleanupStarted = Date.now();
      await expect(service.removeIfLossless(created.id)).resolves.toBe(false);

      const retained = getRegistryWorktree(env, created.id);
      expect(retained).toMatchObject({
        runEndCleanup: { outcome: "retained-busy", at: expect.any(Number) },
      });
      expectCleanupTime(created.id, cleanupStarted);
      expect(retained?.removedAt).toBeUndefined();
      await fs.access(created.path);
      await lease.release();
    });

    it("records and rethrows an unexpected removal claim failure", async () => {
      const created = await materialize("claim-failure");
      const lease = await acquireWorktreeRunLease(created.id, { env });
      const failure = new Error("synthetic removal claim failure");
      const removalClaim = vi
        .spyOn(worktreeRegistry, "claimWorktreeRemovalRow")
        .mockImplementation(() => {
          throw failure;
        });

      const cleanupStarted = Date.now();
      await expect(service.removeIfLossless(created.id)).rejects.toBe(failure);

      expect(getRegistryWorktree(env, created.id)).toMatchObject({
        runEndCleanup: {
          outcome: "failed",
          at: expect.any(Number),
          reason: "synthetic removal claim failure",
        },
      });
      expectCleanupTime(created.id, cleanupStarted);
      await fs.access(created.path);
      removalClaim.mockRestore();
      await lease.release();
    });
  });

  describe("missing-path observations", () => {
    const completedGcResult = {
      removed: [],
      orphansDeleted: 0,
      snapshotsPruned: 0,
      outcome: "completed",
      issues: [],
      issueCount: 0,
      eligibleCount: 0,
      deferredCount: 0,
      failedCount: 0,
      protectedCount: 0,
      protectionReasons: {},
      orphansRetired: 0,
      retiredCheckoutPaths: [],
      retiredCheckoutBacklog: {
        directories: 0,
        directoriesComplete: true,
        bytes: 0,
        bytesComplete: true,
      },
      limitsSatisfied: true,
    };
    async function fixture(name: string, repoRoot = repo) {
      const created = await materializeManagedWorktreeFixture({
        env,
        name,
        now,
        repoRoot,
        stateDir,
      });
      const identity = await service.resolveRepositoryIdentity(repoRoot);
      const repositoryIdentity = {
        repoRoot: identity.repoRoot,
        repoFingerprint: identity.fingerprint,
      };
      await updateRegistryWorktree(env, created.id, { repositoryIdentity });
      return { ...created, ...repositoryIdentity };
    }

    function holdPathObservation(target: string) {
      const entered = createDeferred();
      const inspect = createDeferred();
      const sampled = createDeferred<boolean>();
      const resume = createDeferred();
      const exists = worktreeGit.worktreePathExists;
      let intercepted = false;
      vi.spyOn(worktreeGit, "worktreePathExists").mockImplementation(async (candidate) => {
        if (candidate !== target || intercepted) {
          return await exists(candidate);
        }
        intercepted = true;
        entered.resolve();
        await inspect.promise;
        const present = await exists(candidate);
        sampled.resolve(present);
        await resume.promise;
        return present;
      });
      return { entered, inspect, sampled, resume };
    }

    it("gc retires an unchanged missing checkout", async () => {
      const created = await fixture("missing");
      await git(repo, "worktree", "remove", "--force", created.path);
      const cleanupStarted = Date.now();
      expect(await service.gc()).toEqual({
        ...completedGcResult,
        orphansRetired: 1,
        packsRemoved: 0,
        gitMaintenance: {
          repoRoot: created.repoRoot,
          stage: "completed",
          packsBefore: 0,
          packsAfter: 0,
        },
      });
      const retired = getRegistryWorktree(env, created.id)!;
      expect(retired).toEqual({ ...created, removedAt: retired.removedAt });
      expect(retired.removedAt).toBeGreaterThanOrEqual(cleanupStarted);
      expect(retired.removedAt).toBeLessThanOrEqual(Date.now());
    });

    it("list preserves a checkout restored after a missing-path observation", async () => {
      const created = await fixture("restored");
      await fs.writeFile(path.join(created.path, "README.md"), "restored user changes\n");
      const gate = holdPathObservation(created.path);
      const observing = service.list();
      try {
        await gate.entered.promise;
        await service.remove({ id: created.id, reason: "test-restore" });
        gate.inspect.resolve();
        await expect(gate.sampled.promise).resolves.toBe(false);
        const restored = await service.restore({ id: created.id });
        expect(restored.lastActiveAt).toBeGreaterThan(created.lastActiveAt);
        expect(restored.repoRoot).toBe(created.repoRoot);
        expect(restored.repoFingerprint).toBe(created.repoFingerprint);
        gate.resume.resolve();
        const result = await observing;
        expect(getRegistryWorktree(env, created.id)).toEqual(restored);
        expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe(
          "restored user changes\n",
        );
        expect(result).toEqual([restored]);
      } finally {
        gate.inspect.resolve();
        gate.resume.resolve();
        await observing;
      }
    });

    it("gc preserves a checkout rebound after a missing-path observation", async () => {
      const clone = path.join(root, "clone");
      await execFileAsync("git", ["clone", "--no-hardlinks", repo, clone]);
      await git(clone, "remote", "set-url", "origin", path.join(root, "remote.git"));
      const liveIdentity = await service.resolveRepositoryIdentity(clone);
      const staleIdentity = await service.resolveRepositoryIdentity(repo);
      const created = await fixture("rebound", liveIdentity.repoRoot);
      await updateRegistryWorktree(env, created.id, {
        repositoryIdentity: {
          repoRoot: staleIdentity.repoRoot,
          repoFingerprint: staleIdentity.fingerprint,
        },
      });
      await fs.writeFile(path.join(created.path, "README.md"), "retained user changes\n");
      const temporarilyAbsent = path.join(root, "temporarily-absent");
      await fs.rename(created.path, temporarilyAbsent);
      const gate = holdPathObservation(created.path);
      gate.inspect.resolve();
      const observing = service.gc();
      try {
        await expect(gate.sampled.promise).resolves.toBe(false);
        await fs.rename(temporarilyAbsent, created.path);
        await expect(service.removeIfLossless(created.id)).resolves.toBe(false);
        const rebound = getRegistryWorktree(env, created.id);
        expect(rebound).toMatchObject({
          repoRoot: liveIdentity.repoRoot,
          repoFingerprint: liveIdentity.fingerprint,
          lastActiveAt: created.lastActiveAt,
          runEndCleanup: { outcome: "retained-dirty" },
        });
        expect(rebound?.removedAt).toBeUndefined();
        gate.resume.resolve();
        const result = await observing;
        expect(getRegistryWorktree(env, created.id)).toEqual(rebound);
        expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe(
          "retained user changes\n",
        );
        expect(result).toEqual({
          ...completedGcResult,
          packsRemoved: 0,
          gitMaintenance: {
            repoRoot: liveIdentity.repoRoot,
            stage: "completed",
            packsBefore: 0,
            packsAfter: 0,
          },
        });
      } finally {
        gate.inspect.resolve();
        gate.resume.resolve();
        await observing;
      }
    });
  });

  describe("submodule checkout", () => {
    it("keeps active submodules unpopulated and restores adjacent edits", async () => {
      const moduleRepo = await initializeRepository(path.join(root, "module-source"));
      const moduleHead = await git(moduleRepo, "rev-parse", "HEAD");
      await git(repo, "-c", "protocol.file.allow=always", "submodule", "add", moduleRepo, "module");
      await git(repo, "commit", "-m", "add active submodule");
      await git(repo, "push", "origin", "main");
      await git(repo, "config", "submodule.recurse", "true");
      expect(await git(repo, "config", "--bool", "submodule.module.active")).toBe("true");
      expect(await git(path.join(repo, "module"), "rev-parse", "HEAD")).toBe(moduleHead);

      useInProcessWorktreeCapacityTransport();
      const disk = fsSync.statfsSync(root);
      vi.spyOn(fsSync, "statfsSync").mockReturnValue(
        createWorktreeCapacityStatfs(disk, 100 * 1024 ** 3),
      );
      const created = await service.create({
        repoRoot: repo,
        name: "submodules",
        baseRef: "origin/main",
      });

      expect(await git(created.path, "submodule", "status", "--", "module")).toBe(
        `-${moduleHead} module`,
      );
      await expect(fs.access(path.join(created.path, "module", ".git"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await git(created.path, "status", "--porcelain")).toBe("");
      expect(
        await git(created.path, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"),
      ).toBe("origin/main");
      expect(await git(path.join(repo, "module"), "rev-parse", "HEAD")).toBe(moduleHead);
      expect(await fs.readFile(path.join(repo, "module", "README.md"), "utf8")).toBe("base\n");

      await fs.writeFile(path.join(created.path, "draft.txt"), "preserve this task\n");
      const removed = await service.remove({ id: created.id, reason: "archive" });
      expect(removed).toMatchObject({ removed: true, snapshotRef: expect.any(String) });
      expect(fsSync.existsSync(created.path)).toBe(false);

      const restored = await service.restore({ id: created.id });
      expect(await fs.readFile(path.join(restored.path, "draft.txt"), "utf8")).toBe(
        "preserve this task\n",
      );
      expect(await git(restored.path, "ls-files", "--stage", "--", "module")).toBe(
        `160000 ${moduleHead} 0\tmodule`,
      );
      expect(await git(restored.path, "submodule", "status", "--", "module")).toBe(
        `-${moduleHead} module`,
      );
      await expect(fs.access(path.join(restored.path, "module", ".git"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(getRegistryWorktree(env, created.id)?.path).toBe(restored.path);
    });
  });
});
