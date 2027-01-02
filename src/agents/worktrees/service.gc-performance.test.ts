import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  requestGatewayWorktreeMaintenance,
  startWorktreeMaintenance,
} from "../../gateway/worktree-maintenance.js";
import * as gitExec from "../../infra/git-exec.js";
import { createWarnLogCapture } from "../../logging/test-helpers/warn-log-capture.js";
import { withProjectCheckoutLifecycle } from "../../projects/project-checkout.js";
import { writeConfigMachineStateAsync } from "../../state/config-machine-state-async.js";
import * as stateDatabase from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import { WorktreeGcProgress } from "./gc-progress.js";
import { createWorktreeGitMaintenance } from "./git-maintenance.js";
import { requireGit, runGit } from "./git.js";
import * as registryReads from "./registry-read.js";
import { deleteRegistryWorktree, insertRegistryWorktree } from "./registry.js";
import { listRegistryWorktrees } from "./registry.test-support.js";
import { ManagedWorktreeService, WORKTREE_GC_INTERVAL_MS } from "./service.js";
import {
  makeWorktreeRecord,
  materializeManagedWorktreeFixtures,
  useManagedWorktreeTestRepository,
} from "./service.test-support.js";
import type { ManagedWorktreeGcResult, ManagedWorktreeRecord } from "./types.js";

const offlineGit = { env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } };
const git = (cwd: string, ...args: string[]) => requireGit(cwd, args);
const read = (target: string, file: string) => fs.readFile(path.join(target, file), "utf8");
const expectMissing = (target: string) =>
  expect(fs.access(target)).rejects.toMatchObject({ code: "ENOENT" });
const packsPath = (repo: string) => path.join(repo, ".git", "objects", "pack");
const packNames = async (repo: string) =>
  (await fs.readdir(packsPath(repo))).filter((name) => name.endsWith(".pack")).toSorted();
const objectTypes = (repo: string, objects: string[]) =>
  requireGit(repo, ["cat-file", "--batch-check=%(objecttype)"], {
    input: `${objects.join("\n")}\n`,
    ...offlineGit,
  });
async function pack(repo: string, objects: string[], deterministic = false) {
  const hash = await requireGit(
    repo,
    [
      "pack-objects",
      ...(deterministic ? ["--window=0", "--threads=1"] : []),
      path.join(packsPath(repo), "pack"),
    ],
    { input: `${objects.join("\n")}\n` },
  );
  return `pack-${hash}`;
}
async function packBlobs(repo: string, contents: (string | Buffer)[], deterministic = false) {
  const objects: string[] = [],
    packs: string[] = [];
  for (const input of contents) {
    const object = await requireGit(repo, ["hash-object", "-w", "--stdin"], { input });
    objects.push(object);
    packs.push(await pack(repo, [object], deterministic));
  }
  return { objects, packs };
}
async function addPackGroup(repo: string, contents: string[], promisor: boolean) {
  const group = await packBlobs(repo, contents, true);
  if (promisor) {
    for (const stem of group.packs) {
      await fs.writeFile(path.join(packsPath(repo), `${stem}.promisor`), "");
    }
  }
  await git(repo, "prune-packed");
  return group;
}

beforeEach(() => {
  setRuntimeConfigSnapshot({});
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
});

async function maintenancePass(
  maintain: ReturnType<typeof createWorktreeGitMaintenance>,
  options: Omit<Parameters<typeof maintain>[0], "progress"> = {},
) {
  const progress = new WorktreeGcProgress();
  await maintain({ ...options, progress });
  return progress.result;
}

function trackRetirement(repo: string) {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const remove = fs.rm;
  const retired: string[] = [];
  const retirement = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
    await remove(target, options);
    if (String(target).startsWith(packsPath(repo)) && String(target).endsWith(".idx")) {
      retired.push(String(target).slice(0, -4));
      now += 251;
    }
  });
  async function expectRetiredPackRemoved() {
    const stem = retired.at(-1);
    expect(stem).toBeDefined();
    for (const extension of ["idx", "pack", "rev", "bitmap", "promisor"]) {
      await expectMissing(`${stem}.${extension}`);
    }
  }
  return { retired, retirement, expectRetiredPackRemoved };
}

describe("worktree Git maintenance", () => {
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterAll(async () => {
      await stateDatabase.closeOpenClawStateDatabaseAsync();
      stateDatabase.closeOpenClawStateDatabaseForTest();
      cleanup();
    }),
  );
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: tempDirs.make("worktree-gc-maintenance-state-"),
  };

  const initRepo = useManagedWorktreeTestRepository();
  function captureWarnings(label: string) {
    const capture = createWarnLogCapture(label);
    onTestFinished(() => capture.cleanup());
    return capture;
  }
  const register = (repo: string, id: string, overrides: Partial<ManagedWorktreeRecord> = {}) =>
    insertRegistryWorktree(
      env,
      makeWorktreeRecord(repo, id, {
        repoFingerprint: id,
        ownerKind: "manual",
        ...overrides,
      }),
    );
  const materialize = (repoRoot: string, names: string[], stateDir = path.dirname(repoRoot)) =>
    materializeManagedWorktreeFixtures({ env, repoRoot, stateDir, names, now: 1 });
  async function packedRepo(name: string, contents: string[], deterministic = false) {
    const repo = await initRepo(tempDirs.make(`worktree-${name}-`));
    const group = await packBlobs(repo, contents, deterministic);
    await git(repo, "prune-packed");
    await register(repo, name, { branch: "main" });
    return { repo, ...group };
  }
  async function partialClone(root: string, name = "partial") {
    const source = await initRepo(root);
    await git(source, "config", "uploadpack.allowFilter", "true");
    const repo = path.join(root, name);
    await git(
      root,
      "clone",
      "--filter=blob:none",
      "--no-checkout",
      pathToFileURL(source).href,
      repo,
    );
    return { source, repo };
  }
  async function missingIndexBlob(name: string, input: string, unstaged: string) {
    const root = tempDirs.make(`worktree-${name}-`);
    const repo = await initRepo(root);
    const [record] = await materialize(repo, [name], root);
    const worktreePath = record!.path;
    const remote = path.join(root, "remote.git");
    await git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
    const missing = await requireGit(remote, ["hash-object", "-w", "--stdin"], { input });
    await requireGit(repo, ["hash-object", "-w", "--stdin"], { input });
    await git(worktreePath, "update-index", "--add", "--cacheinfo", `100644,${missing},staged.txt`);
    await fs.writeFile(path.join(worktreePath, "staged.txt"), unstaged);
    const indexPath = path.resolve(
      worktreePath,
      await git(worktreePath, "rev-parse", "--git-path", "index"),
    );
    const index = await fs.readFile(indexPath);
    await fs.unlink(path.join(repo, ".git", "objects", missing.slice(0, 2), missing.slice(2)));
    await git(repo, "config", "remote.origin.promisor", "true");
    await git(repo, "config", "remote.origin.partialclonefilter", "blob:none");
    return { root, repo, remote, missing, worktreePath, indexPath, index };
  }

  beforeAll(async () => {
    await registryReads.readRegistryWorktrees(env);
    await registryReads.readWorktreeCleanupState(env);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const record of listRegistryWorktrees(env)) {
      await deleteRegistryWorktree(env, record.id);
    }
  });

  it("repairs linked-index-only objects on explicit retry without rewriting the index or files", async () => {
    const { root, repo, remote, missing, worktreePath, indexPath, index } = await missingIndexBlob(
      "index-only",
      "staged content\n",
      "unstaged content\n",
    );
    await git(repo, "remote", "set-url", "origin", path.join(root, "unavailable.git"));
    const maintain = createWorktreeGitMaintenance(env);
    const logs = captureWarnings("worktree-index-object-repair");
    await maintain({ retryDeferred: true });
    expect(await logs.findText("worktree Git maintenance suspended (objects)")).toContain(
      "--retry-deferred",
    );
    await git(repo, "remote", "set-url", "origin", remote);
    await maintain({});
    expect((await runGit(repo, ["cat-file", "-e", missing], offlineGit)).code).not.toBe(0);
    await maintain({ retryDeferred: true });
    expect(await requireGit(repo, ["cat-file", "blob", missing], offlineGit)).toBe(
      "staged content",
    );
    expect(await fs.readFile(indexPath)).toEqual(index);
    expect(await read(worktreePath, "staged.txt")).toBe("unstaged content\n");
  });

  it("makes bounded repair progress when a live index exceeds the per-pass object limit", async () => {
    const root = tempDirs.make("worktree-object-repair-limit-");
    const source = await initRepo(root);
    const count = 4097;
    const blobs = Array.from({ length: count }, (_, index) => {
      const content = `payload-${index}\n`;
      return `blob\nmark :${index + 1}\ndata ${Buffer.byteLength(content)}\n${content}`;
    });
    await requireGit(source, ["fast-import", "--quiet"], {
      input: `${blobs.join("\n")}\ncommit refs/heads/bulk-repair\ncommitter Test <test@example.invalid> 1 +0000\ndata 6\nrepair\ndeleteall\n${Array.from({ length: count }, (_, index) => `M 100644 :${index + 1} file-${index}`).join("\n")}\n\n`,
    });
    await git(source, "config", "uploadpack.allowFilter", "true");
    const repo = path.join(root, "partial");
    await git(
      root,
      "clone",
      "--filter=blob:none",
      "--no-checkout",
      "--branch",
      "bulk-repair",
      pathToFileURL(source).href,
      repo,
    );
    await git(repo, "read-tree", "HEAD");
    await register(repo, "repair-limit", { branch: "bulk-repair" });
    const objects = await git(source, "ls-tree", "-r", "--format=%(objectname)", "bulk-repair");
    const missing = async () =>
      (
        await requireGit(repo, ["cat-file", "--batch-check"], {
          input: `${objects}\n`,
          ...offlineGit,
        })
      )
        .split("\n")
        .filter((line) => line.endsWith(" missing")).length;
    expect(await missing()).toBe(count);
    const maintain = createWorktreeGitMaintenance(env);
    const logs = captureWarnings("worktree-object-repair-limit");
    await maintain({ retryDeferred: true });
    expect(await missing()).toBe(1);
    expect(await logs.findText("4096-object limit")).toContain("retry");
    await maintain({ retryDeferred: true });
    expect(await missing()).toBe(0);
  });

  it("resumes past an over-budget worktree after restart without losing later staged objects", async () => {
    const input = "staged object on a later worktree\n";
    const { repo, missing, worktreePath, indexPath, index } = await missingIndexBlob(
      "repair-resume",
      input,
      "unstaged contents\n",
    );
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const execute = gitExec.executeGitCommand;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      const result = await execute(cwd, args, options);
      if (cwd === repo && args[0] === "rev-list") {
        now += 300_001;
      }
      return result;
    });
    const first = await maintenancePass(createWorktreeGitMaintenance(env), { retryDeferred: true });
    expect(first.outcome).toBe("partial");
    expect((await runGit(repo, ["cat-file", "-e", missing], offlineGit)).code).not.toBe(0);
    await stateDatabase.closeOpenClawStateDatabaseAsync();
    await createWorktreeGitMaintenance(env)({ retryDeferred: true });
    expect(await requireGit(repo, ["cat-file", "blob", missing], offlineGit)).toBe(input.trim());
    expect(await fs.readFile(indexPath)).toEqual(index);
    expect(await read(worktreePath, "staged.txt")).toBe("unstaged contents\n");
  });

  it("repairs stale pack lookup without rebuilding a repository-wide index", async () => {
    const repo = await initRepo(tempDirs.make("worktree-stale-pack-index-"));
    const packDirectory = packsPath(repo);
    const indexPath = path.join(packDirectory, "multi-pack-index");
    await git(repo, "repack", "-a", "-d");
    await git(repo, "multi-pack-index", "write");
    const staleIndex = await fs.readFile(indexPath);
    const oldPacks = new Set(
      (await fs.readdir(packDirectory)).filter((name) => name.endsWith(".idx")),
    );
    await fs.writeFile(path.join(repo, "replacement.txt"), "replacement pack\n");
    await git(repo, "add", "replacement.txt");
    await git(repo, "commit", "-m", "replace pack");
    await git(repo, "repack", "-a", "-d");
    const currentPacks = (await fs.readdir(packDirectory)).filter((name) => name.endsWith(".idx"));
    expect(currentPacks.every((name) => !oldPacks.has(name))).toBe(true);
    const [record] = await materialize(repo, ["repair"]);
    await fs.writeFile(indexPath, staleIndex);
    const chainDirectory = path.join(packDirectory, "multi-pack-index.d");
    const checksum = staleIndex.subarray(-20).toString("hex");
    await fs.mkdir(chainDirectory);
    await fs.writeFile(path.join(chainDirectory, `multi-pack-index-${checksum}.midx`), staleIndex);
    const chainPath = path.join(chainDirectory, "multi-pack-index-chain");
    await fs.writeFile(chainPath, `${checksum}\n`);
    await createWorktreeGitMaintenance(env)({});

    await expectMissing(indexPath);
    await expectMissing(chainPath);
    await git(repo, "multi-pack-index", "verify");
    expect(await git(repo, "show", "HEAD:replacement.txt")).toBe("replacement pack");
    expect(await git(record!.path, "show", "HEAD:replacement.txt")).toBe("replacement pack");
  });

  it("maintains each shared repository and suspends failures until explicitly retried", async () => {
    const repo = await initRepo(tempDirs.make("worktree-gc-first-repo-"));
    const otherRepo = await initRepo(tempDirs.make("worktree-gc-second-repo-"));
    for (const repoRoot of [repo, otherRepo]) {
      await git(repoRoot, "repack", "-d");
    }
    for (const [index, repoRoot] of [repo, repo, otherRepo].entries()) {
      const name = `manual-${index}`;
      const worktreePath = path.join(repoRoot, name);
      await fs.mkdir(worktreePath);
      await register(repoRoot, name, {
        path: worktreePath,
        branch: `openclaw/${name}`,
      });
    }
    const records = await registryReads.readRegistryWorktrees(env);
    await stateDatabase.closeOpenClawStateDatabaseAsync();
    vi.spyOn(registryReads, "readRegistryWorktrees").mockResolvedValue(records);
    let now = Date.now() - 3 * WORKTREE_GC_INTERVAL_MS;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const maintain = createWorktreeGitMaintenance(env);
    const controller = new AbortController();
    const execute = gitExec.executeGitCommand;
    const maintenanceRoots: string[] = [];
    const repairRoots: string[] = [];
    let failPackRepair = false;
    const commands = vi
      .spyOn(gitExec, "executeGitCommand")
      .mockImplementation(async (cwd, args, options) => {
        if (args[0] === "rev-parse" && args[1] === "--git-common-dir") {
          repairRoots.push(cwd);
          if (failPackRepair && cwd === repo) {
            throw new Error("pack directory unavailable");
          }
        }
        if (args[0] !== "maintenance") {
          return await execute(cwd, args, options);
        }
        options?.beforeRun?.();
        maintenanceRoots.push(cwd);
        return {
          ...createCommandResult({
            stderr: cwd === repo ? "gc is already running" : "",
            code: cwd === repo ? 1 : 0,
          }),
          timeoutMs: options?.timeoutMs ?? 120_000,
        };
      });
    const logs = captureWarnings("worktree-gc-maintenance");
    const progress = await maintenancePass(maintain, { signal: controller.signal });
    expect(progress).toMatchObject({
      removed: [],
      outcome: "partial",
      issues: [{ stage: "git-maintenance", id: repo, outcome: "failed" }],
      issueCount: 1,
    });
    expect(maintenanceRoots.toSorted()).toEqual([repo, otherRepo].toSorted());
    expect(repairRoots.toSorted()).toEqual([repo, otherRepo].toSorted());
    const warning = await logs.findText("worktree Git maintenance");
    expect(warning).toContain("gc is already running");
    now += WORKTREE_GC_INTERVAL_MS;
    await maintain({ signal: controller.signal });
    expect(maintenanceRoots).toHaveLength(3);
    expect(repairRoots).toHaveLength(4);
    expect(maintenanceRoots.at(-1)).toBe(otherRepo);
    failPackRepair = true;
    now += WORKTREE_GC_INTERVAL_MS;
    await maintain({ signal: controller.signal });
    expect(repairRoots).toHaveLength(6);
    failPackRepair = false;
    now += WORKTREE_GC_INTERVAL_MS;
    await maintain({ signal: controller.signal });
    expect(repairRoots).toHaveLength(7);
    expect(maintenanceRoots).toHaveLength(5);
    await maintain({ signal: controller.signal, retryDeferred: true });
    expect(maintenanceRoots).toHaveLength(7);
    expect(repairRoots).toHaveLength(9);
    const calls = commands.mock.calls.length;
    controller.abort(new Error("cleanup cancelled"));
    await expect(maintain({ signal: controller.signal })).rejects.toThrow("cleanup cancelled");
    expect(commands).toHaveBeenCalledTimes(calls);
  });

  it("maintains partial clones without fetching missing historical heads", async () => {
    const root = tempDirs.make("worktree-maintenance-partial-clone-");
    const { source, repo: clone } = await partialClone(root, "clone");
    await git(source, "commit", "--allow-empty", "-m", "historical head");
    const missing = await git(source, "rev-parse", "HEAD");
    await fs.writeFile(path.join(clone, ".git", "refs", "heads", "historical"), `${missing}\n`);
    await git(clone, "config", "maintenance.commit-graph.auto", "-1");
    await register(clone, "partial-clone", { path: clone, branch: "main" });
    const trace = path.join(root, "maintenance-trace.jsonl");
    vi.stubEnv("GIT_TRACE2_EVENT", trace);
    vi.stubEnv("GIT_NO_LAZY_FETCH", undefined);
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
    try {
      expect((await new ManagedWorktreeService({ env }).gc()).outcome).toBe("completed");
      expect(await fs.readFile(trace, "utf8")).not.toContain("upload-pack");
      expect((await runGit(clone, ["cat-file", "-e", missing], offlineGit)).code).not.toBe(0);
      await fs.access(
        path.join(clone, ".git", "objects", "info", "commit-graphs", "commit-graph-chain"),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports incomplete maintenance when its inventory fails", async () => {
    vi.spyOn(registryReads, "readRegistryWorktrees").mockRejectedValueOnce(
      new Error("maintenance inventory unavailable"),
    );
    const logs = captureWarnings("worktree-gc-inventory");
    const result = await new ManagedWorktreeService({ env }).gc();
    expect(result).toMatchObject({
      removed: [],
      outcome: "partial",
      issues: [{ stage: "git-maintenance", outcome: "failed" }],
      issueCount: 1,
    });
    expect(await logs.findText("worktree Git maintenance inventory failed")).toContain(
      "maintenance inventory unavailable",
    );
  });

  it("consolidates indexed promisor packs without fetching, losing local objects, or removing kept packs", async () => {
    const root = tempDirs.make("worktree-pack-consolidation-");
    const { repo } = await partialClone(root);
    const packDirectory = packsPath(repo);
    const missing = await git(repo, "rev-list", "--objects", "--all", "--missing=print");
    expect(missing).toContain("?");
    const { objects, packs: generated } = await packBlobs(
      repo,
      Array.from({ length: 18 }, (_, index) => `payload-${index}`),
    );
    for (const [index, stem] of generated.entries()) {
      if (index < 17) {
        await fs.writeFile(path.join(packDirectory, `${stem}.promisor`), "");
      }
    }
    const kept = generated[0]!;
    await fs.writeFile(path.join(packDirectory, `${kept}.keep`), "retained by another owner");
    await git(repo, "prune-packed");
    await git(repo, "multi-pack-index", "write");
    await register(repo, "consolidate", { branch: "main" });
    const execute = gitExec.executeGitCommand;
    const commands = vi
      .spyOn(gitExec, "executeGitCommand")
      .mockImplementation(async (cwd, args, options) => {
        if (args.includes("openclaw-consolidate")) {
          throw new Error("pack publication failed");
        }
        return execute(cwd, args, options);
      });
    const beforeFailure = await packNames(repo);
    const failed = await maintenancePass(createWorktreeGitMaintenance(env));
    expect(failed.gitMaintenance?.stage).toBe("suspended");
    expect(await packNames(repo)).toEqual(beforeFailure);
    commands.mockImplementation(execute);
    using clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(0);
    const trace = path.join(root, "pack-trace.jsonl");
    vi.stubEnv("GIT_TRACE2_EVENT", trace);
    const checkpoints: Array<NonNullable<ManagedWorktreeGcResult["gitMaintenance"]>> = [];
    const result = await new ManagedWorktreeService({ env }).gc({
      checkpoint: async (progress) => {
        if (progress.gitMaintenance) {
          checkpoints.push({ ...progress.gitMaintenance });
        }
      },
    });
    expect(result).toMatchObject({ outcome: "completed", packsRemoved: 15 });
    expect(checkpoints).toEqual(
      expect.arrayContaining([
        { repoRoot: repo, stage: "packs", packsBefore: 19, packsAfter: undefined },
        { repoRoot: repo, stage: "maintenance", packsBefore: 19, packsAfter: 4 },
      ]),
    );
    const remaining = await fs.readdir(packDirectory);
    expect(remaining.filter((name) => name.endsWith(".pack"))).toHaveLength(4);
    expect(remaining).toContain(`${kept}.pack`);
    expect(remaining).toContain(`${generated[17]}.pack`);
    expect(remaining.filter((name) => name.endsWith(".promisor"))).toHaveLength(3);
    expect(await objectTypes(repo, objects)).toBe(objects.map(() => "blob").join("\n"));
    expect(await git(repo, "rev-list", "--objects", "--all", "--missing=print")).toBe(missing);
    await git(repo, "multi-pack-index", "verify");
    expect(await fs.readFile(trace, "utf8")).not.toContain("upload-pack");
  });

  it.each([
    { label: "object metadata", packBytes: 1_000_000, indexBytes: 5_000_000 },
    { label: "pack data", packBytes: 150_000_000, indexBytes: 5_000 },
  ])(
    "retains packs whose $label would put a fold over the memory budget",
    async ({ packBytes, indexBytes }) => {
      const logs = captureWarnings("worktree-pack-memory");
      const {
        repo,
        objects,
        packs: stems,
      } = await packedRepo("backlog", ["backlog-a", "backlog-b", "backlog-c"]);
      const stat = fs.stat;
      const paths = new Set(stems.map((stem) => path.join(packsPath(repo), stem)));
      vi.spyOn(fs, "stat").mockImplementation(async (...args) => {
        const result = await stat(...args);
        const name = String(args[0]);
        if (result && paths.has(name.replace(/\.(pack|idx)$/, ""))) {
          result.size = name.endsWith(".pack") ? packBytes : indexBytes;
        }
        return result;
      });
      const before = await packNames(repo);
      const maintain = createWorktreeGitMaintenance(env);
      const progress = await maintenancePass(maintain);
      expect(await packNames(repo)).toEqual(before);
      expect(progress.gitMaintenance).toMatchObject({
        stage: "completed",
        packsBefore: 3,
        packsAfter: 3,
      });
      expect(await logs.findText("256 MiB memory budget")).toBeDefined();
      const nextLogs = captureWarnings("worktree-pack-memory-unchanged");
      await maintain({ retryDeferred: true });
      expect(await nextLogs.findText("256 MiB memory budget")).toBeUndefined();
      expect(await packNames(repo)).toEqual(before);

      await packBlobs(repo, ["backlog-d", "backlog-e"]);
      await maintain({ retryDeferred: true });
      expect(await packNames(repo)).toHaveLength(before.length + 1);
      expect(await objectTypes(repo, objects)).toBe("blob\nblob\nblob");
    },
  );

  it("skips a busy project without suspending or consuming its hourly maintenance slot", async () => {
    const repo = await initRepo(tempDirs.make("worktree-busy-maintenance-"));
    await packBlobs(repo, ["busy-a", "busy-b", "busy-c"]);
    await register(repo, "busy-maintenance", { branch: "main" });
    const maintain = createWorktreeGitMaintenance(env);
    await withProjectCheckoutLifecycle(
      repo,
      { context: captureOpenClawStateWorkerContext({ env }) },
      async () => {
        const progress = await maintenancePass(maintain);
        expect(await packNames(repo)).toHaveLength(3);
        expect(progress.issues).toEqual([
          expect.objectContaining({ stage: "git-maintenance", outcome: "deferred" }),
        ]);
      },
    );
    await maintain({});
    expect(await packNames(repo)).toHaveLength(1);
  });

  it("defers a pass whose maintenance lease expires instead of suspending repository maintenance", async () => {
    const repo = await initRepo(tempDirs.make("worktree-lost-lease-maintenance-"));
    const { objects } = await packBlobs(repo, ["lost-a", "lost-b", "lost-c"]);
    await git(repo, "prune-packed");
    await register(repo, "lost-lease", { branch: "main" });
    const real = Date.now();
    let now = real - 3 * WORKTREE_GC_INTERVAL_MS;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const execute = gitExec.executeGitCommand;
    let stalled = false;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      const result = await execute(cwd, args, options);
      if (args.includes("openclaw-consolidate") && !stalled) {
        stalled = true;
        now = real + 60_000;
      }
      return result;
    });
    const maintain = createWorktreeGitMaintenance(env);
    const progress = await maintenancePass(maintain);
    expect(progress.issues).toEqual([
      expect.objectContaining({ stage: "git-maintenance", outcome: "deferred" }),
    ]);
    now = real - WORKTREE_GC_INTERVAL_MS;
    using clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(0);
    const resumed = await maintenancePass(maintain);
    expect(resumed.gitMaintenance?.stage).toBe("completed");
    expect(await packNames(repo)).toHaveLength(1);
    expect(await objectTypes(repo, objects)).toBe("blob\nblob\nblob");
  });

  it("admits foreground checkout preparation while packs are rewritten", async () => {
    const { repo, objects } = await packedRepo("pack-ref-queue", ["queue-a", "queue-b", "queue-c"]);
    const execute = gitExec.executeGitCommand;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      const signal = AbortSignal.timeout(5_000);
      if (args.includes("openclaw-consolidate")) {
        const peer = await maintenancePass(createWorktreeGitMaintenance(env));
        expect(peer.issues).toEqual([
          expect.objectContaining({ stage: "git-maintenance", outcome: "deferred" }),
        ]);
        await withProjectCheckoutLifecycle(
          repo,
          { context: captureOpenClawStateWorkerContext({ env }), signal, waitMs: 0 },
          async (lease) => {
            await requireGit(
              repo,
              ["worktree", "add", "-b", "foreground", path.join(repo, "foreground")],
              {
                signal: lease.signal,
                beforeRun: () => lease.assertCurrent(),
              },
            );
          },
        );
      }
      return await execute(cwd, args, options);
    });
    const progress = await maintenancePass(createWorktreeGitMaintenance(env));
    expect(progress.gitMaintenance).toMatchObject({ stage: "completed", packsAfter: 1 });
    expect(await objectTypes(repo, objects)).toBe("blob\nblob\nblob");
    expect(await git(path.join(repo, "foreground"), "rev-parse", "HEAD")).toBe(
      await git(repo, "rev-parse", "HEAD"),
    );
  });

  it("defers pack retirement to foreground preparation and retries without suspending", async () => {
    const { repo, objects } = await packedRepo("retirement-yield", [
      "yield-a",
      "yield-b",
      "yield-c",
    ]);
    const entered = createDeferred();
    const release = createDeferred();
    const execute = gitExec.executeGitCommand;
    let foreground: Promise<void> | undefined;
    const commands = vi
      .spyOn(gitExec, "executeGitCommand")
      .mockImplementation(async (cwd, args, options) => {
        const result = await execute(cwd, args, options);
        if (args.includes("openclaw-consolidate")) {
          foreground = withProjectCheckoutLifecycle(
            repo,
            { context: captureOpenClawStateWorkerContext({ env }), waitMs: 0 },
            async () => {
              entered.resolve();
              await release.promise;
            },
          );
          await Promise.race([entered.promise, foreground]);
        }
        return result;
      });
    const maintain = createWorktreeGitMaintenance(env);
    try {
      const progress = await maintenancePass(maintain);
      expect(progress.issues).toEqual([
        expect.objectContaining({ stage: "git-maintenance", outcome: "deferred" }),
      ]);
      expect(await packNames(repo)).toHaveLength(4);
      expect(await objectTypes(repo, objects)).toBe("blob\nblob\nblob");
    } finally {
      release.resolve();
      await foreground;
      commands.mockRestore();
    }
    const { retired, retirement, expectRetiredPackRemoved } = trackRetirement(repo);
    for (const [before, after] of [
      [4, 3],
      [3, 2],
    ] as const) {
      const bounded = await maintenancePass(maintain, { checkBacklog: true });
      expect(bounded.gitMaintenance).toMatchObject({
        stage: "completed",
        packsBefore: before,
        packsAfter: after,
      });
      expect(bounded.issues).toEqual([]);
      expect(retired).toHaveLength(4 - after);
      await expectRetiredPackRemoved();
      expect(await objectTypes(repo, objects)).toBe("blob\nblob\nblob");
    }
    retirement.mockRestore();
    for (const name of await packNames(repo)) {
      await git(repo, "verify-pack", "-v", path.join(packsPath(repo), name));
    }
    const final = await maintenancePass(createWorktreeGitMaintenance(env), { retryDeferred: true });
    expect(final.gitMaintenance).toMatchObject({ stage: "completed", packsAfter: 1 });
    expect(final.issues).toEqual([]);
    expect(await packNames(repo)).toHaveLength(1);
    expect(await objectTypes(repo, objects)).toBe("blob\nblob\nblob");
  });

  it.each([false, true])(
    "bounds retirement while finishing the current pack's sidecars (repacked=%s)",
    async (repacked) => {
      const { repo, objects } = await packedRepo("retirement-budget", [
        "bounded-a",
        "bounded-b",
        "bounded-c",
      ]);
      const { retirement, expectRetiredPackRemoved } = trackRetirement(repo);
      const maintain = createWorktreeGitMaintenance(env);
      const progress = await maintenancePass(maintain);
      expect(progress.gitMaintenance).toMatchObject({ stage: "completed", packsAfter: 3 });
      await expectRetiredPackRemoved();
      expect(await objectTypes(repo, objects)).toBe("blob\nblob\nblob");
      retirement.mockRestore();
      if (repacked) {
        for (const [index, object] of objects.entries()) {
          await git(repo, "update-ref", `refs/tags/blob-${index}`, object);
        }
        const beforeRepack = await packNames(repo);
        await git(repo, "repack", "-a", "-d");
        expect((await packNames(repo)).some((name) => beforeRepack.includes(name))).toBe(false);
      }
      const resumed = await maintenancePass(maintain, { checkBacklog: true });
      expect(resumed.gitMaintenance?.stage).toBe("completed");
      expect(resumed.issues).toEqual([]);
      expect((await packNames(repo)).length).toBeLessThan(3);
      expect(await objectTypes(repo, objects)).toBe("blob\nblob\nblob");
    },
  );

  it.each([7, 9])("folds affordable neighbors around a costly index (%s MiB)", async (indexMiB) => {
    const { repo, objects, packs } = await packedRepo(
      "pack-memory-neighbors",
      ["a", "bb", "ccc"],
      true,
    );
    const directory = packsPath(repo);
    const stat = fs.stat;
    const [small, middle, large] = await Promise.all(
      packs.map(async (stem) => (await stat(path.join(directory, `${stem}.pack`))).size),
    );
    expect(small).toBeLessThan(middle!);
    expect(middle).toBeLessThan(large!);
    expect(large).toBeLessThan(2 * small!);
    const excludedIndex = path.join(directory, `${packs[1]}.idx`);
    using sizes = vi.spyOn(fs, "stat");
    sizes.mockImplementation(async (...args) => {
      const result = await stat(...args);
      if (result && String(args[0]).startsWith(directory) && String(args[0]).endsWith(".idx")) {
        result.size = (String(args[0]) === excludedIndex ? indexMiB : 2) * 1024 * 1024;
      }
      return result;
    });
    using clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(0);
    const progress = await maintenancePass(createWorktreeGitMaintenance(env));
    expect(progress.gitMaintenance).toMatchObject({ stage: "completed", packsAfter: 2 });
    const remaining = await packNames(repo);
    expect(remaining).toContain(`${packs[1]}.pack`);
    expect(remaining).not.toContain(`${packs[0]}.pack`);
    expect(remaining).not.toContain(`${packs[2]}.pack`);
    expect(await objectTypes(repo, objects)).toBe("blob\nblob\nblob");
  });

  it("keeps registered scratch clones out of maintenance", async () => {
    const parent = await initRepo(tempDirs.make("worktree-scratch-pack-parent-"));
    await register(parent, "scratch-pack-parent");
    for (const [name, expectedPacks] of [
      ["tmp", 2],
      ["tmp-user", 1],
    ] as const) {
      const repo = await initRepo(path.join(parent, ".openclaw", name, "clone"));
      await packBlobs(repo, ["scratch-a", "scratch-b"]);
      await git(repo, "prune-packed");
      await register(repo, `scratch-pack-${name}`);
      await createWorktreeGitMaintenance(env)({});
      expect(await packNames(repo)).toHaveLength(expectedPacks);
    }
  });

  it.each([false, true])(
    "defers an oversized fold independently until explicitly retried (promisor=%s)",
    async (promisor) => {
      const repo = await initRepo(tempDirs.make("worktree-pack-growth-"));
      await register(repo, "pack-growth", { branch: "main", lastActiveAt: Date.now() });
      const prefix = "a".repeat(64 * 1024);
      const { objects } = await addPackGroup(
        repo,
        ["b", "c"].map((c) => prefix + c.repeat(2048)),
        promisor,
      );
      await git(repo, "config", "pack.compression", "0");
      const original = await packNames(repo);
      const commands = vi.spyOn(gitExec, "executeGitCommand");
      const writes = () =>
        commands.mock.calls.filter(([, args]) => args.includes("openclaw-consolidate")).length;
      vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
      const temp = tempDirs.make("worktree-pack-growth-tmp-");
      for (const name of ["TMPDIR", "TEMP", "TMP"]) {
        vi.stubEnv(name, temp);
      }
      const now = Date.now() - WORKTREE_GC_INTERVAL_MS;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const timer = createGatewaySchedulerClock();
      const scheduler = createTestGatewayScheduler({
        ...timer.clock,
        arm(run, delay) {
          const cancel = timer.clock.arm(run, delay);
          // Advance one-second cleanup checkpoints while the scheduled sweep is awaiting them.
          if (delay === 1_000) {
            queueMicrotask(() => void timer.advanceBy(delay));
          }
          return cancel;
        },
      });
      const config = { agents: { defaults: { workspace: env.OPENCLAW_STATE_DIR } } };
      const getRuntimeConfig = () => config;
      const onError = vi.fn();
      const onComplete = vi.fn();
      const owner = startWorktreeMaintenance({
        scheduler,
        getRuntimeConfig,
        onError,
        onComplete,
      });
      onTestFinished(async () => {
        await owner.stop();
        await scheduler.stop();
      });
      await timer.advanceBy(0);
      await timer.advanceBy(0);
      expect(onError).not.toHaveBeenCalled();
      expect(onComplete).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          gitMaintenance: expect.objectContaining({ stage: "completed" }),
          issues: [],
        }),
      );
      expect(writes()).toBe(1);
      expect(await packNames(repo)).toEqual(original);

      const other = await addPackGroup(repo, ["other-a", "other-b"], !promisor);
      objects.push(...other.objects);
      using retirementClock = vi.spyOn(performance, "now");
      retirementClock.mockReturnValue(0);
      clock.mockReturnValue(now + WORKTREE_GC_INTERVAL_MS);
      await timer.advanceTo(WORKTREE_GC_INTERVAL_MS);
      await timer.advanceBy(0);
      expect(onError).not.toHaveBeenCalled();
      expect(onComplete).toHaveBeenCalledTimes(2);
      expect(writes()).toBe(2);
      expect(await packNames(repo)).toHaveLength(3);
      await git(repo, "config", "pack.compression", "6");
      const { jobId } = requestGatewayWorktreeMaintenance(getRuntimeConfig, {
        retryDeferred: true,
      });
      await timer.advanceBy(0);
      expect(onError).not.toHaveBeenCalled();
      expect(requestGatewayWorktreeMaintenance(getRuntimeConfig, { jobId })).toMatchObject({
        state: "completed",
        gitMaintenance: { stage: "completed" },
        packsRemoved: 1,
        issues: [],
      });
      expect(writes()).toBe(3);
      expect(await packNames(repo)).toHaveLength(2);
      expect(await objectTypes(repo, objects)).toBe("blob\nblob\nblob\nblob");
    },
  );

  it.each([
    { command: "verify-pack", count: 4 },
    { command: "openclaw-consolidate", count: 4 },
    { command: "verify-pack", count: 2 },
    { command: "openclaw-consolidate", count: 2 },
  ])(
    "backs off after a Git resource failure and retries only smaller folds ($command, $count packs)",
    async ({ command, count }) => {
      const logs = captureWarnings("worktree-pack-memory-suspension");
      const { repo, objects } = await packedRepo(
        "pack-memory-suspension",
        ["small-a", "small-b", "small-c", "small-d"].slice(0, count),
      );
      const original = await packNames(repo);
      const execute = gitExec.executeGitCommand;
      let attempts = 0;
      vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
        if (args.includes(command) && ++attempts === 1) {
          if (command === "openclaw-consolidate") {
            return {
              ...createCommandResult({ code: 139 }),
              timeoutMs: options?.timeoutMs ?? 120_000,
            };
          }
          return execute(cwd, args, {
            ...options,
            env: { ...options?.env, GIT_ALLOC_LIMIT: "1024" },
          });
        }
        return execute(cwd, args, options);
      });
      const maintain = createWorktreeGitMaintenance(env);
      const clock = vi.spyOn(Date, "now");
      const now = Date.now() - 90 * 60_000;
      clock.mockReturnValue(now);
      for (let pass = 0; pass < 2; pass++) {
        const progress = await maintenancePass(maintain, { checkBacklog: true });
        expect(progress.gitMaintenance?.stage).toBe("throttled");
        expect(progress.issues).toEqual([
          expect.objectContaining({
            id: repo,
            outcome: "deferred",
            reason: expect.stringContaining("retry"),
          }),
        ]);
        expect(await packNames(repo)).toEqual(original);
      }
      expect(attempts).toBe(1);
      expect(await logs.findText("Git pack maintenance deferred")).toBeDefined();
      // Exercise retry sizing without yielding midway through pack retirement on slow hosts.
      using retirementClock = vi.spyOn(performance, "now");
      retirementClock.mockReturnValue(0);
      clock.mockReturnValue(now + 30 * 60_000);
      const retried = await maintenancePass(maintain, { checkBacklog: true });
      expect(retried.gitMaintenance?.stage).toBe("completed");
      expect(retried.gitMaintenance?.packsAfter).toBeGreaterThan(1);
      expect(retried.issues).toEqual([]);
      if (count === 2) {
        clock.mockReturnValue(now + 90 * 60_000);
        const hourly = await maintenancePass(maintain, { checkBacklog: true });
        expect(hourly.gitMaintenance?.stage).toBe("completed");
        expect(hourly.issues).toEqual([]);
        expect(attempts).toBe(1);
        expect(await packNames(repo)).toEqual(original);
        await maintain({ retryDeferred: true });
        expect(attempts).toBe(2);
        expect(await packNames(repo)).toHaveLength(1);
      } else {
        expect(retried.gitMaintenance?.packsAfter).toBeLessThan(original.length);
      }
      expect(await objectTypes(repo, objects)).toBe("blob\n".repeat(count).trimEnd());
    },
  );

  function failFirstTwoPackVerifications() {
    const execute = gitExec.executeGitCommand;
    const attempts: string[][] = [];
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation((cwd, args, options) => {
      if (args.includes("verify-pack")) {
        attempts.push(args.filter((arg) => arg.endsWith(".pack")).toSorted());
        if (attempts.length <= 2) {
          return execute(cwd, args, {
            ...options,
            env: { ...options?.env, GIT_ALLOC_LIMIT: "1024" },
          });
        }
      }
      return execute(cwd, args, options);
    });
    return attempts;
  }

  async function startRejectedPackVerification() {
    const { repo, objects } = await packedRepo("pack-verify-churn", ["item-a", "item-b", "item-c"]);
    const original = await packNames(repo);
    const attempts = failFirstTwoPackVerifications();
    const maintain = createWorktreeGitMaintenance(env);
    const now = Date.now() - 180 * 60_000;
    const clock = vi.spyOn(Date, "now");
    const pass = async (minutes: number) => {
      clock.mockReturnValue(now + minutes * 60_000);
      return (await maintenancePass(maintain)).gitMaintenance?.stage;
    };
    expect(await pass(0)).toBe("throttled");
    expect(attempts[0]).toEqual(original);
    return { repo, objects, original, attempts, pass };
  }

  it("keeps an exhausted pack verification deferred when an unrelated pack arrives", async () => {
    const { repo, objects, original, attempts, pass } = await startRejectedPackVerification();
    expect(await pass(15)).toBe("throttled");
    expect(await pass(30)).toBe("completed");
    expect(attempts[1]).toHaveLength(2);

    const other = await addPackGroup(repo, ["x".repeat(128 * 1024)], false);
    const retained = await packNames(repo);
    expect(await pass(90)).toBe("completed");
    expect(attempts).toHaveLength(2);
    expect(await packNames(repo)).toEqual(retained);

    const added = await addPackGroup(repo, ["item-d"], false);
    expect(await pass(150)).toBe("completed");
    expect(attempts).toHaveLength(3);
    expect(attempts[2]).toEqual([...original, `${added.packs[0]}.pack`].toSorted());
    expect(await objectTypes(repo, [...objects, ...other.objects, ...added.objects])).toBe(
      "blob\nblob\nblob\nblob\nblob",
    );
  });

  it("admits a changed full batch after a smaller verification retry fails", async () => {
    const { repo, objects, original, attempts, pass } = await startRejectedPackVerification();
    const added = await addPackGroup(repo, ["item-d"], false);
    expect(await pass(15)).toBe("throttled");
    expect(attempts[1]).toHaveLength(2);
    expect(await pass(30)).toBe("completed");
    expect(attempts).toHaveLength(2);
    expect(await pass(90)).toBe("completed");
    expect(attempts[2]).toEqual([...original, `${added.packs[0]}.pack`].toSorted());
    expect(await objectTypes(repo, [...objects, ...added.objects])).toBe("blob\nblob\nblob\nblob");
  });

  it("applies the ordinary retry before a promisor failure can replace it", async () => {
    const repo = await initRepo(tempDirs.make("worktree-pack-retry-order-"));
    const ordinary = await addPackGroup(repo, ["local-a", "local-b"], false);
    await register(repo, "pack-retry-order", { branch: "main" });
    const attempts = failFirstTwoPackVerifications();
    const maintain = createWorktreeGitMaintenance(env);
    const now = Date.now() - 30 * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await maintain({});
    const promisor = await addPackGroup(repo, ["other-a", "other-b"], true);
    const original = await packNames(repo);
    clock.mockReturnValue(now + 15 * 60_000);
    await maintain({});
    clock.mockReturnValue(now + 30 * 60_000);
    const progress = await maintenancePass(maintain);
    expect(progress.gitMaintenance?.stage).toBe("completed");
    expect(attempts).toEqual(
      [ordinary, promisor].map(({ packs }) => packs.map((stem) => `${stem}.pack`).toSorted()),
    );
    expect(await packNames(repo)).toEqual(original);
    using retirementClock = vi.spyOn(performance, "now");
    retirementClock.mockReturnValue(0);
    const retried = await maintenancePass(maintain, { retryDeferred: true });
    expect(retried.issues).toEqual([]);
    expect(await packNames(repo)).toHaveLength(2);
    expect(await objectTypes(repo, [...ordinary.objects, ...promisor.objects])).toBe(
      "blob\nblob\nblob\nblob",
    );
  });

  it("keeps a memory-rejected retirement's packs and folds unrelated packs", async () => {
    const logs = captureWarnings("worktree-retirement-memory");
    const repo = await initRepo(tempDirs.make("worktree-retirement-memory-"));
    const legacy = await packBlobs(
      repo,
      ["legacy-a".repeat(65536), "legacy-b".repeat(65536)],
      true,
    );
    const replacement = await pack(repo, legacy.objects, true);
    const small = await packBlobs(repo, ["small-a", "small-b"]);
    await git(repo, "prune-packed");
    await register(repo, "retirement-memory", { branch: "main" });
    await writeConfigMachineStateAsync(
      `worktrees.packRetirement:${repo}`,
      { hash: replacement.slice(5), selected: legacy.packs.map((stem) => `${stem}.pack`) },
      { env },
    );

    const execute = gitExec.executeGitCommand;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      if (args.includes("verify-pack") && args.includes(`${replacement}.pack`)) {
        return execute(cwd, args, {
          ...options,
          env: { ...options?.env, GIT_ALLOC_LIMIT: "1024" },
        });
      }
      return execute(cwd, args, options);
    });
    using clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(0);
    const progress = await maintenancePass(createWorktreeGitMaintenance(env));
    expect(await logs.findText("Git pack verification reached its memory limit")).toBeDefined();
    expect(progress.gitMaintenance).toMatchObject({
      stage: "completed",
      packsBefore: 5,
      packsAfter: 4,
    });
    const remaining = await packNames(repo);
    expect(remaining).toEqual(
      expect.arrayContaining([...legacy.packs, replacement].map((stem) => `${stem}.pack`)),
    );
    for (const stem of small.packs) {
      expect(remaining).not.toContain(`${stem}.pack`);
    }
    expect(await objectTypes(repo, [...legacy.objects, ...small.objects])).toBe(
      "blob\n".repeat(4).trimEnd(),
    );
  });

  it("retains a replacement that is already an input and a pack pinned during publication", async () => {
    const repo = await initRepo(tempDirs.make("worktree-pack-existing-output-"));
    const directory = packsPath(repo);
    const { objects, packs: inputs } = await packBlobs(
      repo,
      Array.from({ length: 2 }, (_, index) => `retained-${index}`),
      true,
    );
    for (const stem of inputs) {
      await fs.utimes(path.join(directory, `${stem}.pack`), 1, 1);
    }
    const union = await pack(repo, objects, true);
    await fs.utimes(path.join(directory, `${union}.pack`), 2, 2);
    await git(repo, "prune-packed");
    await register(repo, "existing-output", { branch: "main" });
    const execute = gitExec.executeGitCommand;
    vi.spyOn(gitExec, "executeGitCommand").mockImplementation(async (cwd, args, options) => {
      const result = await execute(cwd, args, options);
      if (args.includes("openclaw-consolidate")) {
        expect(result.stdout.trim()).toBe(`pack\t${union.slice(5)}`);
        await fs.writeFile(
          path.join(directory, `${inputs[0]}.keep`),
          "another writer pinned this input",
        );
      }
      return result;
    });
    const progress = new WorktreeGcProgress();
    using clock = vi.spyOn(performance, "now");
    clock.mockReturnValue(0);
    await createWorktreeGitMaintenance(env)({ progress });
    expect(progress.result.gitMaintenance).toMatchObject({
      stage: "completed",
      packsBefore: 3,
      packsAfter: 2,
    });
    expect(await packNames(repo)).toEqual([`${inputs[0]}.pack`, `${union}.pack`].toSorted());
    expect(await objectTypes(repo, objects)).toBe(objects.map(() => "blob").join("\n"));
  });

  it.skipIf(process.platform !== "linux")(
    "removes old abandoned temporary packs only after their open writer closes",
    async () => {
      const repo = await initRepo(tempDirs.make("worktree-temporary-packs-"));
      const directory = packsPath(repo);
      const old = path.join(directory, "tmp_pack_abandoned");
      const oldIndex = path.join(directory, "tmp_idx_abandoned");
      const active = path.join(directory, "tmp_pack_active");
      const young = path.join(directory, "tmp_pack_young");
      const unrelated = path.join(directory, "operator-note");
      const link = path.join(directory, "tmp_pack_symlink");
      const repack = ["pack", "idx", "rev", "bitmap", "mtimes"].map((extension) =>
        path.join(directory, `.tmp-2147483647-pack-${"a".repeat(40)}.${extension}`),
      );
      const liveRepack = path.join(directory, `.tmp-${process.pid}-pack-${"b".repeat(40)}.idx`);
      const freshRepack = path.join(directory, `.tmp-2147483647-pack-${"c".repeat(40)}.pack`);
      for (const file of [
        old,
        oldIndex,
        active,
        young,
        unrelated,
        ...repack,
        liveRepack,
        freshRepack,
      ]) {
        await fs.writeFile(file, "retain or reclaim");
      }
      const yesterday = new Date(Date.now() - 48 * 60 * 60_000);
      for (const file of [old, oldIndex, active, unrelated, ...repack, liveRepack]) {
        await fs.utimes(file, yesterday, yesterday);
      }
      await fs.symlink(unrelated, link);
      for (let index = 0; index < 256; index++) {
        await fs.symlink(unrelated, path.join(directory, `tmp_pack_aaa${index}`));
      }
      await register(repo, "temporary", { branch: "main" });
      const service = new ManagedWorktreeService({ env });
      const writer = await fs.open(active, "r+");
      try {
        await service.gc();
        await fs.access(active);
        await expectMissing(old);
        await expectMissing(oldIndex);
        for (const file of repack) {
          await expectMissing(file);
        }
      } finally {
        await writer.close();
      }
      await service.gc({ retryDeferred: true });
      await expectMissing(old);
      await expectMissing(active);
      for (const file of [young, unrelated, link, liveRepack, freshRepack]) {
        await fs.access(file);
      }
    },
  );

  it("preserves shared reflog history and maintains repositories with already-missing reflog objects", async () => {
    const root = tempDirs.make("worktree-maintenance-reflogs-");
    const repo = await initRepo(root);
    await git(repo, "config", "gc.auto", "0");
    const [survivor, removed] = await materialize(repo, ["survivor", "removed"], root);
    const base = await git(repo, "rev-parse", "HEAD");
    await git(survivor!.path, "checkout", "--detach");
    await git(survivor!.path, "commit", "--allow-empty", "-m", "reflog-only commit");
    const retained = await git(survivor!.path, "rev-parse", "HEAD");
    await git(survivor!.path, "checkout", survivor!.branch);
    const service = new ManagedWorktreeService({ env });
    const removedLog = path.resolve(
      removed!.path,
      await git(removed!.path, "rev-parse", "--git-path", "logs/HEAD"),
    );
    await fs.access(removedLog);
    await service.remove({ id: removed!.id, reason: "test" });
    await expect(fs.access(removedLog)).rejects.toMatchObject({ code: "ENOENT" });
    await git(repo, "repack", "-d");
    const missing = "a".repeat(base.length);
    const broken = await requireGit(repo, ["hash-object", "-w", "-t", "commit", "--stdin"], {
      input: Buffer.from(
        `tree ${missing}\nparent ${base}\nauthor Test <test@example.invalid> 1780000000 +0000\ncommitter Test <test@example.invalid> 1780000000 +0000\n\nmissing reflog tree\n`,
      ),
    });
    const reflog = path.resolve(
      survivor!.path,
      await git(survivor!.path, "rev-parse", "--git-path", "logs/HEAD"),
    );
    const timestamp = Math.floor(Date.now() / 1000);
    await fs.appendFile(
      reflog,
      `${base} ${broken} Test <test@example.invalid> ${timestamp} +0000\tmissing tree\n${broken} ${missing} Test <test@example.invalid> ${timestamp} +0000\tmissing commit\n`,
    );
    const history = await fs.readFile(reflog, "utf8");
    await packBlobs(
      repo,
      Array.from({ length: 3 }, (_, index) => `pack-${index}`),
    );
    await git(repo, "config", "gc.auto", "1");
    await git(repo, "config", "gc.autoPackLimit", "1");
    for (const task of ["commit-graph", "loose-objects", "incremental-repack"]) {
      await git(repo, "config", `maintenance.${task}.auto`, "-1");
    }
    const logs = createWarnLogCapture("worktree-maintenance-reflogs");
    try {
      expect((await service.gc()).outcome).toBe("completed");
      expect(await logs.findText("worktree Git maintenance")).toBeUndefined();
      expect(await fs.readFile(reflog, "utf8")).toBe(history);
      expect(await git(repo, "cat-file", "-t", retained)).toBe("commit");
      await fs.access(
        path.join(repo, ".git", "objects", "info", "commit-graphs", "commit-graph-chain"),
      );
    } finally {
      logs.cleanup();
    }
  });
});
