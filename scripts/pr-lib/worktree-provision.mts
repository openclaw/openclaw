import { spawnSync } from "node:child_process";
import { constants, writeSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  withWorktreeAllocationLease,
  withWorktreeMutationLease,
} from "../../src/agents/worktrees/allocation.js";
import { estimateWorktreeGitBytes } from "../../src/agents/worktrees/capacity.js";
import { WORKTREE_CHECKOUT_TIMEOUT_MS } from "../../src/agents/worktrees/git.js";
import {
  executeGitCommand,
  executeGitCommandBuffered,
  executeGitCommandBytes,
  normalizeGitPathForFilesystem,
  requireGitCommandOutput,
} from "../../src/infra/git-exec.js";
import { lstatIfExists } from "../../src/infra/path-existence.js";
import { isDirectRunUrl } from "../lib/direct-run.mjs";
import { formatProvisionError } from "./worktree-provision-error.mjs";

type ProvisionParams = {
  root: string;
  pr: string;
  seed: string;
  lockRef: string;
  ownerOid: string;
  signal?: AbortSignal;
};
type GitPolicyReader = (args: string[]) => ReturnType<typeof executeGitCommand>;

function moveGitConfigToParameters(env: NodeJS.ProcessEnv): void {
  const quote = (name: string) => {
    const value = env[name];
    if (value === undefined) {
      throw new Error(`Missing ${name} for GIT_CONFIG_COUNT.`);
    }
    return `'${value.replaceAll("'", "'\\''")}'`;
  };
  const entries = Array.from(
    { length: Number(env.GIT_CONFIG_COUNT ?? 0) },
    (_, index) => `${quote(`GIT_CONFIG_KEY_${index}`)}=${quote(`GIT_CONFIG_VALUE_${index}`)}`,
  );
  delete env.GIT_CONFIG_COUNT;
  env.GIT_CONFIG_PARAMETERS = [...entries, env.GIT_CONFIG_PARAMETERS].filter(Boolean).join(" ");
}

const WORKTREE_ADD_HOOKS = ["post-checkout", "post-index-change", "reference-transaction"] as const;
const TEMPLATE_REFRESH_MIN_COMMITS = 300;
const WORKTREE_ADD_HOOK_NAMES = new Set<string>(WORKTREE_ADD_HOOKS);

function parseLsTreeEntries(stdout: string) {
  const entries: { mode: string; type: string; oid: string; name: string }[] = [];
  for (const raw of stdout.split("\0")) {
    if (!raw) {
      continue;
    }
    const tab = raw.indexOf("\t");
    if (tab < 0) {
      return undefined;
    }
    const parts = raw.slice(0, tab).split(" ");
    if (parts.length !== 3) {
      return undefined;
    }
    entries.push({
      mode: parts[0]!,
      type: parts[1]!,
      oid: parts[2]!,
      name: raw.slice(tab + 1),
    });
  }
  return entries;
}

async function hasExecutableCheckoutHook(hooksDir: string): Promise<boolean> {
  for (const name of WORKTREE_ADD_HOOKS) {
    const entry = path.join(hooksDir, name);
    let linkStat;
    try {
      linkStat = await lstatIfExists(entry);
    } catch {
      return true;
    }
    if (!linkStat) {
      continue;
    }
    let stat;
    try {
      stat = await fs.stat(entry);
    } catch {
      return true;
    }
    if (!stat.isFile()) {
      continue;
    }
    try {
      await fs.access(entry, constants.X_OK);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EACCES") {
        return true;
      }
    }
  }
  return false;
}

async function seedTreeHasCheckoutHook(
  git: GitPolicyReader,
  seed: string,
  relativeDir: string,
): Promise<boolean> {
  const normalized = relativeDir.split(path.sep).filter(Boolean);
  let treeOids: string[] = [seed];
  for (const segment of normalized) {
    const lowerSegment = segment.toLowerCase();
    const nextTrees: string[] = [];
    for (const treeOid of treeOids) {
      const listed = await git(["ls-tree", "-z", treeOid]);
      if (listed.termination !== "exit" || listed.code !== 0 || listed.stdoutTruncatedBytes) {
        return true;
      }
      const entries = parseLsTreeEntries(listed.stdout);
      if (!entries) {
        return true;
      }
      for (const entry of entries) {
        if (entry.name.toLowerCase() !== lowerSegment) {
          continue;
        }
        if (entry.mode !== "040000" || entry.type !== "tree") {
          return true;
        }
        nextTrees.push(entry.oid);
      }
    }
    if (nextTrees.length === 0) {
      return false;
    }
    treeOids = nextTrees;
  }
  for (const treeOid of treeOids) {
    const listed = await git(["ls-tree", "-z", treeOid]);
    if (listed.termination !== "exit" || listed.code !== 0 || listed.stdoutTruncatedBytes) {
      return true;
    }
    const entries = parseLsTreeEntries(listed.stdout);
    if (!entries) {
      return true;
    }
    if (entries.some((entry) => WORKTREE_ADD_HOOK_NAMES.has(entry.name.toLowerCase()))) {
      return true;
    }
  }
  return false;
}

/** Preserve native PR hooks without enabling them in Gateway-owned Git. */
async function needsNativeGit(
  git: GitPolicyReader,
  env: NodeJS.ProcessEnv,
  commonDir: string,
  destination: string,
  seed: string,
): Promise<boolean> {
  if (
    Object.entries(env).some(
      ([name, value]) =>
        value !== undefined &&
        /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(
          name,
        ),
    )
  ) {
    return true;
  }
  const conditional = await git(["config", "--get-regexp", "^includeif\\."]);
  if (conditional.termination !== "exit" || conditional.code !== 1) {
    // Conditions can change when Git switches from the source to the new branch/path.
    return true;
  }
  if (await lstatIfExists(path.join(commonDir, "config.worktree"))) {
    return true;
  }
  const fsmonitor = await git(["config", "--type=bool", "--get", "core.fsmonitor"]);
  if (
    fsmonitor.termination !== "exit" ||
    (fsmonitor.code !== 1 && !(fsmonitor.code === 0 && fsmonitor.stdout.trim() === "false"))
  ) {
    return true;
  }
  const configuredHookEvents = await git(["config", "--get-regexp", "^hook\\."]);
  if (configuredHookEvents.termination !== "exit" || configuredHookEvents.code !== 1) {
    return true;
  }
  const configuredHooks = await git(["config", "--null", "--get-all", "core.hooksPath"]);
  if (configuredHooks.termination !== "exit") {
    return true;
  }
  let configuredHooksPath: string | undefined;
  if (configuredHooks.code === 0) {
    if (configuredHooks.stdoutTruncatedBytes) {
      return true;
    }
    const hooks = configuredHooks.stdout.endsWith("\0")
      ? configuredHooks.stdout.slice(0, -1).split("\0")
      : configuredHooks.stdout.split("\0");
    if (hooks.length === 0) {
      return true;
    }
    configuredHooksPath = hooks.at(-1);
    if (configuredHooksPath === os.devNull) {
      return false;
    }
    if (!configuredHooksPath) {
      return true;
    }
  } else if (configuredHooks.code !== 1) {
    return true;
  }
  const hooksResult = await git(["rev-parse", "--path-format=absolute", "--git-path", "hooks"]);
  if (
    hooksResult.termination !== "exit" ||
    hooksResult.code !== 0 ||
    hooksResult.stdoutTruncatedBytes
  ) {
    return true;
  }
  const rawHooksOut = requireGitCommandOutput("git rev-parse --git-path hooks", hooksResult);
  const hooksPath = normalizeGitPathForFilesystem(
    process.platform === "win32"
      ? rawHooksOut.replace(/\r?\n$/u, "")
      : rawHooksOut.replace(/\n$/u, ""),
  );
  if (await hasExecutableCheckoutHook(hooksPath)) {
    return true;
  }
  if (configuredHooksPath) {
    const isAbsoluteOrHome =
      path.isAbsolute(configuredHooksPath) || configuredHooksPath.startsWith("~");
    if (!isAbsoluteOrHome) {
      const rawSegments = configuredHooksPath.split(/[\\/]/u).filter(Boolean);
      const firstParent = rawSegments.indexOf("..");
      if (firstParent > 0 && rawSegments.slice(0, firstParent).some((seg) => seg !== ".")) {
        return true;
      }
    }
    const destHooksPath = isAbsoluteOrHome
      ? hooksPath
      : path.resolve(destination, configuredHooksPath);
    const relToDest = path.relative(destination, destHooksPath);
    const outsideDestination =
      relToDest === ".." || relToDest.startsWith(`..${path.sep}`) || path.isAbsolute(relToDest);
    if (!outsideDestination) {
      if (await seedTreeHasCheckoutHook(git, seed, relToDest)) {
        return true;
      }
    } else if (!isAbsoluteOrHome && (await hasExecutableCheckoutHook(destHooksPath))) {
      return true;
    }
  }
  return false;
}

let advertisedCleanupGrace = false;

/** The private registry upgrades through the same captured owner as standalone Doctor. */
async function preparePrStateSchema(
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<void> {
  const { preflightOpenClawDatabaseSchemas } =
    await import("../../src/state/openclaw-database-preflight.js");
  assertCurrent();
  const preflight = await preflightOpenClawDatabaseSchemas({
    env,
    signal,
    scope: "state",
    preserveSourceArtifacts: false,
  });
  assertCurrent();
  // An unclassified store is never assumed current: guarded preparation re-inspects it
  // instead of leaving a pending migration to the uncaptured lease open.
  const migration =
    preflight.pendingMigrations?.find(({ kind }) => kind === "state") ??
    preflight.indeterminate.find(({ kind }) => kind === "state");
  // Missing/current stores keep ordinary allocation concurrency and admission.
  if (!migration) {
    return;
  }
  const { acquireGatewayStateOwner } = await import("../../src/infra/gateway-state-owner.js");
  const { createOpenClawDatabaseMaintenanceScope } =
    await import("../../src/state/openclaw-state-db-async-lifecycle.js");
  const { runWithDoctorMigrationBackup } =
    await import("../../src/infra/update-doctor-migration-attribution.js");
  const { captureFreshDoctorMigrationTables } =
    await import("../../src/commands/doctor-migration-backup.js");
  const { completeDoctorMigrationBackups } =
    await import("../../src/commands/doctor-migration-backup-artifacts.js");
  const { prepareOpenClawStateDatabaseSchema } =
    await import("../../src/state/openclaw-state-db.js");
  assertCurrent();
  const owner = acquireGatewayStateOwner({ databasePath: migration.path });
  const resources = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent() {
      owner.assertCurrent();
      assertCurrent();
    },
    assertDatabaseAccess: owner.assertDatabaseAccess,
  });
  try {
    await resources.run(() =>
      runWithDoctorMigrationBackup(captureFreshDoctorMigrationTables, async () => {
        const result = await prepareOpenClawStateDatabaseSchema({ env }, "doctor-preparation");
        assertCurrent();
        if (result.warnings.length) {
          throw new Error(result.warnings.join("\n"));
        }
        completeDoctorMigrationBackups(env, [migration.path], true);
      }),
    );
  } finally {
    try {
      await resources.close();
      assertCurrent();
    } finally {
      owner.release();
    }
  }
}

async function provisionPrWorktree(params: ProvisionParams): Promise<void> {
  if (
    !/^[1-9][0-9]*$/.test(params.pr) ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(params.seed) ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(params.ownerOid) ||
    params.lockRef !== `refs/openclaw/pr-operation-locks/${params.pr}`
  ) {
    throw new Error("Invalid native PR provisioning identity.");
  }
  moveGitConfigToParameters(process.env);
  const env = { ...process.env };
  const root = await fs.realpath(params.root);
  const stateDir = path.join(root, ".local", "pr-state");
  // Wrapper leases and template records must never open the operator's Gateway database.
  const storageEnv = { ...env, OPENCLAW_STATE_DIR: stateDir };
  const lockOwner = fileURLToPath(new URL("./operation-lock.sh", import.meta.url));
  const assertPrAuthority = () => {
    // Consume the shell owner's current-ref predicate; do not invent a second lock.
    const checked = spawnSync(
      process.platform === "win32" ? "bash" : "/bin/bash",
      [
        "-c",
        'source "$1"; pr_operation_lock_owner_is_current "$2" "$3" "$4"',
        "pr-provision-authority",
        lockOwner,
        root,
        params.lockRef,
        params.ownerOid,
      ],
      {
        cwd: root,
        env: { ...env, GIT_NO_LAZY_FETCH: "1" },
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (checked.status !== 0) {
      // A failed check does not prove lock loss. Preserve process evidence for
      // the existing redacted diagnostic formatter instead of guessing its cause.
      throw new Error(
        `PR operation lock check failed (status=${checked.status}, signal=${checked.signal}); retain provisioning state for recovery.${checked.stderr?.trim() ? `\n${checked.stderr.trim()}` : ""}`,
        { cause: checked.error },
      );
    }
  };
  assertPrAuthority();
  await preparePrStateSchema(
    storageEnv,
    () => {
      params.signal?.throwIfAborted();
      assertPrAuthority();
    },
    params.signal,
  );
  await withWorktreeAllocationLease(
    {
      env: storageEnv,
      signal: params.signal,
      commitGuard: assertPrAuthority,
      rollbackGuard: assertPrAuthority,
    },
    async (guard) => {
      const assertCurrent = () => {
        guard.signal?.throwIfAborted();
        guard.commitGuard();
      };
      const gitOptions = {
        env,
        baseEnv: env,
        signal: guard.signal,
        beforeRun: assertCurrent,
        killProcessTree: true,
      };
      const rawGit = async (args: string[], cwd = root) => {
        const result = await executeGitCommand(cwd, args, gitOptions);
        assertCurrent();
        return result;
      };
      const requiredGit = async (cwd: string, args: string[]) =>
        requireGitCommandOutput(`git ${args.join(" ")}`, await rawGit(args, cwd)).trim();
      // Native scripts/pr addresses its owner as the common Git directory's
      // parent. Preserve caller command-scoped Git policy in these reads too:
      // the managed Git helpers deliberately replace GIT_CONFIG_COUNT.
      const commonDir = await fs.realpath(
        normalizeGitPathForFilesystem(
          await requiredGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        ),
      );
      const topLevel = await fs.realpath(
        normalizeGitPathForFilesystem(
          await requiredGit(root, ["rev-parse", "--path-format=absolute", "--show-toplevel"]),
        ),
      );
      if ((await fs.realpath(path.dirname(commonDir))) !== root || topLevel !== root) {
        throw new Error("PR provisioning requires the canonical repository root.");
      }
      const branch = `temp/pr-${params.pr}`;
      const seedRef = `refs/heads/${branch}`;
      const assertSeed = async () => {
        const observed = await requiredGit(root, ["rev-parse", "--verify", `${seedRef}^{commit}`]);
        if (observed !== params.seed) {
          throw new Error(
            "PR seed branch moved; preserve it and retry through native PR recovery.",
          );
        }
      };
      await assertSeed();
      const worktreeRoot = path.join(root, ".worktrees");
      const resolvedWorktreeRoot = await fs.realpath(worktreeRoot).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
        return worktreeRoot;
      });
      const destination = path.join(resolvedWorktreeRoot, `pr-${params.pr}`);
      // Native PR tooling supports a symlinked parent. Keep that path on Git
      // rather than registering managed templates under an aliased namespace.
      const native =
        resolvedWorktreeRoot !== worktreeRoot ||
        (await needsNativeGit(rawGit, env, commonDir, destination, params.seed));
      const gitBytes = await estimateWorktreeGitBytes(root, params.seed, {
        signal: guard.signal,
        assertCurrent,
        // The capacity worker must preserve the same caller policy as native
        // checkout. The broker still captures env, fences effects and joins Git.
        git: native
          ? { text: executeGitCommandBytes, buffered: executeGitCommandBuffered }
          : undefined,
      });
      // Capacity rounds every blob up to 4 KiB. Allow 16 small files/second
      // on loaded disks, plus startup time, bounded to four hours per checkout.
      const checkoutBudget = {
        timeoutMs: Math.min(
          4 * 60 * 60_000,
          WORKTREE_CHECKOUT_TIMEOUT_MS + Math.ceil(gitBytes / 65_536) * 1000,
        ),
        // Deletion is cheaper than checkout, but Git must finish its signal cleanup
        // before the process owner escalates. Keep the same measured size input.
        killGraceMs: Math.min(30 * 60_000, 30_000 + Math.ceil(gitBytes / 1024 ** 2) * 1000),
      };
      if (env.OPENCLAW_PR_LOCK_NOTIFY_FD === "3") {
        // The supervisor must keep this process alive while it joins Git and
        // removes an owned partial checkout after an external interrupt.
        writeSync(
          3,
          `phase\tcleanup-grace\t${checkoutBudget.timeoutMs + checkoutBudget.killGraceMs}\n`,
        );
        advertisedCleanupGrace = true;
      }
      const requireSpace = (cloneBytes?: number) =>
        guard.requireDiskSpace(
          [
            { path: destination, bytes: cloneBytes ?? 2 * gitBytes },
            { path: commonDir, bytes: 0 },
            { path: root, bytes: 0 },
            { path: stateDir, bytes: 0 },
          ],
          "worktree allocation",
        );
      assertCurrent();
      await requireSpace(0);
      assertCurrent();
      await fs.mkdir(worktreeRoot, { recursive: true });
      assertCurrent();
      if ((await fs.realpath(worktreeRoot)) !== resolvedWorktreeRoot) {
        throw new Error("PR worktree parent changed during provisioning.");
      }
      await assertSeed();
      let templateCloned = false;
      if (native) {
        // Exclusive reservation proves custody; an old damaged checkout is never adopted.
        await requireSpace();
        assertCurrent();
        await fs.mkdir(destination);
        const reserved = await fs.lstat(destination);
        const removeReservation = async (recursive: boolean) => {
          // Git removes registration before the directory. Its forced termination
          // can interrupt that walk, even after .git itself has been removed.
          // Reuse the cleanup owner's complete backlink scan; never infer absence
          // from Git's listing, which silently omits damaged admin entries.
          const state = spawnSync(
            process.platform === "win32" ? "bash" : "/bin/bash",
            [
              "-c",
              'set -euo pipefail; source "$1/worktree.sh"; source "$1/common.sh"; canonical_repo_root="$2"; pr_worktree_state "$3" | jq -er \'select(.present and .admin == "") | .path\'',
              "pr-provision-cleanup",
              path.dirname(lockOwner),
              root,
              destination,
            ],
            {
              cwd: root,
              env,
              encoding: "utf8",
              timeout: 10_000,
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          if (state.status === 0 && state.stdout.trimEnd() === destination) {
            if ((await fs.realpath(worktreeRoot)) !== resolvedWorktreeRoot) {
              throw new Error("PR worktree parent changed; retain interrupted checkout.");
            }
            const retained = await fs.lstat(destination);
            if (
              retained.dev !== reserved.dev ||
              retained.ino !== reserved.ino ||
              !retained.isDirectory()
            ) {
              throw new Error("PR worktree destination changed; retain interrupted checkout.");
            }
            guard.rollbackGuard();
            assertPrAuthority();
            try {
              if (recursive) {
                await fs.rm(destination, { recursive: true });
              } else {
                await fs.rmdir(destination);
              }
            } catch (error) {
              if (
                !recursive &&
                ["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")
              ) {
                return;
              }
              throw error;
            }
            console.error("Removed failed PR checkout reservation.");
          }
        };
        let admitted = false;
        const added = await executeGitCommand(
          root,
          ["worktree", "add", "--", destination, branch],
          {
            ...gitOptions,
            ...checkoutBudget,
            beforeRun: () => {
              assertCurrent();
              admitted = true;
            },
          },
        ).catch(async (error: unknown) => {
          if (!admitted) {
            await removeReservation(false);
          }
          throw error;
        });
        if (added.code !== 0 && added.cleanup && added.cleanup !== "uncertain") {
          await removeReservation(
            added.termination === "timeout" || added.termination === "signal",
          );
        }
        // Git still owns hooks; keep registered checkouts, hook edits and seed refs.
        requireGitCommandOutput("git worktree add", added);
      } else {
        // Native Git does not consume acceleration policy; keep config startup
        // out of that entry path, including hook and sparse-checkout fallbacks.
        const { addManagedWorktree, prepareManagedWorktreeTemplate } =
          await import("../../src/agents/worktrees/checkout.js");
        const { createConfigIO } = await import("../../src/config/config.js");
        assertCurrent();
        let accelerationEnabled: boolean;
        try {
          accelerationEnabled =
            createConfigIO({ env: storageEnv }).loadConfig().worktreeAcceleration !== false;
        } catch {
          accelerationEnabled = false;
        }
        if (accelerationEnabled) {
          const [{ readTemplateAsync }, { managedWorktreeTemplateCacheKey }] = await Promise.all([
            import("../../src/agents/worktrees/template-registry-async.js"),
            import("../../src/agents/worktrees/template-registry.js"),
          ]);
          const cacheKey = managedWorktreeTemplateCacheKey({ commonDir, worktreeRoot });
          const existing = await readTemplateAsync(storageEnv, cacheKey, assertCurrent);
          if (existing?.status === "ready" && existing.sourceCommit !== params.seed) {
            await withWorktreeMutationLease(
              {
                ...guard,
                env: storageEnv,
                id: `prewarm:${cacheKey}`,
                waitBudget: { remainingMs: 0 },
              },
              async (refreshGuard) => {
                const cur = await readTemplateAsync(
                  storageEnv,
                  cacheKey,
                  refreshGuard.commitGuard,
                  undefined,
                  refreshGuard.workerAuthority,
                );
                if (cur?.status !== "ready" || cur.sourceCommit === params.seed) {
                  return;
                }
                const delta = await executeGitCommand(
                  root,
                  ["rev-list", "--left-right", "--count", `${cur.sourceCommit}...${params.seed}`],
                  { ...gitOptions, timeoutMs: 5_000 },
                );
                const [behind, ahead] = delta.stdout.trim().split(/\s+/u);
                if (
                  delta.termination !== "exit" ||
                  delta.code !== 0 ||
                  behind !== "0" ||
                  Number(ahead) < TEMPLATE_REFRESH_MIN_COMMITS
                ) {
                  return;
                }
                const prepared = await prepareManagedWorktreeTemplate({
                  ...refreshGuard,
                  env: storageEnv,
                  now: Date.now,
                  enabled: true,
                  repoRoot: root,
                  commonDir,
                  worktreeRoot,
                  destination: cur.path,
                  base: params.seed,
                  backgroundUsedAt: Date.now(),
                  checkoutBudget,
                  requireSpace: (bytes) =>
                    refreshGuard.requireDiskSpace(
                      [
                        { path: worktreeRoot, bytes: bytes ?? 2 * gitBytes },
                        { path: stateDir, bytes: 0 },
                      ],
                      "worktree template refresh",
                    ),
                });
                await prepared?.record.release();
              },
            ).catch((error: unknown) => {
              if (guard.signal?.aborted) {
                throw error;
              }
            });
            assertCurrent();
          }
        }
        const added = await addManagedWorktree({
          ...guard,
          env: storageEnv,
          now: Date.now,
          enabled: accelerationEnabled,
          repoRoot: root,
          commonDir,
          worktreeRoot,
          destination,
          base: params.seed,
          branch: { mode: "existing", name: branch },
          checkoutBudget,
          requireSpace,
          commitGuard: assertCurrent,
        });
        requireGitCommandOutput("managed PR worktree add", added);
        templateCloned = added.templateCloned === true;
      }
      assertCurrent();
      // Both paths retain native PR ownership. Identity checks do not erase hook edits.
      const top = normalizeGitPathForFilesystem(
        await requiredGit(destination, ["rev-parse", "--path-format=absolute", "--show-toplevel"]),
      );
      const common = normalizeGitPathForFilesystem(
        await requiredGit(destination, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      );
      if (
        (await fs.realpath(worktreeRoot)) !== resolvedWorktreeRoot ||
        (await fs.realpath(top)) !== destination ||
        (await fs.realpath(common)) !== commonDir ||
        (await requiredGit(destination, ["symbolic-ref", "HEAD"])) !== seedRef ||
        (await requiredGit(destination, ["rev-parse", "--verify", "HEAD"])) !== params.seed
      ) {
        throw new Error(
          "PR checkout identity changed; retain the caller branch and checkout for recovery.",
        );
      }
      await assertSeed();
      assertCurrent();
      console.error(
        templateCloned
          ? "PR source checkout: filesystem template clone."
          : "PR source checkout: Git checkout.",
      );
    },
  );
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const controller = new AbortController();
  const signals = ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"] as const;
  const abort = () =>
    controller.abort(new Error("PR provisioning interrupted; retain native recovery state."));
  for (const signal of signals) {
    process.on(signal, abort);
  }
  try {
    const [root, pr, seed, lockRef, ownerOid, ...extra] = process.argv.slice(2);
    if (!root || !pr || !seed || !lockRef || !ownerOid || extra.length) {
      throw new Error("Usage: worktree-provision.mts <root> <PR> <seed> <lock-ref> <owner-oid>");
    }
    await provisionPrWorktree({ root, pr, seed, lockRef, ownerOid, signal: controller.signal });
  } catch (error) {
    console.error(formatProvisionError(error));
    process.exitCode = 1;
    console.error("[pr-worktree-provision] FAILED (exit 1)");
  } finally {
    if (advertisedCleanupGrace) {
      writeSync(3, "phase\tcleanup-grace\t0\n");
    }
    for (const signal of signals) {
      process.off(signal, abort);
    }
  }
}
