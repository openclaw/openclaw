import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { registerWorktreesCli } from "../../cli/worktrees-cli.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  checkpointLocalWorkspace,
  withLocalWorkspaceProjection,
} from "../../gateway/worker-environments/local-workspace-projection.js";
import { readLocalWorkspaceProjection } from "../../gateway/worker-environments/local-workspace-store.test-support.js";
import { workerWorkspaceResultStaging } from "../../gateway/worker-environments/workspace-result-staging.js";
import { GitCommandTimeoutError } from "../../infra/git-exec.js";
import * as commandRunner from "../../process/exec-runner.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { removeSessionWorktree } from "../../sessions/session-worktree-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import * as allocation from "./allocation.js";
import { formatWorktreeGcResult } from "./gc-result.js";
import { requireGit } from "./git.js";
import * as retirement from "./registry-retirement.js";
import {
  deleteRegistryWorktree,
  insertRegistryWorktree,
  updateRegistryWorktree,
} from "./registry.js";
import { getRegistryWorktree } from "./registry.test-support.js";
import { resolveRepository } from "./repository-paths.js";
import { IDLE_GC_MS } from "./retention.js";
import { admitWorktreeRunLeaseInDatabase } from "./run-lease-store.kernel.js";
import * as runLease from "./run-lease.js";
import { ManagedWorktreeService } from "./service.js";
import {
  materializeManagedWorktreeFixtures,
  useManagedWorktreeTestRepository,
} from "./service.test-support.js";
import * as snapshotHost from "./snapshot-host.js";
import type { ManagedWorktreeGcResult, WorktreeCleanupOwnerPolicy } from "./types.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    vi.restoreAllMocks();
    resetConfigRuntimeState();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    vi.unstubAllEnvs();
    cleanup();
  });
});
const initializeRepository = useManagedWorktreeTestRepository();
let root: string, repo: string, stateDir: string, env: NodeJS.ProcessEnv, now: number;

beforeEach(async () => {
  setRuntimeConfigSnapshot({});
  root = tempDirs.make("openclaw-gc-cli-");
  repo = await initializeRepository(root);
  stateDir = path.join(root, "state");
  env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  now = Date.now();
});

function fixtures(
  names: string[],
  overrides: Partial<Parameters<typeof materializeManagedWorktreeFixtures>[0]> = {},
) {
  return materializeManagedWorktreeFixtures({
    env,
    repoRoot: repo,
    stateDir,
    now: now - IDLE_GC_MS - 3_600_001,
    ownerKind: "workboard",
    names,
    ...overrides,
  });
}

function cli() {
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  setRuntimeConfigSnapshot({}, {});
  const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
  const program = new Command().name("openclaw");
  registerWorktreesCli(program);
  return {
    output,
    run: async (...args: string[]) => {
      try {
        await program.parseAsync(["worktrees", ...(args.length ? args : ["gc"]), "--json"], {
          from: "user",
        });
        return 0;
      } catch (error) {
        if (!(error instanceof ExitError)) {
          throw error;
        }
        return error.code;
      }
    },
  };
}

it("preserves recovery for absent repositories and resumes cleanup when they return", async () => {
  const [record] = await fixtures(["absent-repository"], { now, ownerKind: "manual" });
  const service = new ManagedWorktreeService({ env });
  await service.remove({ id: record!.id, reason: "archive" });
  const retained = getRegistryWorktree(env, record!.id)!;
  await requireGit(repo, ["branch", record!.branch]);
  await requireGit(repo, ["branch", "openclaw/unowned"]);
  await closeOpenClawStateDatabaseAsync();
  const { output, run } = cli();
  const unavailable = `${repo}-unavailable`;
  await fs.rename(repo, unavailable);
  try {
    const code = await run();
    const result = output.mock.lastCall?.[0];
    expect(result, JSON.stringify(result)).toMatchObject({
      outcome: "completed",
      failedCount: 0,
      snapshotsPruned: 0,
    });
    expect(code).toBe(0);
    expect(result).not.toHaveProperty("gitMaintenance");
    expect(getRegistryWorktree(env, record!.id)).toEqual(retained);
    expect((await service.gc()).failedCount).toBe(0);
  } finally {
    await fs.rename(unavailable, repo);
  }
  expect(await service.gc()).toMatchObject({
    outcome: "completed",
    failedCount: 0,
    gitMaintenance: { repoRoot: repo, stage: "completed" },
  });
  expect(await requireGit(repo, ["branch", "--list", "openclaw/unowned"])).toBe("");
  expect(await requireGit(repo, ["branch", "--list", record!.branch])).toBe(record!.branch);
  expect(await requireGit(repo, ["rev-parse", retained.snapshotRef!])).toBeTruthy();
  expect(getRegistryWorktree(env, record!.id)).toEqual(retained);
});

it("defers idle checkouts until their repository returns", async () => {
  const { fingerprint } = await resolveRepository(repo);
  const records = await fixtures(["offline-one", "offline-two"], {
    ownerKind: "session",
    repoFingerprint: fingerprint,
  });
  const retained = records.map((record) => getRegistryWorktree(env, record.id));
  const readCheckoutFiles = () =>
    Promise.all(records.map((record) => fs.readFile(path.join(record.path, "README.md"))));
  const originalFiles = await readCheckoutFiles();
  const { output, run } = cli();
  const unavailable = `${repo}-unavailable`;
  await fs.rename(repo, unavailable);
  try {
    const code = await run();
    const result = output.mock.lastCall?.[0];
    expect(result, JSON.stringify(result)).toMatchObject({
      outcome: "deferred",
      failedCount: 0,
      orphansRetired: 0,
      protectedCount: records.length,
      removed: [],
      protectionReasons: { "repository root is missing": records.length },
    });
    expect(code).toBe(0);
    expect(records.map((record) => getRegistryWorktree(env, record.id))).toEqual(retained);
    expect(await readCheckoutFiles()).toEqual(originalFiles);
  } finally {
    await fs.rename(unavailable, repo);
  }
  expect(await run()).toBe(0);
  expect(output.mock.lastCall?.[0]).toMatchObject({
    outcome: "completed",
    failedCount: 0,
    removed: expect.arrayContaining(records.map((record) => record.id)),
  });
});

it("retires a missing source only on explicit force and clears the GC deferral", async () => {
  const [record] = await fixtures(["orphan"], { ownerKind: "session" });
  const { id, path: checkout } = record!;
  const service = new ManagedWorktreeService({ env });
  const lease = await runLease.acquireWorktreeRunLease(id, { env });
  const offline = repo + "-offline";
  await fs.rename(repo, offline);
  try {
    await expect(
      service.remove({ id, reason: "manual-delete", allowSnapshotLoss: true }),
    ).rejects.toThrow("worktree is busy");
  } finally {
    await fs.rename(offline, repo);
    await lease.release();
  }
  await fs.rm(repo, { recursive: true });
  await updateRegistryWorktree(env, id, { lastActiveAt: 1 });
  expect(await service.gc({ retryDeferred: true })).toMatchObject({ outcome: "deferred" });
  await expect(service.remove({ id, reason: "manual-delete" })).rejects.toThrow(
    `worktrees remove --force ${id}`,
  );
  expect(await fs.readFile(path.join(checkout, "README.md"), "utf8")).toBe("base\n");
  const { output, run } = cli();
  expect(await run("remove", "--force", id)).toBe(0);
  expect(output.mock.lastCall?.[0]).toMatchObject({
    removed: true,
    snapshotError: "repository root is missing",
  });
  await expect(fs.lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
  expect(getRegistryWorktree(env, id)?.removedAt).toEqual(expect.any(Number));
  expect(await service.list()).toEqual([]);
  expect(await service.gc()).toMatchObject({ outcome: "completed", deferredCount: 0 });
});

it.each(["root", "parent", "empty mount point"])(
  "preserves a missing source when the storage %s is offline",
  async (kind) => {
    const [record] = await fixtures(["offline"]);
    const { id, path: checkout } = record!;
    const parent = path.dirname(checkout);
    const storage = kind === "root" ? path.dirname(parent) : parent;
    const snapshotRef = `refs/openclaw/snapshots/${id}`;
    await updateRegistryWorktree(env, id, { snapshotRef });
    await fs.rm(repo, { recursive: true });
    await fs.rename(storage, storage + "-offline");
    if (kind === "empty mount point") {
      await fs.mkdir(parent);
    }
    const service = new ManagedWorktreeService({ env });
    const force = () => service.remove({ id, reason: "manual-delete", allowSnapshotLoss: true });
    await expect(force()).rejects.toThrow("Reconnect");
    expect(getRegistryWorktree(env, id)?.removedAt).toBeUndefined();
    expect(getRegistryWorktree(env, id)?.snapshotRef).toBe(snapshotRef);
    if (kind === "empty mount point") {
      await fs.rmdir(parent);
    }
    await fs.rename(storage + "-offline", storage);
    expect(await fs.readFile(path.join(checkout, "README.md"), "utf8")).toBe("base\n");
    await expect(force()).resolves.toMatchObject({ removed: true });
  },
);

it.each(["custom root", "repository fingerprint"])(
  "retires an online registered checkout after a change to the %s",
  async (change) => {
    const [record] = await fixtures(["registered"], {
      stateDir: change === "custom root" ? path.join(root, "old") : stateDir,
    });
    if (change === "repository fingerprint") {
      await updateRegistryWorktree(env, record!.id, {
        repositoryIdentity: {
          repoRoot: repo,
          repoFingerprint: (await resolveRepository(repo)).fingerprint,
        },
      });
    }
    await fs.rm(repo, { recursive: true });
    const service = new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeRoot: path.join(root, "new-root") }),
    });
    await expect(
      service.remove({ id: record!.id, reason: "manual-delete", allowSnapshotLoss: true }),
    ).resolves.toMatchObject({ removed: true });
    await expect(fs.lstat(record!.path)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("preserves a missing source projection and its guest files", async () => {
  const { creator, record, projection } = await createCleanupProjection("projected");
  const guest = path.join(projection, "guest.txt");
  await fs.writeFile(guest, "guest only");
  const baseline = (await readLocalWorkspaceProjection(record.id, env))!.baseline_ref;
  expect(baseline).toBeTruthy();
  await fs.rm(repo, { recursive: true });
  await expect(
    creator.remove({ id: record.id, reason: "manual-delete", allowSnapshotLoss: true }),
  ).rejects.toThrow(/sandbox.*Restore the original repository/i);
  expect((await readLocalWorkspaceProjection(record.id, env))?.baseline_ref).toBe(baseline);
  expect(await fs.readFile(guest, "utf8")).toBe("guest only");
  expect(await fs.readFile(path.join(record.path, "README.md"), "utf8")).toBe("base\n");
  expect(getRegistryWorktree(env, record.id)?.removedAt).toBeUndefined();
});

it.each(["replacement", "nested"])(
  "guards a missing source against %s at worker handoff",
  async (change) => {
    const [record] = await fixtures(["handoff"]);
    const { id, path: checkout } = record!;
    await fs.rm(repo, { recursive: true });
    const marker = await fs.readFile(path.join(checkout, ".git"));
    const run = commandRunner.runCommandWithTimeout;
    let injected = false;
    vi.spyOn(commandRunner, "runCommandWithTimeout").mockImplementation(async (argv, options) => {
      if (
        !injected &&
        argv.includes(checkout) &&
        !argv.includes("preflight") &&
        !argv.includes("git")
      ) {
        injected = true;
        if (change === "replacement") {
          await fs.rename(checkout, checkout + "-original");
          await fs.mkdir(checkout);
          await fs.writeFile(path.join(checkout, ".git"), marker);
        } else {
          await fs.mkdir(path.join(checkout, "child", ".git"), { recursive: true });
        }
        await fs.writeFile(
          path.join(checkout, change === "nested" ? "child" : "", "new.txt"),
          "keep",
        );
      }
      return run(argv, options);
    });
    const service = new ManagedWorktreeService({ env });
    await expect(
      service.remove({ id, reason: "manual-delete", allowSnapshotLoss: true }),
    ).rejects.toThrow(change === "replacement" ? /identity|changed/ : /nested/i);
    expect(injected).toBe(true);
    expect(await fs.readFile(path.join(checkout, ".git"))).toEqual(marker);
    expect(
      await fs.readFile(path.join(checkout, change === "nested" ? "child" : "", "new.txt"), "utf8"),
    ).toBe("keep");
    expect(getRegistryWorktree(env, id)?.removedAt).toBeUndefined();
  },
);

it("retires a missing source Workboard checkout with an owner ID", async () => {
  const [record] = await fixtures(["workboard"], { ownerKind: "workboard", ownerId: "card-1" });
  const service = new ManagedWorktreeService({ env });
  await fs.rm(repo, { recursive: true });
  await expect(
    service.remove({ id: record!.id, reason: "manual-delete", allowSnapshotLoss: true }),
  ).resolves.toMatchObject({ removed: true });
  await expect(fs.lstat(path.dirname(record!.path))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await service.list()).toEqual([]);
});

it("clears a stale exact snapshot when retiring a missing source", async () => {
  const [record] = await fixtures(["interrupted"], { ownerKind: "manual" });
  const { id } = record!;
  await updateRegistryWorktree(env, id, { snapshotRef: `refs/openclaw/snapshots/exact-v1/${id}` });
  await fs.rm(repo, { recursive: true });
  const service = new ManagedWorktreeService({ env });
  await service.remove({ id, reason: "manual-delete", allowSnapshotLoss: true });
  const retired = getRegistryWorktree(env, id);
  expect(retired?.removedAt).toEqual(expect.any(Number));
  expect(retired?.snapshotRef).toBeUndefined();
  expect(await service.list()).toEqual([]);
});

it("keeps a missing source checkout when its parent redirects outside managed storage", async () => {
  const [record] = await fixtures(["redirect"]);
  const parent = path.dirname(record!.path);
  const outside = path.join(root, "outside");
  await fs.rm(repo, { recursive: true });
  await fs.rename(parent, outside);
  await fs.symlink(outside, parent, "junction");
  const service = new ManagedWorktreeService({ env });
  await expect(
    service.remove({ id: record!.id, reason: "manual-delete", allowSnapshotLoss: true }),
  ).rejects.toThrow("checkout path");
  expect(await fs.readFile(path.join(outside, "redirect", "README.md"), "utf8")).toBe("base\n");
  expect(getRegistryWorktree(env, record!.id)?.removedAt).toBeUndefined();
});

it.each(["subproject", "backup.git"])(
  "preserves a nested %s when the source is missing",
  async (name) => {
    const [record] = await fixtures(["nested"]);
    const nested = path.join(record!.path, name);
    await requireGit(record!.path, ["init", ...(name === "backup.git" ? ["--bare"] : []), name]);
    const head = path.join(nested, name === "backup.git" ? "" : ".git", "HEAD");
    const original = await fs.readFile(head, "utf8");
    await fs.rm(repo, { recursive: true });
    const service = new ManagedWorktreeService({ env });
    await expect(
      service.remove({ id: record!.id, reason: "manual-delete", allowSnapshotLoss: true }),
    ).rejects.toMatchObject({
      code: "nested-repository",
      message: expect.stringMatching(/move.*--force --retry-preserved/i),
    });
    expect(getRegistryWorktree(env, record!.id)?.gcRetry).toMatchObject({
      stage: "nested-repository",
      retryAt: null,
    });
    expect(await fs.readFile(head, "utf8")).toBe(original);
    expect(await fs.readFile(path.join(record!.path, "README.md"), "utf8")).toBe("base\n");
    const retry = { id: record!.id, reason: "manual-delete", allowSnapshotLoss: true };
    expect((await service.remove(retry)).preserved?.reason).toContain("--force --retry-preserved");
    await fs.rename(nested, path.join(root, name));
    await expect(service.remove({ ...retry, retryPreserved: true })).resolves.toMatchObject({
      removed: true,
    });
  },
);

it("distinguishes damaged Git metadata from an absent source and checkout", async () => {
  const [record] = await fixtures(["damaged"]);
  const service = new ManagedWorktreeService({ env });
  const force = () =>
    service.remove({ id: record!.id, reason: "manual-delete", allowSnapshotLoss: true });
  await fs.rm(path.join(repo, ".git"), { recursive: true });
  await expect(force()).rejects.toThrow(
    "checkout preserved. Restore the original repository metadata",
  );
  expect(await fs.readFile(path.join(record!.path, "README.md"), "utf8")).toBe("base\n");
  await fs.rm(repo, { recursive: true });
  await fs.rm(record!.path, { recursive: true });
  await expect(force()).rejects.toThrow("Reconnect");
  expect(getRegistryWorktree(env, record!.id)?.removedAt).toBeUndefined();
});

it("reports Git errors when the recorded repository directory still exists", async () => {
  const [idle] = await fixtures(["invalid-idle-repository"], { ownerKind: "session" });
  const [record] = await fixtures(["invalid-repository"], { now, ownerKind: "manual" });
  await new ManagedWorktreeService({ env }).remove({ id: record!.id, reason: "archive" });
  const retained = getRegistryWorktree(env, record!.id)!;
  await closeOpenClawStateDatabaseAsync();
  const { output, run } = cli();
  const gitdir = path.join(repo, ".git");
  const unavailable = path.join(repo, ".git-unavailable");
  await fs.rename(gitdir, unavailable);
  try {
    expect(await run()).toBe(1);
    expect(output.mock.lastCall?.[0]).toMatchObject({
      outcome: "partial",
      issues: expect.arrayContaining([
        expect.objectContaining({ id: idle!.id, stage: "idle", outcome: "failed" }),
        expect.objectContaining({
          id: repo,
          stage: "git-maintenance",
          outcome: "deferred",
          reason: expect.stringMatching(/determine sandbox access.*Git metadata/),
        }),
      ]),
    });
    expect(getRegistryWorktree(env, record!.id)).toEqual(retained);
  } finally {
    await fs.rename(unavailable, gitdir);
  }
});

async function createCleanupProjection(name: string) {
  const creator = new ManagedWorktreeService({ env });
  const created = await creator.create({
    repoRoot: repo,
    name,
    baseRef: "HEAD",
    runSetupScript: false,
    ownerKind: "session",
    ownerId: `agent:main:${name}`,
  });
  const record = (await creator.list()).find((item) => item.id === created.id)!;
  const owner = {
    worktree: record,
    env,
    agentId: "main",
    sessionKey: record.ownerId!,
    sessionId: `${name}-session`,
    lifecycleRevision: null,
    assertCurrent: () => {},
  };
  await fs.writeFile(path.join(record.path, ".gitignore"), ".artifacts/\n");
  const projection = await withLocalWorkspaceProjection(owner, (state) => state.prepare());
  return { creator, record, owner, projection };
}

it.skipIf(process.platform === "win32").each(["directory", "oversized file"])(
  "defers an unsafe pending %s across sweeps and preserves the corrected workspace",
  async (kind) => {
    const { creator, record, owner, projection } = await createCleanupProjection("pending");
    const invalid = "unpublished\\guest\\folder";
    const original = path.join(projection, invalid);
    const oversized = kind === "oversized file";
    if (oversized) {
      await fs.writeFile(original, "preserved");
      await fs.truncate(original, 64 * 1024 * 1024 + 1);
    } else {
      await fs.mkdir(original);
    }
    await fs.writeFile(path.join(projection, "draft.txt"), "guest change\n");
    const stage = vi.spyOn(workerWorkspaceResultStaging, "stageWorkerWorkspaceResult");
    await updateRegistryWorktree(env, record.id, { lastActiveAt: now - IDLE_GC_MS - 3_600_001 });
    let pendingRef: string | null = null;
    for (let pass = 0; pass < 3; pass++) {
      const service = pass === 2 ? new ManagedWorktreeService({ env }) : creator;
      const result = await service.gc();
      expect(result, JSON.stringify(result)).toMatchObject({
        outcome: "deferred",
        failedCount: 0,
        removed: [],
      });
      const pending = (await readLocalWorkspaceProjection(record.id, env))!;
      expect(pending.pending_ref).toBeTruthy();
      pendingRef ??= pending.pending_ref;
      expect(pending.pending_ref).toBe(pendingRef);
      expect(pending.pending_target).toBe("canonical");
      expect(pending.checkpoint_json).toBeTruthy();
      expect(pending.rejectedResult).toBeUndefined();
      const visible = formatWorktreeGcResult(result);
      expect(visible).toContain("unsafe path");
      expect(visible).toContain(pendingRef);
      expect(visible).toContain("--retry-deferred");
      expect(visible).not.toContain(invalid);
      expect(visible).not.toContain("too large");
      const stats = await fs.stat(original);
      if (oversized) {
        expect(stats.size).toBe(64 * 1024 * 1024 + 1);
      } else {
        expect(stats.isDirectory()).toBe(true);
      }
      expect(await fs.readFile(path.join(projection, "draft.txt"), "utf8")).toBe("guest change\n");
      if (pass === 1) {
        await closeOpenClawStateDatabaseAsync();
      }
    }
    expect(stage).toHaveBeenCalledTimes(1);
    if (oversized) {
      await fs.truncate(original, "preserved".length);
    }
    await fs.rename(original, path.join(projection, "fixed"));
    await checkpointLocalWorkspace(owner);
    expect((await readLocalWorkspaceProjection(record.id, env))?.pending_ref).toBeNull();
    const recovered = await new ManagedWorktreeService({ env }).gc({ retryDeferred: true });
    expect(recovered.removed).toEqual([record.id]);
    const restored = await creator.restore({ id: record.id });
    expect(await fs.readFile(path.join(restored.path, "draft.txt"), "utf8")).toBe("guest change\n");
    if (oversized) {
      expect(await fs.readFile(path.join(restored.path, "fixed"), "utf8")).toBe("preserved");
    }
  },
);

it("preserves oversized files on the first session cleanup before idle GC", async () => {
  const { creator, record, owner, projection } = await createCleanupProjection("session-cleanup");
  const file = path.join(projection, "large.bin");
  await fs.writeFile(file, "pending change\n");
  await fs.truncate(file, 65 * 1024 * 1024);
  await updateRegistryWorktree(env, record.id, { lastActiveAt: now - IDLE_GC_MS - 3_600_001 });
  const claim = vi.spyOn(runLease, "claimWorktreeRemoval");
  const removal = { id: record.id, reason: "session-delete" };
  const retained = await removeSessionWorktree({ ...removal, sessionKey: owner.sessionKey, env });
  expect(retained?.id).toBe(record.id);
  const cleanup = getRegistryWorktree(env, record.id)?.cleanup;
  expect(cleanup).toMatchObject({
    state: "preserved",
    attempts: 1,
    nextAttemptAt: null,
    reason: expect.stringContaining("64 MiB"),
  });
  expect(await creator.remove(removal)).toEqual({ removed: false, preserved: cleanup });
  expect(await creator.gc()).toMatchObject({ outcome: "deferred", failedCount: 0, removed: [] });
  expect(claim).toHaveBeenCalledTimes(1);
  expect((await fs.stat(file)).size).toBe(65 * 1024 * 1024);
  await fs.writeFile(file, "repaired\n");
  await checkpointLocalWorkspace(owner);
  expect(await creator.remove({ ...removal, retryPreserved: true })).toMatchObject({
    removed: true,
  });
  expect(claim).toHaveBeenCalledTimes(2);
  const restored = await creator.restore({ id: record.id });
  expect(await fs.readFile(path.join(restored.path, "large.bin"), "utf8")).toBe("repaired\n");
});

it("records an oversized file before capacity cleanup can retry it", async () => {
  const { record, projection } = await createCleanupProjection("over-cap");
  const file = path.join(projection, "over-cap.bin");
  await fs.writeFile(file, "guest change\n");
  await fs.truncate(file, 64 * 1024 * 1024 + 1);
  await updateRegistryWorktree(env, record.id, { lastActiveAt: now - IDLE_GC_MS - 3_600_001 });
  const getConfig = () => ({ worktreeMaxCount: 0, worktreeAcceleration: false });
  for (let pass = 0; pass < 2; pass++) {
    const result = await new ManagedWorktreeService({ env, getConfig }).gc();
    expect(result).toMatchObject({
      outcome: "deferred",
      failedCount: 0,
      deferredCount: 1,
      protectedCount: 1,
      issueCount: 1,
      limitsSatisfied: false,
      removed: [],
    });
    expect(formatWorktreeGcResult(result)).not.toContain("over-cap.bin");
    const retained = getRegistryWorktree(env, record.id);
    expect(retained?.gcRetry, JSON.stringify(result)).toMatchObject({
      stage: "oversized-workspace-file",
      attempts: 1,
      retryAt: null,
    });
    expect(retained?.gcProtection).toContain("--retry-deferred");
    expect(retained?.gcProtection).not.toContain("over-cap.bin");
  }
  expect((await fs.stat(file)).size).toBe(64 * 1024 * 1024 + 1);
});

it("keeps the Git timeout delay when removal advances to a different phase", async () => {
  const record = (await fixtures(["timeout"]))[0]!;
  await fs.writeFile(path.join(record.path, "README.md"), "pending change\n");
  await retirement.deferWorktreeCleanup(env, {
    observed: getRegistryWorktree(env, record.id)!,
    reason: "Git removal timed out",
    retry: { stage: "preparation", attempts: 1, elapsedMs: 1, retryAt: now - 1 },
  });
  vi.spyOn(snapshotHost, "captureManagedWorktreeSnapshot").mockRejectedValue(
    new GitCommandTimeoutError("snapshot timed out"),
  );
  const started = Date.now();
  await new ManagedWorktreeService({ env }).gc();
  const retry = getRegistryWorktree(env, record.id)?.gcRetry;
  expect(retry).toMatchObject({ stage: "snapshot", attempts: 2 });
  expect(retry?.retryAt).toBeGreaterThanOrEqual(started + 4 * 60 * 60_000);
  expect(retry?.retryAt).toBeLessThanOrEqual(Date.now() + 4 * 60 * 60_000);
});

it.each(["capacity", "manual"])(
  "restarts the %s retry count when repair exposes a permission failure",
  async (route) => {
    const { record, projection, owner } = await createCleanupProjection("repair-over-cap");
    const file = path.join(projection, "draft.bin");
    await fs.writeFile(file, "guest change\n");
    await fs.truncate(file, 64 * 1024 * 1024 + 1);
    await updateRegistryWorktree(env, record.id, { lastActiveAt: now - IDLE_GC_MS - 3_600_001 });
    const getConfig = () => ({ worktreeMaxCount: 0, worktreeAcceleration: false });
    const service = new ManagedWorktreeService({ env, getConfig });
    await service.gc();
    await service.gc({ retryDeferred: true });
    expect(getRegistryWorktree(env, record.id)?.gcRetry).toMatchObject({
      stage: "oversized-workspace-file",
      attempts: 2,
      retryAt: null,
    });

    await fs.writeFile(file, "repaired\n");
    await checkpointLocalWorkspace(owner);
    const capture = vi
      .spyOn(snapshotHost, "captureManagedWorktreeSnapshot")
      .mockRejectedValue(Object.assign(new Error("permission denied"), { code: "EACCES" }));
    const started = Date.now();
    if (route === "capacity") {
      await service.gc({ retryDeferred: true });
    } else {
      await expect(
        service.remove({ id: record.id, reason: "archive", retryPreserved: true }),
      ).rejects.toThrow("permission denied");
    }
    const retry = getRegistryWorktree(env, record.id)?.gcRetry;
    expect(capture).toHaveBeenCalledOnce();
    expect(retry).toMatchObject({ stage: "permission-denied", attempts: 1 });
    expect(retry?.retryAt).toBeGreaterThanOrEqual(started + 2 * 60 * 60_000);
    expect(retry?.retryAt).toBeLessThanOrEqual(Date.now() + 2 * 60 * 60_000);
    expect(await fs.readFile(file, "utf8")).toBe("repaired\n");
  },
);

it("reports a claim release failure even when the oversized file is preserved", async () => {
  const { record, projection } = await createCleanupProjection("release-failed");
  const file = path.join(projection, "oversized.bin");
  await fs.writeFile(file, "guest change\n");
  await fs.truncate(file, 64 * 1024 * 1024 + 1);
  const abort = runLease.abortWorktreeRemoval;
  const release = vi
    .spyOn(runLease, "abortWorktreeRemoval")
    .mockImplementationOnce(async (...args) => {
      await abort(...args);
      throw new Error("release failed");
    });
  const getConfig = () => ({ worktreeMaxCount: 0, worktreeAcceleration: false });
  const result = await new ManagedWorktreeService({ env, getConfig }).gc();
  expect(release).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    outcome: "partial",
    failedCount: 1,
    limitsSatisfied: false,
    removed: [],
  });
  expect(getRegistryWorktree(env, record.id)?.gcRetry?.stage).toBe("oversized-workspace-file");
  expect((await fs.stat(file)).size).toBe(64 * 1024 * 1024 + 1);
});

it.each([
  ["guest", 64 * 1024 * 1024 + 1],
  ["guest", 4 * 1024 ** 3],
  ["guest", 4 * 1024 ** 3 + 1],
  ["canonical", 4 * 1024 ** 3 + 1],
] as const)(
  "defers a single oversized %s file (%i bytes) until it is repaired and cleanup is retried",
  async (source, size) => {
    const { creator, record, owner, projection } = await createCleanupProjection("large-file");
    const sourceRoot = source === "canonical" ? record.path : projection;
    const leaf = source === "canonical" ? "README.md" : "draft.bin";
    const file = path.join(sourceRoot, leaf);
    await fs.writeFile(file, "pending change\n");
    await fs.truncate(file, size);
    await fs.writeFile(path.join(sourceRoot, "note.txt"), "x");
    const defer = vi.spyOn(retirement, "deferFailedWorktreeRemoval");
    const remove = vi.spyOn(ManagedWorktreeService.prototype, "remove");
    await updateRegistryWorktree(env, record.id, { lastActiveAt: now - IDLE_GC_MS - 3_600_001 });
    for (let pass = 0; pass < 3; pass++) {
      const service = pass === 2 ? new ManagedWorktreeService({ env }) : creator;
      const result = await service.gc();
      expect(result, JSON.stringify(result)).toMatchObject({
        outcome: "deferred",
        failedCount: 0,
        removed: [],
      });
      const visible = formatWorktreeGcResult(result);
      expect(visible).toContain("64 MiB");
      expect(visible).toContain("--retry-deferred");
      expect(visible).not.toContain(leaf);
      expect(getRegistryWorktree(env, record.id)?.cleanup).toMatchObject({
        state: "preserved",
        attempts: 1,
        nextAttemptAt: null,
      });
      expect((await fs.stat(file)).size).toBe(size);
      if (pass === 0) {
        const gitdir = await requireGit(record.path, ["rev-parse", "--absolute-git-dir"]);
        await fs.utimes(path.join(gitdir, "index"), 1, 1);
      }
      if (pass === 1) {
        await closeOpenClawStateDatabaseAsync();
      }
    }
    expect(defer).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    const repeated = await creator.gc({ retryDeferred: true });
    expect(repeated).toMatchObject({ outcome: "deferred", failedCount: 0, removed: [] });
    expect(remove).toHaveBeenCalledTimes(2);
    expect(getRegistryWorktree(env, record.id)?.cleanup).toMatchObject({
      state: "preserved",
      attempts: 2,
      nextAttemptAt: null,
    });
    await fs.writeFile(file, "corrected file\n");
    await checkpointLocalWorkspace(owner);
    const recovered = await creator.gc({ retryDeferred: true });
    expect(recovered.removed).toEqual([record.id]);
    const restored = await creator.restore({ id: record.id });
    expect(await fs.readFile(path.join(restored.path, leaf), "utf8")).toBe("corrected file\n");
    expect(await fs.readFile(path.join(restored.path, "note.txt"), "utf8")).toBe("x");
  },
);

it.each(["checkpoint", "archive"] as const)(
  "records oversized idle %s results once across warm sweeps and reopening",
  async (phase) => {
    const { creator, record, owner, projection } = await createCleanupProjection("oversized");
    await fs.mkdir(path.join(projection, ".artifacts"));
    for (let index = 0; index < 13; index++) {
      const file = path.join(projection, `.artifacts/artifact-${index}.bin`);
      await fs.writeFile(file, "recoverable guest bytes\n");
      await fs.truncate(file, 64 * 1024 * 1024);
      if (phase === "archive" && (index === 6 || index === 12)) {
        await withLocalWorkspaceProjection(owner, (state) => state.synchronize("canonical"));
      }
    }
    const stage = vi.spyOn(workerWorkspaceResultStaging, "stageWorkerWorkspaceResult");
    const remove = vi.spyOn(ManagedWorktreeService.prototype, "remove");
    await updateRegistryWorktree(env, record.id, { lastActiveAt: now - IDLE_GC_MS - 3_600_001 });
    let rejection: unknown;
    let service = creator;
    for (let pass = 0; pass < 3; pass++) {
      if (pass === 2) {
        service = new ManagedWorktreeService({ env });
      }
      const result = await service.gc();
      expect(result, JSON.stringify(result)).toMatchObject({
        outcome: "deferred",
        failedCount: 0,
        removed: [],
      });
      const pending = (await readLocalWorkspaceProjection(record.id, env))!;
      expect(pending.pending_ref).toBeTruthy();
      expect(pending.rejectedResult?.ref).toBe(pending.pending_ref);
      expect(getRegistryWorktree(env, record.id)?.gcRetry).toBeUndefined();
      if (pass === 0) {
        rejection = pending.rejectedResult;
      }
      expect(pending.rejectedResult).toEqual(rejection);
      const visible = formatWorktreeGcResult(result);
      expect(visible).toContain("too large to apply automatically");
      expect(visible).toContain(pending.pending_ref);
      expect(visible).toContain("Reduce the change");
      expect((await service.list()).find((item) => item.id === record.id)?.gcProtection).toContain(
        pending.pending_ref,
      );
      expect((await fs.stat(path.join(projection, ".artifacts/artifact-0.bin"))).size).toBe(
        64 * 1024 * 1024,
      );
      if (pass === 1) {
        await closeOpenClawStateDatabaseAsync();
      }
    }
    expect(stage).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    await expect(checkpointLocalWorkspace(owner)).rejects.toThrow("byte limit");
    expect(stage).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 13; index++) {
      await fs.writeFile(
        path.join(projection, `.artifacts/artifact-${index}.bin`),
        "corrected result\n",
      );
      if (phase === "archive" && index === 6) {
        await checkpointLocalWorkspace(owner);
      }
    }
    await checkpointLocalWorkspace(owner);
    const recovered = await new ManagedWorktreeService({ env }).gc({ retryDeferred: true });
    expect(recovered.removed).toEqual([record.id]);
    const restored = await creator.restore({ id: record.id });
    expect(await fs.readFile(path.join(restored.path, ".artifacts/artifact-1.bin"), "utf8")).toBe(
      "corrected result\n",
    );
  },
);

async function bindFixtureRepository(ids: string[]) {
  const identity = await resolveRepository(repo);
  for (const id of ids) {
    await updateRegistryWorktree(env, id, {
      repositoryIdentity: { repoRoot: identity.repoRoot, repoFingerprint: identity.fingerprint },
    });
  }
}

async function breakGitdir(name: string, overrides: Parameters<typeof fixtures>[1] = {}) {
  const [record] = await fixtures([name], overrides);
  await bindFixtureRepository([record!.id]);
  await fs.rm(await requireGit(record!.path, ["rev-parse", "--absolute-git-dir"]), {
    recursive: true,
  });
  return record!;
}

it
  .skipIf(process.platform === "win32" || process.getuid?.() === 0)
  .each(["checkout-parent", "tracked-parent"])(
  "retains an unreadable %s across CLI cleanup sweeps",
  async (blocked) => {
    await fs.mkdir(path.join(repo, "tracked"));
    await fs.writeFile(path.join(repo, "tracked", "file.txt"), "preserve unreadable content\n");
    await requireGit(repo, ["add", "tracked"]);
    await requireGit(repo, ["commit", "-m", "add tracked directory"]);
    const [record] = await fixtures(["unreadable"]);
    const service = new ManagedWorktreeService({ env });
    const gc = service.gc.bind(service);
    const gcSpy = vi.spyOn(ManagedWorktreeService.prototype, "gc").mockImplementation(gc);
    await closeOpenClawStateDatabaseAsync();
    const { output, run } = cli();
    const locked =
      blocked === "checkout-parent"
        ? path.dirname(record!.path)
        : path.join(record!.path, "tracked");
    await fs.chmod(locked, 0o000);
    try {
      for (let pass = 0; pass < 2; pass++) {
        expect(await run()).toBe(0);
        expect(output.mock.lastCall?.[0]).toMatchObject({
          outcome: "deferred",
          removed: [],
          orphansRetired: 0,
          protectedCount: 1,
          failedCount: 0,
          protectionReasons: {
            [pass === 0 ? "unreadable" : getRegistryWorktree(env, record!.id)!.gcProtection!]: 1,
          },
          issues: [
            {
              id: record!.id,
              stage: "idle",
              outcome: "deferred",
              reason: expect.stringContaining(locked),
            },
          ],
        });
      }
      expect(getRegistryWorktree(env, record!.id)?.removedAt).toBeUndefined();
    } finally {
      gcSpy.mockRestore();
      await fs.chmod(locked, 0o755);
    }
    expect((await service.gc()).removed).toEqual([]);
    expect((await service.gc({ retryDeferred: true })).removed).toEqual([record!.id]);
    const restored = await service.restore({ id: record!.id });
    expect(await fs.readFile(path.join(restored.path, "tracked/file.txt"), "utf8")).toBe(
      "preserve unreadable content\n",
    );
  },
);

it("finishes CLI cleanup across moved HEADs, orphans, idle, active, leased and manual records", async () => {
  const records = await fixtures(["moved", "orphan", "idle"]);
  const [moved, orphan, idle] = records;
  await bindFixtureRepository(records.map((record) => record.id));
  await requireGit(moved!.path, ["checkout", "--detach"]);
  const gitdir = await requireGit(orphan!.path, ["rev-parse", "--absolute-git-dir"]);
  await fs.rm(gitdir, { recursive: true });
  await fs.writeFile(path.join(orphan!.path, "local.txt"), "preserve uncertain checkout files\n");
  const protectedRecords = ["active", "leased", "manual"].map((name) =>
    Object.assign({}, moved!, {
      id: name,
      name,
      path: repo,
      ownerKind: name === "manual" ? ("manual" as const) : ("workboard" as const),
      ownerId: name === "active" ? "active-owner" : name,
    }),
  );
  for (const record of protectedRecords) {
    await insertRegistryWorktree(env, record);
  }
  const [, leased, manual] = protectedRecords;
  runOpenClawStateWriteTransaction(
    ({ db }) => {
      for (const [record, pid] of [
        [leased!, process.pid],
        [idle!, 2_147_483_647],
      ] as const) {
        admitWorktreeRunLeaseInDatabase(db, {
          worktreeId: record.id,
          token: record.id,
          pid,
          startTime: null,
          now,
        });
      }
    },
    { env },
  );
  const service = new ManagedWorktreeService({ env });
  const gc = service.gc.bind(service);
  const ownerPolicy: WorktreeCleanupOwnerPolicy = {
    readOwnerState: (_kind, id) => (id === "active-owner" ? "active" : "idle"),
  };
  let collected: ManagedWorktreeGcResult | undefined;
  vi.spyOn(ManagedWorktreeService.prototype, "gc").mockImplementation(async (params) => {
    collected = await gc({
      ...params,
      ...ownerPolicy,
      prepareOwners: async () => ownerPolicy,
    });
    return collected;
  });
  await closeOpenClawStateDatabaseAsync();
  const { output, run } = cli();
  expect(await run()).toBe(0);
  expect(output).toHaveBeenCalledWith(
    expect.objectContaining({
      outcome: "deferred",
      removed: [idle!.id, moved!.id],
      orphansRetired: 1,
      retiredCheckoutPaths: [orphan!.path],
      eligibleCount: 2,
      deferredCount: 2,
      failedCount: 0,
      protectedCount: 2,
      protectionReasons: {
        "owner is active": 1,
        "run lease is active": 1,
      },
    }),
  );
  if (!collected) {
    throw new Error("CLI cleanup did not return its result");
  }
  expect(formatWorktreeGcResult(collected)).toContain(orphan!.path);
  expect(getRegistryWorktree(env, orphan!.id)?.removedAt).toBeGreaterThanOrEqual(now);
  expect(getRegistryWorktree(env, orphan!.id)?.removedAt).toBeLessThanOrEqual(Date.now());
  expect((await service.list()).some((record) => record.id === orphan!.id)).toBe(false);
  await expect(service.restore({ id: orphan!.id })).rejects.toThrow(
    "checkout preserved. Repair its Git metadata or create a new worktree before retrying",
  );
  expect(await requireGit(repo, ["rev-parse", "--verify", orphan!.branch])).toBeTruthy();
  expect(getRegistryWorktree(env, moved!.id)?.snapshotRef).toBeTruthy();
  expect(await fs.readFile(path.join(orphan!.path, "local.txt"), "utf8")).toBe(
    "preserve uncertain checkout files\n",
  );
  expect(getRegistryWorktree(env, idle!.id)?.snapshotRef).toBeTruthy();
  await expect(fs.stat(idle!.path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(getRegistryWorktree(env, manual!.id)?.removedAt).toBeUndefined();
});

it("preserves a recent orphan when its owner becomes live during cleanup", async () => {
  const record = await breakGitdir("recent-orphan", { now, ownerId: "revived-owner" });
  const service = new ManagedWorktreeService({ env });
  const result = await service.gc({
    readOwnerState: vi.fn().mockReturnValueOnce("retired").mockReturnValue("idle"),
  });
  expect(result).toMatchObject({ removed: [], orphansRetired: 0, outcome: "deferred" });
  expect(getRegistryWorktree(env, record.id)?.removedAt).toBeUndefined();
});

it.each([
  { phase: "before cleanup", outcome: "partial" },
  { phase: "after the initial probe", outcome: "deferred" },
])(
  "preserves a broken-link record when its source origin changes $phase",
  async ({ phase, outcome }) => {
    const record = await breakGitdir("changed-origin");
    const changeOrigin = () =>
      requireGit(repo, ["remote", "set-url", "origin", path.join(root, "different-origin.git")]);
    if (phase === "before cleanup") {
      await changeOrigin();
    } else {
      const withMutation = allocation.withWorktreeMutationLease;
      vi.spyOn(allocation, "withWorktreeMutationLease").mockImplementationOnce(
        async (params, run) => {
          await changeOrigin();
          return await withMutation(params, run);
        },
      );
    }
    const result = await new ManagedWorktreeService({ env }).gc();
    expect(result).toMatchObject({ orphansRetired: 0, outcome });
    expect(getRegistryWorktree(env, record.id)?.removedAt).toBeUndefined();
    expect(await fs.readFile(path.join(record.path, "README.md"), "utf8")).toBe("base\n");
  },
);

it.each(["gitdir", "checkout"])(
  "preserves projection-only files when the %s disappears",
  async (missing) => {
    const [record] = await fixtures(["projection"], {
      ownerKind: "session",
      ownerId: "agent:main:projection",
    });
    await deleteRegistryWorktree(env, record!.id);
    record!.id = randomUUID();
    await insertRegistryWorktree(env, record!);
    await bindFixtureRepository([record!.id]);
    const projection = await withLocalWorkspaceProjection(
      {
        worktree: record!,
        env,
        agentId: "main",
        sessionKey: record!.ownerId!,
        sessionId: "projection-session",
        lifecycleRevision: null,
        assertCurrent: () => {
          if (getRegistryWorktree(env, record!.id)?.removedAt !== undefined) {
            throw new Error("Projection owner retired");
          }
        },
      },
      (state) => state.prepare(),
    );
    const uniqueFile = path.join(projection, "projection-only.txt");
    await fs.writeFile(uniqueFile, "unique projection bytes\n");
    await fs.rm(
      missing === "gitdir"
        ? await requireGit(record!.path, ["rev-parse", "--absolute-git-dir"])
        : record!.path,
      { recursive: true },
    );
    const service = new ManagedWorktreeService({ env });
    for (let pass = 0; pass < 2; pass++) {
      const result = await service.gc();
      expect(result).toMatchObject({
        outcome: "deferred",
        orphansRetired: 0,
        snapshotsPruned: 0,
        protectionReasons: { "local-workspace-projection": 1 },
      });
      expect((await service.list()).some((item) => item.id === record!.id)).toBe(true);
      expect(getRegistryWorktree(env, record!.id)?.removedAt).toBeUndefined();
      expect((await readLocalWorkspaceProjection(record!.id, env))?.projection_path).toBe(
        projection,
      );
      expect(await fs.readFile(uniqueFile, "utf8")).toBe("unique projection bytes\n");
    }
  },
);
