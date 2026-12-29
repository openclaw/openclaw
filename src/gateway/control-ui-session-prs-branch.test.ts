import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { keepsCaseDistinct, useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as worktreeGit from "../agents/worktrees/git.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { SessionWorkStartInvalidatedError } from "../config/sessions/lifecycle.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { createSessionDiffBaselineCaptureClaim } from "../config/sessions/session-diff-baseline-capture.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import { runGitReadOperation } from "../infra/git-read-cache.js";
import { ensureSessionDiffBaseline } from "../sessions/session-diff-baseline.js";
import { resetGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import {
  createSessionPullRequestsFixture,
  githubJson,
  pullListItem,
  routedFetch,
  testGitContext as context,
} from "./control-ui-session-prs.test-support.js";
import { loadSessionDiff } from "./server-methods/sessions-diff.js";
import { seedManagedReview } from "./server-methods/sessions-diff.test-support.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";

const { load: loadControlUiSessionPullRequests } = createSessionPullRequestsFixture();
const branchIdentity = { ...context, branch: "feature" };
const resetGitWorkers = () =>
  resetGlobalSingletonLifecycleState(Symbol.for("openclaw.gitOperations"));

describe("session branch diff stats", () => {
  const execFileAsync = promisify(execFile);
  const templateDirs = useAutoCleanupTempDirTracker(afterAll);
  let templateRepo: string;
  let root: string;

  const gitIn = (cwd: string, ...args: string[]) =>
    execFileAsync("git", ["-c", "user.email=test@openclaw.ai", "-c", "user.name=Test", ...args], {
      cwd,
    });
  const git = (...args: string[]) => gitIn(root, ...args);

  const writeFile = (file: string, contents: string | Uint8Array, append = false) =>
    (append ? fs.appendFile : fs.writeFile)(path.join(root, file), contents);
  const commit = async (message: string, ...files: string[]) => {
    await git("add", ...files);
    await git("commit", "-m", message);
  };

  const writeCommit = async (file: string, contents: string, message: string, append = false) => {
    await writeFile(file, contents, append);
    await commit(message, file);
  };

  const trackRemote = (branch: string, revision = "HEAD") =>
    git("update-ref", `refs/remotes/origin/${branch}`, revision);
  const resolveRevision = async (revision: string) =>
    (await git("rev-parse", revision)).stdout.trim();

  const initializeRepo = async (initialContents = "one\n", repo = root) => {
    if (repo === root && initialContents === "one\n") {
      return fs.cp(templateRepo, root, { recursive: true });
    }
    await gitIn(repo, "init", "--initial-branch=main", ".");
    await fs.writeFile(path.join(repo, "a.txt"), initialContents);
    await gitIn(repo, "add", "a.txt");
    await gitIn(repo, "commit", "-m", "base");
  };

  const initializeFeatureWork = async ({
    trackMain = true,
    trackFeature = false,
    contents = "one\n",
    committed = true,
  } = {}) => {
    await initializeRepo(contents);
    if (trackMain) {
      await trackRemote("main");
    }
    await git("checkout", "-b", "feature");
    if (committed) {
      await writeCommit("a.txt", "two\n", "feature work", true);
    }
    if (trackFeature) {
      await trackRemote("feature");
    }
  };

  const mergedPull = (headSha: string, overrides: Record<string, unknown> = {}) =>
    pullListItem({
      state: "closed",
      merged_at: "2026-07-01T00:00:00Z",
      head: { sha: headSha },
      ...overrides,
    });

  const stubGithub = (pullRequests?: Array<Record<string, unknown>>) => {
    const routes = [{ match: "/pulls?head=", response: () => githubJson(pullRequests ?? []) }];
    if (pullRequests === undefined) {
      routes.push({
        match: "/repos/openclaw/openclaw",
        response: () => githubJson({ fork: false }),
      });
    }
    vi.stubGlobal("fetch", routedFetch(routes));
  };
  const loadBranchState = (pullRequests?: Array<Record<string, unknown>>) => {
    stubGithub(pullRequests);
    return loadControlUiSessionPullRequests(
      { sessionKey: "agent:main:main" },
      {
        resolveGitContext: async () => ({ ...branchIdentity, root, defaultBranch: "main" }),
      },
    );
  };

  const loadMergedBranchState = (headSha: string, overrides: Record<string, unknown> = {}) =>
    loadBranchState([mergedPull(headSha, overrides)]);
  const loadCheckout = (sessionKey: string, refresh = false) =>
    loadControlUiSessionPullRequests(
      { sessionKey: `agent:main:${sessionKey}`, refresh },
      { resolveGitRoot: async () => root },
    );
  const connectGithub = async () => {
    await git("remote", "add", "origin", "https://github.com/openclaw/openclaw.git");
    await git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  };
  const expectedBranch = (additions: number, deletions: number, changedFiles: number) => ({
    ...branchIdentity,
    additions,
    deletions,
    changedFiles,
    createUrl: "https://github.com/openclaw/openclaw/pull/new/feature",
  });

  beforeAll(async () => {
    templateRepo = templateDirs.make("openclaw-session-prs-template-");
    await initializeRepo("one\n", templateRepo);
  });

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-prs-")));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  it("discovers GitHub identity locally and skips network for default, non-GitHub, and detached checkouts", async () => {
    await initializeRepo();
    await trackRemote("main");
    await connectGithub();
    vi.stubGlobal("fetch", routedFetch([]));
    const load = () => loadCheckout("discovery", true);
    const initial = {
      pullRequests: [],
      rateLimited: false,
      repository: { owner: "openclaw", repo: "openclaw" },
    };
    expect(await load()).toEqual(initial);
    const reads = vi.spyOn(worktreeGit, "runGitBytes");
    await writeCommit("a.txt", "next commit\n", "advance main", true);
    await trackRemote("main");
    expect(await load()).toEqual(initial);
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    await git("remote", "set-url", "origin", "https://gitlab.com/openclaw/openclaw.git");
    await expect(load()).resolves.toEqual({ pullRequests: [], rateLimited: false });
    await git("remote", "set-url", "origin", "https://github.com/openclaw/openclaw.git");
    await git("checkout", "--detach");
    await expect(load()).resolves.toEqual(initial);
    expect(vi.mocked(globalThis.fetch).mock.calls).toHaveLength(0);
  });

  it("retries checkout discovery after a timeout or spawn failure without a revision change", async () => {
    await initializeRepo();
    await connectGithub();
    const readContext = () => runGitReadOperation({ type: "checkout.context", input: { root } });
    const { runGitBytes } = worktreeGit;
    let attempts = 0;
    vi.spyOn(worktreeGit, "runGitBytes").mockImplementation(async (cwd, args, options) => {
      if (!args.includes("rev-parse") || ++attempts > 2) {
        return runGitBytes(cwd, args, options);
      }
      if (attempts === 2) {
        throw new Error("Git failed to start");
      }
      return {
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        code: null,
        signal: "SIGTERM",
        killed: true,
        termination: "timeout",
        timeoutMs: 120_000,
        windowsEncoding: null,
      };
    });
    await expect(readContext()).rejects.toThrow("Git did not finish");
    await expect(readContext()).rejects.toThrow("Git failed to start");
    await expect(readContext()).resolves.toMatchObject({ root, branch: "main" });
  });

  it("updates the PR checkout when the session workspace changes at the same path", async () => {
    await initializeRepo();
    await trackRemote("main");
    await connectGithub();
    const nested = path.join(root, "app");
    await fs.mkdir(nested);
    const read = async (
      workspace: string,
      mode: "all" | "off",
      workspaceAccess: "none" | "ro" | "rw",
    ) => {
      setRuntimeConfigSnapshot({
        agents: { defaults: { workspace, sandbox: { mode, workspaceAccess } } },
      });
      const result = await loadControlUiSessionPullRequests({ sessionKey: "agent:main:main" });
      return result.repository;
    };
    const repository = { owner: "openclaw", repo: "openclaw" };
    expect(await read(nested, "off", "none")).toEqual(repository);
    expect.soft(await read(nested, "all", "ro")).toBeUndefined();
    expect(await read(nested, "off", "none")).toEqual(repository);
    expect.soft(await read(root, "all", "none")).toBeUndefined();
    expect(await read(root, "all", "rw")).toEqual(repository);

    await patchSessionEntryCore({ agentId: "main", sessionKey: "agent:main:main" }, () => ({
      execHost: "node",
      execNode: "test-node",
      execCwd: "/node/project",
    }));
    expect.soft(await read(nested, "off", "none")).toBeUndefined();
    expect(await read(root, "off", "none")).toEqual(repository);
    expect.soft(await read(nested, "all", "none")).toBeUndefined();
    expect(await read(root, "all", "none")).toEqual(repository);
  });

  it("keeps the managed checkout for a session running in a subdirectory", async () => {
    await initializeRepo();
    await trackRemote("main");
    await git("checkout", "-b", "task");
    await writeCommit("upstream.txt", "original\n", "accepted upstream");
    await connectGithub();
    const cwd = path.join(root, "app");
    await fs.mkdir(cwd);
    const sessionKey = "agent:main:main";
    const worktree = { id: randomUUID(), branch: "task", repoRoot: root };
    setRuntimeConfigSnapshot({
      agents: { defaults: { sandbox: { mode: "all", workspaceAccess: "none" } } },
    });
    const target = { agentId: "main", sessionKey };
    await patchSessionEntryCore(target, () => ({
      worktree,
      sessionRoot: root,
      spawnedCwd: cwd,
      execHost: "gateway",
      execNode: "test-node",
      sessionDiffBaselineCapture: createSessionDiffBaselineCaptureClaim(),
    }));
    const { entry, cfg, storePath } = await loadGatewaySessionEntryReadOnlyAsync(sessionKey);
    if (!entry?.worktree || !storePath) {
      throw new Error("expected the bound session");
    }
    await seedManagedReview(
      worktree,
      { sessionKey, sessionId: entry.sessionId },
      root,
      await resolveRevision("HEAD"),
    );
    await writeFile("upstream.txt", "earlier\n");
    const capture = {
      ...target,
      entry,
      storePath,
      cfg,
      cwd,
      isNewSession: false,
    };
    await expect(
      ensureSessionDiffBaseline({
        ...capture,
        entry: { ...entry, worktree: { ...worktree, branch: "other" } },
      }),
    ).rejects.toBeInstanceOf(SessionWorkStartInvalidatedError);
    const captured = await ensureSessionDiffBaseline(capture);
    expect.soft(captured.sessionDiffBaseline?.root).toBe(root);
    const checkChanges = async (paths: string[]) => {
      for (const scope of ["all", "uncommitted"] as const) {
        for (const summaryOnly of [false, true]) {
          const result = await loadSessionDiff({ sessionKey, scope, summaryOnly });
          expect.soft(result.root).toBe(root);
          expect.soft(result.files.map((file) => file.path)).toEqual(paths);
        }
      }
    };
    await writeFile("after.txt", "later\n");
    await checkChanges(["after.txt"]);
    await writeFile("upstream.txt", "first edit\n", true);
    await checkChanges(["after.txt", "upstream.txt"]);
    const read = () => loadControlUiSessionPullRequests({ sessionKey });
    expect.soft((await read()).repository).toEqual({ owner: "openclaw", repo: "openclaw" });
    await patchSessionEntryCore(target, () => ({ execNode: undefined }));
    expect(await loadSessionDiff({ sessionKey })).toMatchObject({
      root,
      files: [{ path: "after.txt" }, { path: "upstream.txt" }],
    });
    expect.soft((await read()).repository).toEqual({ owner: "openclaw", repo: "openclaw" });
    await patchSessionEntryCore(target, () => ({ worktree: { ...worktree, branch: "other" } }));
    await expect(read()).rejects.toThrow(/owner changed/i);
  });

  it("recovers the PR repository after a failed checkout probe with unchanged metadata", async () => {
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
    vi.stubEnv("GIT_CEILING_DIRECTORIES", undefined);
    vi.stubEnv("GIT_DISCOVERY_ACROSS_FILESYSTEM", undefined);
    await initializeRepo();
    await connectGithub();
    const load = () => loadCheckout("probe-recovery", true);
    const probe = vi.spyOn(worktreeGit, "runGitBytes").mockResolvedValueOnce({
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      code: 124,
      signal: null,
      killed: false,
      termination: "exit",
      timeoutMs: 120_000,
      windowsEncoding: null,
    });
    expect((await load()).repository).toBeUndefined();
    expect(probe.mock.calls[0]?.[1]).toContain("rev-parse");
    const repository = { owner: "openclaw", repo: "openclaw" };
    expect((await load()).repository).toEqual(repository);
    probe.mockClear();
    expect((await load()).repository).toEqual(repository);
    expect(probe).not.toHaveBeenCalled();
  });

  it("retries an interrupted origin lookup and distinguishes a missing origin", async () => {
    await initializeRepo();
    await connectGithub();
    const nested = path.join(root, "nested");
    await fs.mkdir(nested);
    const readContext = () =>
      runGitReadOperation({ type: "checkout.context", input: { root: nested } });
    const { runGitBytes } = worktreeGit;
    let interrupt = true;
    vi.spyOn(worktreeGit, "runGitBytes").mockImplementation(async (cwd, args, options) => {
      const result = await runGitBytes(cwd, args, options);
      if (interrupt && args.includes("get-url") && args.includes("origin")) {
        interrupt = false;
        return {
          ...result,
          code: null,
          signal: "SIGTERM",
          termination: "signal",
          stdout: Buffer.alloc(0),
        };
      }
      return result;
    });
    await expect(readContext()).rejects.toThrow();
    await expect(readContext()).resolves.toMatchObject({ root, repo: "openclaw" });
    await git("remote", "remove", "origin");
    await expect(readContext()).resolves.toBeNull();
  });

  it.each(["local", "worktree"])(
    "rechecks a session symlink crossing the worktree configured with --%s",
    async (scope) => {
      await initializeRepo();
      await trackRemote("main");
      await connectGithub();
      const app = path.join(root, "app");
      const inside = path.join(app, "src");
      const outside = path.join(root, "other");
      const current = path.join(root, "current");
      await fs.mkdir(inside, { recursive: true });
      await fs.mkdir(outside);
      if (scope === "worktree") {
        await git("config", "extensions.worktreeConfig", "true");
      }
      await git("config", `--${scope}`, "core.worktree", app);
      const load = (refresh = false) =>
        loadControlUiSessionPullRequests(
          { sessionKey: `agent:main:${scope}-worktree`, refresh },
          { resolveGitRoot: async () => current },
        );
      vi.stubGlobal("fetch", routedFetch([]));
      await fs.symlink(inside, current, "junction");
      expect((await load()).repository?.repo).toBe("openclaw");
      await fs.unlink(current);
      await fs.symlink(outside, current, "junction");
      expect.soft((await load()).repository).toBeUndefined();
      expect.soft((await load(true)).repository).toBeUndefined();
      await fs.unlink(current);
      await fs.symlink(inside, current, "junction");
      expect((await load()).repository?.repo).toBe("openclaw");
      expect(globalThis.fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    "included",
    "global",
    "system",
    ...(process.platform === "win32" ? [] : ["installation", "disabled"]),
  ])("refreshes a nested subscription when only the %s origin changes", async (source) => {
    await initializeRepo();
    await trackRemote("main");
    const origin = "https://github.com/example/checkout.git";
    await git("remote", "add", "origin", origin);
    await git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const nested = path.join(root, "nested");
    await fs.mkdir(nested);
    const external = path.join(root, "external.config");
    if (source === "included") {
      await git("config", "include.path", external);
    } else if (source === "global") {
      vi.stubEnv("GIT_CONFIG_GLOBAL", external);
    } else if (source === "system") {
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "0");
      vi.stubEnv("GIT_CONFIG_SYSTEM", external);
    } else {
      const binary = resolveExecutablePath("git", { cwd: root, useCache: false })!;
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      await fs.writeFile(
        path.join(root, "git"),
        `#!/bin/sh
export GIT_CONFIG_SYSTEM="\${0%/*}/external.config"
PATH=${quote(process.env.PATH ?? "")} exec ${quote(binary)} "$@"
`,
        { mode: 0o755 },
      );
      vi.stubEnv("GIT_CONFIG_SYSTEM", undefined);
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", source === "disabled" ? "1" : "0");
      vi.stubEnv("PATH", `${root}${path.delimiter}${process.env.PATH ?? ""}`);
      onTestFinished(resetGitWorkers);
    }
    const select = async (repo: string) => {
      const url = `https://github.com/example/${repo}.git`;
      await fs.writeFile(external, `[url "${url}"]\n\tinsteadOf = ${origin}\n`);
      expect((await git("remote", "get-url", "origin")).stdout.trim()).toBe(
        source === "disabled" ? origin : url,
      );
    };
    const load = (refresh = false) =>
      loadControlUiSessionPullRequests(
        { sessionKey: `agent:main:${source}-origin`, refresh },
        { resolveGitRoot: async () => nested },
      );
    vi.stubGlobal("fetch", routedFetch([]));
    await select("project");
    expect((await load()).repository?.repo).toBe(source === "disabled" ? "checkout" : "project");
    await select("other");
    expect((await load()).repository?.repo).toBe(source === "disabled" ? "checkout" : "other");
    await select("third");
    expect((await load(true)).repository?.repo).toBe(source === "disabled" ? "checkout" : "third");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rechecks the pushed tip on ordinary subscriptions with indexed Git settings", async () => {
    await initializeFeatureWork({ trackFeature: true });
    await connectGithub();
    stubGithub();
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    onTestFinished(resetGitWorkers);
    vi.stubEnv("GIT_CONFIG_KEY_0", "safe.directory");
    vi.stubEnv("GIT_CONFIG_VALUE_0", root.replaceAll(path.sep, "/"));
    const load = () => loadCheckout("indexed-ref");
    expect((await load()).branch?.createUrl).toBe(expectedBranch(1, 0, 1).createUrl);
    await trackRemote("feature", "refs/remotes/origin/main");
    const changed = await load();
    expect(changed.branch).toMatchObject({ additions: 1, changedFiles: 1 });
    expect(changed.branch?.createUrl).toBeUndefined();
  });

  it("keeps relative Git paths bound to the session folder when counting the whole branch", async () => {
    await initializeFeatureWork({ trackFeature: true });
    await connectGithub();
    stubGithub();
    const nested = path.join(root, "nested");
    await fs.mkdir(nested);
    await writeFile("new.txt", "new\n");
    vi.stubEnv("GIT_DIR", "../.git");
    onTestFinished(resetGitWorkers);
    vi.stubEnv("GIT_WORK_TREE", "..");
    const result = await loadControlUiSessionPullRequests(
      { sessionKey: "agent:main:main" },
      { resolveGitRoot: async () => nested },
    );
    expect(result.branch).toMatchObject({ additions: 2, changedFiles: 2 });
  });

  it("counts committed and uncommitted changes vs the origin default merge base", async () => {
    await initializeFeatureWork({ contents: "one\ntwo\n", committed: false });
    await writeFile("a.txt", "one\nthree\n");
    await writeFile("b.txt", "committed\n");
    await commit("feature work", "a.txt", "b.txt");
    await trackRemote("feature");
    await writeFile("b.txt", "pending\n", true);
    await writeFile("c.txt", "brand new\n");

    const result = await loadBranchState();
    expect(result.branch).toEqual(expectedBranch(4, 1, 3));
  });

  it("counts bounded regular untracked text without trimming names, including hardlinks", async () => {
    await initializeFeatureWork({ trackFeature: true });
    await writeFile(" text.txt", "alpha\nbeta\n");
    await writeFile("blob.bin", Buffer.from([0x50, 0x00, 0x4b, 0x03]));
    await writeFile("empty.txt", "");
    await writeFile("oversized.txt", "not counted\n");
    await fs.truncate(path.join(root, "oversized.txt"), 512 * 1024 + 1);
    await fs.link(path.join(root, " text.txt"), path.join(root, "hardlink.txt"));
    if (process.platform !== "win32") {
      await execFileAsync("mkfifo", [path.join(root, "pipe")]);
      await fs.symlink(" text.txt", path.join(root, "symlink.txt"));
    }

    const result = await loadBranchState();
    expect(result.branch).toMatchObject({ additions: 5, deletions: 0 });
  });

  it.skipIf(!keepsCaseDistinct(os.tmpdir()))(
    "leaves runtime scratch to Git in the counts when a folder differs from it only by case",
    async () => {
      await initializeFeatureWork({ trackFeature: true });
      await git("config", "core.ignoreCase", "true");
      await fs.mkdir(path.join(root, ".openclaw", "tmp"), { recursive: true });
      await fs.mkdir(path.join(root, ".openclaw", "TMP"), { recursive: true });
      await writeFile(".openclaw/tmp/out.txt", "scratch\n");
      await writeFile(".openclaw/TMP/notes.txt", "kept\n");

      const result = await loadBranchState();
      expect(result.branch).toMatchObject({ additions: 3, changedFiles: 3 });
    },
  );

  it("keeps PR facts when unrelated snapshot refs change or refs are packed", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    await initializeFeatureWork({ trackFeature: true });
    await connectGithub();
    stubGithub();
    const load = () => loadCheckout("snapshot-refs");
    const initial = await load();
    expect(initial.branch).toMatchObject({ additions: 1, changedFiles: 1 });
    const reads = vi.spyOn(worktreeGit, "runGitBytes");
    await git("update-ref", "refs/openclaw/snapshots/unrelated", "HEAD");
    expect(await load()).toEqual(initial);
    expect(reads.mock.calls.length).toBe(0);
    await git("pack-refs", "--all", "--prune");
    expect(await load()).toEqual(initial);
    expect(reads.mock.calls.length).toBe(0);

    await writeFile("a.txt", "three\n", true);
    await writeFile("new.txt", "new\n");
    vi.advanceTimersByTime(5 * 60_000 + 1);
    const [first, concurrent] = await Promise.all([load(), load()]);
    expect(first).toEqual(concurrent);
    expect(first.branch).toMatchObject({ additions: 3, changedFiles: 2 });
    expect(reads.mock.calls.filter(([, args]) => args[0] === "merge-base")).toHaveLength(0);
    expect(reads.mock.calls.filter(([, args]) => args.includes("--shortstat"))).toHaveLength(1);

    reads.mockClear();
    await trackRemote("feature", "refs/remotes/origin/main");
    const changed = await load();
    expect(changed.branch).toMatchObject({ additions: 3, changedFiles: 2 });
    expect(changed.branch?.createUrl).toBeUndefined();
    expect(reads.mock.calls.some(([, args]) => args[0] === "merge-base")).toBe(true);
  });

  it("does not refresh stat-dirty binary files in an unowned checkout", async () => {
    await initializeFeatureWork({ committed: false });
    await writeFile("image.bin", Buffer.from([0, 1, 2, 3]));
    await commit("binary fixture", "image.bin");
    await trackRemote("main");
    await trackRemote("feature");
    const indexPath = path.join(root, ".git", "index");
    const originalIndex = await fs.readFile(indexPath);
    await fs.utimes(path.join(root, "image.bin"), new Date(0), new Date(0));
    await runGitReadOperation({
      type: "pull-request.branch-facts",
      input: {
        root,
        branch: "feature",
        defaultBranch: "main",
        mergedHeads: [],
        refreshIndex: false,
      },
    });
    expect(await fs.readFile(indexPath)).toEqual(originalIndex);
  });

  it("stops dependent comparisons after the second ancestry probe times out", async () => {
    await initializeFeatureWork({ trackFeature: true });
    const run = worktreeGit.runGitBytes;
    let ancestryCalls = 0;
    vi.spyOn(worktreeGit, "runGitBytes").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "merge-base" && ++ancestryCalls >= 2) {
        return {
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          code: null,
          signal: "SIGTERM",
          killed: true,
          termination: "timeout",
          timeoutMs: 120_000,
          windowsEncoding: null,
        };
      }
      return run(cwd, args, options);
    });
    const result = await loadMergedBranchState("1".repeat(40));
    expect(result.branch).toEqual(branchIdentity);
    expect(ancestryCalls).toBe(2);
  });

  it("reads missing historical PR heads without transport on older Git", async () => {
    await initializeFeatureWork({ trackFeature: true });
    await git("config", "extensions.partialClone", "origin");
    await git("config", "remote.origin.promisor", "true");
    await git("config", "remote.origin.url", path.join(root, "unavailable-remote"));
    const tracePath = path.join(root, ".git", "trace.jsonl");
    vi.stubEnv("GIT_TRACE2_EVENT", tracePath);
    const run = worktreeGit.runGitBytes;
    vi.spyOn(worktreeGit, "runGitBytes").mockImplementation((cwd, args, options) =>
      run(cwd, args, {
        ...options,
        env: { ...options?.env, GIT_NO_LAZY_FETCH: undefined },
      }),
    );
    const result = await loadMergedBranchState("1".repeat(40));
    expect(result.branch).toMatchObject({ additions: 1, changedFiles: 1 });
    const childStarts = (await fs.readFile(tracePath, "utf8"))
      .split("\n")
      .filter((line) => line.includes('"event":"child_start"'));
    expect(childStarts.join("\n")).not.toContain('"child_class":"transport/');
  });

  it("skips promisor raw-diff preflight on standard repos and shortstat on clean promisor trees", async () => {
    await initializeFeatureWork({ trackFeature: true });
    await writeFile("untracked.txt", "u1\nu2\n");
    const origRun = worktreeGit.runGitBytes;
    const reads = vi.spyOn(worktreeGit, "runGitBytes");
    const standard = await runGitReadOperation(
      {
        type: "pull-request.branch-facts",
        input: {
          root,
          branch: "feature",
          defaultBranch: "main",
          mergedHeads: [],
          refreshIndex: false,
        },
      },
      { refresh: true },
    );
    expect(standard?.stats).toEqual({ additions: 3, deletions: 0, changedFiles: 2 });
    expect(reads.mock.calls.some(([, args]) => args.includes("--raw"))).toBe(false);
    expect(reads.mock.calls.some(([, args]) => args[0] === "cat-file")).toBe(false);
    expect(reads.mock.calls.filter(([, args]) => args.includes("--shortstat"))).toHaveLength(1);

    // On a promisor repo whose tracked tree matches the comparison base, raw-diff
    // proves zero tracked changes so shortstat is skipped while untracked stats remain.
    const mergedHead = await resolveRevision("HEAD");
    await git("config", "remote.origin.promisor", "true");
    reads.mockClear();
    const cleanPromisor = await runGitReadOperation(
      {
        type: "pull-request.branch-facts",
        input: {
          root,
          branch: "feature",
          defaultBranch: "main",
          mergedHeads: [{ sha: mergedHead, baseRef: "main" }],
          refreshIndex: false,
        },
      },
      { refresh: true },
    );
    expect(cleanPromisor?.stats).toEqual({ additions: 2, deletions: 0, changedFiles: 1 });
    expect(reads.mock.calls.filter(([, args]) => args.includes("--raw"))).toHaveLength(1);
    expect(reads.mock.calls.some(([, args]) => args.includes("--shortstat"))).toBe(false);

    // Primary-checkout config.worktree promisor must still trigger the raw-diff + cat-file
    // availability preflight and return null stats if a comparison blob is missing.
    await git("config", "--unset", "remote.origin.promisor");
    await git("config", "core.repositoryFormatVersion", "1");
    await git("config", "extensions.worktreeConfig", "true");
    await git("config", "--worktree", "remote.origin.promisor", "true");
    reads.mockClear();
    reads.mockImplementation(async (cwd, args, options) => {
      if (args[0] === "cat-file") {
        return {
          stdout: Buffer.from("0000000000000000000000000000000000000000 missing\n"),
          stderr: Buffer.alloc(0),
          code: 0,
          signal: null,
          killed: false,
          termination: "exit",
          timeoutMs: 120_000,
          windowsEncoding: null,
        };
      }
      return origRun(cwd, args, options);
    });
    const missingBlob = await runGitReadOperation(
      {
        type: "pull-request.branch-facts",
        input: {
          root,
          branch: "feature",
          defaultBranch: "main",
          mergedHeads: [],
          refreshIndex: false,
        },
      },
      { refresh: true },
    );
    expect(missingBlob?.stats).toBeNull();
    expect(reads.mock.calls.filter(([, args]) => args.includes("--raw"))).toHaveLength(1);
    expect(reads.mock.calls.filter(([, args]) => args[0] === "cat-file")).toHaveLength(1);
    expect(reads.mock.calls.some(([, args]) => args.includes("--shortstat"))).toBe(false);

    if (process.platform !== "win32") {
      // An inactive nonregular config.worktree (e.g. a FIFO) must not block the Git worker;
      // fall back to the raw-diff preflight and still compute branch stats.
      const worktreeConfigPath = path.join(root, ".git", "config.worktree");
      await fs.rm(worktreeConfigPath, { force: true });
      await git("config", "--unset", "extensions.worktreeConfig");
      await execFileAsync("mkfifo", [worktreeConfigPath]);
      reads.mockRestore();
      const fifoReads = vi.spyOn(worktreeGit, "runGitBytes");
      try {
        const fifoResult = await runGitReadOperation(
          {
            type: "pull-request.branch-facts",
            input: {
              root,
              branch: "feature",
              defaultBranch: "main",
              mergedHeads: [],
              refreshIndex: false,
            },
          },
          { refresh: true },
        );
        expect(fifoResult?.stats).toEqual({ additions: 3, deletions: 0, changedFiles: 2 });
        expect(fifoReads.mock.calls.filter(([, args]) => args.includes("--raw"))).toHaveLength(1);
      } finally {
        await fs.rm(worktreeConfigPath, { force: true });
      }
    }
  });

  it("suppresses the Create PR row when the merged PR falls outside the display cap", async () => {
    await initializeFeatureWork({ trackFeature: true });
    const mergedHead = await resolveRevision("HEAD");
    const result = await loadBranchState([
      ...[5, 4, 3].map((number) => pullListItem({ number, state: "closed" })),
      mergedPull(mergedHead),
    ]);
    expect(result.branch).toBeUndefined();
  });

  it("restores Create PR for a branch rebased past the landing with new work", async () => {
    await initializeFeatureWork({ trackMain: false });
    const mergedHead = await resolveRevision("HEAD");
    await git("checkout", "main");
    await writeCommit("a.txt", "two\n", "squash land", true);
    const mergeCommit = await resolveRevision("HEAD");
    await trackRemote("main");
    await git("checkout", "feature");
    await git("reset", "--hard", "refs/remotes/origin/main");
    await writeCommit("b.txt", "second round\n", "second PR work");
    await trackRemote("feature");

    const result = await loadMergedBranchState(mergedHead, { merge_commit_sha: mergeCommit });
    expect(result.branch).toEqual(expectedBranch(1, 0, 1));
  });

  it("ignores pull requests opened before a reused branch name was created", async () => {
    await initializeRepo();
    await trackRemote("main");
    await git("checkout", "-b", "feature", "refs/remotes/origin/main");
    await writeCommit("a.txt", "two\n", "feature work", true);
    await connectGithub();
    const earlier = pullListItem({
      number: 154218,
      html_url: "https://github.com/openclaw/openclaw/pull/154218",
      created_at: "2026-09-21T00:44:17Z",
      head: { sha: "b".repeat(40), ref: "feature" },
    });
    const current = pullListItem({
      created_at: new Date(Date.now() + 60_000).toISOString(),
      head: { sha: "a".repeat(40), ref: "feature" },
    });
    vi.stubGlobal(
      "fetch",
      routedFetch([
        { match: "/pulls?head=", response: () => githubJson([earlier, current]) },
        { match: "/pulls/103469", response: () => githubJson({ additions: 1, deletions: 0 }) },
        { match: "/commits/", response: () => githubJson({ total_count: 0, check_runs: [] }) },
      ]),
    );

    const result = await loadCheckout("reused-branch-name");
    expect(result.pullRequests.map((pull) => pull.number)).toEqual([103469]);

    await trackRemote("adopted");
    await git("checkout", "-b", "adopted", "refs/remotes/origin/adopted");
    const adopted = await runGitReadOperation({ type: "checkout.context", input: { root } });
    expect(adopted).toMatchObject({ branch: "adopted" });
    expect(adopted).not.toHaveProperty("branchStartedAt");
  });

  describe("fork head discovery", () => {
    const forkOwner = "PratikRai0101";
    const forkContext = () => runGitReadOperation({ type: "checkout.context", input: { root } });

    it("derives bounded candidates from tracking refs and invalidates a renamed remote", async () => {
      await initializeFeatureWork();
      await connectGithub();
      await git("remote", "add", "fork", `https://github.com/${forkOwner}/openclaw.git`);
      vi.stubGlobal(
        "fetch",
        routedFetch([
          {
            match: `/pulls?head=${forkOwner}%3A`,
            response: () =>
              githubJson([
                pullListItem({
                  head: {
                    sha: "a".repeat(40),
                    ref: "feature",
                    repo: { full_name: `${forkOwner}/openclaw` },
                  },
                }),
              ]),
          },
          { match: "/pulls?head=", response: () => githubJson([]) },
          { match: "/pulls/103469", response: () => githubJson({ additions: 1, deletions: 0 }) },
          { match: "/commits/", response: () => githubJson({ total_count: 0, check_runs: [] }) },
          { match: "/repos/openclaw/openclaw", response: () => githubJson({ fork: false }) },
        ]),
      );
      const load = () => loadCheckout("fork-discovery");
      expect((await load()).pullRequests).toEqual([]);
      await git("update-ref", "refs/remotes/fork/feature", "HEAD");
      await git("pack-refs", "--all", "--prune");
      const discovered = await load();
      expect(discovered.repository).toEqual({ owner: "openclaw", repo: "openclaw" });
      expect(discovered.pullRequests.map((pull) => pull.number)).toEqual([103469]);
      for (const name of ["zz-a", "zz-b", "zz-c"]) {
        await git("remote", "add", name, `https://github.com/${name}/openclaw.git`);
        await git("update-ref", `refs/remotes/${name}/feature`, "HEAD");
      }
      await git("remote", "add", "not-github", "https://gitlab.com/someone/openclaw.git");
      await git("update-ref", "refs/remotes/not-github/feature", "HEAD");
      await git("remote", "add", "same-owner", "https://github.com/openclaw/openclaw.git");
      await git("update-ref", "refs/remotes/same-owner/feature", "HEAD");
      await git("remote", "add", "untracked", "https://github.com/untracked/openclaw.git");
      const keys = ["branch.feature.pushRemote", "remote.pushDefault", "branch.feature.remote"];
      for (const key of keys) {
        await expect(git("config", "--get", key)).rejects.toThrow();
      }

      await git("tag", "feature");
      await git("tag", "origin/main");
      expect(await forkContext()).toMatchObject({
        owner: "openclaw",
        repo: "openclaw",
        branch: "feature",
        defaultBranch: "main",
        forkHeadCandidates: [
          { owner: forkOwner, repo: "openclaw" },
          { owner: "zz-a", repo: "openclaw" },
          { owner: "zz-b", repo: "openclaw" },
        ],
      });

      await git("tag", "-d", "feature", "origin/main");
      await git("remote", "set-url", "fork", "https://github.com/lonexreb/paloa-claw.git");
      expect((await forkContext())?.forkHeadCandidates?.[0]).toEqual({
        owner: "lonexreb",
        repo: "paloa-claw",
      });
      expect((await load()).pullRequests).toEqual([]);
    });
  });
});
