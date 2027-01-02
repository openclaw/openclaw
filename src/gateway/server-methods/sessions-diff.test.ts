import "./sessions-files.repository.test-support.js";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepsCaseDistinct } from "../../../test/helpers/temp-dir.js";
import { WorktreeRemovalContentionError } from "../../agents/worktrees/errors.js";
import * as worktreeGit from "../../agents/worktrees/git.js";
import * as worktreeRegistryRead from "../../agents/worktrees/registry-read.js";
import * as worktreeRegistry from "../../agents/worktrees/registry.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveExecutablePath } from "../../infra/executable-path.js";
import { runGitReadOperation } from "../../infra/git-read-cache.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import * as execRunner from "../../process/exec-runner.js";
import * as processExec from "../../process/exec.js";
import { captureSessionDiffBaseline } from "../../sessions/session-diff.js";
import {
  collectCheckoutDiff,
  matchesSessionBaselineRoot,
} from "../../sessions/session-diff.runtime.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { withLocalWorkspaceStore } from "../worker-environments/local-workspace-store.js";
import * as scopedReads from "./session-scoped-read.js";
import { loadSessionDiff, sessionsDiffHandlers } from "./sessions-diff.js";
import {
  git,
  initRepo,
  fixedStoreConfig,
  seedManagedReview,
} from "./sessions-diff.test-support.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const { sessionWorkspaceMocks: hoisted } =
  await import("./sessions-files.repository.test-support.js");
const patchSessionEntryCore = vi.hoisted(() => vi.fn());

// mock-isolation: Diff RPC cases supply session discovery while exercising real Git reads.
vi.mock("../session-utils-store-worker.js", () => ({
  loadGatewaySessionEntryReadOnlyInWorker: (params: { key: string; agentId?: string }) =>
    hoisted.loadSessionEntry(params.key, { agentId: params.agentId }),
}));

// mock-isolation: Diff RPC cases control session persistence independently of throwaway Git repos.
vi.mock("../../config/sessions/session-accessor.js", () => ({
  patchSessionEntryCore,
}));

function mockSession(
  spawnedCwd: string,
  entry: Record<string, unknown> = {},
  cfg: OpenClawConfig = {},
): void {
  hoisted.loadSessionEntry.mockReturnValue({
    agentId: "main",
    cfg,
    entry: { sessionId: "s1", spawnedCwd, ...entry },
    storePath: "/tmp/sessions.json",
    canonicalKey: "agent:main:s1",
  });
}

async function requestDiff(
  params: Record<string, unknown>,
  cfg: OpenClawConfig = {},
  reqParams: Record<string, unknown> = {},
  authority: Partial<
    Pick<GatewayRequestHandlerOptions, "client" | "hasCurrentClientAuthority">
  > = {},
) {
  const calls: Array<{ ok: boolean; payload?: unknown; error?: unknown }> = [];
  await sessionsDiffHandlers["sessions.diff"]?.({
    req: { type: "req", id: "sessions.diff", method: "sessions.diff", params: reqParams },
    params,
    client: null,
    ...authority,
    isWebchatConnect: () => false,
    respond: (ok, payload, error) => calls.push({ ok, payload, error }),
    context: {
      getRuntimeConfig: () => cfg,
      logGateway: createSubsystemLogger("test/sessions-diff"),
    } as never,
  });
  return calls;
}

describe("loadSessionDiff", () => {
  let repoRoot: string;
  let tempDirs: string[];
  const tempDir = (prefix: string) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  };
  const repoGit = (...args: string[]) => git(repoRoot, ...args);
  const readDiff = (params: Omit<Parameters<typeof loadSessionDiff>[0], "sessionKey"> = {}) =>
    loadSessionDiff({ sessionKey: "agent:main:s1", ...params });
  const baseline = (sessionId = "s1", cwd = repoRoot) =>
    captureSessionDiffBaseline({ cwd, sessionId });
  const checkoutContext = (root: string) =>
    runGitReadOperation({ type: "checkout.context", input: { root } }, { refresh: true });
  const write = (name: string, data: string | Buffer) =>
    fs.writeFileSync(path.join(repoRoot, name), data);
  const writeCreatingFolders = (name: string, data: string) => {
    fs.mkdirSync(path.dirname(path.join(repoRoot, name)), { recursive: true });
    write(name, data);
  };
  const append = (name: string, data: string) => fs.appendFileSync(path.join(repoRoot, name), data);
  const commitFiles = (message = "init", files = ".") => {
    repoGit("add", files);
    repoGit("commit", "-qm", message);
  };
  const revision = () => repoGit("rev-parse", "HEAD").trim();
  const captureAt = (base: string) =>
    captureSessionDiffBaseline({
      cwd: repoRoot,
      workspaceRoot: repoRoot,
      baseCommit: base,
      sessionId: "s1",
    });
  const isolateGitConfig = () => {
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
  };
  const setOriginMainToHead = () => {
    repoGit("update-ref", "refs/remotes/origin/main", revision());
    repoGit("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  };
  async function withReviewState(prefix: string, run: (stateRoot: string) => Promise<void>) {
    isolateGitConfig();
    await drainGlobalSingletonLifecycleState("restart");
    const stateRoot = tempDir(prefix);
    vi.stubEnv("OPENCLAW_STATE_DIR", stateRoot);
    try {
      openOpenClawStateDatabase();
      await run(stateRoot);
    } finally {
      await closeOpenClawStateDatabaseAsync();
      await drainGlobalSingletonLifecycleState("restart");
    }
  }
  async function seedTaskReview(stateRoot: string, baseCommit: string) {
    const worktree = { id: randomUUID(), repoRoot, branch: "task" };
    await seedManagedReview(
      worktree,
      { sessionKey: "agent:main:s1", sessionId: "s1" },
      stateRoot,
      baseCommit,
    );
    return worktree;
  }
  const useBaseline = async (sessionId = "s1", cwd = repoRoot) => {
    const captured = await baseline(sessionId, cwd);
    mockSession(cwd, { sessionDiffBaseline: captured });
    return captured;
  };
  const filePaths = (result: { files: Array<{ path: string }> } | undefined) =>
    result?.files.map((file) => file.path);
  const changedFile = (name: string, status: string, additions: number, deletions = 0) => ({
    path: name,
    status,
    additions,
    deletions,
  });
  const addedFile = (name: string, additions: number, flags: Record<string, boolean>) => ({
    ...changedFile(name, "added", additions),
    untracked: true,
    ...flags,
  });
  const diffFile = (result: Awaited<ReturnType<typeof readDiff>>, name: string) =>
    result.files.find((file) => file.path === name);

  const initFiles = (files: Record<string, string | Buffer>, format?: "sha1" | "sha256") => {
    initRepo(repoRoot, format);
    for (const [name, data] of Object.entries(files)) {
      write(name, data);
    }
  };
  const seedRepo = (
    files: Record<string, string | Buffer>,
    subject = "init",
    format?: "sha1" | "sha256",
  ) => {
    initFiles(files, format);
    commitFiles(subject);
  };
  beforeEach(() => {
    setRuntimeConfigSnapshot({});
    vi.clearAllMocks();
    tempDirs = [];
    repoRoot = tempDir("openclaw-sessions-diff-");
    hoisted.resolveDefaultAgentId.mockReturnValue("main");
    hoisted.resolveAgentWorkspaceDir.mockReturnValue(repoRoot);
    mockSession(repoRoot);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    clearRuntimeConfigSnapshot();
  });

  it("reports unknown sessions without touching a workspace", async () => {
    hoisted.loadSessionEntry.mockReturnValue({
      agentId: "main",
      cfg: {},
      entry: undefined,
      storePath: "/tmp/sessions.json",
      canonicalKey: "agent:main:missing",
    });
    const result = await loadSessionDiff({ sessionKey: "agent:main:missing" });
    expect(result).toMatchObject({ unavailableReason: "unknown_session", files: [] });
  });

  it("returns computing while sharing delayed workspace metadata across diff polls", async () => {
    seedRepo({ "tracked.txt": "before\n" });
    write("tracked.txt", "after\n");
    const cfg = {};
    const released = createDeferredCore();
    const loaded = {
      agentId: "main",
      cfg,
      entry: { sessionId: "s1", spawnedCwd: repoRoot },
      storePath: "/tmp/sessions.json",
      canonicalKey: "agent:main:s1",
    };
    hoisted.loadSessionEntry
      .mockImplementation(() => {
        throw new Error("Completed metadata was discarded before the next poll");
      })
      .mockImplementationOnce(async () => {
        await released.promise;
        return loaded;
      });
    const params = { sessionKey: "agent:main:s1", scope: "uncommitted", poll: true };
    const responses: Awaited<ReturnType<typeof requestDiff>>[] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = [
      requestDiff(params, cfg).then((calls) => responses.push(calls)),
      requestDiff(params, cfg).then((calls) => responses.push(calls)),
    ];
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(responses.length).toBe(2);
      for (const calls of responses) {
        expect(calls).toEqual([
          {
            ok: true,
            payload: {
              sessionKey: params.sessionKey,
              files: [],
              additions: 0,
              deletions: 0,
              computing: true,
            },
            error: undefined,
          },
        ]);
      }
      expect(hoisted.loadSessionEntry).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      released.resolve();
      await Promise.all(pending);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 500);
    });
    const completed = await requestDiff(params, cfg);
    expect(hoisted.loadSessionEntry).toHaveBeenCalledTimes(1);
    expect(completed).toMatchObject([
      {
        ok: true,
        payload: {
          sessionKey: params.sessionKey,
          files: [
            {
              path: "tracked.txt",
              additions: 1,
              deletions: 1,
              patch: expect.stringContaining("-before\n+after"),
            },
          ],
          additions: 1,
          deletions: 1,
        },
      },
    ]);
  });

  it("detaches a timed-out poll while another reader waits for the same metadata", async () => {
    const cfg = {};
    const params = { sessionKey: "agent:main:s1", scope: "uncommitted" };
    const gate = createDeferredCore();
    seedRepo({ "tracked.txt": "before\n" });
    write("tracked.txt", "after\n");
    hoisted.loadSessionEntry.mockImplementationOnce(async () => {
      await gate.promise;
      return {
        agentId: "main",
        cfg,
        entry: { sessionId: "s1", spawnedCwd: repoRoot },
        storePath: "/tmp/sessions.json",
        canonicalKey: params.sessionKey,
      };
    });
    const resumed = vi.fn();
    const scoped = vi
      .spyOn(scopedReads, "retainSessionScopedRead")
      .mockImplementationOnce(async (_options, _key, _agent, options) => {
        await options?.prepared?.pending;
        resumed();
        return undefined;
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const poll = requestDiff({ ...params, poll: true }, cfg);
    const reader = requestDiff(params, cfg);
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await poll).toMatchObject([{ ok: true, payload: { computing: true } }]);
    } finally {
      vi.useRealTimers();
      gate.resolve();
    }
    expect(await reader).toMatchObject([
      { ok: true, payload: { files: [{ path: "tracked.txt" }] } },
    ]);
    expect(scoped).toHaveBeenCalledTimes(2);
    expect(hoisted.loadSessionEntry).toHaveBeenCalledTimes(1);
    expect(resumed).not.toHaveBeenCalled();
  });

  it("keeps metadata separate per session while polls share preparation", async () => {
    seedRepo({ "tracked.txt": "before\n" });
    write("tracked.txt", "after\n");
    const otherRoot = tempDir("openclaw-other-diff-");
    initRepo(otherRoot);
    fs.writeFileSync(path.join(otherRoot, "other.txt"), "other session\n");
    const cfg = {};
    const released = createDeferredCore();
    hoisted.loadSessionEntry.mockImplementation(async (key: string) => {
      await released.promise;
      return {
        agentId: "main",
        cfg,
        canonicalKey: key,
        storePath: "/tmp/sessions.json",
        entry: { sessionId: key, spawnedCwd: key.endsWith(":s1") ? repoRoot : otherRoot },
      };
    });
    const params = { sessionKey: "agent:main:s1", scope: "uncommitted", poll: true };
    const first = requestDiff(params, cfg);
    const second = requestDiff(params, cfg);
    const other = requestDiff({ ...params, sessionKey: "agent:main:s2" }, cfg);
    released.resolve();
    try {
      for (const calls of [await first, await second]) {
        expect(calls).toMatchObject([
          {
            ok: true,
            payload: {
              files: [{ path: "tracked.txt", patch: expect.stringContaining("-before\n+after") }],
            },
          },
        ]);
      }
      expect(await other).toMatchObject([
        {
          ok: true,
          payload: { sessionKey: "agent:main:s2", files: [{ path: "other.txt" }] },
        },
      ]);
      expect(hoisted.loadSessionEntry).toHaveBeenCalledTimes(2);
    } finally {
      await Promise.allSettled([first, second, other]);
    }
  });

  it("keeps pending checkouts separate from the agent workspace", async () => {
    initFiles({ "AGENTS.md": "Agent workspace bootstrap\n" });
    mockSession(repoRoot, {
      spawnedCwd: undefined,
      pendingProjectGitUrl: "https://github.com/example/project.git",
    });
    expect(await readDiff()).toEqual({
      sessionKey: "agent:main:s1",
      files: [],
      additions: 0,
      deletions: 0,
    });
  });

  it.skipIf(process.platform === "win32")(
    "never executes a checkout-configured core.fsmonitor command",
    async () => {
      initFiles({ "a.txt": "one\n" });
      commitFiles("init", "a.txt");
      write("a.txt", "two\n");
      const outside = tempDir("openclaw-fsmonitor-");
      const sentinel = path.join(outside, "sentinel");
      const hook = path.join(outside, "fsmonitor.sh");
      fs.writeFileSync(hook, `#!/bin/sh\n: > "${sentinel}"\nexit 1\n`, { mode: 0o755 });
      repoGit("config", "core.fsmonitor", hook);
      repoGit("status", "--porcelain");
      expect(fs.existsSync(sentinel)).toBe(true);
      fs.rmSync(sentinel);

      const diff = await readDiff();
      expect(filePaths(diff)).toEqual(["a.txt"]);
      const captured = await baseline();
      expect(filePaths(captured)).toEqual(["a.txt"]);
      expect(fs.existsSync(sentinel)).toBe(false);
    },
  );

  it("uses the persisted fixed-store owner for a bare session checkout", async () => {
    initFiles({ "owned.txt": "ops\n" });
    const cfg = fixedStoreConfig();
    setRuntimeConfigSnapshot(cfg);
    hoisted.loadSessionEntry.mockReturnValue({
      agentId: "ops",
      cfg,
      entry: { sessionId: "sess-owned-global" },
      storePath: cfg.session.store,
      canonicalKey: "global",
    });
    hoisted.resolveAgentWorkspaceDir.mockImplementation((_cfg: unknown, agentId: string) =>
      agentId === "ops" ? repoRoot : "/wrong/research",
    );
    const calls = await requestDiff({ sessionKey: "global" }, cfg);
    expect(calls).toMatchObject([{ ok: true, payload: { root: repoRoot } }]);
  });

  it("rejects a foreign agent before loading a bare fixed-store checkout", async () => {
    const cfg = fixedStoreConfig();
    setRuntimeConfigSnapshot(cfg);
    const calls = await requestDiff({ sessionKey: "global", agentId: "research" }, cfg);
    expect(calls).toMatchObject([
      {
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: 'agent "research" does not match session key agent "ops"',
        },
      },
    ]);
    expect(hoisted.loadSessionEntry).not.toHaveBeenCalled();
  });

  it("keeps tracked counts while omitting patches above the total changed-line limit", async () => {
    seedRepo({ "large.txt": "before\n", "small.txt": "before\n" }, "init");
    write("large.txt", "after\n".repeat(100_001));
    write("small.txt", "after\n");

    const lstat = vi.spyOn(fs.promises, "lstat");
    const result = await collectCheckoutDiff({ cwd: repoRoot });
    expect(result.files).toEqual([
      { ...changedFile("large.txt", "modified", 100_001, 1), truncated: true },
      { ...changedFile("small.txt", "modified", 1, 1), truncated: true },
    ]);
    expect(result).toMatchObject({ additions: 100_002, deletions: 2 });
    for (const file of ["large.txt", "small.txt"]) {
      expect(lstat.mock.calls.some(([target]) => target === path.join(repoRoot, file))).toBe(false);
    }
  });

  it.each(["clipped", "failed"])(
    "only accepts complete following tracked patches after a %s read",
    async (outcome) => {
      isolateGitConfig();
      seedRepo({ "a.txt": "a\n", "b.txt": "b\n", "z.txt": "z\n" });
      write("a.txt", "changed\n");
      write("b.txt", "prefix diff --git a/a.txt b/a.txt\n");
      write("z.txt", "last\n");
      const patch = repoGit("diff", "-M", "--patch", "--no-color", "HEAD");
      const tail = patch.slice(patch.lastIndexOf("diff --git a/a.txt b/a.txt"));
      const last = patch.slice(patch.indexOf("diff --git a/z.txt b/z.txt"));
      expect(tail).toContain("\n" + last);
      const run = execRunner.runCommandBuffersWithTimeout;
      vi.spyOn(execRunner, "runCommandBuffersWithTimeout").mockImplementation(
        async (argv, options) => {
          if (!argv.includes("--patch") || typeof options === "number") {
            return run(argv, options);
          }
          const result = await run(argv, {
            ...options,
            maxOutputBytes: { stdout: Buffer.byteLength(tail) },
          });
          return outcome === "failed" ? { ...result, code: 1 } : result;
        },
      );
      const result = await readDiff();
      expect(result).toMatchObject({ additions: 3, deletions: 3, truncated: true });
      expect(result.files).toEqual([
        { ...changedFile("a.txt", "modified", 1, 1), truncated: true },
        { ...changedFile("b.txt", "modified", 1, 1), truncated: true },
        {
          ...changedFile("z.txt", "modified", 1, 1),
          ...(outcome === "failed" ? { truncated: true } : { patch: last }),
        },
      ]);
      const summary = await readDiff({ summaryOnly: true });
      expect(summary).toMatchObject({ additions: 3, deletions: 3 });
      expect(summary.truncated).toBeUndefined();
    },
  );

  function failStatus() {
    const runCommand = execRunner.runCommandBuffersWithTimeout;
    vi.spyOn(execRunner, "runCommandBuffersWithTimeout").mockImplementation(
      async (argv, options) => {
        const result = await runCommand(argv, options);
        return argv[argv.indexOf("-C") + 1] === repoRoot && argv.includes("status")
          ? { ...result, code: 1, stdout: Buffer.alloc(0) }
          : result;
      },
    );
  }

  function limitInventory(flag: string, stdout: number) {
    const run = processExec.runCommandBuffered;
    return vi
      .spyOn(processExec, "runCommandBuffered")
      .mockImplementation((argv, options) =>
        run(argv, argv.includes(flag) ? { ...options, maxOutputBytes: { stdout } } : options),
      );
  }

  it.each([
    { kind: "tracked", flag: "--numstat" },
    { kind: "untracked", flag: "ls-files" },
  ])("reports a failed $kind inventory instead of an empty diff", async ({ kind, flag }) => {
    seedRepo({ "tracked.txt": "before\n" }, "init");
    write("tracked.txt", "after\n");
    if (kind === "untracked") {
      failStatus();
    }
    const run = processExec.runCommandBuffered;
    vi.spyOn(processExec, "runCommandBuffered").mockImplementation(async (argv, options) => {
      const result = await run(argv, options);
      return argv[argv.indexOf("-C") + 1] === repoRoot && argv.includes(flag)
        ? { ...result, code: 1, stdout: Buffer.alloc(0) }
        : result;
    });
    await expect(readDiff()).rejects.toThrow("Unable to read " + kind + " Git changes");
  });

  it.each(["inside", "between"])(
    "retains complete records when live inventory clips %s Git records",
    async (cut) => {
      isolateGitConfig();
      const second = process.platform === "win32" ? "b.txt" : "b\tfile.txt";
      seedRepo({
        "a.txt": "earlier\n",
        [second]: "one\ntwo\n",
        "c.txt": "three\n",
        "d.txt": "four\n",
        "e.txt": "five\n",
      });
      repoGit("checkout", "-qb", "topic");
      repoGit("rm", "-q", "a.txt");
      write("draft.txt", "earlier\n");
      await useBaseline();
      repoGit("rm", "-q", second, "c.txt", "d.txt", "e.txt");
      write("loose.txt", "new\n");
      const raw = repoGit("diff", "-M", "--raw", "--no-abbrev", "--numstat", "-z", "HEAD");
      const start = raw.indexOf("c.txt\0") + "c.txt\0".length;
      const limit = Buffer.byteLength(raw.slice(start + (cut === "inside" ? 8 : 0)));
      const inventory = limitInventory("--numstat", limit);
      for (const scope of ["all", "uncommitted"] as const) {
        for (const summaryOnly of [false, true]) {
          inventory.mockClear();
          const result = await readDiff({ scope, summaryOnly });
          expect.soft(result).toMatchObject({
            files: [changedFile(second, "deleted", 0, 2), addedFile("loose.txt", 1, {})],
            additions: 1,
            deletions: 2,
            truncated: true,
          });
          expect.soft(result.files[0]?.patch).toBeUndefined();
          const reads = inventory.mock.calls
            .map(([argv]) => argv)
            .filter(
              (argv) => argv.includes("--numstat") && !argv.includes("--ita-invisible-in-index"),
            );
          expect(reads.map((argv) => argv.includes("--raw"))).toEqual([true, false]);
        }
      }
    },
  );

  it("signals incomplete changes even when the only complete record matches the baseline", async () => {
    seedRepo({ "a.txt": "base\n", "b.txt": "later\n" });
    repoGit("rm", "-q", "a.txt");
    await useBaseline();
    const size = Buffer.byteLength(repoGit("diff", "--raw", "--no-abbrev", "-z", "HEAD"));
    repoGit("rm", "-q", "b.txt");
    const limited = limitInventory("--numstat", size);
    expect(await readDiff()).toMatchObject({ files: [], truncated: true });
    limited.mockRestore();
    const normal = vi.spyOn(processExec, "runCommandBuffered");
    const complete = await readDiff({ summaryOnly: true });
    expect(complete.truncated).toBeUndefined();
    expect(complete.files).toMatchObject([changedFile("b.txt", "deleted", 0, 1)]);
    expect(normal.mock.calls.filter(([argv]) => argv.includes("--numstat"))).toHaveLength(1);
  });

  it("keeps matching binary rename counts from a clipped comparison of two commits", async () => {
    seedRepo({ "from.bin": Buffer.from([0, 1]), "z.txt": "remove\n" });
    const base = revision();
    repoGit("checkout", "-qb", "topic");
    repoGit("mv", "from.bin", "b.bin");
    repoGit("rm", "-q", "z.txt");
    commitFiles("rename and remove");
    const commit = revision();
    write("b.bin", "different working content\n");
    const raw = repoGit("diff", "-M", "--raw", "--no-abbrev", "-z", base, commit);
    const limit = Buffer.byteLength(raw.slice(0, raw.indexOf("b.bin\0") + "b.bin\0".length));
    const inventory = limitInventory("--numstat", limit);
    for (const summaryOnly of [false, true]) {
      inventory.mockClear();
      const result = await readDiff({ scope: "commit", commit, summaryOnly });
      expect(result).toMatchObject({
        files: [{ ...changedFile("b.bin", "renamed", 0), oldPath: "from.bin", binary: true }],
        truncated: true,
      });
      expect(
        inventory.mock.calls
          .filter(([argv]) => argv.includes("--numstat"))
          .map(([argv]) => argv.slice(-3)),
      ).toEqual([
        [base, commit, "--"],
        [base, commit, "--"],
      ]);
    }
  });

  it.each(["partial", "different", "missing"])(
    "never pairs a clipped rename with a %s source",
    async (kind) => {
      seedRepo({ "from.txt": "original\n" });
      repoGit("mv", "from.txt", "to.txt");
      const raw = repoGit("diff", "-M", "--raw", "--no-abbrev", "-z", "HEAD");
      const run = processExec.runCommandBuffered;
      vi.spyOn(processExec, "runCommandBuffered").mockImplementation(async (argv, options) => {
        if (!argv.includes("--numstat")) {
          return run(argv, options);
        }
        if (argv.includes("--raw")) {
          return run(argv, { ...options, maxOutputBytes: { stdout: Buffer.byteLength(raw) } });
        }
        if (kind === "partial") {
          return run(argv, { ...options, maxOutputBytes: { stdout: 16 } });
        }
        const stats = await run(argv, options);
        return {
          ...stats,
          stdout:
            kind === "missing"
              ? Buffer.alloc(0)
              : Buffer.from(stats.stdout.toString().replace("from.txt", "else.txt")),
        };
      });
      expect(await readDiff({ summaryOnly: true })).toMatchObject({ files: [], truncated: true });
    },
  );

  it("discards a clipped untracked path and retains earlier complete paths", async () => {
    seedRepo({ "tracked.txt": "base\n" });
    write("a.txt", "earlier\n");
    await useBaseline();
    for (const name of ["b.txt", "c.txt", "d.txt", "e.txt"]) {
      write(name, "new\n");
    }
    failStatus();
    limitInventory("--others", 15);
    for (const summaryOnly of [false, true]) {
      expect.soft(await readDiff({ summaryOnly })).toMatchObject({
        files: [addedFile("b.txt", 1, {})],
        additions: 1,
        deletions: 0,
        truncated: true,
      });
    }
  });

  it("returns session-filtered summary counts without patches or branch history", async () => {
    seedRepo(
      {
        "changed.txt": "before\n",
        "deleted.txt": "remove\nthese\n",
        "renamed.txt": "keep\nthese\nlines\n",
        "preexisting.txt": "existing\n",
      },
      "base",
    );
    repoGit("checkout", "-qb", "feature");
    append("preexisting.txt", "before session\n");
    await useBaseline();
    write("committed.txt", "branch\n");
    commitFiles("branch work", "committed.txt");
    write("changed.txt", "after\nmore\n");
    repoGit("add", "changed.txt");
    repoGit("mv", "renamed.txt", "renamed-next.txt");
    fs.rmSync(path.join(repoRoot, "deleted.txt"));
    write("loose file.txt", "new\nlines\n");
    write("binary.bin", Buffer.from([0, 1, 2]));
    const result = await readDiff({ summaryOnly: true });

    expect(result.files).toEqual([
      addedFile("binary.bin", 0, { binary: true }),
      changedFile("changed.txt", "modified", 2, 1),
      changedFile("committed.txt", "added", 1),
      changedFile("deleted.txt", "deleted", 0, 2),
      addedFile("loose file.txt", 2, {}),
      {
        ...changedFile("renamed-next.txt", "renamed", 0),
        oldPath: "renamed.txt",
      },
    ]);
    expect(result).toMatchObject({ additions: 5, deletions: 3 });
    for (const field of ["commits", "mergeBase", "truncated"] as const) {
      expect(result[field]).toBeUndefined();
    }
  });

  it("shows an unrelated root commit merged into the feature branch in a sha256 repository", async () => {
    seedRepo({ "base.txt": "base\n" }, "base", "sha256");
    repoGit("checkout", "--orphan", "imported", "-q");
    repoGit("rm", "-rf", ".");
    write("imported.txt", "imported root\n");
    commitFiles("imported root");
    const rootCommit = revision();
    repoGit("checkout", "-qb", "feature", "main");
    repoGit("merge", "--allow-unrelated-histories", "--no-edit", "imported");
    append("imported.txt", "working tree edit\n");
    const result = await readDiff({ scope: "commit", commit: rootCommit });
    expect(result.unavailableReason).toBeUndefined();
    expect(filePaths(result)).toEqual(["imported.txt"]);
    expect(result.files[0]).toMatchObject({ status: "added", additions: 1, deletions: 0 });
    expect(result.files[0]?.patch).toContain("+imported root");
    expect(result.files[0]?.patch).not.toContain("working tree edit");
  });

  it("scopes branch, working-tree, and commit diffs against origin/master with branch metadata", async () => {
    const baseRef = "origin/master";

    seedRepo({ "base.txt": "base\n" }, "base");
    const mergeBase = revision();
    repoGit("checkout", "-qb", "sibling");
    write("sibling.txt", "sibling commit\n");
    commitFiles("sibling change");
    const siblingCommit = revision();
    repoGit("checkout", "-q", "main");
    repoGit("checkout", "-qb", "feature");
    repoGit("update-ref", `refs/remotes/${baseRef}`, mergeBase);
    repoGit("branch", "-d", "main");

    write("first.txt", "first commit\n");
    commitFiles("first change");
    const firstCommit = revision();
    write("second.txt", "second commit\n");
    commitFiles("second change");
    append("second.txt", "working tree\n");
    write("loose.txt", "untracked\n");
    repoGit("tag", baseRef);
    repoGit("tag", "feature");
    const all = await readDiff();
    expect(all).toMatchObject({ baseRef, branch: "feature" });
    expect(filePaths(all)).toEqual(["first.txt", "loose.txt", "second.txt"]);
    const uncommitted = await readDiff({ scope: "uncommitted" });
    expect(filePaths(uncommitted)).toEqual(["loose.txt", "second.txt"]);
    expect(diffFile(uncommitted, "second.txt")?.patch).toContain("+working tree");

    await useBaseline();
    const committed = await readDiff({ scope: "commit", commit: firstCommit });
    expect(filePaths(committed)).toEqual(["first.txt"]);
    expect(committed.files[0]?.patch).toContain("+first commit");
    expect(committed.files[0]?.untracked).toBeUndefined();

    for (const commit of [siblingCommit, mergeBase, "not-a-commit"]) {
      expect(await readDiff({ scope: "commit", commit })).toMatchObject({
        unavailableReason: "unknown_commit",
        files: [],
      });
    }
  });

  it.each([false, true])(
    "matches a rename across a rewritten base (restored=%s)",
    async (restored) => {
      await withReviewState("openclaw-review-rename-", async (stateRoot) => {
        seedRepo({ "old.txt": "one\n" });
        setOriginMainToHead();
        repoGit("checkout", "-qb", "task");
        write("old.txt", "two\n");
        commitFiles("rewrite");
        const accepted = revision();
        if (restored) {
          write("old.txt", "one\n");
          commitFiles("restore");
        }
        write("new.txt", restored ? "one\n" : "two\n");
        repoGit("add", "new.txt");
        const copy = await baseline();
        repoGit("rm", "-q", "old.txt");
        const moved = await baseline();
        expect(filePaths(copy)).toEqual(restored ? ["new.txt"] : ["new.txt", "old.txt"]);
        expect(filePaths(moved)).toEqual(
          restored ? ["new.txt"] : ["new.txt", "new.txt", "old.txt"],
        );
        expect(copy?.files).not.toEqual(moved?.files);
        const managed = await seedTaskReview(stateRoot, accepted);
        const rename = { path: "new.txt", status: "renamed", oldPath: "old.txt" };
        const deletion = { path: "old.txt", status: "deleted" };
        for (const worktree of [undefined, managed]) {
          const split = worktree ? restored : !restored;
          for (const scope of ["all", "uncommitted"] as const) {
            for (const summaryOnly of [false, true]) {
              mockSession(repoRoot, { worktree, sessionDiffBaseline: copy });
              const later = scope === "all" && split ? deletion : rename;
              expect.soft((await readDiff({ scope, summaryOnly })).files).toMatchObject([later]);
              mockSession(repoRoot, { worktree, sessionDiffBaseline: moved });
              expect.soft(await readDiff({ scope, summaryOnly })).toMatchObject({
                baseRef: worktree ? accepted : "main",
                files: [],
                additions: 0,
                deletions: 0,
              });
            }
          }
        }
        append("new.txt", "x");
        mockSession(repoRoot, { worktree: managed, sessionDiffBaseline: moved });
        for (const scope of ["all", "uncommitted"] as const) {
          const edited =
            scope === "all" && restored
              ? [{ path: "new.txt", status: "added" }, deletion]
              : [rename];
          for (const summaryOnly of [false, true]) {
            expect.soft((await readDiff({ scope, summaryOnly })).files).toMatchObject(edited);
          }
        }
        if (restored) {
          write("new.txt", "one\n");
          write("old.txt", "one\n");
          mockSession(repoRoot, { worktree: managed, sessionDiffBaseline: await baseline() });
          for (const summaryOnly of [false, true]) {
            expect.soft(await readDiff({ scope: "all", summaryOnly })).toMatchObject({
              files: [],
              additions: 0,
              deletions: 0,
            });
          }
        }
      });
    },
  );

  it.each([
    { format: "sha1", basePath: "new.txt", additions: 0, deletions: 1 },
    { format: "sha256", basePath: "old.txt", additions: 1, deletions: 1 },
    { format: "sha1", basePath: "other.txt", additions: 0, deletions: 0 },
  ] as const)(
    "keeps a later source change for a saved rename from $basePath on the base ($format)",
    async ({ format, basePath, additions, deletions }) => {
      isolateGitConfig();
      const lines = "01\n02\n03\n04\n05\n06\n07\n08\n09\n10\n";
      const replacement = lines.replace("10", "11");
      seedRepo({ [basePath]: basePath === "old.txt" ? replacement : lines }, "base", format);
      repoGit("checkout", "-qb", "task");
      if (basePath !== "old.txt") {
        repoGit("mv", basePath, "old.txt");
      } else {
        write("old.txt", lines);
      }
      commitFiles("topic");
      repoGit("mv", "old.txt", "new.txt");
      const saved = await baseline();
      expect
        .soft(filePaths(saved))
        .toEqual(basePath === "new.txt" ? ["new.txt"] : ["new.txt", "new.txt"]);
      const oldPath = basePath === "other.txt" ? basePath : "old.txt";
      const check = async (sessionDiffBaseline: typeof saved, changed: boolean) => {
        mockSession(repoRoot, { sessionDiffBaseline });
        for (const summaryOnly of [false, true]) {
          expect.soft(await readDiff({ scope: "all", summaryOnly })).toMatchObject({
            files: [],
            additions: 0,
            deletions: 0,
          });
          expect.soft(await readDiff({ scope: "uncommitted", summaryOnly })).toMatchObject({
            files: changed
              ? [{ ...changedFile("new.txt", "renamed", additions, deletions), oldPath }]
              : [],
            additions: changed ? additions : 0,
            deletions: changed ? deletions : 0,
          });
        }
      };
      await check(saved, false);
      repoGit("restore", "--source=HEAD", "--staged", "--worktree", "old.txt");
      if (oldPath !== "old.txt") {
        repoGit("mv", "old.txt", oldPath);
        repoGit("commit", "-qm", "move only the source", "--", "old.txt", oldPath);
      } else {
        write(oldPath, basePath === "new.txt" ? lines + "11\n" : replacement);
        repoGit("commit", "-qm", "edit only the source", "--", oldPath);
      }
      repoGit("rm", "-q", oldPath);
      await check(saved, true);
      await check(await baseline(), false);
    },
  );

  it("keeps complete changes and drafts when the raw baseline inventory fills the buffer", async () => {
    isolateGitConfig();
    const first = "file0001.txt";
    seedRepo({ [first]: "base\n" });
    const object = repoGit("rev-parse", "HEAD:" + first).trim();
    const entries = Array.from(
      { length: 4999 },
      (_, i) => `100644 ${object}\tfile${String(i + 2).padStart(4, "0")}.txt\n`,
    );
    execFileSync("git", ["-C", repoRoot, "update-index", "--index-info"], {
      input: entries.join(""),
    });
    repoGit("commit", "-qm", "large tree");
    write(first, "earlier\n");
    write("draft.txt", "draft\n");
    const saved = await useBaseline();
    expect.soft(saved?.truncated).toBe(true);
    expect.soft(saved?.files).toHaveLength(501);
    repoGit("add", "-u", "--", ":!file0001.txt");
    repoGit("commit", "-qm", "record other removals");
    for (const scope of ["all", "uncommitted"] as const) {
      for (const summaryOnly of [false, true]) {
        expect.soft(await readDiff({ scope, summaryOnly })).toMatchObject({
          files: [],
          additions: 0,
          deletions: 0,
        });
      }
    }
    append(first, "later\n");
    append("draft.txt", "later\n");
    expect(await readDiff()).toMatchObject({
      files: [
        { ...changedFile("draft.txt", "added", 2), untracked: true },
        changedFile(first, "modified", 2, 1),
      ],
      additions: 4,
      deletions: 1,
    });
  });

  it("matches pre-session deletions to the removed object for each comparison", async () => {
    isolateGitConfig();
    seedRepo({ "old.txt": "base\n", "same.txt": "unchanged\n" }, "base", "sha256");
    setOriginMainToHead();
    repoGit("checkout", "-qb", "task");
    write("old.txt", "first\n");
    write("task.txt", "second\n");
    commitFiles("topic");
    const remove = () => repoGit("rm", "-q", "old.txt", "same.txt", "task.txt");
    remove();
    const saved = await baseline();
    expect.soft(filePaths(saved)).toEqual(["old.txt", "old.txt", "same.txt", "task.txt"]);
    const check = async (sessionDiffBaseline: typeof saved, replaced: boolean) => {
      mockSession(repoRoot, { sessionDiffBaseline });
      for (const summaryOnly of [false, true]) {
        expect.soft(await readDiff({ scope: "all", summaryOnly })).toMatchObject({
          files: [],
          additions: 0,
          deletions: 0,
        });
        expect.soft(await readDiff({ scope: "uncommitted", summaryOnly })).toMatchObject({
          files: replaced
            ? [changedFile("old.txt", "deleted", 0, 1), changedFile("task.txt", "deleted", 0, 2)]
            : [],
          additions: 0,
          deletions: replaced ? 3 : 0,
        });
      }
    };
    await check(saved, false);
    repoGit("restore", "--source=HEAD", "--staged", "--worktree", "same.txt");
    write("old.txt", "base\n");
    write("task.txt", "two\nlines\n");
    commitFiles("replace both objects");
    remove();
    await check(saved, true);
    await check(await baseline(), false);
  });

  it("keeps later index and replacement removals separate from saved files", async () => {
    isolateGitConfig();
    seedRepo({ "old.txt": "prior\n" });
    repoGit("branch", "original");
    repoGit("checkout", "-qb", "task");
    repoGit("mv", "old.txt", "new.txt");
    write("source.txt", "identical\n");
    write("copy.txt", "identical\n");
    repoGit("add", "copy.txt");
    const prior = await baseline();
    expect(filePaths(prior)).toEqual(["copy.txt", "new.txt", "source.txt"]);
    repoGit("restore", "--source=HEAD", "--staged", "old.txt");
    write("old.txt", "replacement\nsecond line\n");
    repoGit("add", "source.txt", "old.txt");
    repoGit("commit", "-qm", "commit sources only", "--", "source.txt", "old.txt");
    repoGit("rm", "-q", "--cached", "source.txt");
    repoGit("rm", "-q", "old.txt");
    expect(await singleComparison("original")).toEqual(prior);
    const earlier = await baseline();
    expect(filePaths(earlier)).toEqual([
      "copy.txt",
      "copy.txt",
      "new.txt",
      "new.txt",
      "old.txt",
      "source.txt",
    ]);
    const check = async (sessionDiffBaseline: typeof prior, edited = false) => {
      mockSession(repoRoot, { sessionDiffBaseline });
      const later = sessionDiffBaseline === prior;
      const untracked = edited
        ? [{ ...changedFile("source.txt", "added", 2), untracked: true }]
        : [];
      for (const summaryOnly of [false, true]) {
        expect.soft(await readDiff({ scope: "all", summaryOnly })).toMatchObject({
          files: untracked,
          additions: edited ? 2 : 0,
          deletions: 0,
        });
        expect.soft(await readDiff({ scope: "uncommitted", summaryOnly })).toMatchObject({
          files: later
            ? [
                { ...changedFile("copy.txt", "renamed", 0), oldPath: "source.txt" },
                changedFile("old.txt", "deleted", 0, 2),
                ...untracked,
              ]
            : untracked,
          additions: edited ? 2 : 0,
          deletions: later ? 2 : 0,
        });
      }
    };
    await check(prior);
    await check(earlier);
    append("source.txt", "later\n");
    await check(prior, true);
    await check(earlier, true);
    write("source.txt", "identical\n");
    await check(prior);
    await check(earlier);
  });

  it("matches a saved chained rename and both records of a file removed from the index", async () => {
    await withReviewState("openclaw-review-chain-", async (stateRoot) => {
      seedRepo({ "first.txt": "original source\n", "notes.txt": "earlier\n" });
      repoGit("branch", "original");
      repoGit("checkout", "-qb", "task");
      repoGit("mv", "first.txt", "last.txt");
      repoGit("rm", "-q", "--cached", "notes.txt");
      write("middle.txt", "original source\n");
      const prior = await baseline();
      repoGit("mv", "last.txt", "first.txt");
      repoGit("rm", "-q", "first.txt");
      commitFiles("rename on branch");
      const baseCommit = revision();
      repoGit("rm", "-q", "--cached", "notes.txt");
      write("last.txt", "original source\n");
      repoGit("add", "last.txt");
      const copies = [await baseline(), await captureAt(baseCommit)];
      repoGit("rm", "-q", "middle.txt");
      const moves = [await baseline(), await captureAt(baseCommit)];
      const worktree = await seedTaskReview(stateRoot, baseCommit);
      const rename = { path: "last.txt", status: "renamed", oldPath: "middle.txt" };
      const check = async (
        baselines: typeof moves,
        files: Array<{ path: string; status: string; oldPath?: string; untracked?: boolean }>,
        additions: number,
      ) => {
        for (const sessionDiffBaseline of baselines) {
          mockSession(repoRoot, { worktree, sessionDiffBaseline });
          for (const scope of ["all", "uncommitted"] as const) {
            for (const summaryOnly of [false, true]) {
              expect.soft(await readDiff({ scope, summaryOnly })).toMatchObject({
                baseRef: baseCommit,
                files,
                additions,
                deletions: 0,
              });
            }
          }
        }
      };
      await check(copies, [rename], 0);
      await check(moves, [], 0);
      append("last.txt", "x\n");
      append("notes.txt", "x\n");
      await check(moves, [rename, { path: "notes.txt", status: "added", untracked: true }], 3);
      write("last.txt", "original source\n");
      write("notes.txt", "earlier\n");
      await check(moves, [], 0);
      write("middle.txt", "original source\n");
      const original = await baseline();
      const retained = [original, await captureAt(baseCommit)];
      const legacy = await singleComparison("original");
      expect(legacy).toEqual(prior);
      const untracked = { path: "middle.txt", status: "added", untracked: true };
      await check(copies, [rename, untracked], 1);
      await check(retained, [], 0);
      await check([legacy], [rename], 0);
      append("middle.txt", "y\n");
      await check([legacy], [rename, untracked], 2);
      await check(retained, [untracked], 2);
      write("middle.txt", "original source\n");
      await check(retained, [], 0);
    });
  });

  it("keeps working edits when the managed inventory fills all tracked rows", async () => {
    await withReviewState("openclaw-review-coverage-", async (stateRoot) => {
      seedRepo({ "z.txt": "original\n" });
      const object = repoGit("rev-parse", "HEAD:z.txt").trim();
      const entries = Array.from(
        { length: 500 },
        (_, i) => "100644 " + object + "\ta" + i + ".txt\n",
      );
      execFileSync("git", ["-C", repoRoot, "update-index", "--index-info"], {
        input: entries.join(""),
      });
      repoGit("commit", "-qm", "accepted");
      const base = revision();
      repoGit("add", "-u");
      repoGit("commit", "-qm", "updated main");
      repoGit("update-ref", "refs/remotes/origin/main", revision());
      repoGit("checkout", "-qb", "task");
      const worktree = await seedTaskReview(stateRoot, base);
      write("z.txt", "earlier\n");
      write("draft.txt", "draft\n");
      const saved = await captureAt(base);
      expect.soft(saved?.truncated).toBe(true);
      expect.soft(filePaths(saved)).toContain("z.txt");
      expect.soft(filePaths(saved)).toContain("draft.txt");
      await drainGlobalSingletonLifecycleState("restart");
      mockSession(repoRoot, { worktree, sessionDiffBaseline: saved });
      for (const scope of ["uncommitted", "all"] as const) {
        for (const summaryOnly of [false, true]) {
          expect.soft(await readDiff({ scope, summaryOnly })).toMatchObject({
            baseRef: base,
            files: [],
            additions: 0,
            deletions: 0,
          });
        }
      }
      append("z.txt", "later\n");
      append("draft.txt", "later\n");
      for (const summaryOnly of [false, true]) {
        expect(await readDiff({ scope: "uncommitted", summaryOnly })).toMatchObject({
          files: [addedFile("draft.txt", 2, {}), changedFile("z.txt", "modified", 2, 1)],
          additions: 4,
          deletions: 1,
        });
      }
    });
  });

  it.each(["managed", "HEAD", "untracked"])(
    "keeps independent baseline records when the %s read fails",
    async (missing) => {
      seedRepo({ "a.txt": "base\n", "z.txt": "original\n" });
      const baseCommit = revision();
      repoGit("checkout", "-qb", "task");
      write("a.txt", "branch\n");
      commitFiles("branch change");
      const head = revision();
      write("z.txt", "earlier\n");
      write("draft.txt", "draft\n");
      const run = processExec.runCommandBuffered;
      const failed = vi
        .spyOn(processExec, "runCommandBuffered")
        .mockImplementation(async (argv, options) => {
          const result = await run(argv, options);
          const selected =
            missing === "untracked"
              ? argv.includes("ls-files")
              : argv.includes("--raw") && argv.includes(missing === "managed" ? baseCommit : head);
          return selected ? { ...result, code: null, termination: "timeout" } : result;
        });
      const saved = await captureAt(baseCommit);
      failed.mockRestore();
      expect.soft(saved?.truncated).toBe(true);
      const branch = missing === "managed" ? ["a.txt"] : [];
      const draft = missing === "untracked" ? ["draft.txt"] : [];
      mockSession(repoRoot, { sessionDiffBaseline: saved });
      for (const scope of ["all", "uncommitted"] as const) {
        for (const summaryOnly of [false, true]) {
          const result = await readDiff({ scope, summaryOnly });
          expect.soft(filePaths(result)).toEqual(scope === "all" ? [...branch, ...draft] : draft);
        }
      }
      append("z.txt", "later\n");
      append("draft.txt", "later\n");
      expect(filePaths(await readDiff({ scope: "uncommitted" }))).toEqual(["draft.txt", "z.txt"]);
    },
  );

  const singleComparison = async (branch: string) => {
    const current = repoGit("symbolic-ref", "HEAD").trim();
    repoGit("symbolic-ref", "HEAD", "refs/heads/" + branch);
    try {
      return await captureAt(revision());
    } finally {
      repoGit("symbolic-ref", "HEAD", current);
    }
  };
  const captureComparisons = async (baseCommit: string) => ({
    original: await singleComparison("original"),
    accepted: await singleComparison("accepted"),
    fresh: await baseline(),
    managed: await captureAt(baseCommit),
  });

  it("preserves a later removal when Git pairs its source with different destinations", async () => {
    await withReviewState("openclaw-review-pairing-", async (stateRoot) => {
      const lines = (count: number) =>
        Array.from({ length: count }, (_, i) => String(i + 1).padStart(2, "0") + "\n").join("");
      seedRepo({ "a.txt": lines(9), "b.txt": lines(10) });
      repoGit("branch", "original");
      setOriginMainToHead();
      repoGit("rm", "-q", "a.txt");
      write("b.txt", "replaced\n");
      commitFiles("accepted base");
      const baseCommit = revision();
      repoGit("branch", "accepted");
      repoGit("checkout", "-qb", "task");
      repoGit("rm", "-q", "b.txt");
      write("c.txt", lines(9));
      write("d.txt", lines(6));
      repoGit("add", "c.txt", "d.txt");
      const beforeReplacement = await captureAt(baseCommit);
      repoGit("restore", "--source=HEAD", "--staged", "b.txt", "c.txt", "d.txt");
      write("b.txt", lines(10));
      commitFiles("restore source", "b.txt");
      repoGit("add", "c.txt", "d.txt");
      const copies = await captureComparisons(baseCommit);
      repoGit("rm", "-q", "b.txt");
      const moves = await captureComparisons(baseCommit);
      expect(moves.accepted).toEqual(beforeReplacement);
      expect(copies.original).not.toEqual(moves.original);
      const managed = await seedTaskReview(stateRoot, baseCommit);
      const check = async (
        scope: "all" | "uncommitted",
        change?: ReturnType<typeof changedFile> & { oldPath?: string },
      ) => {
        for (const summaryOnly of [false, true]) {
          expect.soft(await readDiff({ scope, summaryOnly })).toMatchObject({
            files: change ? [change] : [],
            additions: change?.additions ?? 0,
            deletions: change?.deletions ?? 0,
          });
        }
      };
      for (const worktree of [undefined, managed]) {
        const removal = worktree
          ? changedFile("b.txt", "deleted", 0, 1)
          : { ...changedFile("d.txt", "renamed", 0, 4), oldPath: "b.txt" };
        const rename = { ...changedFile("c.txt", "renamed", 0, 1), oldPath: "b.txt" };
        for (const captured of [copies, moves]) {
          for (const sessionDiffBaseline of worktree
            ? Object.values(captured)
            : [captured.original, captured.fresh]) {
            mockSession(repoRoot, { worktree, sessionDiffBaseline });
            await check("all", captured === copies ? removal : undefined);
            const later = captured === copies || sessionDiffBaseline === moves.accepted;
            await check("uncommitted", later ? rename : undefined);
          }
        }
      }
      write("b.txt", lines(10));
      mockSession(repoRoot, {
        worktree: managed,
        sessionDiffBaseline: await singleComparison("original"),
      });
      await check("all");
      await check("uncommitted");
      fs.unlinkSync(path.join(repoRoot, "b.txt"));
      append("c.txt", "x\n");
      for (const sessionDiffBaseline of [moves.original, moves.fresh]) {
        mockSession(repoRoot, { worktree: managed, sessionDiffBaseline });
        await check("all", changedFile("c.txt", "added", 10));
        await check("uncommitted", { ...changedFile("c.txt", "renamed", 1, 1), oldPath: "b.txt" });
      }
    });
  });

  it.each([
    { reversed: false, retainFirst: true },
    { reversed: true, retainFirst: true },
    { reversed: false, retainFirst: false },
    { reversed: true, retainFirst: false },
  ])(
    "keeps the new source when Git changes a saved rename (reversed=$reversed, retainFirst=$retainFirst)",
    async ({ reversed, retainFirst }) => {
      await withReviewState("openclaw-review-source-", async (stateRoot) => {
        const original = "01\n02\n03\n04\n05\n06\n07\n08\n09\n";
        const longer = original + "10\n";
        seedRepo({ "a.txt": original, ...(reversed ? { "b.txt": longer } : {}) });
        repoGit("branch", "original");
        setOriginMainToHead();
        if (reversed) {
          repoGit("rm", "-q", "b.txt");
        } else {
          write("b.txt", longer);
        }
        commitFiles("accepted base");
        const baseCommit = revision();
        repoGit("branch", "accepted");
        repoGit("checkout", "-qb", "task");
        if (reversed) {
          write("b.txt", longer);
        }
        if (!retainFirst) {
          repoGit("rm", "-q", "a.txt");
        }
        if (reversed || !retainFirst) {
          commitFiles("task head");
        }
        if (retainFirst) {
          repoGit("rm", "-q", "a.txt");
        }
        write("c.txt", longer);
        repoGit("add", "c.txt");
        const before = await captureComparisons(baseCommit);
        repoGit("rm", "-q", "b.txt");
        const after = await captureComparisons(baseCommit);
        const prior = reversed ? before.original : before.accepted;
        const tie = reversed ? after.accepted : after.original;
        expect(prior).toMatchObject({ files: [{ path: "c.txt" }] });
        expect(tie).toEqual(prior);
        const fresh = reversed ? before.fresh : before.managed;
        expect(filePaths(fresh)).toEqual(retainFirst ? ["c.txt"] : ["c.txt", "c.txt"]);
        const worktree = await seedTaskReview(stateRoot, baseCommit);
        const check = async (sessionDiffBaseline: typeof prior, later: boolean) => {
          mockSession(repoRoot, { worktree, sessionDiffBaseline });
          for (const scope of ["all", "uncommitted"] as const) {
            const visible = later && (!reversed || scope === "uncommitted");
            for (const summaryOnly of [false, true]) {
              expect.soft(await readDiff({ scope, summaryOnly })).toMatchObject({
                files: visible ? [{ ...changedFile("c.txt", "renamed", 0), oldPath: "b.txt" }] : [],
                additions: 0,
                deletions: 0,
              });
            }
          }
        };
        for (const captured of [prior, tie, fresh]) {
          await check(captured, true);
        }
        await check(prior && { ...prior, truncated: true }, true);
        if (retainFirst) {
          await check(reversed ? before.managed : before.fresh, true);
        }
        for (const captured of [
          reversed ? after.original : after.accepted,
          after.fresh,
          after.managed,
        ]) {
          await check(captured, false);
        }
        if (!reversed && retainFirst) {
          const checkedRename = { ...changedFile("c.txt", "renamed", 0), oldPath: "b.txt" };
          for (const replacement of [true, false]) {
            repoGit("restore", "--source=HEAD", "--staged", "a.txt");
            write("a.txt", replacement ? "replacement\n" : original);
            repoGit("commit", "-qm", "change only a", "--", "a.txt");
            repoGit("rm", "-q", "a.txt");
            mockSession(repoRoot, { worktree, sessionDiffBaseline: prior });
            for (const summaryOnly of [false, true]) {
              expect.soft(await readDiff({ scope: "all", summaryOnly })).toMatchObject({
                files: [checkedRename],
                additions: 0,
                deletions: 0,
              });
              expect.soft(await readDiff({ scope: "uncommitted", summaryOnly })).toMatchObject({
                files: replacement
                  ? [changedFile("a.txt", "deleted", 0, 1), checkedRename]
                  : [checkedRename],
                additions: 0,
                deletions: Number(replacement),
              });
            }
          }
          const checkDefault = async (sessionDiffBaseline: typeof prior, additions: number) => {
            mockSession(repoRoot, { sessionDiffBaseline });
            for (const summaryOnly of [false, true]) {
              expect.soft(await readDiff({ scope: "all", summaryOnly })).toMatchObject({
                files: additions
                  ? [{ ...changedFile("c.txt", "renamed", additions), oldPath: "a.txt" }]
                  : [],
                additions,
                deletions: 0,
              });
            }
          };
          const saved = after.accepted;
          await checkDefault(saved, 0);
          await checkDefault(
            saved && { ...saved, files: saved.files.filter((file) => file.path !== "a.txt") },
            1,
          );
          append("c.txt", "11\n");
          await checkDefault(saved, 2);
          write("c.txt", longer);
          await checkDefault(saved, 0);
          fs.linkSync(path.join(repoRoot, "c.txt"), path.join(tempDir("unreadable-"), "c.txt"));
          await checkDefault(saved, 1);
        }
      });
    },
  );

  it.each([false, true])(
    "keeps a removal when the refreshed base replaces the rename source (reversed=%s)",
    async (reversed) => {
      await withReviewState("openclaw-review-refresh-", async (stateRoot) => {
        seedRepo({ "a.txt": "same\n" });
        setOriginMainToHead();
        repoGit("checkout", "-qb", "accepted");
        repoGit("mv", "a.txt", "b.txt");
        commitFiles("accepted base");
        const baseCommit = revision();
        const source = reversed ? "a.txt" : "b.txt";
        repoGit("checkout", "-qb", "saved", reversed ? "accepted" : "origin/main");
        repoGit("mv", reversed ? "b.txt" : "a.txt", "c.txt");
        const prior = reversed ? await captureAt(baseCommit) : await baseline();
        expect(filePaths(prior)).toEqual(["c.txt"]);
        commitFiles("earlier move");
        repoGit("checkout", "-qb", "task", reversed ? "origin/main" : "accepted");
        repoGit("restore", "--source=saved", "--worktree", "--staged", "c.txt");
        const worktree = await seedTaskReview(stateRoot, baseCommit);
        const rename = { ...changedFile("c.txt", "renamed", 0), oldPath: source };
        const visible = reversed ? [] : [rename];
        const check = async (
          sessionDiffBaseline: typeof prior,
          all: (typeof rename)[],
          uncommitted: Array<ReturnType<typeof changedFile> & { oldPath?: string }>,
        ) => {
          mockSession(repoRoot, { worktree, sessionDiffBaseline });
          for (const summaryOnly of [false, true]) {
            expect.soft(await readDiff({ scope: "all", summaryOnly })).toMatchObject({
              baseRef: baseCommit,
              files: all,
              additions: 0,
              deletions: 0,
            });
            expect.soft(await readDiff({ scope: "uncommitted", summaryOnly })).toMatchObject({
              files: uncommitted,
              additions: 0,
              deletions: uncommitted[0]?.deletions ?? 0,
            });
          }
        };
        repoGit("rm", "-q", source);
        await check(prior, visible, [rename]);
        await check(await captureAt(baseCommit), [], []);
        repoGit("restore", "--source=HEAD", "--worktree", "--staged", source);
        commitFiles("retain both files");
        repoGit("rm", "-q", source);
        await check(prior, visible, [changedFile(source, "deleted", 0, 1)]);
        commitFiles("later removal");
        await check(prior, visible, []);
        await check(await captureAt(baseCommit), [], []);
      });
    },
  );

  it.each([false, true])(
    "keeps the later source removal after a partial commit (reversed=%s)",
    async (reversed) => {
      await withReviewState("openclaw-review-partial-", async (stateRoot) => {
        const shorter = "01\n02\n03\n04\n05\n06\n07\n08\n09\n";
        const longer = shorter + "10\n";
        const first = { "a.txt": longer };
        const second = { "b.txt": longer, "c.txt": shorter };
        seedRepo(reversed ? second : first);
        repoGit("branch", "original");
        setOriginMainToHead();
        repoGit("rm", "-q", ...Object.keys(reversed ? second : first));
        for (const [name, data] of Object.entries(reversed ? first : second)) {
          write(name, data);
        }
        commitFiles("accepted base");
        const baseCommit = revision();
        repoGit("branch", "accepted");
        repoGit("checkout", "-qb", "task");
        if (!reversed) {
          repoGit("rm", "-q", "c.txt");
        }
        write("a.txt", longer);
        write("b.txt", longer);
        commitFiles("task head");
        repoGit("rm", "-q", "a.txt");
        write("c.txt", shorter);
        repoGit("add", "c.txt");
        const prior = reversed ? await baseline() : await captureAt(baseCommit);
        expect(filePaths(prior)).toEqual(["c.txt"]);
        repoGit("restore", "--staged", "c.txt");
        repoGit("commit", "-qm", "remove only a");
        expect(repoGit("show", "--name-status", "--format=", "HEAD").trim()).toBe("D\ta.txt");
        repoGit("add", "c.txt");
        repoGit("rm", "-q", "b.txt");
        expect(await singleComparison(reversed ? "accepted" : "original")).toEqual(prior);
        const worktree = await seedTaskReview(stateRoot, baseCommit);
        const check = async (sessionDiffBaseline: typeof prior, later: boolean) => {
          mockSession(repoRoot, { worktree, sessionDiffBaseline });
          for (const summaryOnly of [false, true]) {
            expect.soft(await readDiff({ scope: "all", summaryOnly })).toMatchObject({
              files: later && !reversed ? [changedFile("b.txt", "deleted", 0, 10)] : [],
              additions: 0,
              deletions: later && !reversed ? 10 : 0,
            });
            expect.soft(await readDiff({ scope: "uncommitted", summaryOnly })).toMatchObject({
              files: later ? [{ ...changedFile("c.txt", "renamed", 0, 1), oldPath: "b.txt" }] : [],
              additions: 0,
              deletions: later ? 1 : 0,
            });
          }
        };
        await check(prior, true);
        await check(prior && { ...prior, truncated: true }, true);
        await check(await captureAt(baseCommit), false);
      });
    },
  );

  it.each(["copies", "rewritten", "restored", "replaced", "existing destination"])(
    "keeps a later source removal across managed comparisons (%s)",
    async (history) => {
      await withReviewState("openclaw-review-copy-", async (stateRoot) => {
        const source = "middle.txt";
        const destination = "last.txt";
        const restored = history === "restored";
        const existingDestination = history === "existing destination";
        const rewritten = history === "rewritten" || existingDestination;
        seedRepo({ [restored ? source : rewritten ? "base.txt" : "first.txt"]: "original\n" });
        repoGit("branch", "original");
        setOriginMainToHead();
        let beforeRefresh: Awaited<ReturnType<typeof baseline>>;
        if (history === "replaced") {
          repoGit("mv", "first.txt", destination);
          beforeRefresh = await baseline();
          repoGit("mv", destination, "first.txt");
        }
        if (restored) {
          repoGit("rm", "-q", source);
        } else if (history === "replaced") {
          repoGit("rm", "-q", "first.txt");
          write(source, "replaced\n");
        } else {
          write(source, "original\n");
        }
        if (existingDestination) {
          write(destination, "earlier destination\n");
        }
        commitFiles("accepted base");
        const baseCommit = revision();
        repoGit("branch", "accepted");
        repoGit("checkout", "-qb", "task");
        const changedSource = rewritten || history === "replaced";
        const content = rewritten ? "rewritten\n" : "original\n";
        let beforeReplacement: Awaited<ReturnType<typeof baseline>>;
        if (changedSource) {
          repoGit("rm", "-q", source);
          write(destination, content);
          repoGit("add", destination);
          beforeReplacement = await captureAt(baseCommit);
          repoGit("restore", "--source=HEAD", "--staged", "--worktree", source, destination);
        }
        if (existingDestination) {
          repoGit("rm", "-q", destination);
        }
        if (history === "copies") {
          repoGit("rm", "-q", "first.txt");
        } else {
          write(source, content);
        }
        commitFiles("task head");
        fs.copyFileSync(path.join(repoRoot, source), path.join(repoRoot, destination));
        repoGit("add", destination);
        const copies = await captureComparisons(baseCommit);
        const priorCopy = rewritten ? await captureAt(revision()) : copies.accepted;
        repoGit("rm", "-q", source);
        const moves = await captureComparisons(baseCommit);
        const ambiguousOriginal = history === "copies" || rewritten;
        expect(moves.original).toBeDefined();
        expect(moves.accepted).toBeDefined();
        if (changedSource) {
          expect(moves.accepted).toEqual(beforeReplacement);
        }
        if (ambiguousOriginal) {
          expect(moves.original).toEqual(priorCopy);
        } else if (history === "replaced") {
          expect(moves.original).toEqual(beforeRefresh);
        } else if (restored) {
          expect(moves.accepted).toEqual(copies.original);
        }
        const worktree = await seedTaskReview(stateRoot, baseCommit);
        const check = async (
          sessionDiffBaseline: typeof moves.original,
          later: boolean,
          showRename = later,
        ) => {
          mockSession(repoRoot, { worktree, sessionDiffBaseline });
          for (const summaryOnly of [false, true]) {
            expect.soft(await readDiff({ scope: "all", summaryOnly })).toMatchObject({
              files: later && !restored ? [{ path: source, status: "deleted" }] : [],
              additions: 0,
              deletions: later && !restored ? 1 : 0,
            });
            expect.soft(await readDiff({ scope: "uncommitted", summaryOnly })).toMatchObject({
              files: showRename ? [{ path: destination, status: "renamed", oldPath: source }] : [],
              additions: 0,
              deletions: 0,
            });
          }
        };
        for (const copied of Object.values(copies)) {
          await check(copied, true);
        }
        await check(moves.original, ambiguousOriginal || history === "replaced");
        await check(moves.accepted, restored, restored || changedSource);
        await check(moves.fresh, false);
        await check(moves.managed, false);
      });
    },
  );

  it("distinguishes earlier and later renames of branch-added files in Uncommitted", async () => {
    isolateGitConfig();
    seedRepo({ "first.txt": "same file across renames\n" });
    repoGit("checkout", "-qb", "task");
    write("duplicate.txt", "staged copy\n");
    repoGit("add", "duplicate.txt");
    const added = await baseline();
    repoGit("mv", "first.txt", "middle.txt");
    write("source.txt", "staged copy\n");
    repoGit("add", "source.txt");
    repoGit("commit", "-qm", "topic", "--", "first.txt", "middle.txt", "source.txt");
    repoGit("mv", "middle.txt", "last.txt");
    const complete = await baseline();
    expect
      .soft(filePaths(complete))
      .toEqual(["duplicate.txt", "last.txt", "last.txt", "source.txt"]);
    fs.linkSync(path.join(repoRoot, "source.txt"), path.join(tempDir("earlier-"), "source.txt"));
    const partial = await baseline();
    expect.soft(partial).toMatchObject({
      truncated: true,
      files: [{ path: "duplicate.txt" }, { path: "last.txt" }, { path: "last.txt" }],
    });
    repoGit("rm", "-q", "source.txt");
    const later = { path: "duplicate.txt", status: "renamed", oldPath: "source.txt" };
    mockSession(repoRoot, { sessionDiffBaseline: added });
    for (const summaryOnly of [false, true]) {
      expect.soft(await readDiff({ scope: "uncommitted", summaryOnly })).toMatchObject({
        files: [later, { path: "last.txt", status: "renamed", oldPath: "middle.txt" }],
        additions: 0,
        deletions: 0,
      });
    }
    for (const sessionDiffBaseline of [complete, partial]) {
      mockSession(repoRoot, { sessionDiffBaseline });
      for (const scope of ["all", "uncommitted"] as const) {
        for (const summaryOnly of [false, true]) {
          expect.soft(await readDiff({ scope, summaryOnly })).toMatchObject({
            files: scope === "all" ? [] : [later],
            additions: 0,
            deletions: 0,
          });
        }
      }
    }
  });

  it("keeps new renames visible and filters pre-session restorations to the managed base", async () => {
    isolateGitConfig();
    await drainGlobalSingletonLifecycleState("restart");
    const stateRoot = tempDir("openclaw-review-baseline-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateRoot);
    const worktree = { id: randomUUID(), repoRoot, branch: "task" };
    try {
      openOpenClawStateDatabase();
      seedRepo({ "upstream.txt": "zero\n" });
      setOriginMainToHead();
      write("upstream.txt", "one\n");
      write("old.txt", "original\n");
      commitFiles("accepted");
      const baseCommit = revision();
      repoGit("checkout", "-qb", "task");
      write("upstream.txt", "two\n");
      write("branch.txt", "content added on the task branch\n");
      commitFiles("topic");
      await seedManagedReview(
        worktree,
        { sessionKey: "agent:main:s1", sessionId: "s1" },
        stateRoot,
        baseCommit,
      );
      write("upstream.txt", "one\n");
      write("copy.txt", "original\n");
      repoGit("add", "copy.txt");
      repoGit("mv", "branch.txt", "moved.txt");
      const fresh = await captureAt(baseCommit);
      const saved = await baseline();
      expect.soft(fresh).toMatchObject({
        version: 1,
        files: [
          { path: "copy.txt" },
          { path: "moved.txt" },
          { path: "moved.txt" },
          { path: "upstream.txt" },
        ],
      });
      expect(saved).toMatchObject({
        version: 1,
        files: [
          { path: "copy.txt" },
          { path: "moved.txt" },
          { path: "moved.txt" },
          { path: "old.txt" },
          { path: "upstream.txt" },
        ],
      });
      const checkChanges = async (
        expected: (
          scope: "all" | "uncommitted",
        ) => { path: string; status: string; oldPath?: string }[],
      ) => {
        for (const sessionDiffBaseline of [fresh, saved]) {
          mockSession(repoRoot, { worktree, sessionDiffBaseline });
          for (const scope of ["all", "uncommitted"] as const) {
            for (const summaryOnly of [false, true]) {
              const result = await readDiff({ scope, summaryOnly });
              expect
                .soft(result)
                .toMatchObject({ root: repoRoot, baseRef: baseCommit, files: expected(scope) });
            }
          }
        }
      };
      await checkChanges(() => []);
      repoGit("rm", "-q", "old.txt");
      append("moved.txt", "later edit\n");
      write("upstream.txt", "three\n");
      await checkChanges((scope) => [
        { path: "copy.txt", status: "renamed", oldPath: "old.txt" },
        scope === "all"
          ? { path: "moved.txt", status: "added" }
          : { path: "moved.txt", status: "renamed", oldPath: "branch.txt" },
        { path: "upstream.txt", status: "modified" },
      ]);
    } finally {
      await closeOpenClawStateDatabaseAsync();
      await drainGlobalSingletonLifecycleState("restart");
    }
  });

  it("uses the accepted managed base for working, committed, and archived reads", async () => {
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
    await drainGlobalSingletonLifecycleState("restart");
    const stateRoot = tempDir("openclaw-review-base-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateRoot);
    const id = randomUUID();
    const sessionKey = "agent:main:s1";
    try {
      openOpenClawStateDatabase();
      seedRepo({ "base.txt": "base\n" }, "original base");
      repoGit("update-ref", "refs/remotes/origin/main", revision());
      repoGit("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      write("upstream.txt", "upstream only\n");
      commitFiles("accepted upstream");
      const acceptedBase = revision();
      repoGit("checkout", "-qb", "task");
      const worktree = { id, repoRoot, branch: "task" };
      await seedManagedReview(worktree, { sessionKey, sessionId: "s1" }, stateRoot, acceptedBase);
      if (process.platform !== "win32") {
        repoGit("config", "diff.autoRefreshIndex", "false");
        const indexPath = path.join(repoRoot, ".git", "index");
        const originalIndex = fs.readFileSync(indexPath);
        fs.utimesSync(path.join(repoRoot, "base.txt"), new Date(0), new Date(0));
        expect(
          await runGitWorkerOperation({
            type: "checkout.revision",
            input: { root: repoRoot, scope: "diff" },
          }),
        ).toMatchObject({ worktreeStatus: { clean: true } });
        expect(fs.readFileSync(indexPath)).toEqual(originalIndex);
        mockSession(repoRoot, { worktree });
        expect(await requestDiff({ sessionKey, scope: "uncommitted" })).toMatchObject([
          { ok: true, payload: { files: [], additions: 0, deletions: 0 } },
        ]);
        expect(fs.readFileSync(indexPath)).not.toEqual(originalIndex);
      }
      mockSession(repoRoot, { worktree });
      write("task.txt", "authored change\n");
      const beforePublication = await readDiff();
      expect(filePaths(beforePublication)).toEqual(["task.txt"]);
      expect(beforePublication.baseRef).toBe(acceptedBase);
      const summary = await readDiff({ summaryOnly: true });
      expect(summary.files).toEqual([addedFile("task.txt", 1, {})]);
      expect(summary.baseRef).toBe(acceptedBase);
      expect(summary.commits).toBeUndefined();
      expect(filePaths(await readDiff({ scope: "uncommitted" }))).toEqual(["task.txt"]);
      commitFiles("publish task", "task.txt");
      const afterPublication = await readDiff();
      expect(afterPublication).toMatchObject({
        files: [{ path: "task.txt", additions: 1, deletions: 0 }],
        aheadCount: 1,
      });
      expect(afterPublication.commits?.map((commit) => commit.subject)).toEqual(["publish task"]);
      expect(afterPublication.mergeBase?.subject).toBe("accepted upstream");
      const uncommitted = await readDiff({ scope: "uncommitted" });
      expect(uncommitted.files).toEqual([]);
      expect((await readDiff({ scope: "commit", commit: acceptedBase })).unavailableReason).toBe(
        "unknown_commit",
      );
      append("task.txt", "follow-up change\n");
      commitFiles("follow-up task", "task.txt");
      const followUpCommit = revision();
      const committed = await readDiff({ scope: "commit", commit: followUpCommit });
      expect(filePaths(committed)).toEqual(["task.txt"]);
      expect(committed).toMatchObject({ additions: 1, deletions: 0, aheadCount: 2 });
      expect(committed.commits?.map((commit) => commit.subject)).toEqual([
        "follow-up task",
        "publish task",
      ]);
      expect(committed.files[0]?.patch).toContain("+follow-up change");
      expect(committed.files[0]?.patch).not.toContain("+authored change");
      const nested = path.join(repoRoot, "app");
      fs.mkdirSync(nested);
      mockSession(nested, { worktree, sessionRoot: repoRoot, sandbox: "required" });
      expect(filePaths(await readDiff({ scope: "commit", commit: followUpCommit }))).toEqual([
        "task.txt",
      ]);
      mockSession(repoRoot, { worktree, archivedAt: 1 });
      const archived = await readDiff();
      expect(filePaths(archived)).toEqual(["task.txt"]);
      expect(archived).toMatchObject({ additions: 2, deletions: 0, aheadCount: 2 });
      const owner = { agent_id: "main", session_key: sessionKey, session_id: "s1" };
      for (const field of ["agent_id", "session_key", "session_id"] as const) {
        await withLocalWorkspaceStore({ worktreeId: id }, (store) =>
          store.update(store.get()!, { [field]: "other" }),
        );
        await expect(readDiff()).rejects.toThrow(/workspace.*incarnation/i);
        await withLocalWorkspaceStore({ worktreeId: id }, (store) =>
          store.update(store.get()!, owner),
        );
      }
      mockSession(path.dirname(repoRoot), { worktree, archivedAt: 1 });
      await expect(readDiff()).rejects.toThrow("Local workspace review owner changed");
      mockSession(repoRoot, { worktree, archivedAt: 1 });
      const removedMessage = "worktree was removed";
      await worktreeRegistry.updateRegistryWorktree(process.env, id, { removedAt: 0 });
      await expect(requestDiff({ sessionKey })).rejects.toThrow(removedMessage);
      await worktreeRegistry.updateRegistryWorktree(process.env, id, { removedAt: undefined });
      const inner = path.join(repoRoot, "package");
      fs.mkdirSync(inner);
      initRepo(inner);
      git(inner, "commit", "--allow-empty", "-qm", "independent");
      fs.writeFileSync(path.join(inner, "local.txt"), "local\n");
      mockSession(inner, { worktree, sessionRoot: repoRoot, sandbox: "required" });
      for (const summaryOnly of [false, true]) {
        const independent = await readDiff({ summaryOnly });
        expect(independent.root).toBe(inner);
        expect(independent.baseRef).not.toBe(acceptedBase);
        expect(filePaths(independent)).toEqual(["local.txt"]);
      }
      expect(
        await captureSessionDiffBaseline({
          cwd: inner,
          workspaceRoot: repoRoot,
          baseCommit: acceptedBase,
          sessionId: "s1",
        }),
      ).toMatchObject({ root: inner, files: [{ path: "local.txt" }] });
      fs.rmSync(inner, { recursive: true });
      mockSession(repoRoot, { worktree, archivedAt: 1 });
      await withLocalWorkspaceStore({ worktreeId: id }, (store) => store.delete(store.get()!));
      expect(filePaths(await readDiff())).toEqual(["task.txt", "upstream.txt"]);
      mockSession(nested, { worktree, sessionRoot: repoRoot, sandbox: "required" });
      expect(filePaths(await readDiff())).toEqual(["task.txt", "upstream.txt"]);
      await worktreeRegistry.deleteRegistryWorktree(process.env, id);
      await expect(requestDiff({ sessionKey })).rejects.toThrow(removedMessage);
    } finally {
      await closeOpenClawStateDatabaseAsync();
      await drainGlobalSingletonLifecycleState("restart");
    }
  });

  const seedManagedComparison = () => {
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
    seedRepo({ "base.txt": "original\n" });
    repoGit("remote", "add", "origin", "https://github.com/example/managed.git");
    repoGit("update-ref", "refs/remotes/origin/main", revision());
    repoGit("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    write("upstream.txt", "accepted\n");
    commitFiles("accepted");
    const baseCommit = revision();
    repoGit("checkout", "-qb", "task");
    write("task.txt", "authored\n");
    commitFiles("task");
    const linked = tempDir("openclaw-linked-base-");
    repoGit("worktree", "add", "-qb", "other", linked);
    return { baseCommit, linked };
  };

  it("revalidates the managed base when only the workspace Git pointer changes", async () => {
    const { baseCommit, linked: workspaceRoot } = seedManagedComparison();
    const other = tempDir("openclaw-other-");
    repoGit("worktree", "add", "-qb", "sibling", other);
    const cwd = path.join(workspaceRoot, "app");
    fs.mkdirSync(cwd);
    for (const name of ["base.txt", "upstream.txt", "task.txt", ".git"]) {
      fs.copyFileSync(path.join(workspaceRoot, name), path.join(cwd, name));
    }
    for (const source of [cwd, other, cwd]) {
      fs.copyFileSync(path.join(source, ".git"), path.join(workspaceRoot, ".git"));
      const managed = source === cwd;
      for (const summaryOnly of [false, true]) {
        const input = { cwd, workspaceRoot, baseCommit, summaryOnly, refreshIndex: true };
        for (const params of [input, { ...input, scope: "commit" as const, commit: baseCommit }]) {
          const fresh = await collectCheckoutDiff(params);
          expect(fresh.baseRef).toBe(managed ? baseCommit : "main");
          expect(filePaths(fresh)).toEqual([
            ...("commit" in params ? [] : ["task.txt"]),
            ...(managed ? [] : ["upstream.txt"]),
          ]);
          expect(fresh.unavailableReason).toBe(
            managed && "commit" in params ? "unknown_commit" : undefined,
          );
          for (let read = 0; read < 3; read++) {
            expect
              .soft(await runGitReadOperation({ type: "checkout.diff", input: params }))
              .toEqual(fresh);
          }
        }
      }
    }
  });

  it.each(["root", "nested", "resident", "below resident", "pointer"])(
    "matches managed Git metadata (%s)",
    async (layout) => {
      const { baseCommit, linked } = seedManagedComparison();
      const other = git(linked, "rev-parse", "--absolute-git-dir").trim();
      const app = path.join(repoRoot, "app");
      const root =
        layout === "root" ? repoRoot : layout === "below resident" ? path.join(app, "child") : app;
      const cwd = path.join(root, "src");
      fs.mkdirSync(cwd, { recursive: true });
      const managed = path.join(repoRoot, ".git");
      if (layout === "resident" || layout === "below resident") {
        initRepo(app);
        git(app, "remote", "add", "origin", "https://github.com/example/resident.git");
      } else if (layout === "pointer") {
        fs.writeFileSync(path.join(app, ".git"), `gitdir: ${managed}\n`);
      }
      if (root !== repoRoot) {
        for (const name of ["base.txt", "upstream.txt", "task.txt"]) {
          fs.copyFileSync(path.join(repoRoot, name), path.join(root, name));
        }
      }
      vi.stubEnv("GIT_WORK_TREE", root);
      for (const metadata of [other, layout === "pointer" ? undefined : managed]) {
        vi.stubEnv("GIT_DIR", metadata);
        const input = { cwd, workspaceRoot: repoRoot, baseCommit };
        const branch = metadata === other ? "other" : "task";
        const files = [
          { path: "task.txt" },
          ...(metadata === other ? [{ path: "upstream.txt" }] : []),
        ];
        expect.soft(await checkoutContext(cwd)).toMatchObject({ root, branch, repo: "managed" });
        expect
          .soft(await captureSessionDiffBaseline({ ...input, sessionId: "s1" }))
          .toMatchObject({ root, files });
        for (const summaryOnly of [false, true]) {
          expect
            .soft(
              await runGitReadOperation({
                type: "checkout.diff",
                input: { ...input, summaryOnly },
              }),
            )
            .toMatchObject({
              root,
              branch,
              files,
              baseRef: metadata === other ? "main" : baseCommit,
            });
          const accepted = await runGitReadOperation({
            type: "checkout.diff",
            input: { ...input, summaryOnly, scope: "commit", commit: baseCommit },
          });
          expect
            .soft(accepted)
            .toMatchObject(
              metadata === other
                ? { files: [{ path: "upstream.txt" }] }
                : { files: [], unavailableReason: "unknown_commit" },
            );
        }
      }
    },
  );

  it("ignores unrelated worktree publications during managed review-base reads while still rejecting selected removal", async () => {
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
    await drainGlobalSingletonLifecycleState("restart");
    const stateRoot = tempDir("openclaw-review-base-guard-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateRoot);
    const id = randomUUID();
    const sessionKey = "agent:main:s1";
    try {
      openOpenClawStateDatabase();
      seedRepo({ "base.txt": "base\n" }, "original base");
      write("upstream.txt", "upstream only\n");
      commitFiles("accepted upstream");
      const acceptedBase = revision();
      repoGit("checkout", "-qb", "task");
      const worktree = { id, repoRoot, branch: "task" };
      await seedManagedReview(worktree, { sessionKey, sessionId: "s1" }, stateRoot, acceptedBase);
      mockSession(repoRoot, { worktree });
      write("task.txt", "authored change\n");

      const read = worktreeRegistryRead.readRegistryWorktree;
      {
        using readSpy = vi
          .spyOn(worktreeRegistryRead, "readRegistryWorktree")
          .mockImplementationOnce(async (...args) => {
            const selected = await read(...args);
            const unrelatedId = randomUUID();
            await worktreeRegistry.insertRegistryWorktree(process.env, {
              id: unrelatedId,
              name: "unrelated-review",
              repoFingerprint: "review-fixture",
              repoRoot,
              path: path.join(stateRoot, "unrelated-review"),
              branch: "openclaw/unrelated-review",
              baseRef: "main",
              ownerKind: "manual",
              createdAt: 1,
              lastActiveAt: 1,
            });
            await worktreeRegistry.updateRegistryWorktree(process.env, unrelatedId, {
              removedAt: 2,
            });
            await worktreeRegistry.deleteRegistryWorktree(process.env, unrelatedId);
            return selected;
          });
        const summary = await readDiff({ summaryOnly: true });
        expect(summary.files).toEqual([addedFile("task.txt", 1, {})]);
        expect(summary.baseRef).toBe(acceptedBase);
        expect(readSpy).toHaveBeenCalledTimes(1);
      }
      {
        using readSpy = vi
          .spyOn(worktreeRegistryRead, "readRegistryWorktree")
          .mockImplementationOnce(async (...args) => {
            const selected = await read(...args);
            await worktreeRegistry.updateRegistryWorktree(process.env, id, { removedAt: 2 });
            return selected;
          });
        await expect(readDiff({ summaryOnly: true })).rejects.toBeInstanceOf(
          WorktreeRemovalContentionError,
        );
        expect(readSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      await closeOpenClawStateDatabaseAsync();
      await drainGlobalSingletonLifecycleState("restart");
    }
  });

  it("never executes configured textconv drivers from the read RPC", async () => {
    seedRepo({ ".gitattributes": "*.txt diff=evil\n", "a.txt": "one\n" }, "init");
    const marker = path.join(repoRoot, "pwned");
    repoGit("config", "diff.evil.textconv", `touch ${marker}; cat`);
    write("a.txt", "one\ntwo\n");
    write("untracked.txt", "new\n");
    const result = await readDiff();
    expect(fs.existsSync(marker)).toBe(false);
    expect(diffFile(result, "a.txt")?.patch).toContain("+two");
  });

  it("withholds patch content for hardlinked files pointing outside the checkout", async () => {
    const secretDir = tempDir("openclaw-secret-");
    const secretFile = path.join(secretDir, "secret.txt");
    fs.writeFileSync(secretFile, "TOP SECRET VALUE\n");
    seedRepo({ "seed.txt": "seed\n" }, "init");
    fs.linkSync(secretFile, path.join(repoRoot, "leak.txt"));
    write("tracked.txt", "original\n");
    commitFiles("add tracked", "tracked.txt");
    fs.rmSync(path.join(repoRoot, "tracked.txt"));
    fs.linkSync(secretFile, path.join(repoRoot, "tracked.txt"));
    const result = await readDiff();
    expect(JSON.stringify(result)).not.toContain("TOP SECRET VALUE");
    for (const name of ["leak.txt", "tracked.txt"]) {
      const file = diffFile(result, name);
      expect(file?.patch).toBeUndefined();
      expect(file?.truncated).toBe(true);
    }
  });

  it("respects the session's Git ceiling across nested reads and recovers when cleared", async () => {
    seedRepo({ "note.txt": "initial\n" });
    repoGit("remote", "add", "origin", "https://github.com/example/project.git");
    append("note.txt", "edit\n");
    const ceiling = path.join(repoRoot, "workspaces");
    const cwd = path.join(ceiling, "one");
    fs.mkdirSync(cwd, { recursive: true });
    const alias = path.join(tempDir("openclaw-ceiling-"), "alias");
    fs.symlinkSync(ceiling, alias, "junction");
    mockSession(cwd);
    expect(await checkoutContext(cwd)).toMatchObject({ root: repoRoot });
    vi.stubEnv("GIT_CEILING_DIRECTORIES", [tempDir("openclaw-other-"), alias].join(path.delimiter));
    for (const summaryOnly of [false, true]) {
      expect.soft((await readDiff({ summaryOnly })).unavailableReason).toBe("not_git");
    }
    expect.soft(await baseline("s1", cwd)).toBeUndefined();
    expect.soft(await checkoutContext(cwd)).toBeNull();
    vi.stubEnv("GIT_CEILING_DIRECTORIES", undefined);
    expect(await readDiff()).toMatchObject({ root: repoRoot, files: [{ path: "note.txt" }] });
  });

  it("checks the filesystem boundary before looking for a parent marker", async () => {
    seedRepo({ "note.txt": "initial\n" });
    const cwd = path.join(repoRoot, "nested");
    fs.mkdirSync(cwd);
    const stat = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation((file, options) => {
      const result = stat(file, options);
      if (file === cwd && result) {
        Object.defineProperty(result, "dev", { value: -1 });
      }
      return result;
    });
    const lookups = vi.spyOn(fs, "lstatSync");
    vi.stubEnv("GIT_DISCOVERY_ACROSS_FILESYSTEM", undefined);
    expect((await collectCheckoutDiff({ cwd })).unavailableReason).toBe("not_git");
    expect(lookups.mock.calls.some(([file]) => file === path.join(repoRoot, ".git"))).toBe(false);
    for (const value of ["true", "2", "-1"]) {
      vi.stubEnv("GIT_DISCOVERY_ACROSS_FILESYSTEM", value);
      expect((await collectCheckoutDiff({ cwd })).root).toBe(repoRoot);
    }
    vi.stubEnv("GIT_DISCOVERY_ACROSS_FILESYSTEM", "0");
    expect((await collectCheckoutDiff({ cwd })).unavailableReason).toBe("not_git");
  });

  it("reads the same checkout when Git echoes unsupported path formatting options", async () => {
    seedRepo({ "note.txt": "initial\n" });
    repoGit("remote", "add", "origin", "https://github.com/example/project.git");
    append("note.txt", "later\n");
    const { runGitBytes } = worktreeGit;
    vi.spyOn(worktreeGit, "runGitBytes").mockImplementation((cwd, args, options) =>
      runGitBytes(
        cwd,
        args.map((arg) => arg.replace(/^--path-format=/, "--unknown-path-format=")),
        options,
      ),
    );
    const expected = { root: repoRoot, branch: "main" };
    expect.soft(await checkoutContext(repoRoot)).toMatchObject({ ...expected, repo: "project" });
    expect.soft(await baseline()).toMatchObject({ root: repoRoot, files: [{ path: "note.txt" }] });
    for (const summaryOnly of [false, true]) {
      expect
        .soft(await readDiff({ summaryOnly }))
        .toMatchObject({ ...expected, files: [{ path: "note.txt" }] });
    }
    vi.stubEnv("GIT_WORK_TREE", path.dirname(repoRoot));
    expect(await checkoutContext(repoRoot)).toBeNull();
    expect((await readDiff()).unavailableReason).toBe("not_git");
  });

  it("retains indexed Git settings for checkout discovery and subsequent reads", async () => {
    seedRepo({ "note.txt": "initial\n" });
    repoGit("remote", "add", "origin", "https://github.com/example/project.git");
    write("new.txt", "new\n");
    vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "safe.directory");
    vi.stubEnv("GIT_CONFIG_VALUE_0", repoRoot.replaceAll(path.sep, "/"));
    expect.soft(await readDiff()).toMatchObject({
      root: repoRoot,
      files: [{ path: "new.txt", additions: 1 }],
    });
    expect.soft(await baseline()).toMatchObject({ root: repoRoot, files: [{ path: "new.txt" }] });
    expect(await checkoutContext(repoRoot)).toMatchObject({ root: repoRoot, repo: "project" });
  });

  it("keeps Changes, baselines and pull requests on the physical linked worktree", async () => {
    seedRepo({ ".gitignore": "archive/\n", "note.txt": "initial\n" });
    repoGit("remote", "add", "origin", "https://github.com/example/project.git");
    const root = tempDir("openclaw-linked-");
    repoGit("worktree", "add", "-qb", "topic", root);
    const archive = path.join(root, "archive");
    git(root, "init", "-q", "--bare", "-b", "backup", archive);
    const cwd = path.join(repoRoot, "alias");
    fs.symlinkSync(archive, cwd, "junction");
    fs.appendFileSync(path.join(root, "note.txt"), "saved\n");
    mockSession(cwd);

    const checkout = { root, branch: "topic" };
    expect(
      await captureSessionDiffBaseline({ cwd, sessionId: "s1", workspaceRoot: cwd }),
    ).toBeUndefined();
    expect(
      await captureSessionDiffBaseline({ cwd, sessionId: "s1", workspaceRoot: root }),
    ).toMatchObject({ root });
    expect.soft(await checkoutContext(cwd)).toMatchObject({ ...checkout, repo: "project" });
    for (const summaryOnly of [true, false]) {
      expect.soft(await readDiff({ summaryOnly })).toMatchObject({
        ...checkout,
        files: [{ path: "note.txt", additions: 1 }],
      });
    }
    expect(await useBaseline("s1", cwd)).toMatchObject({ root, files: [{ path: "note.txt" }] });
    expect((await readDiff()).files).toEqual([]);
    fs.appendFileSync(path.join(root, "note.txt"), "later\n");
    expect((await readDiff()).files[0]?.patch).toContain("+later");
  });

  it("selects the checkout for the current session workspace on every diff view", async () => {
    seedRepo({ "note.txt": "base\n" });
    repoGit("update-ref", "refs/remotes/origin/main", "HEAD");
    repoGit("checkout", "-qb", "topic");
    append("note.txt", "committed\n");
    commitFiles("topic");
    const commit = revision();
    append("note.txt", "working\n");
    const cwd = path.join(repoRoot, "folder");
    fs.mkdirSync(cwd);
    const cfg: OpenClawConfig = { agents: { defaults: { sandbox: { workspaceAccess: "ro" } } } };
    setRuntimeConfigSnapshot(cfg);
    const read = async (
      restricted: boolean,
      view: { summaryOnly?: boolean; scope?: "commit"; commit?: string },
    ) => {
      mockSession(cwd, restricted ? { sandbox: "required" } : {}, cfg);
      const calls = await requestDiff({ sessionKey: "agent:main:s1", ...view }, cfg);
      expect.soft(calls).toMatchObject([
        {
          ok: true,
          payload: restricted
            ? { unavailableReason: "not_git", files: [], additions: 0, deletions: 0 }
            : { root: repoRoot, files: [{ path: "note.txt" }] },
        },
      ]);
    };
    for (const restricted of [true, false, true]) {
      await read(restricted, {});
      await read(!restricted, { summaryOnly: true });
      await read(restricted, { scope: "commit", commit });
    }
    mockSession(repoRoot, { sandbox: "required" }, cfg);
    expect(await readDiff()).toMatchObject({ root: repoRoot, files: [{ path: "note.txt" }] });
  });

  it("stops at a damaged marker instead of reading the enclosing checkout", async () => {
    seedRepo({ "outer.txt": "outer\n" });
    repoGit("remote", "add", "origin", "https://github.com/example/outer.git");
    const cwd = path.join(repoRoot, "inner");
    fs.mkdirSync(cwd);
    expect(await checkoutContext(cwd)).toMatchObject({ root: repoRoot, repo: "outer" });
    const objects = path.join(repoRoot, ".git", "objects");
    fs.renameSync(objects, `${objects}.saved`);
    expect(await checkoutContext(cwd)).toBeNull();
    fs.renameSync(`${objects}.saved`, objects);
    expect(await checkoutContext(cwd)).toMatchObject({ root: repoRoot, repo: "outer" });
    fs.mkdirSync(path.join(cwd, ".git"));
    mockSession(cwd);
    expect(
      await runGitWorkerOperation({
        type: "checkout.revision",
        input: { root: cwd, scope: "diff" },
      }),
    ).toBeNull();
    expect((await readDiff()).unavailableReason).toBe("not_git");
    expect(await baseline("s1", cwd)).toBeUndefined();
    expect(await checkoutContext(cwd)).toBeNull();
  });

  it.each([
    ["GIT_WORK_TREE", "separate"],
    ["core.worktree", "separate"],
    ["GIT_WORK_TREE", "discovered"],
    ["core.worktree", "discovered"],
  ])("keeps a nested %s with %s metadata", async (binding, layout) => {
    const root = path.join(repoRoot, "app");
    const cwd = path.join(root, "src");
    fs.mkdirSync(cwd, { recursive: true });
    const marker = layout === "separate" ? root : repoRoot;
    initRepo(marker);
    git(marker, "remote", "add", "origin", "https://github.com/example/app.git");
    git(marker, "commit", "--allow-empty", "-qm", "initial");
    if (layout === "separate") {
      const metadata = path.join(tempDir("openclaw-metadata-"), "app.git");
      fs.renameSync(path.join(root, ".git"), metadata);
      seedRepo({ "outer.txt": "parent\n" });
      vi.stubEnv("GIT_DIR", metadata);
    }
    if (binding === "GIT_WORK_TREE") {
      vi.stubEnv("GIT_WORK_TREE", root);
    } else {
      git(cwd, "config", "--local", "core.worktree", root);
    }
    expect(fs.realpathSync(git(cwd, "rev-parse", "--show-toplevel").trim())).toBe(root);
    expect(await checkoutContext(repoRoot)).toBeNull();
    write("outside.txt", "parent only\n");
    fs.writeFileSync(path.join(root, "earlier.txt"), "before\n");
    mockSession(cwd);
    expect.soft(await checkoutContext(cwd)).toMatchObject({ root, branch: "main", repo: "app" });
    expect
      .soft(await useBaseline("s1", cwd))
      .toMatchObject({ root, files: [{ path: "earlier.txt" }] });
    fs.writeFileSync(path.join(root, "later.txt"), "after\n");
    for (const summaryOnly of [false, true]) {
      expect.soft(await readDiff({ summaryOnly })).toMatchObject({
        root,
        branch: "main",
        files: [{ path: "later.txt" }],
      });
    }
    fs.writeFileSync(path.join(cwd, ".git"), "gitdir: missing\n");
    expect((await readDiff()).unavailableReason).toBe("not_git");
    expect(await checkoutContext(cwd)).toBeNull();
    expect(await baseline("s1", cwd)).toBeUndefined();
  });

  it.each(["GIT_WORK_TREE", "core.worktree", "marker"])(
    "reads the selected GIT_DIR when the %s root has its own repository",
    async (binding) => {
      seedRepo({ "note.txt": "resident\n" });
      const baseCommit = revision();
      repoGit("remote", "add", "origin", "https://github.com/example/resident.git");
      const nested = path.join(repoRoot, "nested");
      fs.mkdirSync(nested);
      const cwd = binding === "marker" ? repoRoot : nested;
      expect(await checkoutContext(cwd)).toMatchObject({ branch: "main", repo: "resident" });

      const other = tempDir("openclaw-selected-");
      initRepo(other);
      git(other, "checkout", "-qb", "review");
      git(other, "remote", "add", "origin", "https://github.com/example/selected.git");
      fs.writeFileSync(path.join(other, "note.txt"), "alternate\n");
      git(other, "add", ".");
      git(other, "commit", "-qm", "review");
      if (binding === "core.worktree") {
        git(other, "config", "--local", "core.worktree", repoRoot);
      } else if (binding === "GIT_WORK_TREE") {
        vi.stubEnv("GIT_WORK_TREE", repoRoot);
      }
      const metadata = path.join(other, ".git");
      vi.stubEnv("GIT_DIR", metadata);
      expect(fs.realpathSync(git(cwd, "rev-parse", "--absolute-git-dir").trim())).toBe(metadata);
      const checkout = { root: repoRoot, branch: "review" };
      mockSession(cwd);
      expect.soft(await checkoutContext(cwd)).toMatchObject({ ...checkout, repo: "selected" });
      const input = { cwd, workspaceRoot: repoRoot, baseCommit };
      expect.soft(await captureSessionDiffBaseline({ ...input, sessionId: "s1" })).toMatchObject({
        root: repoRoot,
        files: [{ path: "note.txt" }],
      });
      for (const summaryOnly of [false, true]) {
        const diff = await runGitReadOperation({
          type: "checkout.diff",
          input: { ...input, summaryOnly },
        });
        expect.soft(diff.baseRef).not.toBe(baseCommit);
        expect.soft(diff).toMatchObject({ ...checkout, files: [{ path: "note.txt" }] });
      }
      expect.soft((await readDiff()).files[0]?.patch).toContain("-alternate");
      expect.soft(await useBaseline("s1", cwd)).toMatchObject({
        root: repoRoot,
        files: [{ path: "note.txt" }],
      });
      write("later.txt", "after\n");
      for (const summaryOnly of [false, true]) {
        expect.soft(await readDiff({ summaryOnly })).toMatchObject({
          ...checkout,
          files: [{ path: "later.txt" }],
        });
      }
      if (binding === "marker") {
        fs.renameSync(path.join(repoRoot, ".git", "objects"), path.join(repoRoot, "saved"));
      } else {
        write("nested/.git", "gitdir: ../.git\n");
      }
      expect((await readDiff()).unavailableReason).toBe("not_git");
      expect(await checkoutContext(cwd)).toBeNull();
      expect(await baseline("s1", cwd)).toBeUndefined();
    },
  );

  it.each(["ordinary", "linked"])(
    "requires an unbound GIT_DIR to match the %s ancestor's own metadata",
    async (layout) => {
      initRepo(repoRoot);
      repoGit("remote", "add", "origin", "https://github.com/example/project.git");
      repoGit("commit", "--allow-empty", "-qm", "initial");
      const root = tempDir("openclaw-ancestor-");
      if (layout === "linked") {
        repoGit("worktree", "add", "-qb", "topic", root);
      } else {
        initRepo(root);
        git(root, "remote", "add", "origin", "https://github.com/example/other.git");
        git(root, "commit", "--allow-empty", "-qm", "other");
      }
      const cwd = path.join(root, "app");
      fs.mkdirSync(cwd);
      fs.writeFileSync(path.join(root, "sibling.txt"), "before\n");
      mockSession(cwd);
      const context = () => runGitReadOperation({ type: "checkout.context", input: { root: cwd } });
      vi.stubEnv("GIT_DIR", git(root, "rev-parse", "--absolute-git-dir").trim());
      const expected = { root, files: [{ path: "sibling.txt" }] };
      expect(await readDiff({ summaryOnly: true })).toMatchObject(expected);
      expect(await baseline("s1", cwd)).toMatchObject(expected);
      expect(await context()).toMatchObject({
        root,
        branch: layout === "linked" ? "topic" : "main",
      });

      vi.stubEnv("GIT_DIR", path.join(repoRoot, ".git"));
      for (const summaryOnly of [false, true]) {
        expect
          .soft(await readDiff({ summaryOnly }))
          .toMatchObject({ unavailableReason: "not_git", files: [] });
      }
      expect.soft(await baseline("s1", cwd)).toBeUndefined();
      expect.soft(await context()).toBeNull();

      vi.stubEnv("GIT_WORK_TREE", cwd);
      expect(await readDiff({ summaryOnly: true })).toMatchObject({ root: cwd, files: [] });
      expect(await context()).toMatchObject({ root: cwd, branch: "main", repo: "project" });
    },
  );

  it("requires an explicit containing worktree when the Git directory is separate", async () => {
    seedRepo({ "note.txt": "initial\n" });
    repoGit("remote", "add", "origin", "https://github.com/example/project.git");
    const metadata = path.join(tempDir("openclaw-metadata-"), "repo");
    fs.renameSync(path.join(repoRoot, ".git"), metadata);
    const cwd = path.join(repoRoot, "nested");
    fs.mkdirSync(cwd);
    append("note.txt", "change\n");
    mockSession(cwd);
    vi.stubEnv("GIT_DIR", metadata);
    expect((await readDiff()).unavailableReason).toBe("not_git");
    expect(await baseline("s1", cwd)).toBeUndefined();
    expect(await checkoutContext(cwd)).toBeNull();

    vi.stubEnv("GIT_WORK_TREE", path.dirname(metadata));
    expect((await readDiff()).unavailableReason).toBe("not_git");
    vi.stubEnv("GIT_DIR", path.relative(cwd, metadata));
    vi.stubEnv("GIT_WORK_TREE", "..");
    const expected = { root: repoRoot, branch: "main" };
    expect(
      await captureSessionDiffBaseline({ cwd, sessionId: "s1", workspaceRoot: cwd }),
    ).toBeUndefined();
    expect(
      await runGitReadOperation({
        type: "checkout.context",
        input: { root: cwd, workspaceRoot: cwd },
      }),
    ).toBeNull();
    expect(
      await runGitReadOperation({ type: "checkout.diff", input: { cwd, workspaceRoot: repoRoot } }),
    ).toMatchObject({ ...expected, files: [{ path: "note.txt" }] });
    expect(await checkoutContext(cwd)).toMatchObject({ ...expected, repo: "project" });
    expect(await readDiff()).toMatchObject({ ...expected, files: [{ path: "note.txt" }] });
    vi.stubEnv("GIT_WORK_TREE", undefined);
    vi.stubEnv("GIT_DIR", metadata);
    repoGit("config", "core.worktree", repoRoot);
    expect(await baseline("s1", cwd)).toMatchObject({
      root: repoRoot,
      files: [{ path: "note.txt" }],
    });
    expect(await checkoutContext(cwd)).toMatchObject(expected);
    vi.stubEnv("GIT_DIR", path.join(metadata, "missing"));
    vi.stubEnv("GIT_WORK_TREE", repoRoot);
    expect((await readDiff()).unavailableReason).toBe("not_git");
    vi.stubEnv("GIT_DIR", undefined);
    expect(await baseline("s1", cwd)).toBeUndefined();
    expect(await checkoutContext(cwd)).toBeNull();
  });

  it("reports staged files and filters the session baseline before the first sha256 commit", async () => {
    initFiles({ "staged.txt": "line one\nline two\n" }, "sha256");
    repoGit("add", "staged.txt");
    write("loose.txt", "loose\n");
    const result = await readDiff();
    expect(result.unavailableReason).toBeUndefined();
    const staged = diffFile(result, "staged.txt");
    expect(staged).toMatchObject({ status: "added", additions: 2 });
    expect(staged?.patch).toContain("+line one");
    expect(diffFile(result, "loose.txt")?.untracked).toBe(true);

    expect(filePaths(await useBaseline())).toEqual(["loose.txt", "staged.txt"]);
    expect((await readDiff()).files).toEqual([]);

    append("staged.txt", "later edit\n");
    const changed = await readDiff();
    expect(filePaths(changed)).toEqual(["staged.txt"]);
    expect(changed.files[0]?.patch).toContain("+later edit");
  });

  it.skipIf(process.platform === "win32")(
    "preserves checkout path bytes for detached baseline and diff reads",
    async () => {
      const checkout = path.join(repoRoot, "checkout \n");
      const nested = path.join(checkout, "nested");
      fs.mkdirSync(nested, { recursive: true });
      initRepo(checkout);
      fs.writeFileSync(path.join(checkout, "tracked.txt"), "initial\n");
      git(checkout, "add", "tracked.txt");
      git(checkout, "commit", "-qm", "initial");
      git(checkout, "checkout", "--detach", "-q");
      fs.appendFileSync(path.join(checkout, "tracked.txt"), "changed\n");
      fs.writeFileSync(path.join(checkout, "loose.txt"), "new\n");
      mockSession(nested);

      const captured = await baseline("s1", nested);
      expect(captured?.root).toBe(checkout);
      expect(filePaths(captured)).toEqual(["loose.txt", "tracked.txt"]);
      const result = await readDiff();
      expect(result.root).toBe(checkout);
      expect(result.branch).toBeUndefined();
      expect(filePaths(result)).toEqual(["loose.txt", "tracked.txt"]);

      mockSession(nested, { sessionDiffBaseline: captured });
      expect((await readDiff()).files).toEqual([]);
      fs.appendFileSync(path.join(checkout, "tracked.txt"), "later edit\n");
      const changed = await readDiff();
      expect(filePaths(changed)).toEqual(["tracked.txt"]);
    },
  );

  it("keeps pre-session changes hidden when new files exceed the fingerprint budget", async () => {
    initFiles({ "z-existing.txt": "preexisting work\n" });
    const captured = await baseline();
    expect(filePaths(captured)).toEqual(["z-existing.txt"]);
    const addedPaths = Array.from({ length: 4 }, (_, index) => `a-new-${index}.bin`);
    for (const filePath of addedPaths) {
      write(filePath, Buffer.alloc(4 * 1024 * 1024));
    }
    mockSession(repoRoot, { sessionDiffBaseline: captured });
    const result = await readDiff();
    expect(filePaths(result)).toEqual(addedPaths);
    expect(result.additions).toBe(0);
  });

  it("accepts Git's Windows separators only for the same baseline root", () => {
    const root = String.raw`C:\work\project`;
    expect(matchesSessionBaselineRoot("C:/work/project", root, "win32")).toBe(true);
    expect(matchesSessionBaselineRoot("C:/work/other", root, "win32")).toBe(false);
    expect(matchesSessionBaselineRoot("C:/work/other/../project", root, "win32")).toBe(false);
    expect(matchesSessionBaselineRoot("/work/project", "/work\\project", "linux")).toBe(false);
  });

  it("ignores a baseline from an older session generation", async () => {
    initFiles({ "AGENTS.md": "existing bootstrap\n" });
    await useBaseline("old-session");
    const result = await readDiff();
    expect(filePaths(result)).toEqual(["AGENTS.md"]);
  });

  it("keeps exact large-file counts and later previews when untracked patches are omitted", async () => {
    initRepo(repoRoot);
    const additions = 140_000;
    write("a-large.txt", `${"x".repeat(127)}\n`.repeat(additions));
    write("b-large.bin", Buffer.alloc(4 * 1024 * 1024 + 1));
    write("c-expanded.txt", "\n".repeat(100_000));
    write("z-small.txt", "small addition\n");
    const result = await readDiff();
    expect(result.files[0]).toEqual(addedFile("a-large.txt", additions, { truncated: true }));
    expect(result.files[1]).toEqual(addedFile("b-large.bin", 0, { binary: true }));
    expect(result.files[2]).toEqual(addedFile("c-expanded.txt", 100_000, { truncated: true }));
    expect(result.files[3]?.patch).toContain("+small addition");
    expect(result).toMatchObject({
      additions: additions + 100_000 + 1,
      deletions: 0,
      truncated: true,
    });
  });

  it("leaves runtime scratch out of the diff and the baseline, but not the same names in another folder or a file under the build lock", async () => {
    initRepo(repoRoot);
    writeCreatingFolders(".openclaw/tmp/run/out.txt", "scratch output\n");
    writeCreatingFolders(".artifacts/dist-artifacts.lock/notes.txt", "kept\n");
    writeCreatingFolders("nested/.openclaw/tmp/notes.txt", "kept\n");
    write("notes.txt", "kept\n");
    const kept = [
      ".artifacts/dist-artifacts.lock/notes.txt",
      "nested/.openclaw/tmp/notes.txt",
      "notes.txt",
    ];
    expect(filePaths(await readDiff())).toEqual(kept);
    expect(filePaths(await baseline())).toEqual(kept);
  });

  it("leaves a subfolder session's runtime scratch out of the diff and the baseline", async () => {
    const nested = path.join(repoRoot, "nested");
    initRepo(repoRoot);
    for (let index = 0; index <= 100; index++) {
      writeCreatingFolders(`nested/.openclaw/tmp/run/out-${index}.txt`, "scratch output\n");
    }
    write("nested/z-notes.txt", "kept\n");
    mockSession(nested);
    const kept = ["nested/z-notes.txt"];
    expect(filePaths(await readDiff())).toEqual(kept);
    expect(filePaths(await baseline("s1", nested))).toEqual(kept);
  });

  it.skipIf(!keepsCaseDistinct(os.tmpdir()))(
    "prunes bulk scratch when Git distinguishes the non-ASCII parent names",
    async () => {
      seedRepo({ "tracked.txt": "base\n" });
      repoGit("config", "core.ignoreCase", "true");
      const nested = path.join(repoRoot, "Équipe");
      for (let index = 0; index <= 100; index++) {
        writeCreatingFolders(`Équipe/.openclaw/tmp/run/out-${index}.txt`, "scratch output\n");
      }
      const note = "Équipe/z-notes.txt";
      const sibling = "équipe/.openclaw/tmp/kept.txt";
      write(note, "kept\n");
      writeCreatingFolders(sibling, "kept\n");
      mockSession(nested);
      for (const result of [await readDiff(), await baseline("s1", nested)]) {
        expect(filePaths(result)?.toSorted()).toEqual([note, sibling]);
        expect(result?.truncated).toBeUndefined();
      }
    },
  );

  it("keeps showing a tracked edit below the scratch root next to bulk scratch", async () => {
    fs.mkdirSync(path.join(repoRoot, ".openclaw", "tmp"), { recursive: true });
    seedRepo({ ".openclaw/tmp/fixture.txt": "base\n" });
    writeCreatingFolders(".openclaw/tmp/run/out.txt", "scratch output\n");
    expect(filePaths(await useBaseline())).toEqual([]);
    write(".openclaw/tmp/fixture.txt", "edited\n");
    write("notes.txt", "kept\n");
    const result = await readDiff();
    expect(filePaths(result)).toEqual([".openclaw/tmp/fixture.txt", "notes.txt"]);
  });

  it("keeps an ordinary file at a runtime path in the diff and the baseline", async () => {
    initRepo(repoRoot);
    writeCreatingFolders(".openclaw/tmp", "not a folder\n");
    write("notes.txt", "kept\n");
    const kept = [".openclaw/tmp", "notes.txt"];
    expect(filePaths(await readDiff())).toEqual(kept);
    expect(filePaths(await baseline())).toEqual(kept);
  });

  it
    .skipIf(!keepsCaseDistinct(os.tmpdir()))
    .each([".openclaw/TMP/notes.txt", ".OPENCLAW/tmp/notes.txt"])(
    "leaves runtime scratch to Git when %s differs from it only by case",
    async (kept) => {
      seedRepo({ ".gitignore": "/Build.log\n" });
      repoGit("config", "core.ignoreCase", "true");
      writeCreatingFolders(".openclaw/tmp/run/out.txt", "scratch output\n");
      writeCreatingFolders(kept, "kept\n");
      write("build.log", "ignored through case folding\n");
      const listed = [kept, ".openclaw/tmp/run/out.txt"];
      expect(filePaths(await readDiff())).toEqual(listed);
      expect(filePaths(await baseline())).toEqual(listed);
    },
  );

  it.skipIf(!keepsCaseDistinct(os.tmpdir()))(
    "reads the case setting where the listing reads it, not from GIT_CONFIG",
    async () => {
      seedRepo({ ".gitignore": "/Build.log\n" });
      repoGit("config", "core.ignoreCase", "true");
      const other = path.join(repoRoot, ".git", "ignore-case.config");
      fs.writeFileSync(other, "[core]\n\tignoreCase = false\n");
      writeCreatingFolders(".openclaw/tmp/run/out.txt", "scratch output\n");
      writeCreatingFolders(".openclaw/TMP/notes.txt", "kept\n");
      vi.stubEnv("GIT_CONFIG", other);
      const listed = [".openclaw/TMP/notes.txt", ".openclaw/tmp/run/out.txt"];
      expect(filePaths(await readDiff())).toEqual(listed);
      expect(filePaths(await baseline())).toEqual(listed);
    },
  );

  it.skipIf(!keepsCaseDistinct(os.tmpdir())).each(["file", "symbolic link"] as const)(
    "keeps pruning scratch beside a %s that differs from the scratch root only by case",
    async (kind) => {
      seedRepo({ ".gitignore": "/Build.log\n" });
      repoGit("config", "core.ignoreCase", "true");
      writeCreatingFolders(".openclaw/tmp/run/out.txt", "scratch output\n");
      if (kind === "file") {
        write(".openclaw/TMP", "kept\n");
      } else {
        fs.symlinkSync("../.gitignore", path.join(repoRoot, ".openclaw", "TMP"));
      }
      expect(filePaths(await readDiff())).toEqual([".openclaw/TMP"]);
      expect(filePaths(await baseline())).toEqual([".openclaw/TMP"]);
    },
  );

  it.skipIf(!keepsCaseDistinct(os.tmpdir()))(
    "keeps pruning scratch when a folder differs from the scratch root's parent only by case and holds no scratch",
    async () => {
      initRepo(repoRoot);
      repoGit("config", "core.ignoreCase", "true");
      writeCreatingFolders(".openclaw/tmp/run/out.txt", "scratch output\n");
      writeCreatingFolders(".OPENCLAW/notes.txt", "kept\n");
      expect(filePaths(await readDiff())).toEqual([".OPENCLAW/notes.txt"]);
      expect(filePaths(await baseline())).toEqual([".OPENCLAW/notes.txt"]);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps reading the diff when a runtime root cannot be read",
    async () => {
      initRepo(repoRoot);
      const unreadable = path.join(repoRoot, ".openclaw");
      fs.mkdirSync(unreadable);
      fs.chmodSync(unreadable, 0o000);
      try {
        write("notes.txt", "kept\n");
        expect(filePaths(await readDiff())).toEqual(["notes.txt"]);
        expect(filePaths(await baseline())).toEqual(["notes.txt"]);
      } finally {
        fs.chmodSync(unreadable, 0o700);
      }
    },
  );

  it.each([100, 101, 10_000])(
    "bounds untracked filename materialization for a %i-path inventory",
    async (count) => {
      initRepo(repoRoot);
      const displayed = Array.from(
        { length: 100 },
        (_, index) => `loose-${String(index).padStart(5, "0")}.txt`,
      );
      for (const name of displayed) {
        write(name, "one line\n");
      }
      const listing = Array.from(
        { length: count },
        (_, index) => `loose-${String(index).padStart(5, "0")}.txt\0`,
      ).join("");
      const runCommand = processExec.runCommandBuffered;
      vi.spyOn(processExec, "runCommandBuffered").mockImplementation(async (argv, options) => {
        const result = await runCommand(argv, options);
        return argv[argv.indexOf("-C") + 1] === repoRoot && argv.includes("ls-files")
          ? { ...result, stdout: Buffer.from(listing) }
          : result;
      });
      // oxlint-disable-next-line typescript/unbound-method -- Called below with the original string receiver.
      const split = String.prototype.split;
      let materializedPaths = 0;
      vi.spyOn(String.prototype, "split").mockImplementation(function (
        this: string,
        separator,
        limit,
      ) {
        const parts = split.call(this, separator, limit);
        if (this === listing) {
          materializedPaths += parts.length - Number(parts.at(-1) === "");
        }
        return parts;
      });

      const result = await collectCheckoutDiff({ cwd: repoRoot, summaryOnly: true });

      expect(result.files).toEqual(displayed.map((name) => addedFile(name, 1, {})));
      expect(result.additions).toBe(100);
      expect(result.truncated).toBe(count > 100 ? true : undefined);
      expect(materializedPaths).toBeLessThanOrEqual(101);
    },
  );

  it.each([false, true])(
    "batches untracked Git reads without changing native output (summary: %s)",
    async (summaryOnly) => {
      seedRepo({ "tracked.txt": "before\n", ".gitignore": "ignored.txt\n" });
      append("tracked.txt", "after\n");
      for (let index = 0; index < 40; index++) {
        write(`loose-${index}.txt`, `line ${index}\nlast line`);
      }
      write("binary.bin", Buffer.from([0, 1, 2]));
      write("empty.txt", "");
      write("large.txt", "large line\n".repeat(20_000));
      write("ignored.txt", "ignored\n");
      if (process.platform !== "win32") {
        fs.symlinkSync("tracked.txt", path.join(repoRoot, "link.txt"));
      }
      const indexBefore = fs.readFileSync(path.join(repoRoot, ".git", "index"));
      const result = await readDiff({ summaryOnly });
      expect(result.files).toHaveLength(process.platform === "win32" ? 44 : 45);
      expect(diffFile(result, "binary.bin")).toEqual(addedFile("binary.bin", 0, { binary: true }));
      expect(diffFile(result, "large.txt")).toEqual(
        addedFile("large.txt", 20_000, summaryOnly ? {} : { truncated: true }),
      );
      if (process.platform !== "win32") {
        expect(diffFile(result, "link.txt")).toEqual(addedFile("link.txt", 0, { truncated: true }));
      }
      if (!summaryOnly) {
        for (const name of ["loose-0.txt", "empty.txt"]) {
          const native = spawnSync(
            "git",
            ["-c", "core.quotePath=false", "diff", "--no-index", "--", "/dev/null", name],
            { cwd: repoRoot, encoding: "utf8" },
          );
          expect([0, 1]).toContain(native.status);
          expect(diffFile(result, name)?.patch).toBe(native.stdout);
        }
      }
      expect(result.additions).toBe(20_081);
      expect(fs.readFileSync(path.join(repoRoot, ".git", "index"))).toEqual(indexBefore);
    },
  );

  it("reads outside sparse cones without writing split-index backing files", async () => {
    fs.mkdirSync(path.join(repoRoot, "kept"));
    seedRepo({ "kept/tracked.txt": "kept\n" });
    repoGit("sparse-checkout", "init", "--cone", "--no-sparse-index");
    repoGit("sparse-checkout", "set", "kept");
    repoGit("config", "core.splitIndex", "true");
    repoGit("config", "splitIndex.maxPercentChange", "0");
    repoGit("config", "splitIndex.sharedIndexExpire", "now");
    repoGit("update-index", "--split-index");
    const objects = path.join(tempDir("openclaw-diff-objects-"), "objects");
    fs.renameSync(path.join(repoRoot, ".git", "objects"), objects);
    fs.mkdirSync(path.join(repoRoot, ".git", "objects"));
    vi.stubEnv("GIT_ALTERNATE_OBJECT_DIRECTORIES", objects);
    fs.mkdirSync(path.join(repoRoot, "outside"), { recursive: true });
    write("outside/loose.txt", "$Id: original $\n");
    const indexFiles = () =>
      fs
        .readdirSync(path.join(repoRoot, ".git"))
        .filter((name) => name === "index" || name.startsWith("sharedindex."))
        .toSorted()
        .map((name) => [name, fs.readFileSync(path.join(repoRoot, ".git", name)).toString("hex")]);
    const before = indexFiles();
    const result = await readDiff();
    expect(result.files).toHaveLength(1);
    expect(result.files[0]).toMatchObject({ path: "outside/loose.txt", additions: 1 });
    expect(result.files[0]?.patch).toContain("+$Id: original $");
    expect(indexFiles()).toEqual(before);
    expect((await readDiff({ summaryOnly: true })).additions).toBe(1);
    expect(indexFiles()).toEqual(before);
  });

  it("preserves no-index previews when tracked attributes are absent", async () => {
    seedRepo({ ".gitattributes": "*.txt ident\n" });
    fs.unlinkSync(path.join(repoRoot, ".gitattributes"));
    write("loose.txt", "$Id: original $\n");
    const preview = diffFile(await readDiff(), "loose.txt");
    expect(preview?.patch).toContain("+$Id: original $");
  });

  it.each([false, true])(
    "keeps other untracked files when a required filter fails (summary: %s)",
    async (summaryOnly) => {
      seedRepo({ ".gitattributes": "bad.txt filter=broken\n" });
      repoGit("config", "filter.broken.clean", "false");
      repoGit("config", "filter.broken.required", "true");
      write("bad.txt", "cannot convert\n");
      write("good.txt", "valid addition\n");
      const result = await readDiff({ summaryOnly });
      expect(result.files[0]).toEqual(addedFile("bad.txt", 0, { truncated: true }));
      expect(result.files[1]).toMatchObject(addedFile("good.txt", 1, {}));
      if (!summaryOnly) {
        expect(result.files[1]?.patch).toContain("+valid addition");
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "refreshes untracked diffs for file, nested-directory, and ignore changes",
    async () => {
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
      vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
      await drainGlobalSingletonLifecycleState("restart");
      seedRepo({ "tracked.txt": "before\n", ".gitignore": "ignored.txt\n" });
      append("tracked.txt", "after\n");
      write("loose.txt", "new\n");
      write("ignored.txt", "hidden\n");
      const linkedDirectory = tempDir("openclaw-diff-directory-link-");
      fs.mkdirSync(path.join(linkedDirectory, ".git"));
      fs.symlinkSync(linkedDirectory, path.join(repoRoot, "directory-link"));
      await readDiff();
      await readDiff({ summaryOnly: true });
      write("loose.txt", "new\nsecond\n");
      append("tracked.txt", "third\n");
      expect((await readDiff({ summaryOnly: true })).additions).toBe(4);
      expect(diffFile(await readDiff(), "loose.txt")?.patch).toContain("+second");
      fs.mkdirSync(path.join(repoRoot, "nested", "empty"), { recursive: true });
      await readDiff();
      write("nested/empty/new.txt", "nested addition\n");
      expect(filePaths(await readDiff())).toContain("nested/empty/new.txt");
      write(".gitignore", "");
      expect(filePaths(await readDiff({ summaryOnly: true }))).toContain("ignored.txt");
    },
  );

  it.skipIf(process.platform === "win32")(
    "retries Git installation probes after a timeout without restarting the worker",
    async () => {
      const systemConfig = path.join(tempDir("openclaw-git-config-"), "gitconfig");
      vi.stubEnv("GIT_CEILING_DIRECTORIES", undefined);
      vi.stubEnv("GIT_DISCOVERY_ACROSS_FILESYSTEM", undefined);
      vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "0");
      vi.stubEnv("GIT_CONFIG_SYSTEM", systemConfig);
      seedRepo({ "tracked.txt": "base\n" });
      await drainGlobalSingletonLifecycleState("restart");
      const probe = vi.spyOn(worktreeGit, "runGitBytes").mockResolvedValueOnce({
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        code: null,
        signal: "SIGTERM",
        killed: true,
        termination: "timeout",
        timeoutMs: 120_000,
        windowsEncoding: null,
      });
      const readRevision = () =>
        runGitWorkerOperation({
          type: "checkout.revision",
          input: { root: repoRoot, scope: "diff", summaryOnly: true },
        });
      const installationProbes = () =>
        probe.mock.calls
          .flatMap(([, args]) => (args.includes("var") ? args.slice(-1) : []))
          .toSorted();
      expect(await readRevision()).toBeNull();
      expect(probe.mock.calls[0]?.[1]).toContain("var");
      expect(installationProbes()).toEqual(["GIT_ATTR_SYSTEM", "GIT_CONFIG_SYSTEM"]);
      probe.mockClear();
      expect(await readRevision()).not.toBeNull();
      expect(installationProbes()).toEqual(["GIT_ATTR_SYSTEM", "GIT_CONFIG_SYSTEM"]);
      expect((await readDiff({ summaryOnly: true })).files).toEqual([]);
      append("tracked.txt", "edit\n");
      expect(filePaths(await readDiff({ summaryOnly: true }))).toEqual(["tracked.txt"]);
      fs.writeFileSync(systemConfig, '[filter "fixture"]\n  required = false\n');
      expect(await readRevision()).toBeNull();
    },
  );

  it.skipIf(process.platform === "win32")(
    "recovers diff and PR revisions after a Git config error and tracks new system settings",
    async () => {
      const realGit = resolveExecutablePath("git", { cwd: repoRoot, useCache: false })!;
      const installation = tempDir("openclaw-git-installation-");
      const config = path.join(installation, "system.config");
      const globalConfig = path.join(installation, "global.config");
      const excludes = path.join(installation, "system.ignore");
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      fs.writeFileSync(
        path.join(installation, "git"),
        `#!/bin/sh
export PATH=${quote(process.env.PATH ?? "")} GIT_CONFIG_SYSTEM=${quote(config)}
case " $* " in
  *" var GIT_CONFIG_SYSTEM ")
    ${quote(realGit)} -C ${quote(repoRoot)} config --list >/dev/null || exit $?
    printf '%s\\n' "$GIT_CONFIG_SYSTEM"
    ;;
  *" var GIT_ATTR_SYSTEM ") exit 1 ;;
  *) exec ${quote(realGit)} "$@" ;;
esac
`,
        { mode: 0o755 },
      );
      vi.stubEnv("GIT_CEILING_DIRECTORIES", undefined);
      vi.stubEnv("GIT_DISCOVERY_ACROSS_FILESYSTEM", undefined);
      vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
      vi.stubEnv("GIT_CONFIG_SYSTEM", undefined);
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "0");
      vi.stubEnv("PATH", `${installation}${path.delimiter}${process.env.PATH ?? ""}`);
      await drainGlobalSingletonLifecycleState("restart");
      seedRepo({ "tracked.txt": "base\n" });
      const revisions = () =>
        Promise.all(
          (["diff", "context"] as const).map((scope) =>
            runGitWorkerOperation({ type: "checkout.revision", input: { root: repoRoot, scope } }),
          ),
        );
      fs.writeFileSync(globalConfig, "[broken\n");
      expect(await revisions()).toEqual([null, null]);
      fs.writeFileSync(globalConfig, "");
      const recovered = await revisions();
      expect(recovered).toMatchObject([{ key: expect.any(String) }, { key: expect.any(String) }]);
      const reads = vi.spyOn(worktreeGit, "runGitBytes");
      expect(await revisions()).toEqual(recovered);
      expect(reads.mock.calls.some(([, args]) => args.includes("var"))).toBe(false);
      write("system-ignored.txt", "new\n");
      expect(filePaths(await readDiff())).toContain("system-ignored.txt");
      fs.writeFileSync(excludes, "system-ignored.txt\n");
      execFileSync(realGit, ["config", "--file", config, "core.excludesFile", excludes]);
      expect(filePaths(await readDiff())).not.toContain("system-ignored.txt");
    },
  );

  it("keeps tracked and untracked previews under oversized prefixes", async () => {
    const config = `srcPrefix = ${"x".repeat(220_000)}`;

    seedRepo({ "tracked.txt": "before\n" }, "init");
    append(".git/config", `\n[diff]\n ${config}\n`);
    append("tracked.txt", "after\n");
    write("untracked.txt", "new\n");
    const result = await readDiff();
    expect(result.files.map((file) => [file.path, file.additions])).toEqual([
      ["tracked.txt", 1],
      ["untracked.txt", 1],
    ]);
    for (const file of result.files) {
      expect(file.patch).toContain(`+++ b/${file.path}\n`);
      expect(file.truncated).toBeUndefined();
    }
    expect(result.files[0]?.patch).toContain("--- a/tracked.txt\n");
  });

  it("keeps carriage-return header-like content as text in both diff paths", async () => {
    seedRepo({ "tracked.txt": "before\n" }, "init");
    const content =
      "\rBinary files a/x and b/x differ\n\r@@ -0,0 +1,999 @@\n\rdiff --git a/fake b/fake\n\r+++ b/fake\nlast\n";
    append("tracked.txt", content);
    write("untracked.txt", content);
    const result = await readDiff();

    for (const file of result.files) {
      expect(file.additions).toBe(5);
      expect(file.binary).not.toBe(true);
      for (const line of content.split("\n").slice(0, -1)) {
        expect(file.patch).toContain(`+${line}\n`);
      }
    }
    expect(result.additions).toBe(10);
  });

  it.skipIf(process.platform === "win32")(
    "preserves C-escaped and octal filenames in tracked and untracked previews",
    async () => {
      const suffix = '"\\\u0007\b\f\r\v\u0001-café.txt';

      initRepo(repoRoot);
      const trackedPath = `tracked${suffix}`;
      const untrackedPath = `untracked${suffix}`;
      write(trackedPath, "initial\n");
      commitFiles("init");
      append(trackedPath, "later\n");
      write(untrackedPath, "one\ntwo\n");
      const result = await readDiff();
      expect(result.files.map((file) => [file.path, file.additions, file.deletions])).toEqual([
        [trackedPath, 1, 0],
        [untrackedPath, 2, 0],
      ]);
      expect(result.additions).toBe(3);
      expect(result.files[0]?.patch).toContain("+later\n");
      expect(result.files[1]?.patch).toContain("+one\n+two\n");
      expect(result.truncated).toBeUndefined();
    },
  );

  it.each([
    {
      name: "ident contraction",
      attribute: "ident",
      content: Buffer.from(`$Id: ${"x".repeat(150_000)}$\n`),
      normalized: "$Id$\n",
    },
    {
      name: "working-tree encoding",
      attribute: "working-tree-encoding=UTF-16LE",
      content: Buffer.from(`${"A".repeat(60_000)}\n`, "utf16le"),
      normalized: `${"A".repeat(60_000)}\n`,
    },
  ])(
    "keeps fitting untracked previews after $name without extra conversion passes",
    async ({ attribute, content, normalized }) => {
      initRepo(repoRoot);
      write(
        ".git/verbose-filter.mjs",
        'import { appendFileSync } from "node:fs"; appendFileSync(".git/filter-calls", "call\\n"); process.stderr.write("diagnostic\\n".repeat(10_000)); process.stdin.pipe(process.stdout);\n',
      );
      repoGit("config", "filter.verbose.clean", "node .git/verbose-filter.mjs");
      write(".gitattributes", `converted.txt ${attribute} filter=verbose\n`);
      commitFiles("attributes", ".gitattributes");
      write("converted.txt", content);
      const diffArgs = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-index"];
      const native = spawnSync("git", [...diffArgs, "--", "/dev/null", "converted.txt"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      expect(native.status).toBe(1);
      const callsPath = path.join(repoRoot, ".git", "filter-calls");
      const nativeCalls = fs.readFileSync(callsPath, "utf8");
      expect(nativeCalls.length).toBeGreaterThan(0);
      fs.writeFileSync(callsPath, "");
      const result = await readDiff();
      expect(result.files).toHaveLength(1);
      expect(result.files[0]?.additions).toBe(1);
      expect(result.files[0]?.patch?.includes(`+${normalized}`)).toBe(true);
      expect(result.files[0]?.truncated).toBeUndefined();
      expect(fs.readFileSync(callsPath, "utf8")).toBe(nativeCalls);
    },
  );
});
