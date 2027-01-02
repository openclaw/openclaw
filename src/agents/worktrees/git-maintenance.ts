import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getRuntimeConfig, type OpenClawConfig } from "../../config/config.js";
import { isMissingPathError } from "../../infra/errors.js";
import { isStateDatabaseMaintenanceContention } from "../../infra/gateway-state-owner-record.js";
import { withContentGitSlot } from "../../infra/git-content-budget.js";
import { enqueueGitRefMutation, requireGitCommandOutput } from "../../infra/git-exec.js";
import type { GitOperationStarter } from "../../infra/git-network-retry.js";
import { lstatIfExists } from "../../infra/path-existence.js";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { GitProcessOperation } from "../../process/spawn-diagnostics.js";
import { withProjectCheckoutLifecycle } from "../../projects/project-checkout.js";
import {
  readConfigMachineStateAsync,
  writeConfigMachineStateAsync,
} from "../../state/config-machine-state-async.js";
import {
  OpenClawStateLeaseError,
  type OpenClawStateAsyncLeaseContext,
  withOpenClawStateLeaseAsync,
} from "../../state/openclaw-state-lease.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { isSandboxWritableWorktreeSource } from "./checkout-policy.js";
import { WorktreeGcProgress } from "./gc-progress.js";
import { cleanTemporaryPacks } from "./git-pack-cleanup.js";
import {
  GitPackResourceError,
  runBoundedPackGit,
  writeConsolidatedPack,
} from "./git-pack-consolidation.js";
import * as git from "./git.js";
import { isOwnedScratchRepository } from "./orphan-paths.js";
import { readRegistryWorktrees } from "./registry-read.js";
import type { ManagedWorktreeGcResult } from "./types.js";

const log = createSubsystemLogger("agents/worktrees");
const operation: GitProcessOperation = "worktree.maintenance";
const WORKTREE_GIT_MAINTENANCE_TIMEOUT_MS = 30 * 60 * 1000;
const PERSISTENT_COMMIT_GRAPH_LOCK_MS = 24 * 60 * 60 * 1000;
const PACK_BATCH_MEMORY_BYTES = 256 * 1024 * 1024;
const PACK_BATCH_COUNT = 1024;
const PACK_GROUPS = ["promisor", "ordinary"] as const;
const PACK_RETIREMENT_BUDGET_MS = 250;
const PACK_RETRY_DELAY_MS = 15 * 60_000;
const OBJECT_REPAIR_TIMEOUT_MS = 5 * 60 * 1000;
const OBJECT_REPAIR_BATCH_SIZE = 256;
const OBJECT_REPAIR_MAX_OBJECTS = 4096;

type MaintenanceParams = {
  signal?: AbortSignal;
  commitGuard?: () => void;
  retryDeferred?: boolean;
  automatic?: boolean;
  checkBacklog?: boolean;
  progress?: WorktreeGcProgress;
  checkpoint?: (progress: ManagedWorktreeGcResult) => Promise<void>;
};

type PackGroup = (typeof PACK_GROUPS)[number];
type Pack = { name: string; size: number; memoryBytes: number };
type PackSchedule = {
  at: number;
  retirementPending: boolean;
  skipped: Partial<Record<PackGroup, { key: string; retryable: boolean }>>;
  retry?: { at: number; budget: number; reason: string; group: PackGroup; key: string };
};

async function repairWorktreeObjects(
  repoRoot: string,
  remote: string,
  params: Pick<MaintenanceParams, "signal" | "commitGuard">,
  startRun: GitOperationStarter,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const started = performance.now();
  const fetched = new Set<string>();
  const options = () => {
    params.signal?.throwIfAborted();
    params.commitGuard?.();
    const remaining = OBJECT_REPAIR_TIMEOUT_MS - (performance.now() - started);
    if (remaining <= 0) {
      throw new Error(
        `Worktree object repair exceeded its five-minute budget (${fetched.size} objects fetched); retry to continue from the next worktree`,
      );
    }
    return {
      operation,
      executionIntent: "agent-tool" as const,
      signal: params.signal,
      beforeRun: () => {
        params.signal?.throwIfAborted();
        params.commitGuard?.();
      },
      startRun,
      timeoutMs: Math.ceil(remaining),
      maxOutputBytes: 32 * 1024 * 1024,
      killProcessTree: true,
      lowerPriority: true,
      env: { GIT_NO_LAZY_FETCH: "1" },
    };
  };
  const worktrees = (await git.listGitWorktrees(repoRoot, options())).toSorted((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const cursorKey = `worktrees.objectRepair:${repoRoot}`;
  const cursor = await readConfigMachineStateAsync<string | null>(cursorKey, { env });
  const start = Math.max(0, cursor ? worktrees.findIndex((tree) => tree.path > cursor) : 0);
  for (const worktree of [...worktrees.slice(start), ...worktrees.slice(0, start)]) {
    options();
    await writeConfigMachineStateAsync(cursorKey, worktree.path, { env });
    for (;;) {
      const inventory = await git.requireGit(
        worktree.path,
        [
          "rev-list",
          "--objects",
          "--single-worktree",
          "--indexed-objects",
          "--no-walk=unsorted",
          "--missing=print",
          "--quiet",
          "--stdin",
        ],
        {
          ...options(),
          input: worktree.head && !/^0+$/.test(worktree.head) ? `${worktree.head}\n` : "",
        },
      );
      const missing = inventory
        .split("\n")
        .filter((line) => line.startsWith("?"))
        .map((line) => line.slice(1));
      if (missing.length === 0) {
        break;
      }
      if (missing.some((oid) => fetched.has(oid))) {
        throw new Error("Worktree object repair incomplete; inspect the promisor remote and retry");
      }
      if (fetched.size >= OBJECT_REPAIR_MAX_OBJECTS) {
        throw new Error(
          `Worktree object repair reached its ${OBJECT_REPAIR_MAX_OBJECTS}-object limit; retry to recover the remaining objects`,
        );
      }
      for (
        let offset = 0;
        offset < missing.length && fetched.size < OBJECT_REPAIR_MAX_OBJECTS;
        offset += OBJECT_REPAIR_BATCH_SIZE
      ) {
        const batch = missing.slice(
          offset,
          offset + Math.min(OBJECT_REPAIR_BATCH_SIZE, OBJECT_REPAIR_MAX_OBJECTS - fetched.size),
        );
        try {
          await git.requireGit(
            repoRoot,
            [
              "fetch",
              "--refetch",
              "--no-auto-maintenance",
              "--no-tags",
              "--no-prune",
              "--no-write-fetch-head",
              "--recurse-submodules=no",
              "--stdin",
              "--",
              remote,
            ],
            {
              ...options(),
              input: `${batch.join("\n")}\n`,
            },
          );
        } catch {
          options();
          throw new Error(
            `Could not fetch ${batch.length} missing worktree objects; check promisor remote access and retry`,
          );
        }
        for (const oid of batch) {
          fetched.add(oid);
        }
      }
    }
  }
  options();
  await writeConfigMachineStateAsync(cursorKey, null, { env });
  if (fetched.size > 0) {
    log.info(`Repaired ${fetched.size} missing live worktree objects in ${repoRoot}.`);
  }
}

async function maintainWorktreePacks(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  context: OpenClawStateWorkerContext,
  params: Pick<MaintenanceParams, "signal" | "commitGuard">,
  report: (before: number, after?: number) => Promise<void>,
  onlyIfBacklogged: boolean,
  schedule: PackSchedule,
  startRun: GitOperationStarter,
): Promise<{ packDirectory: string; retirementPending: boolean }> {
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.commitGuard?.();
  };
  const options = {
    operation,
    executionIntent: "agent-tool" as const,
    signal: params.signal,
    beforeRun: assertCurrent,
    startRun,
    timeoutMs: WORKTREE_GIT_MAINTENANCE_TIMEOUT_MS,
    killProcessTree: true,
    lowerPriority: true,
    env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
  };
  const packDirectory = await withContentGitSlot(
    () => git.resolveGitMetadataPath(repoRoot, "objects/pack", options),
    params.signal,
  );
  const readPacks = () =>
    fs.readdir(packDirectory).catch((error: unknown) => {
      if (isMissingPathError(error)) {
        return [];
      }
      throw error;
    });
  if ((await readPacks()).length === 0) {
    assertCurrent();
    schedule.retry = undefined;
    await report(0, 0);
    return { packDirectory, retirementPending: false };
  }
  const commonDir = await git.requireGitPath(repoRoot, ["rev-parse", "--git-common-dir"], options);
  const retirementPending = await withContentGitSlot(async () => {
    const packs = await readPacks();
    assertCurrent();
    const before = packs.filter((name) => name.endsWith(".pack")).length;
    await report(before);
    if (!onlyIfBacklogged) {
      await startRun(() => cleanTemporaryPacks(packDirectory, packs, params.signal, assertCurrent));
    }
    const after = await consolidatePacks(
      repoRoot,
      env,
      context,
      commonDir,
      packDirectory,
      packs,
      options,
      onlyIfBacklogged,
      schedule,
    );
    await report(before, after?.remaining ?? before);
    if (after && (after.remaining !== before || after.bytesWritten || after.bytesFreed)) {
      log.info(
        `worktree Git packs in ${repoRoot}: ${before} -> ${after.remaining}; bytes written=${after.bytesWritten}, freed=${after.bytesFreed} (single-link packs)`,
      );
    }
    return after?.retirementPending ?? false;
  }, params.signal);
  return { packDirectory, retirementPending };
}

class GitPackIndexBusyError extends Error {}

function isRetryableContention(error: unknown, phase: "index" | "cleanup"): boolean {
  if (error instanceof AggregateError || hasSqliteWorkerOutcomeUnknown(error)) {
    return false;
  }
  return (
    isSqliteLockError(error) || (phase === "cleanup" && isStateDatabaseMaintenanceContention(error))
  );
}

async function consolidatePacks(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  context: OpenClawStateWorkerContext,
  commonDir: string,
  directory: string,
  names: string[],
  options: NonNullable<Parameters<typeof git.requireGit>[2]> & { startRun: GitOperationStarter },
  onlyIfBacklogged: boolean,
  schedule: PackSchedule,
) {
  let bytesWritten = 0;
  let bytesFreed = 0;
  const remove = async (pathname: string, lease: OpenClawStateAsyncLeaseContext) => {
    await lease.assertOwned();
    await options.startRun(() => {
      lease.assertCurrent();
      return fs.rm(pathname, { force: true });
    });
  };
  type PackRetirement = { hash: string; selected: string[] };
  const retirementKey = `worktrees.packRetirement:${repoRoot}`;
  let objectFormat: string | undefined;
  const verify = async (selected: string[]) => {
    objectFormat ??= await git.requireGit(repoRoot, ["rev-parse", "--show-object-format"], options);
    const verifyDeadline = performance.now() + WORKTREE_GIT_MAINTENANCE_TIMEOUT_MS;
    for (let offset = 0; offset < selected.length; offset += 128) {
      const timeoutMs = Math.ceil(verifyDeadline - performance.now());
      if (timeoutMs <= 0) {
        throw new Error("Git pack verification exceeded its thirty-minute budget");
      }
      const result = await runBoundedPackGit(
        directory,
        ["verify-pack", `--object-format=${objectFormat}`, ...selected.slice(offset, offset + 128)],
        {
          ...options,
          timeoutMs,
          env: { ...options.env, GIT_CEILING_DIRECTORIES: path.dirname(directory) },
        },
      );
      requireGitCommandOutput("git verify-pack", result);
    }
  };
  const retire = async ({ hash, selected }: PackRetirement) => {
    let remaining: string[] = [];
    await enqueueGitRefMutation(
      repoRoot,
      commonDir,
      () =>
        withProjectCheckoutLifecycle(
          repoRoot,
          { context, signal: options.signal, waitMs: 0, operation: "worktree.maintenance.retire" },
          async (lease) => {
            const deadline = performance.now() + PACK_RETIREMENT_BUDGET_MS;
            for (let offset = 0; offset < selected.length; offset++) {
              const name = selected[offset]!;
              if (performance.now() >= deadline) {
                remaining = selected.slice(offset);
                break;
              }
              const stem = path.join(directory, name.slice(0, -5));
              if (
                name === `pack-${hash}.pack` ||
                (await lstatIfExists(`${stem}.keep`)) ||
                (await lstatIfExists(`${stem}.mtimes`))
              ) {
                continue;
              }
              const stat = await lstatIfExists(`${stem}.pack`);
              for (const extension of ["idx", "pack", "rev", "bitmap", "promisor"]) {
                await remove(`${stem}.${extension}`, lease);
                if (extension === "pack" && stat?.nlink === 1) {
                  bytesFreed += stat.size;
                }
              }
            }
          },
        ),
      options.signal,
    );
    options.beforeRun?.();
    await writeConfigMachineStateAsync(
      retirementKey,
      remaining.length > 0 ? { hash, selected: remaining } : null,
      { env },
    );
    return remaining.length > 0;
  };
  let pending = await readConfigMachineStateAsync<PackRetirement | null>(retirementKey, { env });
  const present = new Set(names);
  if (
    pending &&
    (!present.has(`pack-${pending.hash}.pack`) ||
      !present.has(`pack-${pending.hash}.idx`) ||
      !(await verify([`pack-${pending.hash}.pack`]).then(
        () => true,
        (error: unknown) => {
          if (!(error instanceof GitPackResourceError)) {
            throw error;
          }
          log.warn(
            `Cannot verify Git pack retirement in ${repoRoot}: ${error.message}. Inputs retained.`,
          );
          return false;
        },
      )))
  ) {
    options.beforeRun?.();
    await writeConfigMachineStateAsync(retirementKey, null, { env });
    pending = null;
  }
  const groups: Record<PackGroup, Pack[]> = { promisor: [], ordinary: [] };
  const packSet = (group: PackGroup) =>
    createHash("sha256").update(JSON.stringify(groups[group])).digest("hex");
  if (!pending) {
    for (const name of names) {
      if (!/^(?:pack|loose)-[a-f0-9]+\.pack$/.test(name)) {
        continue;
      }
      const stem = name.slice(0, -5);
      if (
        !present.has(`${stem}.idx`) ||
        present.has(`${stem}.keep`) ||
        present.has(`${stem}.mtimes`)
      ) {
        continue;
      }
      options.beforeRun?.();
      const stat = await fs.stat(path.join(directory, name));
      if (stat.nlink > 1) {
        continue;
      }
      const index = await fs.stat(path.join(directory, `${stem}.idx`));
      groups[present.has(`${stem}.promisor`) ? "promisor" : "ordinary"].push({
        name,
        size: stat.size,
        memoryBytes: stat.size + 32 * index.size,
      });
    }
    if (
      onlyIfBacklogged &&
      !PACK_GROUPS.some(
        (group) =>
          groups[group].filter(
            (pack) => pack.memoryBytes <= PACK_BATCH_MEMORY_BYTES / PACK_BATCH_COUNT,
          ).length >=
          PACK_BATCH_COUNT / 2,
      )
    ) {
      return null;
    }
    for (const group of PACK_GROUPS) {
      groups[group].sort((a, b) => a.size - b.size || a.name.localeCompare(b.name));
      const skipped = schedule.skipped[group];
      if (!skipped) {
        continue;
      }
      if (skipped.key === packSet(group)) {
        groups[group] = [];
      } else {
        delete schedule.skipped[group];
      }
    }
    if (
      PACK_GROUPS.every((group) => groups[group].length === 0) &&
      !present.has("multi-pack-index") &&
      (!present.has("multi-pack-index.d") ||
        !(await lstatIfExists(path.join(directory, "multi-pack-index.d/multi-pack-index-chain"))))
    ) {
      schedule.retry = undefined;
      return null;
    }
  }
  try {
    await withProjectCheckoutLifecycle(
      repoRoot,
      { context, signal: options.signal, waitMs: 0, operation: "worktree.maintenance.index" },
      async (lease) => {
        for (const name of ["multi-pack-index", "multi-pack-index.d/multi-pack-index-chain"]) {
          await remove(path.join(directory, name), lease);
        }
      },
    );
  } catch (error) {
    // No pack has been published or retired. A fresh pass can safely repeat index removal.
    if (!isRetryableContention(error, "index")) {
      throw error;
    }
    throw new GitPackIndexBusyError(
      "State database is busy. Retry Git pack maintenance on the next cleanup pass.",
      { cause: error },
    );
  }
  let retirementPending = false;
  if (pending) {
    retirementPending = await retire(pending);
  } else {
    // A failure in the other group can replace the sole retry. Apply its budget first.
    const due = schedule.retry?.group;
    const order = due ? [due, ...PACK_GROUPS.filter((group) => group !== due)] : PACK_GROUPS;
    for (const group of order) {
      const retry = schedule.retry;
      const budget = retry?.budget ?? PACK_BATCH_MEMORY_BYTES;
      let overBudget = false;
      const batch = [];
      let memoryBytes = 0;
      let previousSize = 0;
      for (const pack of groups[group]) {
        if (pack.memoryBytes > budget) {
          overBudget = true;
          continue;
        }
        if (pack.size >= 2 * previousSize) {
          if (batch.length >= 2) {
            break;
          }
          batch.length = 0;
          memoryBytes = 0;
        }
        previousSize = pack.size;
        if (memoryBytes + pack.memoryBytes <= budget) {
          batch.push(pack);
          memoryBytes += pack.memoryBytes;
          if (batch.length === PACK_BATCH_COUNT) {
            break;
          }
        } else {
          overBudget = true;
          if (batch.length === 1 && pack.memoryBytes < memoryBytes) {
            batch[0] = pack;
            memoryBytes = pack.memoryBytes;
          }
        }
      }
      if (batch.length < 2) {
        if (overBudget && (!retry || retry.key === packSet(group))) {
          schedule.skipped[group] = { key: packSet(group), retryable: Boolean(retry) };
          log.warn(
            `Skipped Git pack consolidation in ${repoRoot}. No eligible ${group} fold fits the ${retry ? "reduced" : "256 MiB"} memory budget. Inputs retained.`,
          );
        }
        schedule.retry = undefined;
        continue;
      }
      const selected = batch.map((pack) => pack.name);
      const bytes = batch.reduce((total, pack) => total + pack.size, 0);
      let hash: string | undefined;
      try {
        await verify(selected);
        hash = await writeConsolidatedPack(
          repoRoot,
          directory,
          selected,
          bytes,
          group === "promisor",
          options,
        );
      } catch (error) {
        if (error instanceof GitPackResourceError) {
          const at = Date.now() + PACK_RETRY_DELAY_MS;
          schedule.retry = {
            at,
            group,
            key: packSet(group),
            budget: Math.floor(memoryBytes * 0.75),
            reason: `${error.message}. Inputs retained. Automatic retry after ${new Date(at).toISOString()} will look for a smaller batch.`,
          };
        }
        throw error;
      }
      schedule.retry = undefined;
      if (!hash) {
        schedule.skipped[group] = { key: packSet(group), retryable: true };
        continue;
      }
      if (!present.has(`pack-${hash}.pack`)) {
        bytesWritten += (await fs.stat(path.join(directory, `pack-${hash}.pack`))).size;
      }
      options.beforeRun?.();
      await writeConfigMachineStateAsync(retirementKey, { hash, selected }, { env });
      retirementPending = await retire({ hash, selected });
      if (retirementPending) {
        break;
      }
    }
  }
  const remainingNames = await fs.readdir(directory);
  return {
    remaining: remainingNames.filter((name) => name.endsWith(".pack")).length,
    retirementPending,
    bytesWritten,
    bytesFreed,
  };
}

function isCommitGraphLockContention(result: git.GitResult, lockPath: string): boolean {
  if (result.termination !== "exit" || result.code !== 1) {
    return false;
  }
  const file = lockPath.replaceAll(path.sep, "/");
  const stderr = `\n${result.stderr}`;
  const refusal = `\nfatal: Unable to create '${file}': File exists.`;
  if (!stderr.includes(refusal)) {
    return false;
  }
  const errors = stderr
    .replace(refusal, "")
    .split(/\r?\n/u)
    .filter((line) => /^(fatal|error):/u.test(line));
  return (
    errors.length === 2 &&
    errors[0] === "error: failed to write commit-graph" &&
    errors[1] === "error: task 'commit-graph' failed"
  );
}

const GIT_MAINTENANCE_DEFERRAL = {
  writable:
    "Git maintenance deferred because a sandbox can write this repository or its Git metadata",
  "unmapped-bind":
    "Git maintenance deferred because the containerized Gateway can’t map a writable Docker bind to a Gateway path",
  unknown:
    "Git maintenance deferred because OpenClaw couldn’t determine sandbox access to this repository’s Git metadata",
} as const;

export function createWorktreeGitMaintenance(
  env?: NodeJS.ProcessEnv,
  getConfig: () => OpenClawConfig = getRuntimeConfig,
) {
  const failed = new Map<string, "objects" | "packs" | "maintenance">();
  const schedules = new Map<string, PackSchedule>();
  return async (params: MaintenanceParams): Promise<void> => {
    const progress = params.progress ?? new WorktreeGcProgress();
    const assertCurrent = () => {
      params.signal?.throwIfAborted();
      params.commitGuard?.();
    };
    assertCurrent();
    const records = await readRegistryWorktrees(env ?? process.env).catch((error: unknown) => {
      assertCurrent();
      progress.error("git-maintenance", error);
      log.warn(`worktree Git maintenance inventory failed: ${String(error)}`);
      return [];
    });
    for (const repoRoot of new Set(records.map((record) => record.repoRoot))) {
      assertCurrent();
      if (isOwnedScratchRepository(repoRoot)) {
        continue;
      }
      let deferral: false | keyof typeof GIT_MAINTENANCE_DEFERRAL;
      try {
        if (!(await git.worktreePathExists(repoRoot))) {
          continue;
        }
        deferral = await isSandboxWritableWorktreeSource(
          { repoRoot },
          getConfig(),
          env ?? process.env,
        );
      } catch {
        deferral = "unknown";
      }
      assertCurrent();
      if (deferral) {
        const reason = GIT_MAINTENANCE_DEFERRAL[deferral];
        progress.record(
          "git-maintenance",
          "deferred",
          params.retryDeferred
            ? `${reason}. If missing objects block your work, repair the repository in an already authorized isolated environment or recover it from a trusted source`
            : reason,
          repoRoot,
        );
        continue;
      }
      if (params.retryDeferred) {
        failed.delete(repoRoot);
      }
      let finalStage: "completed" | "throttled" | "suspended" | undefined;
      const report = async (
        stage: NonNullable<ManagedWorktreeGcResult["gitMaintenance"]>["stage"],
        counts?: { packsBefore: number; packsAfter?: number },
      ) => {
        progress.result.gitMaintenance = {
          ...progress.result.gitMaintenance,
          ...counts,
          repoRoot,
          stage,
        };
        await params.checkpoint?.(progress.result);
        assertCurrent();
        if (stage === "completed" || stage === "throttled" || stage === "suspended") {
          finalStage = stage;
        }
      };
      progress.result.gitMaintenance = { repoRoot, stage: "packs" };
      if (failed.get(repoRoot) === "packs") {
        progress.record(
          "git-maintenance",
          "deferred",
          "Pack maintenance suspended; run worktrees gc --retry-deferred after repair",
          repoRoot,
        );
        await report("suspended");
        continue;
      }
      const scheduled: PackSchedule = schedules.get(repoRoot) ?? {
        at: 0,
        retirementPending: false,
        skipped: {},
      };
      if (!params.retryDeferred && scheduled.retry && Date.now() < scheduled.retry.at) {
        progress.record("git-maintenance", "deferred", scheduled.retry.reason, repoRoot);
        await report("throttled");
        continue;
      }
      const onlyIfBacklogged =
        !params.retryDeferred && !scheduled.retry && Date.now() < scheduled.at;
      if (onlyIfBacklogged && !params.checkBacklog) {
        await report("throttled");
        continue;
      }
      const state: { stage: "objects" | "packs" | "maintenance" } = { stage: "packs" };
      const context = captureOpenClawStateWorkerContext({ env });
      try {
        await withOpenClawStateLeaseAsync(
          {
            scope: "projects.git-maintenance",
            key: repoRoot,
            signal: params.signal,
            leaseMs: 30_000,
            waitMs: 0,
            operationLabel: "worktree.maintenance",
            leaseLabel: "project Git maintenance lease",
          },
          context,
          async (lease) => {
            const ownedParams = {
              ...params,
              signal: lease.signal,
              commitGuard: () => {
                assertCurrent();
                lease.assertCurrent();
              },
            };
            const startRun: GitOperationStarter = async <T>(run: () => T): Promise<Awaited<T>> => {
              await lease.assertOwned();
              ownedParams.commitGuard();
              return await run();
            };
            if (!onlyIfBacklogged) {
              scheduled.at = Date.now() + 60 * 60_000;
            }
            if (params.retryDeferred) {
              scheduled.retry = undefined;
              for (const group of PACK_GROUPS) {
                if (scheduled.skipped[group]?.retryable) {
                  delete scheduled.skipped[group];
                }
              }
            }
            schedules.set(repoRoot, scheduled);
            await report(state.stage);
            const packs = await maintainWorktreePacks(
              repoRoot,
              env ?? process.env,
              context,
              ownedParams,
              async (before, after) => {
                if (after !== undefined) {
                  progress.result.packsRemoved =
                    (progress.result.packsRemoved ?? 0) + Math.max(0, before - after);
                }
                await report(state.stage, { packsBefore: before, packsAfter: after });
              },
              onlyIfBacklogged && !scheduled.retirementPending,
              scheduled,
              startRun,
            );
            scheduled.retirementPending = packs.retirementPending;
            if (onlyIfBacklogged) {
              await report("completed");
              return;
            }
            const options = {
              operation,
              executionIntent: "agent-tool" as const,
              signal: lease.signal,
              beforeRun: ownedParams.commitGuard,
              startRun,
              timeoutMs: WORKTREE_GIT_MAINTENANCE_TIMEOUT_MS,
              killProcessTree: true,
              lowerPriority: true,
              env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
            };
            let remote: string | undefined;
            if (params.retryDeferred) {
              state.stage = "objects";
              await report(state.stage);
              const config = await git.runGit(
                repoRoot,
                ["config", "--bool", "--get-regexp", "^remote\\..*\\.promisor$"],
                options,
              );
              if (!(config.termination === "exit" && config.code === 1)) {
                remote = /^remote\.(.+)\.promisor true$/m.exec(
                  requireGitCommandOutput("git config promisor", config),
                )?.[1];
              }
            }
            if (params.retryDeferred && remote) {
              await withContentGitSlot(
                () => repairWorktreeObjects(repoRoot, remote, ownedParams, startRun, env),
                params.signal,
              );
            }
            state.stage = "maintenance";
            if (failed.has(repoRoot)) {
              progress.record(
                "git-maintenance",
                "deferred",
                "Object or graph maintenance suspended; run worktrees gc --retry-deferred after repair",
                repoRoot,
              );
              await report("suspended");
              return;
            }
            await report(state.stage);
            const graphRefused = await withContentGitSlot(async () => {
              // Git reads reachable commits before it tries to lock the graph.
              const lockPath = path.join(
                packs.packDirectory,
                "../info/commit-graphs/commit-graph-chain.lock",
              );
              const lock = await lstatIfExists(lockPath).catch(() => undefined);
              const persistentLock =
                lock?.isFile() && Date.now() - lock.mtimeMs >= PERSISTENT_COMMIT_GRAPH_LOCK_MS;
              const skipGraph = lock?.isFile() && !persistentLock;
              const args = ["maintenance", "run", "--auto"];
              if (!skipGraph) {
                args.push("--task=commit-graph");
              }
              args.push("--task=loose-objects");
              const result = await git.runGit(repoRoot, args, {
                ...options,
                env: { ...options.env, LC_ALL: "C" },
              });
              if (persistentLock && isCommitGraphLockContention(result, lockPath)) {
                const graph = await git.runGit(
                  repoRoot,
                  ["commit-graph", "write", "--reachable", "--no-progress"],
                  options,
                );
                return graph.termination !== "exit" || graph.code !== 0;
              }
              if (
                !lock &&
                isCommitGraphLockContention(result, lockPath) &&
                (await lstatIfExists(lockPath))?.isFile() !== false
              ) {
                return true;
              }
              requireGitCommandOutput(`git ${args.join(" ")}`, result);
              if (skipGraph) {
                log.info(`Skipped the commit-graph check for ${repoRoot} because the lock exists.`);
              }
              return false;
            }, params.signal);
            if (graphRefused) {
              progress.record(
                "git-maintenance",
                "deferred",
                "Git commit-graph is locked. Check for an interrupted writer if this persists.",
                repoRoot,
              );
              await report("throttled");
              return;
            }
            await report("completed");
          },
        );
      } catch (error) {
        assertCurrent();
        if (finalStage && isRetryableContention(error, "cleanup")) {
          const reason =
            finalStage === "completed"
              ? "Git maintenance finished. The state database was busy while finalizing the lease. Maintenance will retry automatically."
              : "The state database was busy while finalizing the Git maintenance lease.";
          log.warn(`worktree Git maintenance deferred for ${repoRoot}: ${reason}`);
          if (finalStage === "completed") {
            progress.record("git-maintenance", "deferred", reason, repoRoot);
            await report("throttled");
          }
          continue;
        }
        if (error instanceof OpenClawStateLeaseError || error instanceof GitPackIndexBusyError) {
          scheduled.at = 0;
          log.warn(`worktree Git maintenance deferred for ${repoRoot}: ${error.message}`);
          progress.record(
            "git-maintenance",
            "deferred",
            error instanceof GitPackIndexBusyError
              ? error.message
              : error.code === "OPENCLAW_STATE_LEASE_HELD"
                ? "Project checkout or Git maintenance is busy; retry on the next cleanup pass"
                : "Git maintenance lease was lost; retry on the next cleanup pass",
            repoRoot,
          );
          await report("throttled");
          continue;
        }
        if (error instanceof GitPackResourceError && scheduled.retry) {
          const { reason } = scheduled.retry;
          progress.record("git-maintenance", "deferred", reason, repoRoot);
          await report("throttled");
          log.warn(`Git pack maintenance deferred for ${repoRoot}. ${reason}`);
          continue;
        }
        failed.set(repoRoot, state.stage);
        progress.error("git-maintenance", error, repoRoot);
        await report("suspended");
        const recovery =
          state.stage === "objects"
            ? "Check the promisor remote, then run openclaw worktrees gc --retry-deferred to resume object repair."
            : "Repair the repository, then run openclaw worktrees gc --retry-deferred or restart the Gateway to retry.";
        log.warn(
          `worktree Git maintenance suspended (${state.stage}) for ${repoRoot}: ${String(error)}\n${recovery}`,
        );
      }
    }
    await params.checkpoint?.(progress.result);
  };
}
