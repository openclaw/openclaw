import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { runNodeScript } from "../../../test/helpers/run-node-script.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as backoff from "../../infra/backoff.js";
import * as gitExec from "../../infra/git-exec.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../../logging/test-helpers/diagnostic-log-capture.js";
import { createWarnLogCapture } from "../../logging/test-helpers/warn-log-capture.js";
import * as execOutput from "../../process/exec-output.js";
import * as commandRunner from "../../process/exec-runner.js";
import { SpawnBrokerError } from "../../process/spawn-broker/protocol.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import * as allocation from "./allocation.js";
import {
  createWorktreeCapacityStatfs,
  useInProcessWorktreeCapacityTransport,
} from "./capacity.test-support.js";
import { nativeWorktreeFilesystem } from "./filesystem-native.js";
import { formatWorktreeGcResult } from "./gc-result.js";
import { git } from "./git-fixture.test-support.js";
import * as worktreeGit from "./git.js";
import { requireGit } from "./git.js";
import { reservePendingWorktree } from "./pending-slots.js";
import { insertRegistryWorktree, updateRegistryWorktree } from "./registry.js";
import { findLiveRegistryWorktreeByPath, getRegistryWorktree } from "./registry.test-support.js";
import { RetiredCheckoutInUseError } from "./removal-errors.js";
import * as retiredCleanup from "./removal-git.js";
import { resolveRegisteredRepository } from "./repository-paths.js";
import { IDLE_GC_MS } from "./retention.js";
import { RETIRED_CHECKOUT_IN_USE } from "./retired-worktree-cleanup-contract.js";
import { managedWorktreeGcEntrypoint } from "./service-gc-runtime.test-support.js";
import { ManagedWorktreeService, SNAPSHOT_RETENTION_MS } from "./service.js";
import {
  makeWorktreeRecord,
  materializeManagedWorktreeFixture,
  removeForExpiry,
  useManagedWorktreeTestRepository,
} from "./service.test-support.js";
import {
  CALM_IO_PRELOAD_URL,
  createSharedWorktreeStateFixture,
} from "./shared-state.test-support.js";
import {
  collectRetiredWorktreeTemplates,
  prepareWorktreeTemplate,
  retainWorktreeTemplate,
} from "./template-cache.js";
import * as templateRegistry from "./template-registry-async.js";
import { listTemplatesAsync, reserveTemplateAsync } from "./template-registry-async.js";

const execFileAsync = promisify(execFile);

async function commitConflictedParent(repo: string): Promise<void> {
  await fs.writeFile(path.join(repo, "entry"), "base\n");
  await git(repo, "add", "entry");
  await git(repo, "commit", "-m", "add tracked parent");
  await git(repo, "checkout", "-q", "-b", "theirs");
  await fs.writeFile(path.join(repo, "entry"), "modified\n");
  await git(repo, "commit", "-am", "modify parent");
  await git(repo, "checkout", "-q", "main");
  await git(repo, "rm", "-q", "entry");
  await git(repo, "commit", "-m", "delete parent");
}

async function initializeNestedRepository(root: string, name: string): Promise<string> {
  const nested = path.join(root, name);
  await fs.mkdir(nested, { recursive: true });
  await git(nested, "init", "-b", "main");
  return nested;
}

describe("ManagedWorktreeService garbage collection", () => {
  const initializeRepository = useManagedWorktreeTestRepository();
  const sharedState = createSharedWorktreeStateFixture("gc-state-");
  let root: string;
  let repo: string;
  let stateDir: string;
  let env: NodeJS.ProcessEnv;
  let now: number;
  let service: ManagedWorktreeService;
  const useFreshStateDir = () => {
    env = { ...process.env, OPENCLAW_STATE_DIR: (stateDir = sharedState.useFresh(root)) };
    service = new ManagedWorktreeService({ env });
  };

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

  async function materializeRegisteredFixture(name: string) {
    const { fingerprint } = await resolveRegisteredRepository(repo);
    return materializeManagedWorktreeFixture({
      env,
      name,
      now,
      repoRoot: repo,
      repoFingerprint: fingerprint,
      stateDir,
    });
  }

  const materializeRunOwnedFixture = (
    name: string,
    ownerKind: "session" | "workboard",
    ownerId?: string,
  ) => materializeDownstreamFixture(name, { ownerKind, ownerId });

  function ageForCollection(id: string) {
    return updateRegistryWorktree(env, id, {
      lastActiveAt: Date.now() - IDLE_GC_MS - 3_600_001,
    });
  }

  async function prepareTemplateGenerations(count: number) {
    let clock = Date.now();
    const generations = [];
    for (let index = 0; index < count; index++) {
      const contentKey = `commit-${index}`;
      const template = await prepareWorktreeTemplate({
        env,
        now: () => clock++,
        options: { commitGuard: () => {} },
        cacheKey: "repository",
        contentKey,
        repoRoot: repo,
        commonDir: path.join(repo, ".git"),
        worktreeRoot: path.join(root, "templates"),
        sourceCommit: contentKey,
        backend: "native",
        requireSpace: async () => {},
        prepare: async (record) => void (await fs.mkdir(record.path, { recursive: true })),
      });
      await template!.release();
      generations.push(template!);
    }
    return generations;
  }

  const templateIds = async () => (await listTemplatesAsync(env)).map(({ id }) => id);

  function failTemplateDeletion(id: string) {
    const deleteRow = templateRegistry.deleteTemplateAsync;
    vi.spyOn(templateRegistry, "deleteTemplateAsync").mockImplementation(async (...args) => {
      if (args[1] === id) {
        throw new Error("synthetic registry failure");
      }
      return await deleteRow(...args);
    });
  }

  async function createRetiredCheckouts(suffixes: readonly string[]) {
    const parent = path.join(stateDir, "worktrees", "fingerprint");
    for (const suffix of suffixes) {
      await fs.mkdir(
        path.join(parent, `.openclaw-removing-01234567-89ab-4def-8abc-0123456789a${suffix}`),
        { recursive: true },
      );
    }
    return parent;
  }

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "openclaw-worktree-gc-"));
    repo = await initializeRepository(root);
    stateDir = await sharedState.beforeEach(root);
    env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    now = Date.now();
    setRuntimeConfigSnapshot({});
    service = new ManagedWorktreeService({ env });
  });

  afterEach(async (ctx) => {
    clearRuntimeConfigSnapshot();
    await sharedState.afterEach(env, ctx.task.result?.state === "fail");
    await fs.rm(root, { recursive: true, force: true });
  });
  afterAll(() => sharedState.close(true));

  it("skips allocation leases for registered artifacts and discovers a later orphan", async () => {
    const registered = await materializeDownstreamFixture("retained");
    const acquire = vi.spyOn(allocation, "withWorktreeAllocationLease");
    try {
      expect((await service.gc()).orphansDeleted).toBe(0);
      expect((await service.gc()).orphansDeleted).toBe(0);
      expect(acquire.mock.calls.length).toBe(0);
      const orphan = await fs.mkdtemp(path.join(path.dirname(registered.path), "orphan-"));
      expect((await service.gc()).orphansDeleted).toBe(1);
      expect(acquire.mock.calls.length).toBe(1);
      await expect(fs.stat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
      await git(repo, "branch", "openclaw/later-orphan");
      expect((await service.gc()).failedCount).toBe(0);
      expect(acquire.mock.calls.length).toBe(1);
      expect(await git(repo, "branch", "--list", "openclaw/later-orphan")).toBe("");
      expect(await fs.readFile(path.join(registered.path, "README.md"), "utf8")).toBe("base\n");
    } finally {
      acquire.mockRestore();
    }
  });

  it("lets its caller stop between the last template removal and orphan cleanup", async () => {
    const template = await prepareWorktreeTemplate({
      env,
      now: () => 1,
      options: { commitGuard: () => {} },
      cacheKey: "runtime",
      contentKey: "commit",
      repoRoot: repo,
      commonDir: path.join(repo, ".git"),
      worktreeRoot: path.join(root, "templates"),
      sourceCommit: "commit",
      backend: "sandbox-test",
      requireSpace: async () => {},
      validate: async () => true,
      prepare: async (record) => void (await fs.mkdir(record.path, { recursive: true })),
    });
    await template!.release();
    const orphan = path.join(stateDir, "worktrees", "another-fingerprint", "orphan");
    await fs.mkdir(orphan, { recursive: true });
    let removing = false;
    let stopping = false;

    await expect(
      service.gc({
        beforeTemplateRemoval: async () => {
          removing = true;
        },
        checkpoint: async () => {
          stopping = removing;
        },
        commitGuard: () => {
          if (stopping) {
            throw new Error("stopped");
          }
        },
      }),
    ).rejects.toThrow("stopped");
    expect(await listTemplatesAsync(env)).toEqual([]);
    expect(await fs.stat(orphan)).toBeTruthy();
  });

  it("lets its caller stop between two orphan removals", async () => {
    const orphans = ["first", "second"].map((name) =>
      path.join(stateDir, "worktrees", "another-fingerprint", name),
    );
    await Promise.all(orphans.map((orphan) => fs.mkdir(orphan, { recursive: true })));
    let started = 0;
    let stopping = false;

    const warnings = createWarnLogCapture("openclaw-orphan-suspend");
    await expect(
      service.gc({
        beforeArtifactRemoval: () => {
          if (started++ > 0) {
            stopping = true;
            throw new Error("stopped");
          }
        },
        commitGuard: () => {
          if (stopping) {
            throw new Error("stopped");
          }
        },
      }),
    ).rejects.toThrow("stopped");
    const kept = await Promise.all(
      orphans.map((orphan) =>
        fs.stat(orphan).then(
          () => orphan,
          () => "",
        ),
      ),
    );
    expect(kept.filter(Boolean)).toHaveLength(1);
    expect(await warnings.findText("worktree orphan cleanup deferred")).toBeUndefined();
    warnings.cleanup();
  });

  it("retires unpublished templates with missing directories while ordinary removal waits", async () => {
    let clock = Date.now();
    const prepare = async (contentKey: string) => {
      const template = await prepareWorktreeTemplate({
        env,
        now: () => clock++,
        options: { commitGuard: () => {} },
        cacheKey: "repository",
        contentKey,
        repoRoot: repo,
        commonDir: path.join(repo, ".git"),
        worktreeRoot: path.join(root, "templates"),
        sourceCommit: contentKey,
        backend: "native",
        requireSpace: async () => {},
        prepare: async (record) =>
          void (await git(repo, "worktree", "add", "--detach", record.path)),
      });
      await template!.release();
      return template!;
    };
    const held = await prepare("commit-1");
    const idle = await prepare("commit-2");
    const current = await prepare("commit-3");
    const reader = await retainWorktreeTemplate(env, held, () => {});
    const building = {
      cacheKey: "preparing:in-flight",
      id: "in-flight",
      repoRoot: current.repoRoot,
      commonDir: current.commonDir,
      worktreeRoot: current.worktreeRoot,
      path: path.join(root, "templates", ".templates", "in-flight"),
      backend: current.backend,
      sourceCommit: "commit-4",
      contentKey: "commit-4",
      status: "preparing" as const,
      createdAt: clock,
      lastUsedAt: clock,
    };
    await reserveTemplateAsync(env, building, () => {});
    const builder = await retainWorktreeTemplate(env, building, () => {});
    for (const template of [held, idle]) {
      await fs.rm(template.path, { recursive: true, force: true });
    }
    const registrations = async () =>
      (await git(repo, "worktree", "list", "--porcelain"))
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => line.slice("worktree ".length));
    expect(await registrations()).toEqual(expect.arrayContaining([held.path, idle.path]));
    const ordinary = await materializeRunOwnedFixture("ordinary-backlog", "workboard");
    await git(repo, "worktree", "lock", "--reason", "openclaw pid=999999", ordinary.path);
    await ageForCollection(ordinary.id);
    const waitingGate = createEnteredGate();
    const beforeTemplateRemoval = vi.fn(async () => {});
    const logical = service.gc({
      deferArtifacts: true,
      beforeRemoval: waitingGate.wait,
      beforeTemplateRemoval,
    });
    const events: string[] = [];
    const retain = templateRegistry.retainTemplateReaderAsync;
    const remove = nativeWorktreeFilesystem.remove;
    const run = worktreeGit.requireGit;
    const deleteRow = templateRegistry.deleteTemplateAsync;
    vi.spyOn(templateRegistry, "hasTemplateReadersAsync").mockResolvedValue(false);
    vi.spyOn(templateRegistry, "retainTemplateReaderAsync").mockImplementation(async (...args) => {
      const retained = await retain(...args);
      events.push(
        `reader ${"id" in args[1] ? args[1].id : "selection"} ${retained ? "held" : "refused"}`,
      );
      return retained;
    });
    vi.spyOn(nativeWorktreeFilesystem, "remove").mockImplementation(async (target, options) => {
      events.push(`remove ${path.basename(target)}`);
      return await remove(target, options);
    });
    vi.spyOn(worktreeGit, "requireGit").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "worktree" && args[1] === "remove") {
        events.push(`unregister ${path.basename(args.at(-1)!)}`);
      }
      return await run(cwd, args, options);
    });
    vi.spyOn(templateRegistry, "deleteTemplateAsync").mockImplementation(async (...args) => {
      events.push(`delete ${args[1]}`);
      return await deleteRow(...args);
    });
    try {
      await waitingGate.entered;
      const admitOrphanRemoval = vi.fn(() => true);

      const result = await service.collectArtifacts({ admitOrphanRemoval });

      expect(result.failedCount).toBe(0);
      expect(admitOrphanRemoval.mock.calls.flat()).not.toContain(false);
      expect(events).toEqual([
        `reader ${held.id} refused`,
        `reader ${idle.id} held`,
        `remove ${idle.id}`,
        `unregister ${idle.id}`,
        `delete ${idle.id}`,
      ]);
      expect((await listTemplatesAsync(env)).map(({ id, cacheKey }) => [id, cacheKey])).toEqual(
        expect.arrayContaining([
          [held.id, `retired:${held.id}`],
          [current.id, "repository"],
          [building.id, building.cacheKey],
        ]),
      );
      expect(await listTemplatesAsync(env)).toHaveLength(3);
      expect(await registrations()).toContain(held.path);
      expect(await registrations()).not.toContain(idle.path);
    } finally {
      vi.restoreAllMocks();
      waitingGate.release();
      await logical;
      await reader!.release();
    }
    expect(beforeTemplateRemoval).toHaveBeenCalledOnce();
    await service.collectArtifacts({ admitOrphanRemoval: () => true });
    expect((await templateIds()).toSorted()).toEqual([current.id, building.id].toSorted());
    expect(await registrations()).not.toContain(held.path);
    await builder!.release();
  });

  it("resumes retired template cleanup after candidates that keep failing", async () => {
    const generations = await prepareTemplateGenerations(7);
    const failing = new Set(generations.slice(0, 4).map((template) => template.path));
    await fs.rm(generations[5]!.path, { recursive: true, force: true });
    const reader = await retainWorktreeTemplate(env, generations[5]!, () => {});
    const remove = nativeWorktreeFilesystem.remove;
    vi.spyOn(nativeWorktreeFilesystem, "remove").mockImplementation(async (target, options) => {
      if (failing.has(target)) {
        throw new Error("synthetic deletion failure");
      }
      return await remove(target, options);
    });
    const sweep = () => {
      let slots = 4;
      return service.collectArtifacts({
        admitOrphanRemoval: (alreadyRetired) => alreadyRetired || slots-- > 0,
      });
    };
    try {
      expect((await sweep()).failedCount).toBe(4);
      expect(await listTemplatesAsync(env)).toHaveLength(7);

      await sweep();

      const remaining = await templateIds();
      expect(remaining).not.toContain(generations[4]!.id);
      expect(remaining).toEqual(
        expect.arrayContaining(
          [...generations.slice(0, 4), generations[5]!, generations[6]!].map(({ id }) => id),
        ),
      );
      await expect(fs.stat(generations[4]!.path)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      vi.restoreAllMocks();
      await reader!.release();
    }
  });

  it("stops retired template discovery when the sweep budget is closed", async () => {
    const generations = await prepareTemplateGenerations(3);
    const retired = generations.slice(0, 2);
    for (const template of retired) {
      await fs.rm(template.path, { recursive: true, force: true });
    }
    const probe = vi.spyOn(worktreeGit, "worktreePathExists");
    const closed = vi.fn(() => false);
    try {
      await service.collectArtifacts({ admitOrphanRemoval: closed });

      expect(closed.mock.calls).toEqual([[true]]);
      const probed = probe.mock.calls.map(([target]) => target);
      expect(probed).not.toEqual(expect.arrayContaining([retired[0]!.path]));
      expect(probed).not.toEqual(expect.arrayContaining([retired[1]!.path]));
      expect(await listTemplatesAsync(env)).toHaveLength(3);
    } finally {
      probe.mockRestore();
    }
    await service.collectArtifacts({ admitOrphanRemoval: () => true });
    expect(await templateIds()).toEqual([generations[2]!.id]);
  });

  it("advances retired templates and checkouts when either uses a whole sweep budget", async () => {
    const generations = await prepareTemplateGenerations(2);
    await fs.rm(generations[0]!.path, { recursive: true, force: true });
    const parent = await createRetiredCheckouts(["a", "b", "c", "d", "e", "f"]);
    const sweep = () => {
      let budget = 3;
      return service.collectArtifacts({ admitOrphanRemoval: () => budget-- > 0 });
    };

    const first = await sweep();
    expect(await templateIds()).toEqual([generations[1]!.id]);
    expect(first.orphansDeleted).toBe(0);
    expect((await sweep()).orphansDeleted).toBe(1);
    expect((await sweep()).orphansDeleted).toBe(1);
    expect(await fs.readdir(parent)).toHaveLength(4);
  });

  it("resumes missing-template cleanup past a failure while physical removal is deferred", async () => {
    const generations = await prepareTemplateGenerations(4);
    const [deferred, failing, healthy] = generations;
    for (const template of [failing!, healthy!]) {
      await fs.rm(template.path, { recursive: true, force: true });
    }
    failTemplateDeletion(failing!.id);
    const sweep = () => {
      let budget = 3;
      return service.collectArtifacts({
        admitOrphanRemoval: (alreadyRetired) => alreadyRetired && budget-- > 0,
      });
    };
    try {
      expect((await sweep()).failedCount).toBe(1);
      expect(await templateIds()).toContain(healthy!.id);

      await sweep();

      const remaining = await templateIds();
      expect(remaining).not.toContain(healthy!.id);
      expect(remaining).toEqual(expect.arrayContaining([deferred!.id, failing!.id]));
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("gives missing templates, checkouts, on-disk templates and snapshots each a first turn", async () => {
    const expired = await materializeRegisteredFixture("expiry-backlog");
    await removeForExpiry(service, expired);
    await updateRegistryWorktree(env, expired.id, {
      removedAt: Date.now() - SNAPSHOT_RETENTION_MS - 1,
    });
    const generations = await prepareTemplateGenerations(7);
    const missing = generations.slice(0, 4);
    const present = generations.slice(4, 6);
    for (const template of missing) {
      await fs.rm(template.path, { recursive: true, force: true });
    }
    const parent = await createRetiredCheckouts(["a", "b", "c", "d", "e", "f"]);
    let elapsed = 0;
    const failing = new Set(missing.map(({ id }) => id));
    const deleteRow = templateRegistry.deleteTemplateAsync;
    vi.spyOn(templateRegistry, "deleteTemplateAsync").mockImplementation(async (...args) => {
      if (failing.has(args[1])) {
        elapsed += 2;
        throw new Error("synthetic Git cleanup timeout");
      }
      return await deleteRow(...args);
    });
    const deleteCheckout = retiredCleanup.deleteRetiredCheckout;
    vi.spyOn(retiredCleanup, "deleteRetiredCheckout").mockImplementation(async (...args) => {
      await deleteCheckout(...args);
      elapsed += 2;
    });
    const remove = nativeWorktreeFilesystem.remove;
    vi.spyOn(nativeWorktreeFilesystem, "remove").mockImplementation(async (target, options) => {
      await remove(target, options);
      elapsed += 1;
    });
    const sweep = () => {
      elapsed = 0;
      return service.collectArtifacts({ admitOrphanRemoval: () => elapsed < 4 });
    };
    try {
      expect((await sweep()).failedCount).toBe(2);
      expect((await sweep()).orphansDeleted).toBe(2);
      await sweep();

      const remaining = await templateIds();
      expect(remaining).not.toEqual(expect.arrayContaining([present[0]!.id]));
      expect(remaining).not.toEqual(expect.arrayContaining([present[1]!.id]));
      expect(remaining).toEqual(expect.arrayContaining(missing.map(({ id }) => id)));
      expect(await fs.readdir(parent)).toHaveLength(4);
      expect(getRegistryWorktree(env, expired.id)?.snapshotRef).toBeTruthy();
      expect((await sweep()).snapshotsPruned).toBe(1);
      expect(getRegistryWorktree(env, expired.id)).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("passes skipped records and attempts each retired template once per sweep", async () => {
    const generations = await prepareTemplateGenerations(4);
    const [first, , missing] = generations;
    await fs.rm(missing!.path, { recursive: true, force: true });
    const cursor = {};
    const sweep = (checks: number, presentFirst = false) => {
      const physical = presentFirst;
      let remaining = checks;
      const failures: string[] = [];
      return collectRetiredWorktreeTemplates(
        env,
        {
          commitGuard: () => {},
          cursor,
          presentFirst,
          admitRemoval: (alreadyRemoved) => (alreadyRemoved ? remaining-- > 0 : physical),
        },
        (_error, id) => {
          failures.push(id);
        },
      ).then(() => failures);
    };

    await sweep(3);
    expect(await templateIds()).toContain(missing!.id);
    await sweep(2);
    expect(await templateIds()).not.toContain(missing!.id);

    failTemplateDeletion(first!.id);
    try {
      expect(await sweep(10, true)).toEqual([first!.id]);
    } finally {
      vi.restoreAllMocks();
    }
    expect((await templateIds()).toSorted()).toEqual([first!.id, generations[3]!.id].toSorted());
  });

  it("exempts manual worktrees and garbage collects idle run-owned worktrees", async () => {
    const manual = await materializeDownstreamFixture("manual-idle");
    const created = await materializeRunOwnedFixture("idle-dead", "workboard");
    const fresh = await materializeRunOwnedFixture("recent", "workboard");
    await git(repo, "worktree", "lock", "--reason", "openclaw pid=999999", created.path);
    for (const record of [manual, created]) {
      await ageForCollection(record.id);
    }

    const result = await service.gc();
    expect(result.removed).toEqual([created.id]);
    expect(result.idleSkips).toEqual({ notIdle: 1, ownerKind: 1 });
    expect(formatWorktreeGcResult(result)).toContain(
      "not yet idle 1; not idle-collected by owner kind 1",
    );
    expect(getRegistryWorktree(env, fresh.id)?.removedAt).toBeUndefined();
    expect(getRegistryWorktree(env, created.id)?.snapshotRef).toBeTruthy();
    expect(getRegistryWorktree(env, manual.id)?.removedAt).toBeUndefined();
    expect(await fs.stat(manual.path)).toBeTruthy();
  });

  it("keeps a broken scratch clone inside a session checkout from failing cleanup or blocking eviction", async () => {
    const parent = await materializeRunOwnedFixture("scratch-parent", "session");
    const scratch = path.join(parent.path, ".openclaw", "tmp", "repos", "openclaworg");
    await fs.mkdir(scratch, { recursive: true });
    await git(scratch, "init", "-q");
    const child = path.join(root, "scratch-child");
    await fs.mkdir(child);
    await insertRegistryWorktree(env, {
      ...parent,
      id: "scratch-child",
      ownerKind: "manual",
      ownerId: undefined,
      repoRoot: scratch,
      path: child,
      branch: "openclaw/scratch-child",
    });
    await fs.rm(path.join(scratch, ".git"), { recursive: true, force: true });
    await fs.writeFile(path.join(scratch, ".git"), "gitdir: missing\n");

    const active = await service.gc();
    expect(active.issues).not.toContainEqual(expect.objectContaining({ id: scratch }));
    expect(active.failedCount).toBe(0);
    await ageForCollection(parent.id);
    const idle = await service.gc();
    expect(idle.failedCount).toBe(0);
    expect(idle.eligibleCount).toBe(1);
    expect(idle.removed).toEqual([parent.id]);
  });

  it.each([
    ["ordinary", "continue"],
    ["ordinary", "reject"],
    ["retired", "continue"],
    ["retired", "reject"],
  ] as const)(
    "reports a failed %s template removal before proceeding when checkpoints %s",
    async (kind, action) => {
      const blocked = path.join(root, "blocked-templates");
      await fs.writeFile(blocked, "marker");
      for (const id of ["first", "second"]) {
        await reserveTemplateAsync(
          env,
          {
            id,
            cacheKey: kind === "retired" ? `retired:${id}` : id,
            repoRoot: path.join(blocked, "repo"),
            commonDir: path.join(blocked, "repo", ".git"),
            worktreeRoot: blocked,
            path: path.join(blocked, ".templates", id),
            backend: "native",
            sourceCommit: "d".repeat(40),
            contentKey: id,
            status: "preparing",
            createdAt: 1,
            lastUsedAt: 1,
          },
          () => {},
        );
      }
      const stopped = new Error("checkpoint unavailable");
      const observed: number[] = [];
      let published = 0;
      const observe = async () => {
        observed.push(published);
      };
      const run = service.gc({
        beforeTemplateRemoval: observe,
        beforeOrphanRemoval: observe,
        checkpoint: async (result) => {
          const failures = result.failuresByStage?.templates ?? 0;
          if (failures === 1 && action === "reject") {
            throw stopped;
          }
          published = failures;
        },
      });
      if (action === "reject") {
        await expect(run).rejects.toBe(stopped);
        expect(observed).toEqual([0]);
      } else {
        await expect(run).resolves.toMatchObject({
          failedCount: 2,
          failuresByStage: { templates: 2 },
        });
        expect(observed).toEqual([0, 1]);
      }
      expect(await fs.readFile(blocked, "utf8")).toBe("marker");
    },
  );

  it("reclaims preparing templates abandoned by an earlier process and keeps live builds", async () => {
    const started = Math.floor(Date.now() - process.uptime() * 1000);
    const row = async (id: string, createdAt: number) => {
      const record = {
        cacheKey: `preparing:${id}`,
        id,
        repoRoot: repo,
        commonDir: path.join(repo, ".git"),
        worktreeRoot: path.join(root, "templates"),
        path: path.join(root, "templates", ".templates", id),
        backend: "native",
        sourceCommit: id,
        contentKey: id,
        status: "preparing" as const,
        createdAt,
        lastUsedAt: createdAt,
      };
      await fs.mkdir(record.path, { recursive: true });
      await reserveTemplateAsync(env, record, () => {});
      return record;
    };
    const abandoned = await row("abandoned", started - 60_000);
    const building = await row("building", Date.now());
    const builder = await retainWorktreeTemplate(env, building, () => {});
    try {
      await service.gc();
      expect((await listTemplatesAsync(env)).map(({ id }) => id)).toEqual([building.id]);
      await expect(fs.stat(abandoned.path)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await fs.stat(building.path)).isDirectory()).toBe(true);
    } finally {
      await builder!.release();
    }
  });

  it.each([{ automatic: true }, {}, { retryDeferred: true }])(
    "keeps cleanup and eligible Git maintenance running with a writable source %j",
    async (params) => {
      const writable = await initializeRepository(path.join(root, "writable"));
      await materializeDownstreamFixture("active", { repoRoot: writable });
      const idle = await materializeRunOwnedFixture("idle", "workboard");
      await ageForCollection(idle.id);
      setRuntimeConfigSnapshot({
        agents: {
          entries: {
            main: { workspace: writable, sandbox: { mode: "all", workspaceAccess: "rw" } },
          },
        },
      });
      const stageMissingBlob = async (source: string) => {
        const remote = path.join(path.dirname(source), "remote.git");
        await git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
        const oid = await requireGit(remote, ["hash-object", "-w", "--stdin"], {
          input: "staged\n",
        });
        await git(source, "update-index", "--add", "--cacheinfo", `100644,${oid},staged.txt`);
        await git(source, "config", "remote.origin.promisor", "true");
        return async () =>
          (
            await worktreeGit.runGit(source, ["cat-file", "-e", oid], {
              env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
            })
          ).code !== 0;
      };
      const writableMissing = await stageMissingBlob(writable);
      const eligibleMissing = await stageMissingBlob(repo);
      using commands = vi.spyOn(gitExec, "executeGitCommand");
      const result = await service.gc(params);
      expect(result.removed).toEqual([idle.id]);
      expect(result.gitMaintenance).toMatchObject({ repoRoot: repo, stage: "completed" });
      expect(result.issues).toContainEqual({
        id: writable,
        stage: "git-maintenance",
        outcome: "deferred",
        reason: expect.stringContaining("sandbox"),
      });
      const maintenanceRoots = commands.mock.calls
        .filter((call) => call[2]?.operation === "worktree.maintenance")
        .map(([cwd]) => cwd);
      expect(maintenanceRoots).toContain(repo);
      expect(maintenanceRoots).not.toContain(writable);
      expect(await writableMissing()).toBe(true);
      expect(await eligibleMissing()).toBe(!("retryDeferred" in params));
    },
  );

  async function reserveOnDisk(id: string, cacheKey: string, createdAt: number) {
    const record = {
      cacheKey,
      id,
      repoRoot: repo,
      commonDir: path.join(repo, ".git"),
      worktreeRoot: path.join(root, "templates"),
      path: path.join(root, "templates", ".templates", id),
      backend: "native",
      sourceCommit: id,
      contentKey: id,
      status: "preparing" as const,
      createdAt,
      lastUsedAt: createdAt,
    };
    await fs.mkdir(record.path, { recursive: true });
    await reserveTemplateAsync(env, record, () => {});
    return record;
  }

  function treatAsBtrfsSubvolume(directory: string) {
    const lstat = fs.lstat.bind(fs);
    const statfs = fs.statfs.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(async (target, options) => {
      const stat = await lstat(target, options);
      return target === directory ? Object.assign(stat, { ino: 256 }) : stat;
    });
    vi.spyOn(fs, "statfs").mockImplementation(async (target, options) => {
      const stat = await statfs(target, options);
      return target === directory ? Object.assign(stat, { type: 0x9123683e }) : stat;
    });
    return vi
      .spyOn(retiredCleanup, "deleteRetiredCheckout")
      .mockImplementation(async (target) => await fs.rm(target, { recursive: true }));
  }

  it("reclaims an abandoned Btrfs template while host pressure holds other removals", async () => {
    const createdAt = Math.floor(Date.now() - process.uptime() * 1000) - 60_000;
    const record = await reserveOnDisk("abandoned", "preparing:abandoned", createdAt);
    const deleteSubvolume = treatAsBtrfsSubvolume(record.path);
    try {
      const result = await service.gc({
        beforeTemplateRemoval: async (subvolume) => {
          if (!subvolume) {
            throw new Error("waiting for host IO pressure");
          }
        },
      });

      expect(result.failedCount).toBe(0);
      expect(deleteSubvolume).toHaveBeenCalledWith(record.path, expect.anything());
      expect(await templateIds()).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("drains retired Btrfs templates queued behind one waiting for host pressure", async () => {
    const recursive = await reserveOnDisk("recursive", "retired:recursive", 1);
    const subvolume = await reserveOnDisk("subvolume", "retired:subvolume", 2);
    treatAsBtrfsSubvolume(subvolume.path);
    try {
      await service.collectArtifacts({ admitOrphanRemoval: (alreadyRetired) => alreadyRetired });

      expect(await templateIds()).toEqual([recursive.id]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("drains retired siblings after restart despite activity and a new checkout claim", async () => {
    useFreshStateDir();
    const live = await materializeRegisteredFixture("active");
    const removed = await materializeRegisteredFixture("removed");
    await fs.writeFile(path.join(removed.path, "unsaved.txt"), "recover me");
    const runCommand = commandRunner.runCommandWithTimeout;
    const interrupted = createDeferred<string>();
    using worker = vi
      .spyOn(commandRunner, "runCommandWithTimeout")
      .mockImplementation(async (argv, options) => {
        const target = argv.at(-1)!;
        if (path.basename(target).startsWith(`.openclaw-removing-${removed.id}.`)) {
          await fs.unlink(path.join(target, "README.md"));
          interrupted.resolve(target);
          return {
            stdout: "",
            stderr: "",
            code: null,
            signal: "SIGTERM",
            killed: true,
            termination: "signal",
          };
        }
        return runCommand(argv, options);
      });
    const snapshot = await service.remove({ id: removed.id, reason: "shutdown" });
    const leftover = await interrupted.promise;
    worker.mockRestore();
    const parent = path.dirname(live.path);
    const retired = (id = "") =>
      path.join(
        parent,
        `.openclaw-removing-${id ? `${id}.` : ""}01234567-89ab-4def-8abc-0123456789ab`,
      );
    const claimed = path.join(parent, "new-claim");
    expect(await fs.readFile(path.join(leftover, "unsaved.txt"), "utf8")).toBe("recover me");
    for (const directory of [retired(), claimed, retired(live.id)]) {
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, "payload"), "keep until verified");
    }
    await closeOpenClawStateDatabaseAsync();
    const restarted = new ManagedWorktreeService({ env });
    const allocate = allocation.withWorktreeAllocationLease;
    let changes = 0;
    using admission = vi
      .spyOn(allocation, "withWorktreeAllocationLease")
      .mockImplementation(async (params, run) => {
        await updateRegistryWorktree(env, live.id, { lastActiveAt: now + ++changes });
        if (changes === 1) {
          await insertRegistryWorktree(env, {
            ...live,
            id: "claim",
            path: claimed,
            branch: "openclaw/claim",
          });
        }
        return allocate(params, run);
      });
    const result = await restarted.gc({ automatic: true });
    admission.mockRestore();
    expect(result).toMatchObject({ orphansDeleted: 2, failedCount: 0, snapshotsPruned: 0 });
    expect(await git(repo, "show", `${snapshot.snapshotRef}:unsaved.txt`)).toBe("recover me");
    for (const directory of [leftover, retired()]) {
      await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    }
    for (const directory of [claimed, retired(live.id)]) {
      expect(await fs.readFile(path.join(directory, "payload"), "utf8")).toBe(
        "keep until verified",
      );
    }
  });

  it.each(["activity", "new owner", "restore"])(
    "rechecks a retired claim during Git inspection: %s",
    async (change) => {
      const record = await materializeRegisteredFixture("interrupted");
      const live = await materializeDownstreamFixture("still-live");
      const retired = path.join(
        path.dirname(record.path),
        `.openclaw-removing-${record.id}.01234567-89ab-4def-8abc-0123456789ab`,
      );
      const marker = await fs.readFile(path.join(record.path, ".git"));
      await git(repo, "worktree", "remove", "--force", "--", record.path);
      await updateRegistryWorktree(env, record.id, { removedAt: now });
      await fs.mkdir(retired);
      await fs.writeFile(path.join(retired, ".git"), marker);
      const list = worktreeGit.listGitWorktrees;
      let changed = false;
      using inventory = vi
        .spyOn(worktreeGit, "listGitWorktrees")
        .mockImplementation(async (cwd, options) => {
          const result = await list(cwd, options);
          if (options?.lowerPriority && !changed) {
            changed = true;
            if (change === "activity") {
              await updateRegistryWorktree(env, live.id, { lastActiveAt: now + 1 });
            } else if (change === "new owner") {
              await insertRegistryWorktree(env, {
                ...live,
                id: "new-owner",
                path: retired,
                branch: "openclaw/new-owner",
              });
            } else {
              await updateRegistryWorktree(env, record.id, { removedAt: undefined });
            }
          }
          return result;
        });
      const result = await service.gc({ automatic: true });
      expect(inventory).toHaveBeenCalledWith(
        repo,
        expect.objectContaining({ lowerPriority: true }),
      );
      expect(changed).toBe(true);
      if (change === "activity") {
        expect(result).toMatchObject({ orphansDeleted: 1, failedCount: 0 });
        await expect(fs.stat(retired)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(result.orphansDeleted).toBe(0);
        expect(await fs.readFile(path.join(retired, ".git"))).toEqual(marker);
      }
    },
  );

  it.each(["registered", "changed repository"])(
    "preserves a markerless retirement: %s",
    async (state) => {
      const record = await materializeRegisteredFixture("registered");
      const retired = path.join(
        path.dirname(record.path),
        `.openclaw-removing-${record.id}.01234567-89ab-4def-8abc-0123456789ab`,
      );
      if (state === "registered") {
        await git(repo, "worktree", "move", record.path, retired);
        await fs.unlink(path.join(retired, ".git"));
        expect(await git(repo, "worktree", "list", "--porcelain")).toContain(retired);
      } else {
        await git(repo, "worktree", "remove", record.path);
        await git(repo, "config", "remote.origin.url", "https://example.invalid/other.git");
        await fs.mkdir(retired);
      }
      await updateRegistryWorktree(env, record.id, { removedAt: now });
      await fs.writeFile(path.join(retired, "edits"), "not captured");
      const result = await service.gc({ retryDeferred: true });
      expect(result.orphansDeleted).toBe(0);
      expect(await fs.readFile(path.join(retired, "edits"), "utf8")).toBe("not captured");
      expect(result.retiredCheckoutPaths).toEqual([retired]);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          stage: "orphans",
          outcome: "deferred",
          id: retired,
          reason: expect.stringContaining(
            state === "registered" ? "Git still lists" : "repository identity changed",
          ),
        }),
      );
    },
  );

  it("preserves a replacement during the orphan pacing wait", async () => {
    const parent = path.join(stateDir, "worktrees", "fingerprint");
    await fs.mkdir(path.join(parent, "orphan"), { recursive: true });
    let replacement = "";
    const result = await service.gc({
      beforeOrphanRemoval: async () => {
        const [name] = await fs.readdir(parent);
        replacement = path.join(parent, name!);
        await fs.rename(replacement, path.join(root, "previous"));
        await fs.mkdir(replacement);
        await fs.writeFile(path.join(replacement, "edits"), "uncaptured");
      },
    });
    expect(result.orphansDeleted).toBe(0);
    expect(await fs.readFile(path.join(replacement, "edits"), "utf8")).toBe("uncaptured");
  });

  async function leaveRetirement(storage: string, parent = "0123456789abcdef", id = "expired") {
    const directory = path.join(
      storage,
      parent,
      `.openclaw-removing-${id}.01234567-89ab-4def-8abc-0123456789ab`,
    );
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "edits"), "unverified");
    return directory;
  }

  it("reports markerless retirements in both roots after their records expire", async () => {
    const worktreeRoot = path.join(root, "custom");
    service = new ManagedWorktreeService({ env, getConfig: () => ({ worktreeRoot }) });
    const custom = await leaveRetirement(worktreeRoot);
    const unrelated = await leaveRetirement(worktreeRoot, "documents");
    const first = await service.gc({ automatic: true });
    expect(first.retiredCheckoutBacklog).toEqual({
      directories: 1,
      directoriesComplete: true,
      bytes: 10,
      bytesComplete: true,
    });
    expect(first.retiredCheckoutPaths).toEqual([custom]);

    const defaultRoot = path.join(stateDir, "worktrees");
    const previous = await leaveRetirement(defaultRoot);
    const stat = fs.stat;
    using _ = vi
      .spyOn(fs, "stat")
      .mockImplementation((target, options) =>
        stat(target === worktreeRoot ? defaultRoot : target, options),
      );
    const result = await service.gc({ retryDeferred: true });
    expect(result.retiredCheckoutBacklog).toMatchObject({ directories: 2, bytes: 20 });
    expect(result.retiredCheckoutPaths.toSorted()).toEqual([custom, previous].toSorted());
    expect(await fs.readFile(path.join(unrelated, "edits"), "utf8")).toBe("unverified");
    for (const retired of [custom, previous]) {
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          stage: "orphans",
          outcome: "deferred",
          id: retired,
          reason: expect.stringContaining("no matching worktree record"),
        }),
      );
      expect(await fs.readFile(path.join(retired, "edits"), "utf8")).toBe("unverified");
    }
  });

  async function mountAlias(storage: string, alias: string) {
    await fs.symlink(storage, alias, process.platform === "win32" ? "junction" : "dir");
    const realpath = fs.realpath;
    return vi
      .spyOn(fs, "realpath")
      .mockImplementation((target) =>
        target === alias ? Promise.resolve(alias) : realpath(target),
      );
  }

  it("counts a mounted alias once when the storage paths have different realpaths", async ({
    onTestFinished,
  }) => {
    const logs = createDiagnosticLogRecordCapture();
    setLoggerOverride({ level: "info", consoleLevel: "silent", file: path.join(root, "gc.log") });
    onTestFinished(() => {
      logs.cleanup();
      setLoggerOverride(null);
      resetLogger();
    });
    const storage = path.join(stateDir, "worktrees");
    const retired = await leaveRetirement(storage);
    const worktreeRoot = path.join(root, "mount");
    using _ = await mountAlias(storage, worktreeRoot);
    await insertRegistryWorktree(
      env,
      makeWorktreeRecord(repo, "neighbor", {
        path: path.join(worktreeRoot, "0123456789abcdef", "neighbor"),
        removedAt: now,
      }),
    );
    const result = await new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeRoot }),
    }).gc();
    expect(result.retiredCheckoutBacklog).toEqual({
      directories: 1,
      directoriesComplete: true,
      bytes: 10,
      bytesComplete: true,
    });
    expect(result.retiredCheckoutPaths).toEqual([retired]);
    expect(result.deferredCount).toBe(1);
    await logs.flush();
    expect(logs.records.map((entry) => entry.message)).toContainEqual(
      expect.stringContaining("remaining=1 skipped=missing registry record (1)"),
    );
  });

  it("reports the current path when deletion defers after renaming an aliased retirement", async () => {
    const record = await materializeRegisteredFixture("deferred-alias");
    const marker = await fs.readFile(path.join(record.path, ".git"));
    await removeForExpiry(service, record);
    const parent = path.dirname(record.path);
    const original = path.join(
      parent,
      `.openclaw-removing-${record.id}.01234567-89ab-4def-8abc-0123456789ab`,
    );
    await fs.mkdir(original, { recursive: true });
    await fs.writeFile(path.join(original, ".git"), marker);
    const worktreeRoot = path.join(root, "z-mount");
    using _ = await mountAlias(path.dirname(parent), worktreeRoot);
    using worker = vi
      .spyOn(retiredCleanup, "deleteRetiredCheckout")
      .mockRejectedValueOnce(new RetiredCheckoutInUseError("in use"));
    const result = await new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeRoot }),
    }).gc();
    const held = worker.mock.calls[0]![0];
    expect(result.retiredCheckoutPaths).toEqual([held]);
    expect(result.issues).toEqual([expect.objectContaining({ id: held, reason: "in use" })]);
    expect((await fs.stat(held)).isDirectory()).toBe(true);
  });

  it.each([
    ["moved", "parent"],
    ["previous", "Git marker"],
    ["alias-first", "Git marker"],
    ["markerless", "Git marker"],
  ])("reports a %s custom retirement without removing it", async (layout, reason) => {
    const worktreeRoot = path.join(root, "custom");
    const retired = await leaveRetirement(worktreeRoot);
    await insertRegistryWorktree(
      env,
      makeWorktreeRecord(repo, "expired", {
        path: path.join(
          layout === "moved" ? path.join(root, "old") : worktreeRoot,
          "0123456789abcdef",
          "original",
        ),
        removedAt: now,
      }),
    );
    const alias = path.join(root, "a-mount");
    using _ = layout === "alias-first" ? await mountAlias(worktreeRoot, alias) : undefined;
    const current =
      layout === "previous"
        ? path.join(root, "new")
        : layout === "alias-first"
          ? alias
          : worktreeRoot;
    const result = await new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeRoot: current }),
    }).gc({ retryDeferred: true });
    expect(result.retiredCheckoutPaths).toEqual([retired]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        id: retired,
        outcome: "deferred",
        reason: expect.stringContaining(reason),
      }),
    );
    expect(await fs.readFile(path.join(retired, "edits"), "utf8")).toBe("unverified");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports readable retirements but defers deletion when a registered path is unreadable",
    async () => {
      const worktreeRoot = path.join(root, "custom");
      const retired = await leaveRetirement(worktreeRoot);
      const blocked = path.join(root, "old", "0123456789abcdef");
      await fs.mkdir(blocked, { recursive: true });
      await insertRegistryWorktree(
        env,
        makeWorktreeRecord(repo, "blocked", {
          path: path.join(blocked, "checkout"),
          removedAt: now,
        }),
      );
      const readable = [retired];
      for (const id of ["current", "former"]) {
        const storage = id === "current" ? worktreeRoot : path.join(root, "former");
        const directory = await leaveRetirement(storage, "0123456789abcdef", id);
        readable.push(directory);
        await insertRegistryWorktree(
          env,
          makeWorktreeRecord(repo, id, {
            path: path.join(path.dirname(directory), id),
            removedAt: now,
          }),
        );
      }
      const ordinary = path.join(stateDir, "worktrees", "other", "ordinary");
      await fs.mkdir(ordinary, { recursive: true });
      service = new ManagedWorktreeService({ env, getConfig: () => ({ worktreeRoot }) });
      await fs.chmod(blocked, 0o000);
      try {
        const result = await service.gc({ retryDeferred: true });
        expect(result).toMatchObject({ outcome: "deferred", orphansDeleted: 0 });
        expect(result.retiredCheckoutPaths.toSorted()).toEqual(readable.toSorted());
        for (const directory of readable.slice(1)) {
          expect(result.issues).toContainEqual(
            expect.objectContaining({
              id: directory,
              outcome: "deferred",
              reason: expect.stringContaining("access"),
            }),
          );
        }
        expect(result.issues).toContainEqual(
          expect.objectContaining({ stage: "orphans", id: "blocked", outcome: "deferred" }),
        );
        expect(await fs.readdir(ordinary)).toEqual([]);
      } finally {
        await fs.chmod(blocked, 0o700);
      }
      expect((await service.gc()).orphansDeleted).toBe(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports but does not remove orphans when the configured root cannot be resolved",
    async () => {
      const worktreeRoot = path.join(root, "loop");
      await fs.symlink("loop", worktreeRoot);
      const retired = await leaveRetirement(path.join(stateDir, "worktrees"));
      const ordinary = path.join(path.dirname(retired), "orphan");
      await fs.mkdir(ordinary);
      const result = await new ManagedWorktreeService({
        env,
        getConfig: () => ({ worktreeRoot }),
      }).gc();
      expect(result).toMatchObject({
        failedCount: 1,
        retiredCheckoutPaths: [retired],
        retiredCheckoutBacklog: {
          directories: 1,
          directoriesComplete: false,
          bytes: 10,
          bytesComplete: false,
        },
      });
      expect(await fs.readdir(ordinary)).toEqual([]);
    },
  );

  it("keeps the recovery link across interrupted expiry under a symlinked default root", async () => {
    useFreshStateDir();
    const physical = path.join(root, "physical-worktrees");
    await fs.mkdir(physical);
    await fs.mkdir(stateDir, { recursive: true });
    await fs.symlink(
      physical,
      path.join(stateDir, "worktrees"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const other = await service.create({
      repoRoot: repo,
      name: "expiry-unrelated",
      baseRef: "HEAD",
    });
    await removeForExpiry(service, other);
    await updateRegistryWorktree(env, other.id, { removedAt: now - SNAPSHOT_RETENTION_MS - 1 });
    const created = await service.create({
      repoRoot: repo,
      name: "expiry-interrupted",
      baseRef: "HEAD",
    });
    expect(path.dirname(path.dirname(created.path))).toBe(physical);
    await fs.writeFile(path.join(created.path, "edits"), "saved edit");
    const removed = await removeForExpiry(service, created);
    await updateRegistryWorktree(env, created.id, { removedAt: now - SNAPSHOT_RETENTION_MS - 1 });
    const retired = path.join(
      path.dirname(created.path),
      `.openclaw-removing-${created.id}.01234567-89ab-4def-8abc-0123456789ab`,
    );
    await fs.mkdir(retired, { recursive: true });
    await fs.writeFile(path.join(retired, "edits"), "saved edit");
    const stopped = await service.gc({
      beforeOrphanRemoval: async () => {
        throw new SpawnBrokerError("Spawn broker is unavailable");
      },
    });
    expect(getRegistryWorktree(env, other.id)).toBeUndefined();
    expect(stopped).toMatchObject({ failedCount: 1, orphansDeleted: 0, snapshotsPruned: 1 });
    expect(stopped.retiredCheckoutPaths).toEqual([
      expect.stringContaining(`.openclaw-removing-${created.id}.`),
    ]);
    expect(getRegistryWorktree(env, created.id)?.snapshotRef).toBe(removed.snapshotRef);
    expect(await git(repo, "show", `${removed.snapshotRef}:edits`)).toBe("saved edit");
    await closeOpenClawStateDatabaseAsync();
    const restarted = new ManagedWorktreeService({ env });
    expect(await restarted.gc()).toMatchObject({
      orphansDeleted: 1,
      snapshotsPruned: 1,
      failedCount: 0,
    });
    expect(getRegistryWorktree(env, created.id)).toBeUndefined();
    expect(await fs.readdir(path.dirname(retired))).toEqual([]);
  });

  it("finishes the sweep when a queued sibling disappears after enumeration", async () => {
    const parent = await createRetiredCheckouts(["a", "b", "c"]);
    let finished = false;
    const result = await service.gc({
      automatic: true,
      beforeOrphanRemoval: async () => {
        if (!finished) {
          const sibling = (await fs.readdir(parent)).find((name) =>
            name.startsWith(".openclaw-removing-"),
          );
          await fs.rmdir(path.join(parent, sibling!));
          finished = true;
        }
      },
    });
    expect(result).toMatchObject({ orphansDeleted: 2, failedCount: 0 });
    expect(await fs.readdir(parent)).toEqual([]);
  });

  it("keeps a pending restore's retirement without blocking an unrelated orphan", async () => {
    const restoring = await service.create({ repoRoot: repo, name: "restoring", baseRef: "HEAD" });
    await git(repo, "worktree", "remove", restoring.path);
    await updateRegistryWorktree(env, restoring.id, { removedAt: now });
    await allocation.withWorktreeAllocationLease({ env, id: restoring.id }, (guard) =>
      reservePendingWorktree(env, restoring, guard.workerAuthority),
    );
    const parent = path.dirname(restoring.path);
    const retired = path.join(
      parent,
      `.openclaw-removing-${restoring.id}.01234567-89ab-4def-8abc-0123456789ab`,
    );
    await fs.mkdir(retired);
    await fs.writeFile(path.join(retired, "payload"), "pending restore");
    const orphan = await fs.mkdtemp(path.join(parent, "orphan-"));
    expect(await service.gc({ automatic: true })).toMatchObject({
      orphansDeleted: 1,
      failedCount: 0,
    });
    await expect(fs.stat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(retired, "payload"), "utf8")).toBe("pending restore");
  });

  it("retries orphan cleanup after a concurrent worktree root change without manual retry", async () => {
    let worktreeRoot: string | undefined;
    service = new ManagedWorktreeService({ env, getConfig: () => ({ worktreeRoot }) });
    const registered = await materializeDownstreamFixture("retained");
    const orphan = await fs.mkdtemp(path.join(path.dirname(registered.path), "orphan-"));
    const sibling = path.join(stateDir, "worktrees", "another-fingerprint", "orphan");
    await fs.mkdir(sibling, { recursive: true });
    const allocate = allocation.withWorktreeAllocationLease;
    const admission = vi
      .spyOn(allocation, "withWorktreeAllocationLease")
      .mockImplementationOnce(async (params, run) => {
        worktreeRoot = path.join(root, "changed-root");
        return await allocate(params, run);
      });
    try {
      expect(await service.gc()).toMatchObject({ orphansDeleted: 0, failedCount: 1 });
      expect(await fs.stat(orphan)).toBeTruthy();
      expect(await fs.stat(sibling)).toBeTruthy();
      expect(await service.gc()).toMatchObject({ orphansDeleted: 2, failedCount: 0 });
      await expect(fs.stat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(sibling)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(path.join(registered.path, "README.md"), "utf8")).toBe("base\n");
    } finally {
      admission.mockRestore();
    }
  });

  it.each([false, true])(
    "distinguishes a failed idle removal from sweep cancellation (cancel sweep: %s)",
    async (cancelSweep) => {
      const first = await materializeRunOwnedFixture("abort-a", "session");
      const second = await materializeRunOwnedFixture("abort-b", "session");
      await ageForCollection(first.id);
      await ageForCollection(second.id);
      const controller = new AbortController();
      const failure = new DOMException("Aborted", "AbortError");
      const workspace =
        await import("../../gateway/worker-environments/local-workspace-projection.js");
      const settle = vi
        .spyOn(workspace, "withSettledLocalWorkspace")
        .mockImplementationOnce(async () => {
          if (cancelSweep) {
            controller.abort(failure);
          }
          throw failure;
        });
      try {
        const sweep = service.gc({ signal: controller.signal });
        if (cancelSweep) {
          await expect(sweep).rejects.toBe(failure);
          expect(settle).toHaveBeenCalledTimes(1);
          for (const record of [first, second]) {
            expect(await fs.readFile(path.join(record.path, "README.md"), "utf8")).toBe("base\n");
          }
        } else {
          const result = await sweep;
          const failed = settle.mock.calls[0]![0].worktree;
          expect(result).toMatchObject({
            outcome: "partial",
            failedCount: 1,
            removed: [failed.id === first.id ? second.id : first.id],
            issues: [
              {
                stage: "idle",
                outcome: "failed",
                id: failed.id,
                reason: "cleanup-failed: Aborted",
              },
            ],
          });
          expect(await fs.readFile(path.join(failed.path, "README.md"), "utf8")).toBe("base\n");
        }
      } finally {
        settle.mockRestore();
      }
    },
  );

  it("spreads equal-age expiry across a stable extra hour without shortening retention", async () => {
    const later = await materializeRunOwnedFixture("jitter-a", "session");
    const earlier = await materializeRunOwnedFixture("jitter-b", "session");
    for (const record of [later, earlier]) {
      await updateRegistryWorktree(env, record.id, { lastActiveAt: now - IDLE_GC_MS });
    }
    expect((await service.gc()).removed).toEqual([]);
    for (const record of [later, earlier]) {
      await updateRegistryWorktree(env, record.id, { lastActiveAt: now - IDLE_GC_MS - 1_800_000 });
    }
    expect((await service.gc()).removed).toEqual([earlier.id]);
    expect((await service.gc()).removed).toEqual([]);
    await updateRegistryWorktree(env, later.id, { lastActiveAt: now - IDLE_GC_MS - 3_600_001 });
    expect((await service.gc()).removed).toEqual([later.id]);
    expect(getRegistryWorktree(env, later.id)?.snapshotRef).toBeTruthy();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "removes read-only orphan dependencies without changing symlink targets or hardlinked files",
    async () => {
      useFreshStateDir();
      const orphan = path.join(stateDir, "worktrees", "fingerprint", ".openclaw-removing-fixture");
      const dependency = path.join(orphan, "node_modules", ".pnpm", "package", "nested");
      const outside = path.join(root, "outside");
      const sharedFile = path.join(outside, "shared.txt");
      await fs.mkdir(dependency, { recursive: true });
      await fs.mkdir(outside);
      await fs.writeFile(sharedFile, "preserve shared content\n");
      await fs.link(sharedFile, path.join(dependency, "hardlink.txt"));
      await fs.symlink(outside, path.join(dependency, "external"));
      await fs.chmod(sharedFile, 0o444);
      await fs.chmod(outside, 0o555);
      await fs.chmod(dependency, 0o555);
      await fs.chmod(path.dirname(dependency), 0o555);
      try {
        expect(await service.gc()).toMatchObject({ orphansDeleted: 1, outcome: "completed" });
        await expect(fs.lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
        expect((await fs.stat(outside)).mode & 0o777).toBe(0o555);
        expect((await fs.stat(sharedFile)).mode & 0o777).toBe(0o444);
        expect(await fs.readFile(sharedFile, "utf8")).toBe("preserve shared content\n");
        expect((await service.gc()).orphansDeleted).toBe(0);
      } finally {
        await fs.chmod(outside, 0o755);
        for (const directory of [path.dirname(dependency), dependency]) {
          await fs.chmod(directory, 0o755).catch(() => undefined);
        }
      }
    },
  );

  it("retries retired checkout deletion after the spawn broker recovers", async () => {
    const fingerprint = path.join(stateDir, "worktrees", "fingerprint");
    const name = ".openclaw-removing-01234567-89ab-4def-8abc-0123456789ab";
    const retired = path.join(fingerprint, name);
    const rollback = path.join(fingerprint, name.replace(/b$/, "c"));
    await fs.mkdir(retired, { recursive: true });
    await fs.writeFile(path.join(retired, "README.md"), "retired checkout");
    await fs.mkdir(rollback);
    await fs.writeFile(path.join(rollback, ".git"), "gitdir: interrupted removal\n");

    const run = commandRunner.runCommandWithTimeout;
    let unavailable = true;
    using cleanup = vi
      .spyOn(commandRunner, "runCommandWithTimeout")
      .mockImplementation(async (argv, options) => {
        if (unavailable && argv.at(-1)?.startsWith(fingerprint + path.sep)) {
          throw new SpawnBrokerError("Spawn broker is unavailable");
        }
        return run(argv, options);
      });
    expect(await service.gc()).toMatchObject({ orphansDeleted: 0, failedCount: 1 });
    unavailable = false;
    expect(await service.gc()).toMatchObject({ orphansDeleted: 1, failedCount: 0 });
    expect(
      cleanup.mock.calls.filter(([argv]) => argv.at(-1)?.startsWith(fingerprint + path.sep)),
    ).toHaveLength(2);
    await expect(fs.stat(retired)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readdir(fingerprint)).resolves.toEqual([path.basename(rollback)]);
  });

  it("drains later retirements while ordinary orphan removal is paced", async () => {
    const parent = path.join(stateDir, "worktrees", "fingerprint");
    await fs.mkdir(path.join(parent, "orphan"), { recursive: true });
    for (const suffix of ["a", "b"]) {
      const retired = path.join(
        parent,
        `.openclaw-removing-01234567-89ab-4def-8abc-0123456789a${suffix}`,
      );
      await fs.mkdir(retired);

      const result = await service.collectArtifacts({
        admitOrphanRemoval: (alreadyRetired) => alreadyRetired,
      });

      expect(result).toMatchObject({ orphansDeleted: 1, deferredCount: 1, failedCount: 0 });
      expect(await fs.readdir(parent)).toEqual(["orphan"]);
    }
  });

  it("resumes beyond a protected checkout when the preceding sweep ran out of time", async () => {
    const parent = path.join(stateDir, "worktrees", "fingerprint");
    const names = ["a", "b"].map(
      (suffix) => `.openclaw-removing-01234567-89ab-4def-8abc-0123456789a${suffix}`,
    );
    await Promise.all(names.map((name) => fs.mkdir(path.join(parent, name), { recursive: true })));
    await fs.writeFile(path.join(parent, names[0]!, ".git"), "protected");
    let admitted = 0;

    const first = await service.collectArtifacts({ admitOrphanRemoval: () => admitted++ === 0 });

    expect(first.orphansDeleted).toBe(0);
    admitted = 0;
    const queued = await service.collectArtifacts({ admitOrphanRemoval: () => admitted++ === 0 });
    expect(queued).toMatchObject({ orphansDeleted: 0, failedCount: 0 });
    expect(queued.retiredCheckoutPaths).toHaveLength(1);
    expect((await fs.stat(queued.retiredCheckoutPaths[0]!)).isDirectory()).toBe(true);
    admitted = 0;
    const next = await service.collectArtifacts({ admitOrphanRemoval: () => admitted++ < 2 });
    expect(next.orphansDeleted).toBe(1);
    expect(await fs.readdir(parent)).toEqual([names[0]]);
  });

  it("defers physical deletion when the budget closes after claiming an ordinary orphan", async () => {
    const parent = path.join(stateDir, "worktrees", "fingerprint");
    await fs.mkdir(path.join(parent, "orphan"), { recursive: true });
    const first = await service.collectArtifacts({ admitOrphanRemoval: (retired) => !retired });

    expect(first).toMatchObject({ orphansDeleted: 0, failedCount: 0 });
    expect(await fs.readdir(parent)).toEqual([path.basename(first.retiredCheckoutPaths[0]!)]);
    const next = await service.collectArtifacts({ admitOrphanRemoval: (retired) => retired });
    expect(next.orphansDeleted).toBe(1);
    expect(await fs.readdir(parent)).toEqual([]);
  });

  const layouts = ["ancestor", "nested", "symlink", "relocated", "mounted"];
  if (process.platform !== "win32") {
    layouts.push("unavailable", "unavailable slash-suffixed", "file above configured");
  }
  it.each(layouts)("resumes retired checkouts with %s root", async (layout) => {
    useFreshStateDir();
    const ancestor = path.join(root, "custom");
    let worktreeRoot: string | undefined;
    if (layout !== "symlink") {
      worktreeRoot = path.join(ancestor, "old");
    } else {
      await fs.mkdir(stateDir);
      const alias = path.join(root, "alias");
      await fs.symlink(stateDir, alias, process.platform === "win32" ? "junction" : "dir");
      env.OPENCLAW_STATE_DIR = alias;
    }
    const getConfig = () => ({ worktreeRoot });
    const initial = new ManagedWorktreeService({ env, getConfig });
    const record = await initial.create({ repoRoot: repo, name: "interrupted", baseRef: "HEAD" });
    const parent = path.dirname(record.path);
    const withSeparator = layout === "unavailable slash-suffixed";
    const brokenDefault = layout === "unavailable" || withSeparator;
    const brokenParent = layout === "file above configured";
    if (brokenDefault) {
      await fs.symlink("worktrees", path.join(stateDir, "worktrees"));
    }
    let retired: string | undefined;
    const run = commandRunner.runCommandWithTimeout;
    {
      using worker = vi.spyOn(commandRunner, "runCommandWithTimeout");
      worker.mockImplementation(async (argv, options) => {
        const target = argv.at(-1)!;
        if (!target.startsWith(path.join(parent, `.openclaw-removing-${record.id}.`))) {
          return run(argv, options);
        }
        retired = target;
        return {
          code: RETIRED_CHECKOUT_IN_USE,
          termination: "exit",
          signal: null,
          killed: false,
          stdout: "",
          stderr: "interrupted",
        };
      });
      await initial.remove({ id: record.id, reason: "manual" });
    }
    expect(retired).toBeDefined();
    const unrelated = path.join(
      parent,
      `.openclaw-removing-${record.id}.01234567-89ab-4def-8abc-0123456789ab`,
    );
    if (layout !== "symlink") {
      worktreeRoot = brokenDefault ? path.join(stateDir, "worktrees") : ancestor;
      if (withSeparator) {
        worktreeRoot += path.sep;
      }
      await fs.mkdir(unrelated);
      await fs.writeFile(path.join(unrelated, "keep"), "private");
    } else {
      await fs.rename(repo, path.join(root, "offline"));
    }
    if (brokenParent) {
      const file = path.join(root, "not-a-directory");
      await fs.writeFile(file, "");
      worktreeRoot = path.join(file, "new");
    }
    if (layout === "relocated") {
      worktreeRoot = path.join(root, "new");
    }
    const mount = path.join(root, "a-mount");
    using _ = layout === "mounted" ? await mountAlias(path.dirname(parent), mount) : undefined;
    if (layout === "mounted") {
      worktreeRoot = mount;
      await updateRegistryWorktree(env, record.id, {
        removedAt: Date.now() - SNAPSHOT_RETENTION_MS - 1,
      });
    }
    const restarted = new ManagedWorktreeService({ env, getConfig });
    if (layout === "symlink") {
      const offline = await restarted.gc();
      expect(offline.orphansDeleted).toBe(0);
      expect(await fs.readFile(path.join(retired!, "README.md"), "utf8")).toBe("base\n");
      await fs.rename(path.join(root, "offline"), repo);
    }
    if (layout === "nested") {
      worktreeRoot = path.join(retired!, "new");
      await fs.rename(unrelated, worktreeRoot);
      expect((await restarted.gc()).orphansDeleted).toBe(0);
      const defaultLink = path.join(stateDir, "worktrees");
      await fs.symlink(
        worktreeRoot,
        defaultLink,
        process.platform === "win32" ? "junction" : "dir",
      );
      expect((await restarted.gc()).orphansDeleted).toBe(0);
      await fs.unlink(defaultLink);
      await fs.rename(worktreeRoot, unrelated);
      await fs.symlink(unrelated, worktreeRoot, process.platform === "win32" ? "junction" : "dir");
      expect((await restarted.gc()).orphansDeleted).toBe(0);
      await fs.unlink(worktreeRoot);
      worktreeRoot = unrelated;
    }
    const blocked =
      layout === "ancestor" && process.platform !== "win32" && process.getuid?.() !== 0;
    const defaultRoot = path.join(stateDir, "worktrees");
    if (blocked) {
      await fs.mkdir(path.join(defaultRoot, "other"), { recursive: true });
      await fs.chmod(defaultRoot, 0o600);
    }
    try {
      const result = await restarted.gc(
        brokenParent || withSeparator || layout === "relocated" || layout === "mounted"
          ? { retryDeferred: true }
          : undefined,
      );
      expect(result.orphansDeleted).toBe(1);
      if (layout === "relocated") {
        expect(result.snapshotsPruned).toBe(0);
        expect(getRegistryWorktree(env, record.id)?.snapshotRef).toBeTruthy();
        expect(result.retiredCheckoutPaths).toEqual([unrelated]);
      }
      if (layout === "mounted") {
        expect(result.snapshotsPruned).toBe(1);
        expect(getRegistryWorktree(env, record.id)).toBeUndefined();
        expect(result.retiredCheckoutPaths).toEqual([
          path.join(mount, record.repoFingerprint, path.basename(unrelated)),
        ]);
      }
      if (withSeparator) {
        expect(result.failedCount).toBe(1);
      }
      if (brokenDefault || blocked || brokenParent) {
        expect(result.issues).toContainEqual(
          expect.objectContaining({
            stage: "orphans",
            reason: expect.stringContaining(
              blocked ? "EACCES" : brokenParent ? "ENOTDIR" : "ELOOP",
            ),
          }),
        );
      }
    } finally {
      if (blocked) {
        await fs.chmod(defaultRoot, 0o700);
      }
    }
    if (layout !== "symlink") {
      expect(await fs.readFile(path.join(unrelated, "keep"), "utf8")).toBe("private");
    }
    await expect(fs.stat(retired!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resumes a registered retirement only after removal is recorded", async () => {
    const record = await materializeRegisteredFixture("interrupted");
    const retired = path.join(
      path.dirname(record.path),
      `.openclaw-removing-${record.id}.01234567-89ab-4def-8abc-0123456789ab`,
    );
    const marker = await fs.readFile(path.join(record.path, ".git"));
    await fs.rename(record.path, retired);
    await fs.mkdir(record.path);
    await fs.writeFile(path.join(record.path, ".git"), marker);
    expect((await service.gc()).orphansDeleted).toBe(0);
    expect(await fs.readFile(path.join(retired, "README.md"), "utf8")).toBe("base\n");

    await git(repo, "worktree", "remove", "--force", "--", record.path);
    await fs.mkdir(record.path);
    expect((await service.gc()).orphansDeleted).toBe(0);
    expect(getRegistryWorktree(env, record.id)?.removedAt).toBeUndefined();
    await fs.rmdir(record.path);

    const interrupted = await service.gc({
      beforeOrphanRemoval: async () => {
        throw new SpawnBrokerError("Spawn broker is unavailable");
      },
    });
    expect(interrupted).toMatchObject({ orphansRetired: 1, orphansDeleted: 0 });
    const parent = path.dirname(record.path);
    const [claimed] = await fs.readdir(parent);
    expect(claimed).toMatch(new RegExp(`^\\.openclaw-removing-${record.id}\\.`, "u"));
    await expect(fs.readFile(path.join(parent, claimed!, ".git"))).resolves.toEqual(marker);

    expect((await service.gc()).orphansDeleted).toBe(1);
    await expect(fs.readdir(parent)).resolves.toEqual([]);
  });

  it.each([
    "legacy name",
    "unknown record",
    "wrong sibling",
    "wrong repository identity",
    "foreign pointer",
    "existing gitdir",
    ".git directory",
    ".git symlink",
    "registered original",
    "registered retirement",
    "failed Git inventory",
  ])("preserves a marker-bearing retirement with %s", async (guard) => {
    if (guard === ".git symlink" && process.platform === "win32") {
      return;
    }
    const { commonDir, fingerprint } = await resolveRegisteredRepository(repo);
    const record = await materializeManagedWorktreeFixture({
      env,
      name: "interrupted",
      now,
      repoRoot: repo,
      repoFingerprint:
        guard === "wrong repository identity" ? "different-fingerprint" : fingerprint,
      stateDir,
    });
    const parent =
      guard === "wrong sibling"
        ? path.join(stateDir, "worktrees", "other-repository")
        : path.dirname(record.path);
    const id =
      guard === "legacy name" ? "" : guard === "unknown record" ? "unregistered." : record.id + ".";
    const retired = path.join(
      parent,
      `.openclaw-removing-${id}01234567-89ab-4def-8abc-0123456789ab`,
    );
    const pointer = await fs.readFile(path.join(record.path, ".git"), "utf8");
    await git(repo, "worktree", "remove", "--force", "--", record.path);
    await updateRegistryWorktree(env, record.id, { removedAt: now });

    const elsewhere = path.join(root, "replacement");
    if (["existing gitdir", "registered original", "registered retirement"].includes(guard)) {
      await git(repo, "worktree", "add", "--detach", elsewhere);
      if (guard !== "existing gitdir") {
        await git(
          repo,
          "worktree",
          "move",
          elsewhere,
          guard === "registered original" ? record.path : retired,
        );
      }
    }
    await fs.mkdir(retired, { recursive: true });
    const marker = path.join(retired, ".git");
    switch (guard) {
      case "foreign pointer":
        await fs.writeFile(marker, `gitdir: ${path.join(commonDir, "foreign", "missing")}\n`);
        break;
      case "existing gitdir":
        await fs.copyFile(path.join(elsewhere, ".git"), marker);
        break;
      case ".git directory":
        await fs.mkdir(marker);
        break;
      case ".git symlink": {
        const outside = path.join(root, "pointer");
        await fs.writeFile(outside, pointer);
        await fs.symlink(outside, marker);
        break;
      }
      default:
        await fs.writeFile(marker, pointer);
    }
    const run = worktreeGit.listGitWorktrees;
    using inventory = vi
      .spyOn(worktreeGit, "listGitWorktrees")
      .mockImplementation((cwd, options) => {
        if (guard === "failed Git inventory" && options?.lowerPriority) {
          return Promise.reject(new Error("fixture: Git inventory unavailable"));
        }
        return run(cwd, options);
      });
    expect((await service.gc()).orphansDeleted).toBe(0);
    await expect(fs.lstat(marker)).resolves.toBeDefined();
    if (guard === "failed Git inventory") {
      expect(inventory).toHaveBeenCalledWith(
        repo,
        expect.objectContaining({ lowerPriority: true }),
      );
    }
  });

  it("retries interrupted physical deletion on a later hourly sweep without a restart", async () => {
    const parent = path.join(stateDir, "worktrees", "fingerprint");
    await fs.mkdir(path.join(parent, ".openclaw-removing-01234567-89ab-4def-8abc-0123456789ab"), {
      recursive: true,
    });
    const run = commandRunner.runCommandWithTimeout;
    let interrupted = false;
    using cleanup = vi
      .spyOn(commandRunner, "runCommandWithTimeout")
      .mockImplementation(async (argv, options) => {
        if (!interrupted && argv.at(-1)?.startsWith(parent + path.sep)) {
          interrupted = true;
          return {
            stdout: "",
            stderr: "",
            code: null,
            signal: "SIGTERM",
            killed: true,
            termination: "signal",
          };
        }
        return run(argv, options);
      });
    expect(await service.gc({ automatic: true })).toMatchObject({
      orphansDeleted: 0,
      failedCount: 1,
    });
    expect(interrupted).toBe(true);
    expect(await service.gc({ automatic: true })).toMatchObject({
      orphansDeleted: 0,
      failedCount: 1,
    });
    const later = performance.now() + 60 * 60_000;
    using clock = vi.spyOn(performance, "now").mockReturnValue(later);
    const retry = await service.gc({ automatic: true });
    clock.mockRestore();
    expect(retry).toMatchObject({ orphansDeleted: 1, failedCount: 0 });
    expect(
      cleanup.mock.calls.filter(([argv]) => argv.at(-1)?.startsWith(parent + path.sep)),
    ).toHaveLength(2);
    expect(await fs.readdir(parent)).toEqual([]);
  });

  it("reports a failed orphan once, cleans siblings, and allows early retry on request", async () => {
    const fingerprint = path.join(stateDir, "worktrees", "fingerprint");
    let orphan = path.join(fingerprint, "blocked");
    const sibling = path.join(fingerprint, "healthy");
    await fs.mkdir(orphan, { recursive: true });
    await fs.mkdir(sibling);
    const permissionError = Object.assign(new Error("fixture access denied"), { code: "EACCES" });
    const remove = retiredCleanup.deleteRetiredCheckout;
    let attempts = 0;
    let blocked = true;
    const rename = fs.rename;
    const retirement = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      await rename(source, target);
      if (source === orphan) {
        orphan = String(target);
      }
    });
    const removal = vi
      .spyOn(retiredCleanup, "deleteRetiredCheckout")
      .mockImplementation(async (target) => {
        if (target === orphan) {
          attempts += 1;
          if (blocked) {
            throw permissionError;
          }
        }
        return await remove(target);
      });
    let warnings = createWarnLogCapture("openclaw-orphan-first-failure");
    try {
      expect(await service.gc()).toMatchObject({ orphansDeleted: 1, failedCount: 1 });
      await expect(fs.lstat(sibling)).rejects.toMatchObject({ code: "ENOENT" });
      expect(attempts).toBe(1);
      expect(
        await warnings.findText(`worktree orphan cleanup deferred for ${orphan}`),
      ).toBeDefined();
      warnings.cleanup();
      warnings = createWarnLogCapture("openclaw-orphan-repeated-failure");
      expect(await service.gc()).toMatchObject({ orphansDeleted: 0, failedCount: 1 });
      expect(attempts).toBe(1);
      expect(await warnings.findText("worktree orphan cleanup deferred")).toBeUndefined();
      for (const directory of [path.dirname(fingerprint), fingerprint]) {
        const readdir = fs.readdir;
        const enumeration = vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
          if (args[0] === directory) {
            throw permissionError;
          }
          return await readdir(...args);
        });
        try {
          expect((await service.gc()).outcome).toBe("partial");
        } finally {
          enumeration.mockRestore();
        }
        expect((await service.gc()).failedCount).toBe(1);
        expect(attempts).toBe(1);
        expect(await warnings.findText("worktree orphan cleanup deferred")).toBeUndefined();
      }
      blocked = false;
      expect((await service.gc({ retryDeferred: true })).orphansDeleted).toBe(1);
      expect(attempts).toBe(2);
    } finally {
      removal.mockRestore();
      retirement.mockRestore();
      warnings.cleanup();
    }
  });

  it("does not defer a replacement orphan after the previous directory fails removal", async () => {
    let orphan = path.join(stateDir, "worktrees", "fingerprint", "replaced");
    const retained = path.join(root, "retained-original");
    await fs.mkdir(orphan, { recursive: true });
    const remove = retiredCleanup.deleteRetiredCheckout;
    const removal = vi
      .spyOn(retiredCleanup, "deleteRetiredCheckout")
      .mockImplementationOnce(async (target) => {
        if (!target.startsWith(path.dirname(orphan))) {
          return await remove(target);
        }
        orphan = target;
        await fs.rename(orphan, retained);
        await fs.mkdir(orphan);
        await fs.writeFile(path.join(orphan, "replacement.txt"), "new incarnation\n");
        throw Object.assign(new Error("fixture replaced during removal"), { code: "EACCES" });
      });
    try {
      expect(await service.gc()).toMatchObject({ orphansDeleted: 0, failedCount: 1 });
      expect(await fs.readFile(path.join(orphan, "replacement.txt"), "utf8")).toBe(
        "new incarnation\n",
      );
      expect(await service.gc()).toMatchObject({ orphansDeleted: 1, outcome: "completed" });
      await expect(fs.lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.stat(retained)).toBeTruthy();
    } finally {
      removal.mockRestore();
    }
  });

  it("retries an orphan deferred for live process use on the next sweep", async () => {
    const fingerprint = path.join(stateDir, "worktrees", "fingerprint");
    const retired = path.join(
      fingerprint,
      ".openclaw-removing-01234567-89ab-4def-8abc-0123456789ab",
    );
    await fs.mkdir(retired, { recursive: true });
    await fs.writeFile(path.join(retired, "payload"), "preserved");
    const deletion = vi
      .spyOn(retiredCleanup, "deleteRetiredCheckout")
      .mockRejectedValueOnce(
        new RetiredCheckoutInUseError("A local process is using the retired checkout"),
      );
    try {
      const deferred = await service.gc();
      expect(deferred).toMatchObject({ orphansDeleted: 0, deferredCount: 1, failedCount: 0 });
      const [held] = await fs.readdir(fingerprint);
      expect(await fs.readFile(path.join(fingerprint, held!, "payload"), "utf8")).toBe("preserved");
      expect(await service.gc()).toMatchObject({ orphansDeleted: 1, failedCount: 0 });
      expect(await fs.readdir(fingerprint)).toEqual([]);
    } finally {
      deletion.mockRestore();
    }
  });

  it("preserves orphan registry state when caller authority is revoked after path inspection", async () => {
    const created = await materializeDownstreamFixture("revoked-orphan");
    await git(repo, "worktree", "remove", created.path);
    const before = getRegistryWorktree(env, created.id);
    const exists = worktreeGit.worktreePathExists;
    const revoked = new Error("caller authority revoked after path inspection");
    let current = true;
    const inspect = vi
      .spyOn(worktreeGit, "worktreePathExists")
      .mockImplementation(async (target) => {
        const present = await exists(target);
        if (target === created.path) {
          current = false;
        }
        return present;
      });
    try {
      await expect(
        service.gc({
          commitGuard: () => {
            if (!current) {
              throw revoked;
            }
          },
        }),
      ).rejects.toBe(revoked);
      expect(getRegistryWorktree(env, created.id)).toEqual(before);
    } finally {
      inspect.mockRestore();
    }
  });

  it("garbage collects worktrees whose required Git reads exceed the default output cap and restores edits", async () => {
    await fs.writeFile(path.join(repo, ".gitignore"), "dependencies/\n");
    const tracked = Array.from(
      { length: 128 },
      (_, index) => `tracked/generated-source-file-with-a-long-name-${index}.txt`,
    );
    await fs.mkdir(path.join(repo, "tracked"));
    for (const file of tracked) {
      await fs.writeFile(path.join(repo, file), "original\n");
    }
    await git(repo, "add", ".gitignore", "tracked");
    await git(repo, "commit", "-m", "track generated sources");
    const created = await materializeRunOwnedFixture("bounded-ignored", "workboard");
    const dependencies = path.join(created.path, "dependencies", "package");
    await fs.mkdir(dependencies, { recursive: true });
    for (let index = 0; index < 64; index++) {
      await fs.writeFile(path.join(dependencies, `generated-dependency-file-${index}.txt`), "");
    }
    for (const file of tracked) {
      await fs.writeFile(path.join(created.path, file), "preserve local edit\n");
    }
    await ageForCollection(created.id);
    const resolve = execOutput.resolveMaxOutputBytes;
    const capped = vi
      .spyOn(execOutput, "resolveMaxOutputBytes")
      .mockImplementation((value, stream) =>
        (typeof value === "number" ? value : value?.[stream]) === undefined
          ? 4096
          : resolve(value, stream),
      );
    try {
      expect((await service.gc()).removed).toEqual([created.id]);
      await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
      const restored = await service.restore({ id: created.id });
      for (const file of [tracked[0]!, tracked.at(-1)!]) {
        expect(await fs.readFile(path.join(restored.path, file), "utf8")).toBe(
          "preserve local edit\n",
        );
      }
      await expect(fs.stat(path.join(restored.path, "dependencies"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      capped.mockRestore();
    }
  });

  async function capUntrackedListing(checkoutPath: string) {
    const realRun = worktreeGit.runGitBuffered;
    return vi
      .spyOn(worktreeGit, "runGitBuffered")
      .mockImplementation(async (cwd, args, options) => {
        return await realRun(
          cwd,
          args,
          cwd === checkoutPath &&
            args[0] === "ls-files" &&
            args.includes("--others") &&
            !args.includes("--ignored")
            ? { ...options, maxOutputBytes: 256 }
            : options,
        );
      });
  }

  it("garbage collects untracked trees over the Git output cap and restores them", async () => {
    await fs.writeFile(path.join(repo, ".gitignore"), "cache/\n");
    await git(repo, "add", ".gitignore");
    await git(repo, "commit", "-m", "ignore caches");
    const created = await materializeRunOwnedFixture("bounded-untracked", "workboard");
    const generated = path.join(created.path, "generated", "package");
    await fs.mkdir(path.join(generated, "cache"), { recursive: true });
    for (let index = 0; index < 64; index++) {
      await fs.writeFile(path.join(generated, `generated-untracked-file-${index}.txt`), "");
    }
    await fs.writeFile(path.join(generated, "cache", "rebuildable.txt"), "ignored\n");
    await fs.writeFile(path.join(created.path, "README.md"), "preserve local edit\n");
    await ageForCollection(created.id);
    const capped = await capUntrackedListing(created.path);
    const warnLogs = createWarnLogCapture("openclaw-worktree-gc-bounded-untracked");
    try {
      expect((await service.gc()).removed).toEqual([created.id]);
      expect(await warnLogs.findText(`idle cleanup failed for ${created.id}`)).toBeUndefined();
      const restored = await service.restore({ id: created.id });
      expect(await fs.readFile(path.join(restored.path, "README.md"), "utf8")).toBe(
        "preserve local edit\n",
      );
      const restoredGenerated = path.join(restored.path, "generated", "package");
      expect((await fs.readdir(restoredGenerated)).filter((name) => name !== "cache")).toHaveLength(
        64,
      );
      await expect(fs.stat(path.join(restoredGenerated, "cache"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      warnLogs.cleanup();
      capped.mockRestore();
    }
  });

  it.each([
    ["assume-unchanged", "--assume-unchanged"],
    ["skip-worktree", "--skip-worktree"],
  ])(
    "snapshots untracked children of a directory replacing a %s tracked file",
    async (_label, flag) => {
      await fs.writeFile(path.join(repo, "entry"), "original file\n");
      await git(repo, "add", "entry");
      await git(repo, "commit", "-m", "add tracked parent");
      const created = await materializeRunOwnedFixture(`replaced-${_label}`, "workboard");
      await git(created.path, "update-index", flag, "entry");
      const parentPath = path.join(created.path, "entry");
      await fs.rm(parentPath);
      await fs.mkdir(parentPath);
      await fs.writeFile(path.join(parentPath, "child.txt"), "discovered child\n");
      await ageForCollection(created.id);
      const warnLogs = createWarnLogCapture(`openclaw-worktree-gc-replaced-${_label}`);
      try {
        expect((await service.gc()).removed).toEqual([created.id]);
        expect(await warnLogs.findText(`idle cleanup failed for ${created.id}`)).toBeUndefined();
        const restored = await service.restore({ id: created.id });
        expect(await fs.readFile(path.join(restored.path, "entry", "child.txt"), "utf8")).toBe(
          "discovered child\n",
        );
      } finally {
        warnLogs.cleanup();
      }
    },
  );

  it("detects a nested repository inside a directory replacing a conflicted tracked file", async () => {
    await commitConflictedParent(repo);
    const created = await materializeRunOwnedFixture("replaced-conflicted", "workboard");
    await expect(
      execFileAsync("git", ["-C", created.path, "merge", "theirs"]),
    ).rejects.toBeTruthy();
    const parentPath = path.join(created.path, "entry");
    await fs.rm(parentPath, { force: true });
    await fs.mkdir(parentPath);
    const nested = await initializeNestedRepository(created.path, "entry/nested");
    await fs.writeFile(path.join(nested, "local.txt"), "nested state\n");
    await ageForCollection(created.id);
    const warnLogs = createWarnLogCapture("openclaw-worktree-gc-replaced-conflicted");
    try {
      expect((await service.gc()).removed).toEqual([]);
      expect(await warnLogs.findText(`idle cleanup failed for ${created.id}`)).toBeUndefined();
      expect(getRegistryWorktree(env, created.id)?.removedAt).toBeUndefined();
      expect(await fs.readFile(path.join(nested, "local.txt"), "utf8")).toBe("nested state\n");
    } finally {
      warnLogs.cleanup();
    }
  });

  it("garbage collects a directory replacing a conflicted tracked file and restores it", async () => {
    await commitConflictedParent(repo);
    const created = await materializeRunOwnedFixture("collected-conflicted", "workboard");
    await expect(
      execFileAsync("git", ["-C", created.path, "merge", "theirs"]),
    ).rejects.toBeTruthy();
    expect(
      (await git(created.path, "ls-files", "--stage", "--", "entry"))
        .split("\n")
        .map((line) => line.split("\t")[0]?.split(" ").at(-1)),
    ).toEqual(["1", "3"]);
    expect(await git(created.path, "ls-tree", "HEAD", "--", "entry")).toBe("");
    const parentPath = path.join(created.path, "entry");
    await fs.rm(parentPath, { force: true });
    await fs.mkdir(parentPath);
    await fs.writeFile(path.join(parentPath, "child.txt"), "replacement\n");
    await ageForCollection(created.id);

    expect((await service.gc()).removed).toEqual([created.id]);
    await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
    const restored = await service.restore({ id: created.id });
    expect(await fs.readFile(path.join(restored.path, "entry", "child.txt"), "utf8")).toBe(
      "replacement\n",
    );
  });

  it("protects a nested repository inside an untracked tree over the Git output cap", async () => {
    const created = await materializeRunOwnedFixture("bounded-nested", "workboard");
    const generated = path.join(created.path, "generated", "package");
    await fs.mkdir(generated, { recursive: true });
    for (let index = 0; index < 64; index++) {
      await fs.writeFile(path.join(generated, `generated-untracked-file-${index}.txt`), "");
    }
    const nested = await initializeNestedRepository(created.path, "generated/package/nested");
    await fs.writeFile(path.join(nested, "local.txt"), "nested state\n");
    await ageForCollection(created.id);
    const capped = await capUntrackedListing(created.path);
    const warnLogs = createWarnLogCapture("openclaw-worktree-gc-bounded-nested");
    try {
      expect((await service.gc()).removed).toEqual([]);
      expect(await warnLogs.findText(`idle cleanup failed for ${created.id}`)).toBeUndefined();
      expect(getRegistryWorktree(env, created.id)?.removedAt).toBeUndefined();
      expect(await fs.readFile(path.join(nested, "local.txt"), "utf8")).toBe("nested state\n");
    } finally {
      warnLogs.cleanup();
      capped.mockRestore();
    }
  });

  it("garbage collects a large Git index and restores local edits and deletions", async () => {
    useFreshStateDir();
    const created = await materializeRunOwnedFixture("large-index", "workboard");
    const blob = await git(created.path, "rev-parse", "HEAD:README.md");
    const entries = Array.from(
      { length: 180_000 },
      (_, index) => `100644 ${blob}\tfile-${String(index).padStart(6, "0")}\n`,
    ).join("");
    await requireGit(created.path, ["update-index", "--index-info"], { input: entries });
    const tree = await git(created.path, "write-tree");
    const parent = await git(created.path, "rev-parse", "HEAD");
    const commit = await git(created.path, "commit-tree", tree, "-p", parent, "-m", "large tree");
    await git(created.path, "update-ref", "HEAD", commit);
    await fs.writeFile(path.join(created.path, "README.md"), "preserve local edit\n");
    await ageForCollection(created.id);

    const collected = await runNodeScript(
      (workerArgv) => workerArgv(resolveRuntimeWorkerUrl(managedWorktreeGcEntrypoint)),
      {
        ...env,
        NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${CALM_IO_PRELOAD_URL.href}`]
          .filter(Boolean)
          .join(" "),
      },
      60_000,
      { requireProcessTreeExit: true },
    );
    expect(collected.error).toBeUndefined();
    expect(collected.status, collected.stderr).toBe(0);
    expect(JSON.parse(collected.stdout).removed, collected.stderr).toEqual([created.id]);
    await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
    const restored = await service.restore({ id: created.id });
    expect(await git(restored.path, "rev-parse", "HEAD")).toBe(commit);
    expect(await fs.readFile(path.join(restored.path, "README.md"), "utf8")).toBe(
      "preserve local edit\n",
    );
    await expect(fs.stat(path.join(restored.path, "file-000000"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.each(["linked", "foreign"])("preserves an ignored nested %s repository", async (kind) => {
    const relative = kind === "linked" ? ".claude/worktrees/nested-agent" : "vendor/dependency";
    await fs.writeFile(path.join(repo, ".gitignore"), `${relative.split("/")[0]}/\n`);
    await git(repo, "add", ".gitignore");
    await git(repo, "commit", "-m", "ignore nested repository");
    const created = await materializeRunOwnedFixture(`ignored-${kind}`, "workboard");
    const nested = path.join(created.path, relative);
    if (kind === "linked") {
      await fs.mkdir(path.dirname(nested), { recursive: true });
      await git(repo, "worktree", "add", "--detach", nested, "HEAD");
      await fs.writeFile(path.join(nested, "local.txt"), "local\n");
    } else {
      await initializeNestedRepository(created.path, relative);
      expect(await fs.readdir(nested)).toEqual([".git"]);
      expect(
        await git(created.path, "ls-files", "--others", "--ignored", "--exclude-standard"),
      ).toContain(`${relative}/`);
    }
    expect(findLiveRegistryWorktreeByPath(env, nested)).toBeUndefined();
    expect(await git(created.path, "ls-files", "--others", "--exclude-standard")).toBe("");
    await ageForCollection(created.id);
    const warnLogs = createWarnLogCapture(`openclaw-worktree-gc-nested-${kind}`);
    try {
      expect((await service.gc()).removed).toEqual([]);
      expect((await service.gc()).removed).toEqual([]);
      expect(await warnLogs.findText(`idle cleanup failed for ${created.id}`)).toBeUndefined();
      const marker = await fs.stat(path.join(nested, ".git"));
      expect(kind === "linked" ? marker.isFile() : marker.isDirectory()).toBe(true);
      if (kind === "linked") {
        expect(await fs.readFile(path.join(nested, "local.txt"), "utf8")).toBe("local\n");
        expect(await git(repo, "worktree", "list", "--porcelain")).toContain(nested);
      }
      expect(getRegistryWorktree(env, created.id)?.removedAt).toBeUndefined();
    } finally {
      warnLogs.cleanup();
    }
  });

  it("shares one fresh lock inventory across idle prefilters for a repository", async () => {
    const records = [];
    for (let index = 0; index < 3; index++) {
      const record = await materializeRunOwnedFixture(`foreign-lock-${index}`, "session");
      await git(repo, "worktree", "lock", "--reason", "other-tool", record.path);
      records.push(record);
    }
    for (const record of records) {
      await ageForCollection(record.id);
    }
    const inventories = vi.spyOn(worktreeGit, "listGitWorktrees");
    const warnLogs = createWarnLogCapture("openclaw-worktree-gc-lock-inventory");
    try {
      expect((await service.gc()).removed).toEqual([]);
      expect(inventories).toHaveBeenCalledTimes(1);
      for (const record of records) {
        expect(await fs.stat(record.path)).toBeTruthy();
      }
      await git(repo, "worktree", "unlock", records[0]!.path);
      expect((await service.gc()).removed).toEqual([records[0]!.id]);
    } finally {
      inventories.mockRestore();
      warnLogs.cleanup();
    }
  });

  it("rechecks a lock acquired after the GC prefilter before removing the checkout", async () => {
    const record = await materializeRunOwnedFixture("late-foreign-lock", "session");
    await ageForCollection(record.id);
    const readInventory = worktreeGit.listGitWorktrees;
    const inventories = vi
      .spyOn(worktreeGit, "listGitWorktrees")
      .mockImplementationOnce(async (...args) => {
        const entries = await readInventory(...args);
        await git(repo, "worktree", "lock", "--reason", "acquired after inspection", record.path);
        return entries;
      });
    const warnLogs = createWarnLogCapture("openclaw-worktree-gc-late-lock");
    try {
      expect((await service.gc()).removed).toEqual([]);
      expect(inventories.mock.calls.length).toBeGreaterThan(1);
      expect(getRegistryWorktree(env, record.id)?.removedAt).toBeUndefined();
      expect(await fs.readFile(path.join(record.path, "README.md"), "utf8")).toBe("base\n");
      expect(await warnLogs.findText("acquired after inspection")).toBeDefined();
    } finally {
      inventories.mockRestore();
      warnLogs.cleanup();
    }
  });

  it("preserves a worktree used after the idle cleanup inspection", async () => {
    const created = await materializeRunOwnedFixture("resumed", "session", "agent:main:resumed");
    await ageForCollection(created.id);
    const remove = service.remove.bind(service);
    const resumed = vi.spyOn(service, "remove").mockImplementationOnce(async (params) => {
      await service.acquire(created.id);
      await service.release(created.id);
      return await remove(params);
    });
    try {
      const started = Date.now();
      const result = await service.gc();
      expect(result.removed).toEqual([]);
      expect(getRegistryWorktree(env, created.id)?.lastActiveAt).toBeGreaterThanOrEqual(started);
      expect(getRegistryWorktree(env, created.id)?.lastActiveAt).toBeLessThanOrEqual(Date.now());
      expect(await fs.readFile(path.join(created.path, "README.md"), "utf8")).toBe("base\n");
    } finally {
      resumed.mockRestore();
    }
  });

  it("cleans recent retired owners while preserving a live lock and manual checkout", async () => {
    const retired = await materializeRunOwnedFixture(
      "archived-recent",
      "session",
      "agent:main:archived",
    );
    const busy = await materializeRunOwnedFixture("archived-busy", "session", "agent:main:busy");
    const manual = await materializeDownstreamFixture("archived-manual", {
      ownerId: "agent:main:archived",
    });
    await git(repo, "worktree", "lock", "--reason", `openclaw pid=${process.pid}`, busy.path);
    await fs.writeFile(path.join(retired.path, "uncommitted.txt"), "archived work\n");
    const result = await service.gc({ readOwnerState: () => "retired" });
    expect(result.removed).toEqual([retired.id]);
    expect(getRegistryWorktree(env, busy.id)?.removedAt).toBeUndefined();
    expect(getRegistryWorktree(env, manual.id)?.removedAt).toBeUndefined();
    const restored = await service.restore({ id: retired.id });
    expect(await fs.readFile(path.join(restored.path, "uncommitted.txt"), "utf8")).toBe(
      "archived work\n",
    );
  });

  it("checks owner retirement only for live worktrees while retaining fresh snapshots", async () => {
    const removed = await materializeRunOwnedFixture(
      "removed-owner",
      "session",
      "agent:main:removed",
    );
    const removedStarted = Date.now();
    const snapshot = await service.remove({ id: removed.id, reason: "test-retention" });
    const snapshotCommit = await git(repo, "rev-parse", snapshot.snapshotRef!);
    const live = await materializeRunOwnedFixture("live-owner", "session", "agent:main:live");
    const readOwnerState = vi.fn(() => "active" as const);

    const result = await service.gc({ readOwnerState });

    expect(readOwnerState.mock.calls).toEqual([["session", live.ownerId]]);
    expect(result.removed).toEqual([]);
    expect(result.snapshotsPruned).toBe(0);
    expect(getRegistryWorktree(env, removed.id)).toMatchObject({
      removedAt: expect.any(Number),
      snapshotRef: snapshot.snapshotRef,
    });
    expect(getRegistryWorktree(env, removed.id)?.removedAt).toBeGreaterThanOrEqual(removedStarted);
    expect(getRegistryWorktree(env, removed.id)?.removedAt).toBeLessThanOrEqual(Date.now());
    expect(await git(repo, "rev-parse", snapshot.snapshotRef!)).toBe(snapshotCommit);
    expect(getRegistryWorktree(env, live.id)?.removedAt).toBeUndefined();
  });

  it.each(["default", "custom"])(
    "keeps the recovery record for an interrupted %s checkout during a snapshot turn",
    async (layout) => {
      const getConfig = () => (layout === "custom" ? { worktreeRoot: path.join(root, "old") } : {});
      const initial = new ManagedWorktreeService({ env, getConfig });
      const record = await initial.create({ repoRoot: repo, name: "interrupted", baseRef: "HEAD" });
      const marker = await fs.readFile(path.join(record.path, ".git"));
      const removed = await removeForExpiry(initial, record);
      await updateRegistryWorktree(env, record.id, {
        removedAt: Date.now() - SNAPSHOT_RETENTION_MS - 1,
      });
      const retired = path.join(
        path.dirname(record.path),
        `.openclaw-removing-${record.id}.01234567-89ab-4def-8abc-0123456789ab`,
      );
      await fs.mkdir(retired, { recursive: true });
      await fs.writeFile(path.join(retired, ".git"), marker);
      const unrelated = path.join(
        path.dirname(record.path),
        `.openclaw-removing-${record.id}.ffffffff-ffff-4fff-8fff-ffffffffffff`,
      );
      if (layout === "custom") {
        await fs.mkdir(unrelated);
        await fs.writeFile(path.join(unrelated, "keep"), "unrelated");
      }
      for (let pass = 0; pass < 3; pass++) {
        await service.collectArtifacts({ admitOrphanRemoval: () => false });
      }

      const result = await service.collectArtifacts({ admitOrphanRemoval: () => true });
      expect(result).toMatchObject({ snapshotsPruned: 0, retiredCheckoutPaths: [retired] });
      expect(await fs.readFile(path.join(retired, ".git"))).toEqual(marker);
      expect(getRegistryWorktree(env, record.id)?.snapshotRef).toBe(removed.snapshotRef);

      const restarted = new ManagedWorktreeService({ env });
      expect(await restarted.collectArtifacts({ admitOrphanRemoval: () => true })).toMatchObject({
        orphansDeleted: 1,
        snapshotsPruned: 1,
        retiredCheckoutPaths: [],
      });
      expect(getRegistryWorktree(env, record.id)).toBeUndefined();
      if (layout === "custom") {
        expect(await fs.readFile(path.join(unrelated, "keep"), "utf8")).toBe("unrelated");
      }
    },
  );

  it("resumes snapshot expiry past a protected checkout on the next sweep", async () => {
    const held = await materializeRegisteredFixture("expiry-held");
    const ready = await materializeRegisteredFixture("expiry-ready");
    for (const record of [held, ready]) {
      await removeForExpiry(service, record);
      await updateRegistryWorktree(env, record.id, {
        removedAt: Date.now() - SNAPSHOT_RETENTION_MS - 1,
      });
    }
    await fs.mkdir(held.path, { recursive: true });
    const file = path.join(held.path, "keep.txt");
    await fs.writeFile(file, "unrecovered data");
    const sweep = () => {
      let remaining = 1;
      return service.collectArtifacts({
        admitOrphanRemoval: (retired) => retired && remaining-- > 0,
      });
    };

    const first = await sweep();
    expect(first.snapshotsPruned).toBe(0);
    expect(first.retiredCheckoutPaths).toEqual([held.path]);
    expect(first.issues).toContainEqual(
      expect.objectContaining({ id: ready.id, stage: "snapshots", outcome: "deferred" }),
    );
    expect(getRegistryWorktree(env, ready.id)?.snapshotRef).toBeTruthy();

    expect((await sweep()).snapshotsPruned).toBe(1);
    expect(getRegistryWorktree(env, ready.id)).toBeUndefined();
    expect(getRegistryWorktree(env, held.id)?.gcProtection).toBeTruthy();
    expect(await fs.readFile(file, "utf8")).toBe("unrecovered data");
  });

  it.each(["empty", "files", "symlink"] as const)(
    "finishes empty retired checkouts and remembers %s retention holds across restart",
    async (leftover) => {
      useFreshStateDir();
      const created = await materializeRegisteredFixture("retention-leftover");
      const removed = await removeForExpiry(service, created);
      await git(repo, "update-ref", `refs/heads/${created.branch}`, "HEAD");
      await updateRegistryWorktree(env, created.id, {
        removedAt: Date.now() - SNAPSHOT_RETENTION_MS - 1,
      });
      const external = path.join(root, "external");
      await fs.mkdir(external);
      await fs.writeFile(path.join(external, "keep.txt"), "unowned data");
      if (leftover === "symlink") {
        await fs.mkdir(path.dirname(created.path), { recursive: true });
        await fs.symlink(external, created.path, "dir");
      } else {
        await fs.mkdir(created.path, { recursive: true });
        if (leftover === "files") {
          await fs.writeFile(path.join(created.path, "keep.txt"), "unrecovered data");
        }
      }
      const first = await service.gc();
      if (leftover !== "empty") {
        expect(first).toMatchObject({
          snapshotsPruned: 0,
          failedCount: 0,
          retiredCheckoutPaths: [created.path],
        });
        expect(getRegistryWorktree(env, created.id)?.gcProtection).toContain(
          "recovery and branch preserved",
        );
        expect(await git(repo, "rev-parse", "--verify", removed.snapshotRef!)).toBeTruthy();
        expect(await git(repo, "rev-parse", "--verify", created.branch)).toBeTruthy();
        if (leftover === "files") {
          expect(await fs.readFile(path.join(created.path, "keep.txt"), "utf8")).toBe(
            "unrecovered data",
          );
          await fs.unlink(path.join(created.path, "keep.txt"));
        } else {
          await fs.unlink(created.path);
          await fs.mkdir(created.path);
        }
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
        service = new ManagedWorktreeService({ env });
        expect(await service.gc()).toMatchObject({
          snapshotsPruned: 0,
          failedCount: 0,
          retiredCheckoutPaths: [created.path],
        });
        expect((await fs.stat(created.path)).isDirectory()).toBe(true);
        const retired = path.join(
          path.dirname(created.path),
          `.openclaw-removing-${created.id}.01234567-89ab-4def-8abc-0123456789ab`,
        );
        await fs.mkdir(retired);
        await fs.writeFile(path.join(retired, "captured"), "pending deletion");
        const held = await service.gc({ automatic: true });
        expect(held).toMatchObject({
          orphansDeleted: 0,
          snapshotsPruned: 0,
          retiredCheckoutPaths: [retired, created.path],
        });
        expect(held.issues).toContainEqual(
          expect.objectContaining({
            id: created.id,
            stage: "snapshots",
            outcome: "deferred",
            reason: getRegistryWorktree(env, created.id)?.gcProtection,
          }),
        );
        expect(await fs.readFile(path.join(retired, "captured"), "utf8")).toBe("pending deletion");
        expect(await service.gc({ retryDeferred: true })).toMatchObject({
          orphansDeleted: 1,
          snapshotsPruned: 1,
        });
        await expect(fs.stat(retired)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(first.snapshotsPruned).toBe(1);
      }
      await expect(fs.lstat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(getRegistryWorktree(env, created.id)).toBeUndefined();
      expect(
        await git(
          repo,
          "for-each-ref",
          "--format=%(refname)",
          removed.snapshotRef!,
          `refs/heads/${created.branch}`,
        ),
      ).toBe("");
      expect(await fs.readFile(path.join(external, "keep.txt"), "utf8")).toBe("unowned data");
      expect((await service.gc()).snapshotsPruned).toBe(0);
    },
  );

  it("preserves expired recovery refs when the removal pin is locked", async () => {
    const created = await materializeDownstreamFixture("locked-expiry-pin");
    const removed = await removeForExpiry(service, created);
    const snapshotRef = removed.snapshotRef!;
    const snapshot = await git(repo, "rev-parse", snapshotRef);
    const pendingRef = `refs/openclaw/removals/${created.id}`;
    await git(repo, "update-ref", pendingRef, snapshot);
    await git(repo, "pack-refs", "--all");
    const lock = path.join(repo, ".git", `${pendingRef}.lock`);
    await fs.mkdir(path.dirname(lock), { recursive: true });
    await fs.writeFile(lock, "", { flag: "wx" });
    await updateRegistryWorktree(env, created.id, {
      removedAt: Date.now() - SNAPSHOT_RETENTION_MS - 1,
    });
    try {
      expect((await service.gc()).snapshotsPruned).toBe(0);
      expect(getRegistryWorktree(env, created.id)?.snapshotRef).toBe(snapshotRef);
      expect(await git(repo, "rev-parse", "--verify", snapshotRef)).toBe(snapshot);
      expect(await git(repo, "rev-parse", "--verify", pendingRef)).toBe(snapshot);
    } finally {
      await fs.unlink(lock);
    }
    expect((await service.gc()).snapshotsPruned).toBe(1);
    expect(getRegistryWorktree(env, created.id)).toBeUndefined();
    expect(await git(repo, "for-each-ref", "--format=%(refname)", snapshotRef, pendingRef)).toBe(
      "",
    );
  });

  it("does not restore a snapshot while garbage collection is expiring it", async () => {
    useInProcessWorktreeCapacityTransport();
    const disk = fsSync.statfsSync(root);
    const diskSpace = vi
      .spyOn(fsSync, "statfsSync")
      .mockReturnValue(createWorktreeCapacityStatfs(disk, 100 * 1024 ** 3));
    service = new ManagedWorktreeService({
      env,
      getConfig: () => ({ worktreeAcceleration: false }),
    });
    const created = await materializeDownstreamFixture("restoring-expired");
    await fs.writeFile(path.join(created.path, "README.md"), "saved edit\n");
    const removed = await removeForExpiry(service, created);
    await updateRegistryWorktree(env, created.id, {
      removedAt: Date.now() - SNAPSHOT_RETENTION_MS - 1,
    });
    const deleting = createDeferred();
    const resume = createDeferred();
    const realGit = worktreeGit.requireGit;
    const blockedDeletion = vi
      .spyOn(worktreeGit, "requireGit")
      .mockImplementation(async (cwd, args, options) => {
        if (
          args[0] === "update-ref" &&
          options?.input?.toString().includes(`delete ${removed.snapshotRef}\0`)
        ) {
          deleting.resolve();
          await resume.promise;
        }
        return await realGit(cwd, args, options);
      });
    const collection = service.gc();
    let restoration: ReturnType<typeof service.restore> | undefined;
    const waiting = createDeferred();
    const sleep = backoff.sleepWithAbort;
    const waits = vi.spyOn(backoff, "sleepWithAbort").mockImplementation((...args) => {
      waiting.resolve();
      return sleep(...args);
    });
    try {
      await Promise.race([
        deleting.promise,
        collection.then((result) => {
          throw new Error(`Collection did not reach snapshot expiry: ${JSON.stringify(result)}`);
        }),
      ]);
      let settled = false;
      restoration = service.restore({ id: created.id });
      const outcome = restoration
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });
      await Promise.race([waiting.promise, outcome]);
      expect(waits.mock.calls.length > 0 || settled).toBe(true);
      resume.resolve();
      expect((await collection).snapshotsPruned).toBe(1);
      await expect(outcome).resolves.toMatchObject({
        message: expect.stringContaining("not restorable"),
      });
      expect(getRegistryWorktree(env, created.id)).toBeUndefined();
      await expect(fs.stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(git(repo, "show-ref", "--verify", removed.snapshotRef!)).rejects.toThrow();
    } finally {
      resume.resolve();
      await Promise.allSettled([restoration, collection]);
      blockedDeletion.mockRestore();
      waits.mockRestore();
      diskSpace.mockRestore();
    }
  });
});
