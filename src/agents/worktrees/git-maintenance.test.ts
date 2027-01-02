import { createCipheriv, createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterAll, afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { AgentSandboxConfig } from "../../config/types.agents-shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as containerEnvironment from "../../infra/container-environment.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../../infra/gateway-state-owner-record.js";
import * as gitExec from "../../infra/git-exec.js";
import { cleanScratch, closeScratchCleanupCursor } from "../../infra/scratch-cleanup.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import * as projectCheckout from "../../projects/project-checkout.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import * as stateLease from "../../state/openclaw-state-lease.js";
import { resolveSandboxConfigForAgent } from "../sandbox/config.js";
import { translateSandboxMountSources } from "../sandbox/docker-mount-source.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../sandbox/shared.js";
import { isSandboxWritableWorktreeSource } from "./checkout-policy.js";
import { WorktreeGcProgress } from "./gc-progress.js";
import { createWorktreeGitMaintenance } from "./git-maintenance.js";
import { runBoundedPackGit } from "./git-pack-consolidation.js";
import { requireGit, requireGitBuffer } from "./git.js";
import { insertRegistryWorktree, updateRegistryWorktree } from "./registry.js";
import { makeWorktreeRecord, useManagedWorktreeTestRepository } from "./service.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    cleanup();
  }),
);
let env: NodeJS.ProcessEnv;
const initRepo = useManagedWorktreeTestRepository();
const git = (repo: string, ...args: string[]) =>
  requireGit(repo, args, {
    env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
    executionIntent: "agent-tool",
  });
let containerGateway: MockInstance<typeof containerEnvironment.isContainerEnvironment>;
beforeEach(() => {
  env = { ...process.env, OPENCLAW_STATE_DIR: tempDirs.make("worktree-pack-state-") };
  setRuntimeConfigSnapshot({});
  containerGateway = vi
    .spyOn(containerEnvironment, "isContainerEnvironment")
    .mockReturnValue(false);
});
afterEach(() => {
  containerGateway.mockRestore();
  clearRuntimeConfigSnapshot();
});

it.skipIf(process.platform !== "linux")("inherits Linux resource limits for Git", async () => {
  const directory = tempDirs.make("worktree-pack-limit-");
  const inheritedLimits = (await fs.readFile("/proc/self/limits", "utf8"))
    .split("\n")
    .filter((line) => /^Max (data size|address space)\s/.test(line));
  expect(inheritedLimits).toHaveLength(2);
  const result = await runBoundedPackGit(
    directory,
    ["-c", "alias.openclaw-probe=!cat /proc/self/limits", "openclaw-probe"],
    { timeoutMs: 10_000 },
  );
  expect(result.code).toBe(0);
  expect(
    result.stdout.split("\n").filter((line) => /^Max (data size|address space)\s/.test(line)),
  ).toEqual(inheritedLimits);
});

async function withLeaseCleanupFailure(error: Error, run: () => Promise<void>) {
  const acquire = stateLease.withOpenClawStateLeaseAsync;
  using lease = vi.spyOn(stateLease, "withOpenClawStateLeaseAsync");
  lease.mockImplementation(async (...args) => {
    const result = await acquire(...args);
    if (args[0].scope === "projects.git-maintenance") {
      throw error;
    }
    return result;
  });
  await run();
}

const graphLockCases = [
  "held",
  "acquired during the pass",
  "acquired during the pass with busy lease cleanup",
  "held with graph updates disabled",
];

it.each(graphLockCases)(
  "keeps loose-object maintenance running with the commit-graph lock %s",
  async (scenario) => {
    const raced = scenario.startsWith("acquired during the pass");
    const prefix = raced && process.platform !== "win32" ? "worktree-graph-\n" : "worktree-graph-";
    const repo = await initRepo(tempDirs.make(prefix));
    await insertRegistryWorktree(env, makeWorktreeRecord(repo, "graph-lock"));
    const disabled = scenario === "held with graph updates disabled";
    await git(repo, "config", "maintenance.commit-graph.auto", disabled ? "0" : "1");
    await git(repo, "config", "maintenance.loose-objects.auto", "1");
    const directory = path.join(repo, ".git/objects/info/commit-graphs");
    await fs.mkdir(directory, { recursive: true });
    const lock = path.join(directory, "commit-graph-chain.lock");
    const holdLock = () => fs.writeFile(lock, "writer", { flag: "wx" });
    const maintain = createWorktreeGitMaintenance(env);
    const progress = new WorktreeGcProgress();
    {
      const execute = gitExec.executeGitCommand;
      using commands = vi.spyOn(gitExec, "executeGitCommand");
      if (raced) {
        commands.mockImplementation(async (cwd, args, options) => {
          if (args[0] === "maintenance") {
            await holdLock();
            return await execute(cwd, args, {
              ...options,
              env: { ...options?.env, GIT_TRACE: "1" },
            });
          }
          return await execute(cwd, args, options);
        });
      } else {
        await holdLock();
      }
      const now = Date.now;
      using clock = vi.spyOn(Date, "now");
      clock.mockImplementation(() => now() - 61 * 60_000);
      const run = () => maintain({ automatic: true, progress });
      if (scenario.endsWith("busy lease cleanup")) {
        await withLeaseCleanupFailure(storageFailure("busy"), run);
      } else {
        await run();
      }
    }
    expect(progress.result).toMatchObject({ deferredCount: raced ? 1 : 0, failedCount: 0 });
    if (raced) {
      expect(progress.result.gitMaintenance?.stage).toBe("throttled");
      expect(progress.result.issues).toHaveLength(1);
      expect(progress.result.issues[0]?.reason).toContain("commit-graph is locked");
    }
    expect(await fs.readFile(lock, "utf8")).toBe("writer");
    const packs = await fs.readdir(path.join(repo, ".git/objects/pack"));
    expect(packs.some((name) => name.endsWith(".pack"))).toBe(true);

    await fs.unlink(lock);
    const next = new WorktreeGcProgress();
    await maintain({ automatic: true, progress: next });
    expect(next.result.issues).toEqual([]);
    expect(next.result.gitMaintenance?.stage).toBe("completed");
    const graphs = await fs.readdir(directory);
    expect(graphs.includes("commit-graph-chain")).toBe(!disabled);
  },
);

it.each([
  { name: "recent lock", hours: 23, auto: "1", updated: false, deferred: 0 },
  { name: "persistent lock", hours: 25, auto: "1", updated: true, deferred: 0 },
  { name: "threshold not reached", hours: 25, auto: "100", updated: false, deferred: 0 },
  { name: "updates disabled", hours: 25, auto: "0", updated: false, deferred: 0 },
  { name: "second lock held", hours: 25, auto: "1", updated: false, deferred: 1 },
])(
  "keeps the chain lock and updates the commit-graph only when due: $name",
  async ({ name, hours, auto, updated, deferred }) => {
    const repo = await initRepo(tempDirs.make("worktree-persistent-graph-lock-"));
    await insertRegistryWorktree(env, makeWorktreeRecord(repo, "persistent-graph-lock"));
    await git(repo, "config", "maintenance.commit-graph.auto", auto);
    await git(repo, "config", "maintenance.loose-objects.auto", "1");
    const info = path.join(repo, ".git/objects/info");
    await fs.mkdir(path.join(info, "commit-graphs"), { recursive: true });
    const lock = path.join(info, "commit-graphs/commit-graph-chain.lock");
    await fs.writeFile(lock, "", { mode: 0o444 });
    const lockedAt = new Date(Date.now() - hours * 60 * 60_000);
    await fs.utimes(lock, lockedAt, lockedAt);
    const { ino, mtimeMs } = await fs.stat(lock);
    if (name === "second lock held") {
      await fs.writeFile(path.join(info, "commit-graph.lock"), "");
    }

    const progress = new WorktreeGcProgress();
    await createWorktreeGitMaintenance(env)({ automatic: true, progress });

    expect(progress.result).toMatchObject({ deferredCount: deferred, failedCount: 0 });
    expect(await fs.stat(lock)).toMatchObject({ ino, mtimeMs });
    expect((await fs.readdir(info)).includes("commit-graph")).toBe(updated);
    const packs = await fs.readdir(path.join(repo, ".git/objects/pack"));
    expect(packs.some((file) => file.endsWith(".pack"))).toBe(true);
    if (updated) {
      await git(repo, "commit-graph", "verify");
    }
  },
);

it("keeps a directory blocking the commit-graph lock visible as a failure", async () => {
  const repo = await initRepo(tempDirs.make("worktree-invalid-graph-lock-"));
  await insertRegistryWorktree(env, makeWorktreeRecord(repo, "invalid-graph-lock"));
  await git(repo, "config", "maintenance.commit-graph.auto", "1");
  const lock = path.join(repo, ".git/objects/info/commit-graphs/commit-graph-chain.lock");
  await fs.mkdir(lock, { recursive: true });
  const progress = new WorktreeGcProgress();
  await createWorktreeGitMaintenance(env)({ progress });
  expect(progress.result).toMatchObject({ failedCount: 1, deferredCount: 0 });
  expect((await fs.stat(lock)).isDirectory()).toBe(true);
});

const lockCases = [
  { failure: "busy", deferred: true },
  { failure: "ambiguous", deferred: false },
  { failure: "combined", deferred: false },
  { failure: "untyped", deferred: false },
];

function storageFailure(failure: string) {
  if (failure === "pending admission") {
    return new StateDatabaseAdmissionPendingError("state.sqlite", "admission pending");
  }
  if (failure === "offline maintenance" || failure === "combined maintenance") {
    const busy = new StateDatabaseOfflineMaintenanceError("state.sqlite", "offline maintenance");
    return failure === "combined maintenance" ? new AggregateError([busy]) : busy;
  }
  const error =
    failure === "ambiguous"
      ? new SqliteWorkerError("database is locked", "outcome-unknown")
      : failure === "combined"
        ? new AggregateError([new Error("cleanup failed")], "database is locked")
        : new Error("database is locked");
  if (failure !== "untyped") {
    Object.assign(error, { errcode: 5 });
  }
  return error;
}

it.each(lockCases)("handles $failure during pack preparation", async ({ failure, deferred }) => {
  const repo = await initRepo(tempDirs.make("worktree-pack-busy-"));
  await insertRegistryWorktree(env, makeWorktreeRecord(repo, "pack-busy"));
  await requireGit(repo, ["pack-objects", "--revs", path.join(repo, ".git/objects/pack/pack")], {
    input: "HEAD\n",
  });
  const error = storageFailure(failure);
  const maintain = createWorktreeGitMaintenance(env);
  const first = new WorktreeGcProgress();
  using lifecycle = vi
    .spyOn(projectCheckout, "withProjectCheckoutLifecycle")
    .mockRejectedValueOnce(error);
  await maintain({ automatic: true, progress: first });
  expect(lifecycle).toHaveBeenCalledTimes(1);
  expect(lifecycle.mock.calls[0]?.[1].operation).toBe("worktree.maintenance.index");
  expect(first.result).toMatchObject(
    deferred
      ? { failedCount: 0, deferredCount: 1, gitMaintenance: { stage: "throttled" } }
      : { failedCount: 1, deferredCount: 0, gitMaintenance: { stage: "suspended" } },
  );
  const next = new WorktreeGcProgress();
  await maintain({ automatic: true, progress: next });
  expect(lifecycle).toHaveBeenCalledTimes(deferred ? 2 : 1);
  expect(next.result.gitMaintenance?.stage).toBe(deferred ? "completed" : "suspended");
});

it.each([
  ...lockCases,
  { failure: "pending admission", deferred: true },
  { failure: "offline maintenance", deferred: true },
  { failure: "combined maintenance", deferred: false },
  { failure: "checkpoint", deferred: false },
  { failure: "full pass", deferred: true },
])(
  "handles $failure storage failure at Git maintenance completion",
  async ({ failure, deferred }) => {
    const repo = await initRepo(tempDirs.make("worktree-maintenance-cleanup-"));
    await insertRegistryWorktree(env, makeWorktreeRecord(repo, "cleanup"));
    const maintain = createWorktreeGitMaintenance(env);
    if (failure !== "full pass") {
      const warm = new WorktreeGcProgress();
      await maintain({ automatic: true, progress: warm });
      expect(warm.result.gitMaintenance?.stage).toBe("completed");
    }
    const error = storageFailure(failure);
    const first = new WorktreeGcProgress();
    await withLeaseCleanupFailure(error, async () => {
      await maintain({
        automatic: true,
        checkBacklog: true,
        progress: first,
        checkpoint: async ({ gitMaintenance }) => {
          if (failure === "checkpoint" && gitMaintenance?.stage === "completed") {
            throw error;
          }
        },
      });
    });
    expect(first.result).toMatchObject(
      deferred
        ? { failedCount: 0, deferredCount: 1, gitMaintenance: { stage: "throttled" } }
        : { failedCount: 1, deferredCount: 0, gitMaintenance: { stage: "suspended" } },
    );
    if (deferred) {
      expect(first.result.issues[0]?.reason).toBe(
        "Git maintenance finished. The state database was busy while finalizing the lease. Maintenance will retry automatically.",
      );
      const scheduled = new WorktreeGcProgress();
      await maintain({ automatic: true, progress: scheduled });
      expect(scheduled.result.gitMaintenance?.stage).toBe("throttled");
    }
    const next = new WorktreeGcProgress();
    await maintain({ automatic: true, checkBacklog: true, progress: next });
    expect(next.result.gitMaintenance?.stage).toBe(deferred ? "completed" : "suspended");
  },
);

it("folds the small promisor tail before large history packs", async () => {
  const repo = await initRepo(tempDirs.make("worktree-small-tail-"));
  await insertRegistryWorktree(env, makeWorktreeRecord(repo, "small-tail"));
  const directory = path.join(repo, ".git/objects/pack");
  const history: string[] = [];
  const tail: string[] = [];
  for (const [index, size] of [
    ...[8, 10, 18, 22].map((units) => units * 16 * 1024),
    ...Array<number>(107).fill(256),
  ].entries()) {
    const nonce = Buffer.alloc(16);
    nonce.writeUInt32LE(index);
    const contents = createCipheriv("aes-256-ctr", Buffer.alloc(32), nonce).update(
      Buffer.alloc(size),
    );
    const oid = await requireGit(repo, ["hash-object", "-w", "--stdin"], { input: contents });
    const hash = await requireGit(repo, ["pack-objects", path.join(directory, "pack")], {
      input: `${oid}\n`,
    });
    await fs.writeFile(path.join(directory, `pack-${hash}.promisor`), "");
    (index < 4 ? history : tail).push(`pack-${hash}.pack`);
  }
  await git(repo, "prune-packed");
  const objects = await git(repo, "cat-file", "--batch-all-objects", "--batch-check");
  const stat = fs.stat;
  const bytes = async (names: string[]) =>
    (
      await Promise.all(names.map(async (name) => (await stat(path.join(directory, name))).size))
    ).reduce((sum, size) => sum + size, 0);
  const inputBytes = await bytes(tail);
  using sizes = vi.spyOn(fs, "stat");
  sizes.mockImplementation(async (...args) => {
    const result = await stat(...args);
    if (result && String(args[0]).startsWith(directory) && String(args[0]).endsWith(".pack")) {
      result.size = Number(result.size) * 4096;
    }
    return result;
  });
  using clock = vi.spyOn(performance, "now");
  clock.mockReturnValue(0);
  const progress = new WorktreeGcProgress();
  await createWorktreeGitMaintenance(env)({ progress });
  expect(progress.result.issues).toEqual([]);
  const remaining = (await fs.readdir(directory)).filter((name) => name.endsWith(".pack"));
  expect(history.every((name) => remaining.includes(name))).toBe(true);
  expect(tail.some((name) => remaining.includes(name))).toBe(false);
  const outputs = remaining.filter((name) => !history.includes(name));
  expect(outputs).toHaveLength(1);
  expect(await bytes(outputs)).toBeLessThanOrEqual(inputBytes);
  expect(await git(repo, "cat-file", "--batch-all-objects", "--batch-check")).toBe(objects);
  await git(repo, "fsck", "--full", "--no-dangling");
});

it.each([
  { promisor: false, depth: 50 },
  { promisor: true, depth: 50 },
  { promisor: false, depth: 256 },
  { promisor: true, depth: 256 },
])(
  "keeps delta-heavy merges within their input bytes (promisor=$promisor, depth=$depth)",
  async ({ promisor, depth }) => {
    const root = tempDirs.make("worktree-delta-packs-");
    const repo = await initRepo(root);
    await insertRegistryWorktree(env, makeWorktreeRecord(repo, "delta-packs"));
    await git(repo, "repack", "-ad");
    const directory = path.join(repo, ".git/objects/pack");
    const kept = (await fs.readdir(directory)).find((name) => name.endsWith(".pack"))!;
    await fs.writeFile(path.join(directory, kept.replace(/\.pack$/, ".keep")), "");
    await fs.link(path.join(directory, kept), path.join(root, "shared.pack"));
    const keptStat = await fs.stat(path.join(directory, kept));
    const selected = [];
    for (let pack = 0; pack < 2; pack++) {
      const nonce = Buffer.alloc(16, pack);
      const payload = createCipheriv("aes-256-ctr", Buffer.alloc(32), nonce).update(
        Buffer.alloc(1024),
      );
      const commands = [];
      for (let revision = 0; revision < 1024; revision++) {
        const bytes = Buffer.from(payload);
        bytes.writeUInt32LE(revision);
        commands.push(Buffer.from("blob\ndata 1024\n"), bytes, Buffer.from("\n"));
      }
      const before = new Set(await fs.readdir(directory));
      await requireGit(
        repo,
        ["-c", "fastimport.unpackLimit=0", "fast-import", `--depth=${depth}`, "--quiet"],
        {
          input: Buffer.concat(commands),
        },
      );
      const name = (await fs.readdir(directory)).find(
        (file) => !before.has(file) && file.endsWith(".pack"),
      )!;
      if (promisor) {
        await fs.writeFile(path.join(directory, name.replace(/\.pack$/, ".promisor")), "");
      }
      selected.push({ name, size: (await fs.stat(path.join(directory, name))).size });
    }
    const objectsBefore = await git(repo, "cat-file", "--batch-all-objects", "--batch-check");
    const progress = new WorktreeGcProgress();
    await createWorktreeGitMaintenance(env)({ progress });
    expect(progress.result.issues).toEqual([]);
    const remaining = await fs.readdir(directory);
    const outputs = remaining.filter((name) => name.endsWith(".pack") && name !== kept);
    const rejected = depth > 50;
    expect(outputs).toHaveLength(rejected ? 2 : 1);
    expect(selected.every(({ name }) => remaining.includes(name))).toBe(rejected);
    const written = (
      await Promise.all(
        outputs.map(async (name) => (await fs.stat(path.join(directory, name))).size),
      )
    ).reduce((sum, size) => sum + size, 0);
    const retired = selected.reduce((sum, pack) => sum + pack.size, 0);
    expect(written / retired).toBeLessThanOrEqual(1);
    expect(remaining.some((name) => name.startsWith(".tmp-") || name.startsWith("tmp_"))).toBe(
      false,
    );
    expect(remaining.filter((name) => name.endsWith(".promisor"))).toHaveLength(
      promisor ? outputs.length : 0,
    );
    const { ino, nlink, size } = await fs.stat(path.join(directory, kept));
    expect({ ino, nlink, size }).toEqual({
      ino: keptStat.ino,
      nlink: keptStat.nlink,
      size: keptStat.size,
    });
    expect(await git(repo, "cat-file", "--batch-all-objects", "--batch-check")).toBe(objectsBefore);
    await git(repo, "fsck", "--full", "--no-dangling");
  },
);

it("keeps packs intact until a source is eligible for maintenance", async () => {
  const writableRoot = tempDirs.make("worktree-sandbox-rw-");
  const readOnlyRoot = tempDirs.make("worktree-sandbox-ro-");
  const bindRoot = tempDirs.make("worktree-sandbox-bind-");
  const writable = await initRepo(writableRoot);
  const readOnly = await initRepo(readOnlyRoot);
  const bound = await initRepo(bindRoot);
  const unrelated = await initRepo(tempDirs.make("worktree-unrelated-"));
  const retainedRoot = tempDirs.make("worktree-sandbox-off-");
  const retained = await initRepo(retainedRoot);
  const readerScratchRoot = tempDirs.make("worktree-sandbox-ro-root-");
  const readerScratch = await initRepo(readerScratchRoot);
  const isolatedRoot = tempDirs.make("worktree-sandbox-none-root-");
  const isolated = await initRepo(path.join(isolatedRoot, `workspace-${"a".repeat(32)}`));
  const isolatedSibling = await initRepo(path.join(isolatedRoot, "project"));
  const protectedSkill = await initRepo(path.join(writableRoot, "skills", "tool"));
  const hidden = await initRepo(path.join(writableRoot, "data", "app"));
  const referenceRoot = tempDirs.make("worktree-sandbox-reference-");
  const droppedBindRoot = tempDirs.make("worktree-sandbox-dropped-bind-");
  const droppedBind = await initRepo(droppedBindRoot);
  const isolatedSkillBindRoot = tempDirs.make("worktree-sandbox-none-skill-bind-");
  const isolatedSkillBind = await initRepo(isolatedSkillBindRoot);
  const freshWorkspaceRoot = tempDirs.make("worktree-sandbox-fresh-rw-");
  const freshSkillBindRoot = tempDirs.make("worktree-sandbox-fresh-skill-bind-");
  const freshSkillBind = await initRepo(freshSkillBindRoot);
  const sharedRoot = await fs.realpath(tempDirs.make("worktree-sandbox-shared-root-"));
  const sharedReaderWorkspace = tempDirs.make("worktree-sandbox-shared-reader-");
  const sharedIsolatedWorkspace = tempDirs.make("worktree-sandbox-shared-isolated-");
  const sharedLayout = (agentId: string, workspaceAccess: "ro" | "none", workspaceDir: string) =>
    resolveSandboxWorkspaceLayoutPaths({
      cfg: { scope: "agent", workspaceAccess, workspaceRoot: sharedRoot },
      rawSessionKey: "",
      agentId,
      workspaceDir,
    }).sandboxWorkspaceDir;
  const sharedReaderOwned = await initRepo(
    sharedLayout("shared-reader", "ro", sharedReaderWorkspace),
  );
  const sharedIsolatedOwned = await initRepo(
    sharedLayout("shared-isolated", "none", sharedIsolatedWorkspace),
  );
  const sharedUnknown = await initRepo(path.join(sharedRoot, `workspace-${"b".repeat(32)}`));
  const remoteRoot = tempDirs.make("worktree-sandbox-ssh-");
  const remote = await initRepo(remoteRoot);
  const config = {
    agents: {
      entries: {
        main: {
          workspace: writableRoot,
          sandbox: {
            mode: "all" as const,
            workspaceAccess: "rw" as const,
            docker: {
              binds: [
                `${referenceRoot}:/workspace/data:ro`,
                `${droppedBindRoot}:/workspace/skills:rw`,
              ],
            },
          },
        },
        reader: {
          workspace: readOnlyRoot,
          sandbox: {
            mode: "all" as const,
            workspaceAccess: "ro" as const,
            workspaceRoot: readerScratchRoot,
            docker: { binds: [`${bindRoot}:/source:rw`, `${readOnlyRoot}:/reference:ro`] },
          },
        },
        host: {
          workspace: retainedRoot,
          sandbox: {
            mode: "off" as const,
            workspaceAccess: "rw" as const,
            workspaceRoot: retainedRoot,
            ssh: { workspaceRoot: "relative/inactive" },
          },
        },
        fresh: {
          workspace: freshWorkspaceRoot,
          sandbox: {
            mode: "all" as const,
            workspaceAccess: "rw" as const,
            docker: { binds: [`${freshSkillBindRoot}:/workspace/skills:rw`] },
          },
        },
        isolated: {
          sandbox: {
            mode: "all" as const,
            workspaceAccess: "none" as const,
            workspaceRoot: isolatedRoot,
            docker: { binds: [`${isolatedSkillBindRoot}:/workspace/skills:rw`] },
          },
        },
        "shared-reader": {
          workspace: sharedReaderWorkspace,
          sandbox: {
            mode: "all" as const,
            scope: "agent" as const,
            workspaceAccess: "ro" as const,
            workspaceRoot: sharedRoot,
          },
        },
        "shared-isolated": {
          workspace: sharedIsolatedWorkspace,
          sandbox: {
            mode: "all" as const,
            scope: "agent" as const,
            workspaceAccess: "none" as const,
            workspaceRoot: sharedRoot,
          },
        },
        remote: {
          workspace: remoteRoot,
          sandbox: {
            mode: "all" as const,
            backend: "ssh",
            workspaceAccess: "rw" as const,
            docker: { binds: [`${remoteRoot}:/source:rw`] },
            ssh: { workspaceRoot: "relative/remote" },
          },
        },
      },
    },
  };
  const repos = {
    writable,
    readOnly,
    bound,
    unrelated,
    retained,
    remote,
    readerScratch,
    isolated,
    isolatedSibling,
    protectedSkill,
    hidden,
    droppedBind,
    isolatedSkillBind,
    freshSkillBind,
    sharedReaderOwned,
    sharedIsolatedOwned,
    sharedUnknown,
  };
  for (const [name, repo] of Object.entries(repos)) {
    await insertRegistryWorktree(env, makeWorktreeRecord(repo, name));
    for (let sequence = 0; sequence < 3; sequence++) {
      const oid = await requireGit(repo, ["hash-object", "-w", "--stdin"], {
        input: `${name} ${sequence}\n`,
      });
      await requireGit(repo, ["pack-objects", path.join(repo, ".git/objects/pack/pack")], {
        input: `${oid}\n`,
      });
    }
    await git(repo, "prune-packed");
  }
  const packs = async (repo: string) =>
    (await fs.readdir(path.join(repo, ".git/objects/pack"))).filter((name) =>
      name.endsWith(".pack"),
    ).length;
  const before = Object.fromEntries(
    await Promise.all(Object.entries(repos).map(async ([name, repo]) => [name, await packs(repo)])),
  );

  expect(() => resolveSandboxConfigForAgent(config, "remote")).toThrow(
    "Sandbox SSH workspaceRoot must be an absolute POSIX path",
  );
  using clock = vi.spyOn(performance, "now");
  clock.mockReturnValue(0);
  const automatic = new WorktreeGcProgress();
  let current: OpenClawConfig = config;
  const maintain = createWorktreeGitMaintenance(env, () => current);
  await maintain({ automatic: true, progress: automatic });

  expect(automatic.result.issues.toSorted((a, b) => a.id!.localeCompare(b.id!))).toEqual(
    [bound, writable, isolated, sharedIsolatedOwned, sharedUnknown].toSorted().map((id) => ({
      id,
      stage: "git-maintenance",
      outcome: "deferred",
      reason: expect.stringContaining("a sandbox can write"),
    })),
  );
  expect(await packs(writable)).toBe(before.writable);
  expect(await packs(bound)).toBe(before.bound);
  expect(await packs(readOnly)).toBeLessThan(before.readOnly);
  expect(await packs(unrelated)).toBeLessThan(before.unrelated);
  expect(await packs(retained)).toBeLessThan(before.retained);
  expect(await packs(remote)).toBeLessThan(before.remote);
  expect(await packs(readerScratch)).toBeLessThan(before.readerScratch);
  expect(await packs(isolated)).toBe(before.isolated);
  expect(await packs(isolatedSibling)).toBeLessThan(before.isolatedSibling);
  expect(await packs(protectedSkill)).toBeLessThan(before.protectedSkill);
  expect(await packs(hidden)).toBeLessThan(before.hidden);
  expect(await packs(droppedBind)).toBeLessThan(before.droppedBind);
  expect(await packs(isolatedSkillBind)).toBeLessThan(before.isolatedSkillBind);
  expect(await packs(freshSkillBind)).toBeLessThan(before.freshSkillBind);
  expect(await packs(sharedReaderOwned)).toBeLessThan(before.sharedReaderOwned);
  expect(await packs(sharedIsolatedOwned)).toBe(before.sharedIsolatedOwned);
  expect(await packs(sharedUnknown)).toBe(before.sharedUnknown);

  for (const params of [{}, { retryDeferred: true }]) {
    const progress = new WorktreeGcProgress();
    await maintain({ ...params, progress });
    expect(progress.result.issues.map(({ id }) => id)).toEqual(
      automatic.result.issues.map(({ id }) => id),
    );
    expect(await packs(writable)).toBe(before.writable);
    expect(await packs(bound)).toBe(before.bound);
  }
  current = {};
  const retry = new WorktreeGcProgress();
  await maintain({ retryDeferred: true, progress: retry });
  expect(retry.result.issues).toEqual([]);
  expect(await packs(writable)).toBeLessThan(before.writable);
  expect(await packs(bound)).toBeLessThan(before.bound);
});

it("respects nested read-only mounts on custom binds for required sandboxes even with mode off", async () => {
  const root = tempDirs.make("worktree-required-bind-");
  const writable = await initRepo(path.join(root, "writable"));
  const readOnly = await initRepo(path.join(root, "read-only"));
  const workspace = await initRepo(tempDirs.make("worktree-required-workspace-"));
  const config: OpenClawConfig = {
    agents: {
      entries: {
        main: {
          workspace,
          sandbox: {
            mode: "off",
            workspaceAccess: "rw",
            docker: { binds: [`${root}:/projects:rw`, `${readOnly}:/projects/read-only/repo:ro`] },
          },
        },
      },
    },
  };
  const classify = (repoRoot: string) => isSandboxWritableWorktreeSource({ repoRoot }, config, env);
  expect(await classify(writable)).toBe("writable");
  expect(await classify(readOnly)).toBe(false);
  expect(await classify(workspace)).toBe(false);
});

it("uses configured nested read-only mounts but not inherited Gateway binds for background eligibility", async () => {
  const workspace = await fs.realpath(tempDirs.make("worktree-sandbox-nested-ro-"));
  const configured = await initRepo(path.join(workspace, "configured"));
  const inherited = await initRepo(path.join(workspace, "inherited"));
  const sibling = await initRepo(path.join(workspace, "sibling"));
  const config = {
    agents: {
      entries: {
        main: {
          workspace,
          sandbox: {
            mode: "all" as const,
            workspaceAccess: "rw" as const,
            docker: { binds: [`${path.join(workspace, "configured")}:/workspace/configured:ro`] },
          },
        },
      },
    },
  };
  const writable = (repoRoot: string) => isSandboxWritableWorktreeSource({ repoRoot }, config, env);

  expect(await writable(configured)).toBe(false);
  expect(await writable(sibling)).toBe("writable");
  expect(await writable(inherited)).toBe("writable");
  expect(await isSandboxWritableWorktreeSource({ repoRoot: inherited }, {}, env)).toBe(false);

  // Pure launch projection with a fixture Gateway mount table, not a live Docker daemon.
  expect(
    translateSandboxMountSources({
      source: workspace,
      containerPath: "/workspace",
      allowedRoots: [workspace],
      mounts: [
        { type: "bind", source: "/host/projects", destination: workspace, writable: true },
        {
          type: "bind",
          source: "/host/reference",
          destination: path.join(workspace, "inherited"),
          writable: false,
        },
      ],
      readOnly: false,
      shadowedTargets: [],
    }),
  ).toEqual([
    { hostPath: "/host/projects", containerPath: "/workspace", readOnly: false },
    { hostPath: "/host/reference", containerPath: "/workspace/inherited", readOnly: true },
  ]);
});

it("defers maintenance for unmapped writable Docker binds in a containerized Gateway", async () => {
  const workspace = await fs.realpath(tempDirs.make("worktree-container-binds-"));
  const sibling = await initRepo(path.join(workspace, "sibling"));
  const configured = await initRepo(path.join(workspace, "configured"));
  const unrelated = await initRepo(tempDirs.make("worktree-container-unrelated-"));
  const agent = (sandbox: AgentSandboxConfig): OpenClawConfig => ({
    agents: {
      entries: {
        main: { workspace, sandbox: { mode: "all", workspaceAccess: "rw", ...sandbox } },
      },
    },
  });
  const hostBind = agent({ docker: { binds: [`${unrelated}:/data:rw`] } });
  const readOnlyOrMasked = agent({
    docker: {
      binds: [
        `${path.join(workspace, "configured")}:/workspace/configured:ro`,
        "/srv/team/data:/data:rw",
      ],
      tmpfs: ["/data"],
    },
  });
  const remoteOnly: OpenClawConfig = {
    agents: {
      entries: {
        remote: {
          workspace,
          sandbox: { mode: "all", backend: "ssh", docker: { binds: ["/srv/team/app:/app:rw"] } },
        },
      },
    },
  };
  const classify = (repoRoot: string, config: OpenClawConfig) =>
    isSandboxWritableWorktreeSource({ repoRoot }, config, env);
  const dockerHostBind = agent({ docker: { binds: ["/srv/team/app:/app:rw"] } });
  expect(await classify(unrelated, dockerHostBind)).toBe(false);
  containerGateway.mockReturnValue(true);
  expect(await classify(unrelated, dockerHostBind)).toBe("unmapped-bind");
  containerGateway.mockReturnValue(false);
  expect(await classify(unrelated, hostBind)).toBe("writable");
  expect(await classify(configured, readOnlyOrMasked)).toBe(false);

  containerGateway.mockReturnValue(true);
  expect(await classify(sibling, hostBind)).toBe("writable");
  expect(await classify(unrelated, hostBind)).toBe("unmapped-bind");
  expect(await classify(configured, hostBind)).toBe("writable");
  expect(await classify(sibling, readOnlyOrMasked)).toBe("writable");
  expect(await classify(configured, readOnlyOrMasked)).toBe(false);
  expect(await classify(unrelated, readOnlyOrMasked)).toBe(false);
  expect(await classify(unrelated, remoteOnly)).toBe(false);
  const drafts = path.join(workspace, "drafts");
  expect(
    await classify(
      unrelated,
      agent({ backend: "podman", docker: { binds: [`${drafts}:/drafts:rw`] } }),
    ),
  ).toBe(false);
  expect(
    await classify(
      unrelated,
      agent({ backend: "podman", docker: { binds: [`${unrelated}:/data:rw`] } }),
    ),
  ).toBe("writable");

  await insertRegistryWorktree(env, makeWorktreeRecord(unrelated, "container-bind"));
  const maintain = createWorktreeGitMaintenance(env, () => hostBind);
  using commands = vi.spyOn(gitExec, "executeGitCommand");
  for (const params of [{ automatic: true }, {}, { retryDeferred: true }]) {
    const progress = new WorktreeGcProgress();
    await maintain({ ...params, progress });
    expect(progress.result.issues).toEqual([
      {
        id: unrelated,
        stage: "git-maintenance",
        outcome: "deferred",
        reason: expect.stringContaining("writable Docker bind"),
      },
    ]);
  }
  expect(commands).not.toHaveBeenCalled();
});

it("defers maintenance when the mount policy is unavailable or Git metadata cannot be resolved", async () => {
  const repo = await initRepo(tempDirs.make("worktree-policy-"));
  const unknown = tempDirs.make("worktree-unknown-metadata-");
  await insertRegistryWorktree(env, makeWorktreeRecord(unknown, "unknown"));
  await insertRegistryWorktree(env, makeWorktreeRecord(repo, "eligible"));
  let available = false;
  const maintain = createWorktreeGitMaintenance(env, () => {
    if (!available) {
      throw new Error("config unavailable");
    }
    return {};
  });
  using commands = vi.spyOn(gitExec, "executeGitCommand");
  const progress = new WorktreeGcProgress();
  await maintain({ automatic: true, progress });
  expect(progress.result).toMatchObject({ deferredCount: 2, failedCount: 0 });
  expect(commands).not.toHaveBeenCalled();

  available = true;
  const retry = new WorktreeGcProgress();
  await maintain({ retryDeferred: true, progress: retry });
  expect(retry.result.gitMaintenance).toMatchObject({ repoRoot: repo, stage: "completed" });
  expect(retry.result.issues).toEqual([
    {
      id: unknown,
      stage: "git-maintenance",
      outcome: "deferred",
      reason: expect.stringMatching(/missing objects.*isolated.*trusted source/i),
    },
  ]);
  expect(commands.mock.calls.map(([cwd]) => cwd)).not.toContain(unknown);
});

it("includes effective browser mounts and separate Git metadata in background eligibility", async () => {
  const workspace = await fs.realpath(tempDirs.make("worktree-browser-ws-"));
  const project = await initRepo(tempDirs.make("worktree-browser-project-"));
  const agent = (
    sandbox: AgentSandboxConfig,
    browserTool: "allow" | "deny" = "allow",
  ): OpenClawConfig => ({
    tools: { sandbox: { tools: browserTool === "allow" ? { alsoAllow: ["browser"] } : {} } },
    agents: {
      entries: {
        main: { workspace, sandbox: { mode: "all", workspaceAccess: "ro", ...sandbox } },
      },
    },
  });
  const browser = (mode: "rw" | "ro", extra: Record<string, unknown> = {}) => ({
    enabled: true,
    binds: [`${project}:/project:${mode}`],
    ...extra,
  });
  const classify = (repoRoot: string, config: OpenClawConfig) =>
    isSandboxWritableWorktreeSource({ repoRoot }, config, env);

  expect(await classify(project, agent({ browser: browser("rw") }))).toBe("writable");
  expect(await classify(project, agent({}))).toBe(false);
  expect(await classify(project, agent({ browser: { ...browser("rw"), enabled: false } }))).toBe(
    false,
  );
  expect(await classify(project, agent({ browser: browser("rw") }, "deny"))).toBe(false);
  expect(await classify(project, agent({ backend: "podman", browser: browser("rw") }))).toBe(false);
  expect(await classify(project, agent({ browser: browser("ro") }))).toBe(false);
  expect(await classify(project, agent({ browser: browser("rw", { network: "none" }) }))).toBe(
    false,
  );
  expect(
    await classify(
      project,
      agent({ docker: { binds: [`${project}:/project:rw`] }, browser: browser("ro") }),
    ),
  ).toBe("writable");

  const separated = async (metadataRoot: string, name: string) => {
    const checkout = path.join(tempDirs.make(`worktree-separate-${name}-`), "checkout");
    await fs.mkdir(checkout);
    await requireGit(checkout, [
      "init",
      "-q",
      "-b",
      "main",
      `--separate-git-dir=${path.join(metadataRoot, `${name}.git`)}`,
    ]);
    return checkout;
  };
  const rwWorkspace = agent({ workspaceAccess: "rw" });
  const metadataInside = await separated(workspace, "inside");
  const metadataOutside = await separated(tempDirs.make("worktree-separate-meta-"), "outside");
  expect(await classify(metadataInside, rwWorkspace)).toBe("writable");
  expect(await classify(metadataOutside, rwWorkspace)).toBe(false);
  expect(await classify(metadataInside, agent({}))).toBe(false);
});

it("preserves shared packs across local clones and stops rewriting private packs", async () => {
  const root = tempDirs.make("worktree-hardlinked-packs-");
  const source = await initRepo(root);
  const payload = createCipheriv("aes-256-ctr", Buffer.alloc(32), Buffer.alloc(16)).update(
    Buffer.alloc(128 * 1024),
  );
  const addPack = async (repo: string, sequence: number) => {
    payload.writeUInt32LE(sequence);
    const oid = await requireGit(repo, ["hash-object", "-w", "--stdin"], { input: payload });
    await requireGit(repo, ["pack-objects", path.join(repo, ".git/objects/pack/pack")], {
      input: `${oid}\n`,
    });
    await git(repo, "prune-packed");
    return oid;
  };
  const inventory = async (repo: string) => {
    const directory = path.join(repo, ".git/objects/pack");
    return Promise.all(
      (await fs.readdir(directory))
        .filter((name) => name.endsWith(".pack"))
        .toSorted()
        .map(async (name) => {
          const { ino, size, nlink } = await fs.stat(path.join(directory, name));
          return { name, ino, size, nlink };
        }),
    );
  };
  const objects = [];
  for (let i = 0; i < 4; i++) {
    objects.push(await addPack(source, i));
  }
  const clones = [];
  for (let i = 0; i < 3; i++) {
    const clone = path.join(root, `clone-${i}`);
    await requireGit(root, ["clone", "--local", "--no-checkout", source, clone]);
    await insertRegistryWorktree(env, makeWorktreeRecord(clone, `hardlinks-${i}`));
    clones.push(clone);
  }
  const shared = await inventory(source);
  expect(shared.every((pack) => pack.nlink === 4)).toBe(true);
  const rows = [];
  for (let cycle = 0; cycle < 6; cycle++) {
    if (cycle === 2) {
      objects.push(await addPack(clones[0]!, 4), await addPack(clones[0]!, 5));
    }
    const before = await inventory(clones[0]!);
    const progress = new WorktreeGcProgress();
    await createWorktreeGitMaintenance(env)({ progress });
    expect(progress.result.issues).toEqual([]);
    const after = await inventory(clones[0]!);
    rows.push(after.filter((pack) => !before.some((old) => old.name === pack.name)).length);
    for (const repo of [source, ...clones]) {
      const packs = await inventory(repo);
      expect(packs.filter((pack) => pack.nlink > 1)).toEqual(shared);
    }
  }
  expect(rows).toEqual([0, 0, 1, 0, 0, 0]);
  expect(
    await requireGit(clones[0]!, ["cat-file", "--batch-check=%(objecttype)"], {
      input: `${objects.join("\n")}\n`,
    }),
  ).toBe(objects.map(() => "blob").join("\n"));

  const scratch = path.join(root, ".openclaw/tmp");
  await fs.mkdir(scratch, { recursive: true });
  for (const [index, clone] of clones.entries()) {
    await fs.rename(clone, path.join(scratch, `landing-${index}`));
    await updateRegistryWorktree(env, `hardlinks-${index}`, { removedAt: Date.now() });
  }
  const cursor = {};
  try {
    const expired = await cleanScratch({
      targets: [{ root, kind: "checkout", isLive: () => false }],
      now: Date.now() + 25 * 60 * 60_000,
      cursor,
      assertCurrent() {},
      pause: async () => {},
    });
    expect(expired).toMatchObject({ entriesRemoved: 3, errors: [] });
  } finally {
    await closeScratchCleanupCursor(cursor);
  }
  expect((await inventory(source)).every((pack) => pack.nlink === 1)).toBe(true);
  await insertRegistryWorktree(env, makeWorktreeRecord(source, "released-base"));
  await createWorktreeGitMaintenance(env)({ progress: new WorktreeGcProgress() });
  expect(await inventory(source)).toHaveLength(1);
});

it.each([false, true])(
  "drains a fetch wave before converging overlapping history packs (promisor=%s)",
  async (promisor) => {
    const repo = await initRepo(tempDirs.make("worktree-geometric-packs-"));
    await insertRegistryWorktree(env, makeWorktreeRecord(repo, `geometry-${promisor}`));
    const directory = path.join(repo, ".git", "objects", "pack");
    const payload = createCipheriv("aes-256-ctr", Buffer.alloc(32), Buffer.alloc(16)).update(
      Buffer.alloc(32 * 4096),
    );
    const objects: string[] = [];
    const blob = async (contents: Buffer) => {
      const oid = await requireGit(repo, ["hash-object", "-w", "--stdin"], { input: contents });
      objects.push(oid);
      return oid;
    };
    const pack = async (oids: string[]) => {
      const hash = await requireGit(
        repo,
        ["pack-objects", "--window=0", path.join(directory, "pack")],
        { input: `${oids.join("\n")}\n` },
      );
      if (promisor) {
        await fs.writeFile(path.join(directory, `pack-${hash}.promisor`), "");
      }
    };
    const stat = fs.stat;
    const inventory = async () =>
      Promise.all(
        (await fs.readdir(directory))
          .filter((name) => name.endsWith(".pack"))
          .map(async (name) => [name, (await stat(path.join(directory, name))).size] as const),
      );
    const base = [];
    for (let i = 0; i < 32; i++) {
      base.push(await blob(payload.subarray(i * 4096, (i + 1) * 4096)));
    }
    await pack(base);
    for (let i = 0; i < 6; i++) {
      await pack([...base, await blob(Buffer.from(`history-${i}`))]);
    }
    using sizes = vi.spyOn(fs, "stat");
    sizes.mockImplementation(async (...args) => {
      const result = await stat(...args);
      if (result && String(args[0]).startsWith(directory) && String(args[0]).endsWith(".pack")) {
        result.size = Number(result.size) * 512;
      }
      return result;
    });
    using clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(0);
    const rows = [];
    for (let cycle = 0; cycle < 9; cycle++) {
      const revisions = [];
      const arrivals = cycle < 3 ? 8 : 0;
      for (let i = 0; i < arrivals; i++) {
        const contents = Buffer.from(payload.subarray(0, 4096));
        contents.writeUInt32LE(cycle * 8 + i);
        revisions.push(await blob(contents));
      }
      for (let i = 0; i < arrivals; i++) {
        await pack([...revisions, await blob(Buffer.from(`cycle-${cycle}-${i}`))]);
      }
      await git(repo, "prune-packed");
      const before = new Set((await inventory()).map(([name]) => name));
      const progress = new WorktreeGcProgress();
      await createWorktreeGitMaintenance(env)({ progress });
      expect(progress.result.gitMaintenance?.stage).toBe("completed");
      const after = await inventory();
      rows.push({
        cycle,
        rewritten: after
          .filter(([name]) => !before.has(name))
          .reduce((sum, [, bytes]) => sum + bytes, 0),
        packs: after.length,
        bytes: after.reduce((sum, [, bytes]) => sum + bytes, 0),
      });
    }
    console.table(rows);
    const converged = rows.slice(-3);
    expect(converged.every((row) => row.rewritten < payload.length / 3)).toBe(true);
    expect(converged.every((row) => row.packs <= 4)).toBe(true);
    expect(converged.every((row) => row.bytes < payload.length * 2)).toBe(true);
    expect((await fs.readdir(directory)).filter((name) => name.endsWith(".promisor"))).toHaveLength(
      promisor ? rows.at(-1)!.packs : 0,
    );
    expect(
      await requireGit(repo, ["cat-file", "--batch-check=%(objecttype)"], {
        input: `${objects.join("\n")}\n`,
      }),
    ).toBe(objects.map(() => "blob").join("\n"));
  },
);

it.each(["sha1", "sha256"])(
  "does not copy local history again when folding fetched packs (%s)",
  async (format) => {
    const repo = tempDirs.make("worktree-linked-packs-");
    await git(repo, "init", "--quiet", `--object-format=${format}`);
    await insertRegistryWorktree(env, makeWorktreeRecord(repo, `linked-${format}`));
    const directory = path.join(repo, ".git", "objects", "pack");
    const objects: string[] = [];
    const commit = async (name: string, parents: string[]) => {
      const blob = await requireGit(repo, ["hash-object", "-w", "--stdin"], { input: name });
      const tree = await requireGit(repo, ["mktree"], { input: `100644 blob ${blob}\t${name}\n` });
      const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
      const oid = await git(repo, ...identity, "commit-tree", tree, "-m", name, ...parents);
      objects.push(oid, tree, blob);
      return oid;
    };
    const pack = async (oids: string[]) => {
      const input = `${oids.join("\n")}\n`;
      const hash = await requireGit(repo, ["pack-objects", path.join(directory, "pack")], {
        input,
      });
      return path.join(directory, `pack-${hash}`);
    };
    const base = await commit("local-base", []);
    const tip = await commit("local-tip", ["-p", base]);
    await git(repo, "update-ref", "refs/heads/local", tip);
    const local = await pack(objects);
    for (let cycle = 1; cycle <= 3; cycle++) {
      for (const name of [`fetched-${cycle}-a`, `fetched-${cycle}-b`]) {
        await commit(name, ["-p", tip]);
        await fs.writeFile(`${await pack(objects.slice(-3))}.promisor`, "");
      }
      await git(repo, "prune-packed");
      // A repack makes the ordinary copy the newest, so Git finds it first.
      const newest = new Date(Date.now() + cycle * 60_000);
      await fs.utimes(`${local}.pack`, newest, newest);
      const progress = new WorktreeGcProgress();
      await createWorktreeGitMaintenance(env)({ progress });
      expect(progress.result.gitMaintenance?.stage).toBe("completed");
      const packs = (await fs.readdir(directory)).filter((name) => name.endsWith(".idx"));
      const stored = await Promise.all(
        packs.map(async (name) =>
          requireGit(repo, ["show-index", `--object-format=${format}`], {
            input: await fs.readFile(path.join(directory, name)),
          }),
        ),
      );
      const oids = stored.flatMap((index) => index.split("\n").map((line) => line.split(" ")[1]));
      expect(oids).toHaveLength(objects.length);
      expect(new Set(oids)).toEqual(new Set(objects));
      const markers = (await fs.readdir(directory)).filter((name) => name.endsWith(".promisor"));
      expect(markers).toHaveLength(packs.length - 1);
    }
  },
);

it("compacts committed loose packs while retaining unpublished temporary packs", async () => {
  const repo = await initRepo(tempDirs.make("worktree-loose-packs-"));
  await insertRegistryWorktree(env, makeWorktreeRecord(repo, "loose-pack-family"));
  await git(repo, "repack", "-a", "-d");
  const directory = path.join(repo, ".git", "objects", "pack");
  const canonical = (await fs.readdir(directory)).find((name) => name.endsWith(".pack"));
  expect(canonical).toMatch(/^pack-[a-f0-9]+\.pack$/);
  const hash = canonical!.slice("pack-".length, -".pack".length);
  const loose = "loose-" + hash;
  const temporary = ".tmp-123-pack-" + hash;
  for (const extension of ["pack", "idx"]) {
    const source = path.join(directory, "pack-" + hash + "." + extension);
    await fs.copyFile(source, path.join(directory, loose + "." + extension));
    await fs.copyFile(source, path.join(directory, temporary + "." + extension));
  }
  const progress = new WorktreeGcProgress();
  await createWorktreeGitMaintenance(env)({ progress });
  expect(progress.result.gitMaintenance).toMatchObject({
    packsBefore: 3,
    packsAfter: 2,
    stage: "completed",
  });
  for (const extension of ["pack", "idx"]) {
    await expect(fs.access(path.join(directory, `${loose}.${extension}`))).rejects.toHaveProperty(
      "code",
      "ENOENT",
    );
    await fs.access(path.join(directory, `${temporary}.${extension}`));
  }
  await git(repo, "fsck", "--no-reflogs");
});

it("drains a 600-pack burst during hourly throttling only when eligible packs are backlogged", async () => {
  const repo = await initRepo(tempDirs.make("worktree-pack-burst-"));
  await insertRegistryWorktree(env, makeWorktreeRecord(repo, "burst"));
  await git(repo, "config", "remote.origin.promisor", "true");
  await git(repo, "remote", "set-url", "origin", path.join(repo, "unavailable.git"));
  const maintain = createWorktreeGitMaintenance(env);
  await maintain({});
  const directory = path.join(repo, ".git", "objects", "pack");
  const objects: Array<{ oid: string; contents: Buffer; stem: string }> = [];
  const sha1 = (bytes: Buffer) => createHash("sha1").update(bytes).digest();
  for (let i = 0; i < 600; i++) {
    const contents = Buffer.from(`blob-${String(i).padStart(3, "0")}`);
    const oid = sha1(Buffer.concat([Buffer.from("blob 8\0"), contents]));
    const entry = Buffer.concat([Buffer.from([0x38]), deflateSync(contents)]);
    const pack = Buffer.concat([Buffer.from("5041434b0000000200000001", "hex"), entry]);
    const hash = sha1(pack);
    const stem = path.join(directory, `pack-${hash.toString("hex")}`);
    await Promise.all([
      fs.writeFile(`${stem}.pack`, Buffer.concat([pack, hash])),
      fs.writeFile(`${stem}.promisor`, ""),
    ]);
    objects.push({ oid: oid.toString("hex"), contents, stem });
  }
  await git(
    repo,
    "-c",
    'alias.openclaw-test-index-burst=!for pack in .git/objects/pack/pack-*.pack; do git index-pack "$pack" || exit; done',
    "openclaw-test-index-burst",
  );
  const packNames = async () =>
    (await fs.readdir(directory)).filter((name) => name.endsWith(".pack")).toSorted();
  const burst = await packNames();
  expect(burst).toHaveLength(600);
  const throttled = new WorktreeGcProgress();
  await maintain({ progress: throttled });
  expect(throttled.result.gitMaintenance?.stage).toBe("throttled");
  for (const object of objects.slice(0, 90)) {
    await fs.writeFile(`${object.stem}.keep`, "");
  }
  await maintain({ checkBacklog: true });
  expect(await packNames()).toEqual(burst);
  for (const object of objects.slice(1, 90)) {
    await fs.unlink(`${object.stem}.keep`);
  }
  const progress = new WorktreeGcProgress();
  await maintain({ checkBacklog: true, progress });
  expect(progress.result.issues).toEqual([]);
  expect(progress.result.gitMaintenance?.packsBefore).toBe(600);
  expect(progress.result.gitMaintenance?.packsAfter).toBeLessThan(600);
  await fs.access(`${objects[0]!.stem}.pack`);
  expect(
    await requireGitBuffer(repo, ["cat-file", "--batch"], {
      input: `${objects.map(({ oid }) => oid).join("\n")}\n`,
      env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
    }),
  ).toEqual(
    Buffer.concat(
      objects.flatMap(({ oid, contents }) => [
        Buffer.from(`${oid} blob 8\n`),
        contents,
        Buffer.from("\n"),
      ]),
    ),
  );
});
