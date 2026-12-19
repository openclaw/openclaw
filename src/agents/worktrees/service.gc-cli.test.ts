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
import { defaultRuntime, ExitError } from "../../runtime.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import * as allocation from "./allocation.js";
import type { WorktreeCleanupOwnerPolicy } from "./gc-removal.js";
import { formatWorktreeGcResult } from "./gc-result.js";
import { requireGit } from "./git.js";
import {
  deleteRegistryWorktree,
  insertRegistryWorktree,
  updateRegistryWorktree,
} from "./registry.js";
import { getRegistryWorktree } from "./registry.test-support.js";
import { resolveRepository } from "./repository-paths.js";
import { IDLE_GC_MS } from "./retention.js";
import { admitWorktreeRunLeaseInDatabase } from "./run-lease-store.kernel.js";
import { ManagedWorktreeService } from "./service.js";
import {
  materializeManagedWorktreeFixtures,
  useManagedWorktreeTestRepository,
} from "./service.test-support.js";
import type { ManagedWorktreeGcResult } from "./types.js";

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
    run: async () => {
      try {
        await program.parseAsync(["worktrees", "gc", "--json"], { from: "user" });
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
        expect.objectContaining({ stage: "orphans", outcome: "failed" }),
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

it.skipIf(process.platform === "win32")(
  "defers an unsafe pending directory across sweeps and preserves the corrected workspace",
  async () => {
    const { creator, record, owner, projection } = await createCleanupProjection("pending");
    const invalid = "unpublished\\guest\\folder";
    const original = path.join(projection, invalid);
    await fs.mkdir(original);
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
      expect((await fs.stat(original)).isDirectory()).toBe(true);
      expect(await fs.readFile(path.join(projection, "draft.txt"), "utf8")).toBe("guest change\n");
      if (pass === 1) {
        await closeOpenClawStateDatabaseAsync();
      }
    }
    expect(stage).toHaveBeenCalledTimes(1);
    await fs.rename(original, path.join(projection, "fixed"));
    await checkpointLocalWorkspace(owner);
    expect((await readLocalWorkspaceProjection(record.id, env))?.pending_ref).toBeNull();
    const recovered = await new ManagedWorktreeService({ env }).gc({ retryDeferred: true });
    expect(recovered.removed).toEqual([record.id]);
    const restored = await creator.restore({ id: record.id });
    expect(await fs.readFile(path.join(restored.path, "draft.txt"), "utf8")).toBe("guest change\n");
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
