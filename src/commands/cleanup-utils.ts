import fs from "node:fs/promises";
import path from "node:path";
import { hasNodeErrorCode, isPathInside } from "@openclaw/fs-safe/path";
import type { AgentsDeleteResult } from "../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { resolveDefaultAgentWorkspaceDir } from "../agents/workspace-default.js";
import {
  prepareLegacyWorkspaceStateReset,
  removeLegacyWorkspaceStateForReset,
} from "../agents/workspace-legacy-state.js";
import {
  deleteWorkspaceState,
  prepareWorkspaceStateDeletion,
} from "../agents/workspace-state-store.js";
import { removeCompletionRegistrations } from "../cli/completion-runtime.js";
import { resolveGatewayLockDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage, isMissingPathError } from "../infra/errors.js";
import { movePathToTrash } from "../infra/fs-safe.js";
import {
  acquireGatewayLock,
  GatewayLockError,
  type GatewayLockHandle,
} from "../infra/gateway-lock.js";
import { realpathViaExistingPrefix } from "../infra/path-containment.js";
import {
  pathEntryExists as pathExists,
  resolveIdentityPathViaExistingAncestorSync,
} from "../infra/path-existence.js";
import { retireFileLogForStateRemoval } from "../logging/logger.js";
import type { RuntimeEnv } from "../runtime.js";
import type { IncompatibleOpenClawDatabase } from "../state/openclaw-database-preflight.types.js";
import { prepareOpenClawStateDatabaseRemoval } from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { resolveHomeDir, shortenHomeInString, shortenHomePath } from "../utils.js";
import { captureCleanupPath } from "./cleanup-path-dependencies.js";
import { removeAgentSessionStores } from "./cleanup-session-stores.js";
import { prepareWorkspaceRemoval, type RetainedWorkspaceState } from "./cleanup-workspace-plan.js";

type RemovalResult = {
  ok: boolean;
};

type AgentDeleteRemovedPath = NonNullable<AgentsDeleteResult["removed"]>[number];
type AgentDeleteFailedPath = NonNullable<AgentsDeleteResult["failed"]>[number];
type MoveToTrashResult = { removed: AgentDeleteRemovedPath } | { failed: AgentDeleteFailedPath };

type CleanupResolvedPaths = {
  stateDir: string;
  configPath: string;
  oauthDir: string;
  configInsideState: boolean;
  oauthInsideState: boolean;
};

type StateCleanupPaths = Pick<CleanupResolvedPaths, "configPath" | "stateDir">;
type AgentSessionCleanup = StateCleanupPaths & { cfg: OpenClawConfig };

type RemovalOptions = {
  dryRun?: boolean;
  label?: string;
};

type StateRemovalOptions = {
  dryRun?: boolean;
  preservePaths?: readonly string[];
  removeCompletionHooks?: boolean;
};

const STATE_CLEANUP_LOCK_TIMEOUT_MS = 250;
const STATE_CLEANUP_LOCK_POLL_INTERVAL_MS = 25;

function trashFailure(pathname: string, error: unknown, runtime: RuntimeEnv): MoveToTrashResult {
  runtime.log(`Failed to move to Trash (manual delete): ${shortenHomePath(pathname)}`);
  return { failed: { path: pathname, reason: formatErrorMessage(error) } };
}

export async function moveToTrashResult(
  pathname: string,
  runtime: RuntimeEnv,
  assertCurrent?: () => void,
  assertCurrentAsync?: () => Promise<void>,
): Promise<MoveToTrashResult> {
  if (!pathname) {
    return { failed: { path: pathname, reason: "path is empty" } };
  }
  let isSymbolicLink: boolean;
  try {
    isSymbolicLink = (await fs.lstat(pathname)).isSymbolicLink();
  } catch (error) {
    return isMissingPathError(error)
      ? { removed: { path: pathname, method: "missing" } }
      : trashFailure(pathname, error, runtime);
  }
  try {
    const targetPath = path.resolve(pathname);
    const sourcePath = await resolveMoveToTrashSourcePath(targetPath);
    const allowedRoots = trashAllowedRoots(
      [sourcePath],
      isSymbolicLink ? await fs.realpath(sourcePath).catch(() => undefined) : undefined,
    );
    if (assertCurrentAsync) {
      await assertCurrentAsync();
    }
    assertCurrent?.();
    await movePathToTrash(sourcePath, { allowedRoots });
    runtime.log(`Moved to Trash: ${shortenHomePath(pathname)}`);
    return { removed: { path: pathname, method: "trash" } };
  } catch (error) {
    return trashFailure(pathname, error, runtime);
  }
}

export async function moveToTrash(
  pathname: string,
  runtime: RuntimeEnv,
  assertCurrent?: () => void,
  assertCurrentAsync?: () => Promise<void>,
): Promise<boolean> {
  return (
    "removed" in (await moveToTrashResult(pathname, runtime, assertCurrent, assertCurrentAsync))
  );
}

export function trashAllowedRoots(
  declaredPaths: readonly string[],
  resolvedLinkPath?: string,
): string[] {
  const roots = declaredPaths.map((declaredPath) => path.dirname(declaredPath));
  if (resolvedLinkPath !== undefined) {
    roots.push(path.dirname(resolvedLinkPath));
  }
  return [...new Set(roots)];
}

async function resolveMoveToTrashSourcePath(targetPath: string): Promise<string> {
  return path.join(await fs.realpath(path.dirname(targetPath)), path.basename(targetPath));
}

export function buildCleanupPlan(params: {
  cfg: OpenClawConfig | undefined;
  stateDir: string;
  configPath: string;
  oauthDir: string;
}) {
  const cfg = params.cfg;
  return {
    configInsideState: isPathInside(params.stateDir, params.configPath),
    oauthInsideState: isPathInside(params.stateDir, params.oauthDir),
    workspaceDirs: cfg
      ? [...new Set(listAgentIds(cfg).map((agentId) => resolveAgentWorkspaceDir(cfg, agentId)))]
      : [resolveDefaultAgentWorkspaceDir()],
  };
}

function isUnsafeRemovalTarget(target: string): boolean {
  if (!target.trim()) {
    return true;
  }
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  if (resolved === root) {
    return true;
  }
  const home = resolveHomeDir();
  // Resolve the protected home, not the deletion target: other home spellings
  // must be refused while an unrelated symlink can still be unlinked safely.
  const homes = home ? [home, resolveIdentityPathViaExistingAncestorSync(home)] : [];
  return (
    homes.some(
      (candidate) => isPathInside(candidate, resolved) && isPathInside(resolved, candidate),
    ) || isPathInside(resolved, path.resolve(process.cwd()))
  );
}

export async function removePath(
  target: string,
  runtime: RuntimeEnv,
  opts?: RemovalOptions,
): Promise<RemovalResult> {
  return removePathPreserving(target, [], runtime, opts);
}

async function existingPaths(paths: readonly string[]): Promise<string[]> {
  const existing: string[] = [];
  for (const target of paths) {
    if (!target?.trim()) {
      continue;
    }
    const resolved = path.resolve(target);
    try {
      await fs.lstat(resolved);
      existing.push(resolved);
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
    }
  }
  return existing;
}

async function acquireStateCleanupOwnership(cleanup: StateCleanupPaths) {
  const env = {
    ...process.env,
    OPENCLAW_CONFIG_PATH: cleanup.configPath,
    OPENCLAW_STATE_DIR: cleanup.stateDir,
  };
  let lock: Awaited<ReturnType<typeof acquireGatewayLock>>;
  try {
    lock = await acquireGatewayLock({
      allowInTests: true,
      env,
      pollIntervalMs: STATE_CLEANUP_LOCK_POLL_INTERVAL_MS,
      role: "sqlite-maintenance",
      timeoutMs: STATE_CLEANUP_LOCK_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof GatewayLockError) {
      throw new Error(
        "Cannot remove OpenClaw state while the Gateway or another state maintenance command owns this state directory. Stop the Gateway and retry.",
        { cause: error },
      );
    }
    throw error;
  }
  if (!lock) {
    throw new Error("Cannot remove OpenClaw state without exclusive state ownership.");
  }
  return lock;
}

async function withStateCleanupOwnership<T>(
  cleanup: StateCleanupPaths,
  dryRun: boolean,
  action: (lock?: GatewayLockHandle) => Promise<T>,
): Promise<T> {
  if (dryRun) {
    return action();
  }
  const lock = await acquireStateCleanupOwnership(cleanup);
  try {
    return await lock.run(() => action(lock));
  } finally {
    await lock.release();
  }
}

async function removePathPreserving(
  target: string,
  preservePaths: readonly string[],
  runtime: RuntimeEnv,
  opts?: RemovalOptions,
): Promise<RemovalResult> {
  if (!target?.trim()) {
    return { ok: false };
  }
  const resolved = path.resolve(target);
  const label = opts?.label ?? resolved;
  const displayLabel = shortenHomeInString(label);
  if (isUnsafeRemovalTarget(resolved)) {
    runtime.error(`Refusing to remove unsafe path: ${displayLabel}`);
    return { ok: false };
  }
  if (preservePaths.some((preservePath) => isPathInside(preservePath, resolved))) {
    return { ok: true };
  }
  const nestedPreservedPaths = preservePaths.filter((preservePath) =>
    isPathInside(resolved, preservePath),
  );
  if (opts?.dryRun) {
    const suffix = nestedPreservedPaths.length
      ? ` preserving ${nestedPreservedPaths.map((preservePath) => shortenHomeInString(preservePath)).join(", ")}`
      : "";
    runtime.log(`[dry-run] remove ${displayLabel}${suffix}`);
    return { ok: true };
  }
  try {
    if (nestedPreservedPaths.length > 0 && (await fs.lstat(resolved)).isDirectory()) {
      for (const entry of await fs.readdir(resolved)) {
        const result = await removePathPreserving(
          path.join(resolved, entry),
          preservePaths,
          runtime,
        );
        if (!result.ok) {
          return result;
        }
      }
      runtime.log(`Removed contents of ${displayLabel}`);
    } else {
      const existed = await pathExists(resolved);
      await fs.rm(resolved, { recursive: true, force: true });
      runtime.log(existed ? `Removed ${displayLabel}` : `Not found: ${displayLabel}`);
    }
    return { ok: true };
  } catch (err) {
    runtime.error(`Failed to remove ${displayLabel}: ${String(err)}`);
    return { ok: false };
  }
}

async function removeStateDirectoryAlias(
  requestedStateDir: string,
  stateDir: string,
  assertCurrent: () => void,
): Promise<void> {
  if (requestedStateDir === stateDir) {
    return;
  }
  try {
    if ((await fs.lstat(requestedStateDir)).isSymbolicLink()) {
      assertCurrent();
      await fs.unlink(requestedStateDir);
    }
  } catch (error) {
    if (!hasNodeErrorCode(error, "ENOENT")) {
      throw error;
    }
  }
}

type CleanupDirectoryIdentity = { path: string; dev: bigint; ino: bigint };

function stateCleanupInterrupted(): Error {
  return new Error(
    "OpenClaw state cleanup was interrupted by a new state operation. Stop other OpenClaw commands and retry.",
  );
}

async function captureStateCleanupAncestors(
  lockDirs: readonly string[],
  stateDir: string,
): Promise<CleanupDirectoryIdentity[]> {
  const directories = new Map<string, CleanupDirectoryIdentity>();
  for (const lockDir of lockDirs) {
    for (let current = lockDir; isPathInside(stateDir, current); current = path.dirname(current)) {
      if (!directories.has(current)) {
        const observed = await fs.lstat(current, { bigint: true });
        if (!observed.isDirectory()) {
          throw new Error(
            `Cannot remove OpenClaw state because its active lock directory is redirected or not a real directory: ${shortenHomeInString(current)}. Restore a real lock directory and retry.`,
          );
        }
        directories.set(current, { path: current, dev: observed.dev, ino: observed.ino });
      }
      if (current === stateDir) {
        break;
      }
    }
  }
  return [...directories.values()].toSorted((left, right) => right.path.length - left.path.length);
}

async function removeEmptyStateAncestors(directories: readonly CleanupDirectoryIdentity[]) {
  for (const expected of directories) {
    try {
      const observed = await fs.lstat(expected.path, { bigint: true });
      if (
        !observed.isDirectory() ||
        observed.dev !== expected.dev ||
        observed.ino !== expected.ino
      ) {
        throw stateCleanupInterrupted();
      }
      await fs.rmdir(expected.path);
    } catch (error) {
      if (["ENOENT", "ENOTEMPTY", "EEXIST"].some((code) => hasNodeErrorCode(error, code))) {
        continue;
      }
      throw error;
    }
  }
}

function linkedCleanupPaths(cleanup: CleanupResolvedPaths): string[] {
  return [
    cleanup.configInsideState ? undefined : cleanup.configPath,
    cleanup.oauthInsideState ? undefined : cleanup.oauthDir,
  ].filter((target): target is string => target !== undefined);
}

async function resolveStateCleanupLockPaths(lock: GatewayLockHandle): Promise<string[]> {
  return Promise.all(
    [...new Set([lock.lockPath, lock.stateLockPath])].map(resolveMoveToTrashSourcePath),
  );
}

async function resolveLinkedCleanupPath(target: string, lockPaths: readonly string[]) {
  if (!(await pathExists(target))) {
    return undefined;
  }
  const entry = await resolveMoveToTrashSourcePath(path.resolve(target));
  if (lockPaths.some((lockPath) => isPathInside(entry, lockPath))) {
    throw new Error(
      `Cannot remove linked cleanup path ${shortenHomeInString(target)} because it contains an active state lock. Move the linked path outside the lock directory and retry.`,
    );
  }
  return entry;
}

async function removeLinkedCleanupPaths(
  cleanup: CleanupResolvedPaths,
  runtime: RuntimeEnv,
  lockPaths: readonly string[],
  assertCurrent: () => void,
): Promise<void> {
  for (const target of linkedCleanupPaths(cleanup)) {
    const entry = await resolveLinkedCleanupPath(target, lockPaths);
    assertCurrent();
    if (entry && !(await removePath(entry, runtime, { label: target })).ok) {
      throw new Error(`Failed to remove linked cleanup path: ${shortenHomeInString(target)}`);
    }
  }
}

async function preservedRemovalEntries(
  targets: readonly string[],
  stateDir: string,
): Promise<string[]> {
  const entries = await Promise.all(
    targets.map(async (target) => {
      const parent = await realpathViaExistingPrefix(path.dirname(target));
      if (!parent) {
        throw new Error(
          `Cannot verify preserved path ${shortenHomeInString(target)}. Fix the path or its parent folder and retry.`,
        );
      }
      return path.join(parent, path.basename(target));
    }),
  );
  return entries.filter((entry) => isPathInside(stateDir, entry));
}

export async function removeStateAndLinkedPaths(
  cleanup: CleanupResolvedPaths,
  runtime: RuntimeEnv,
  opts?: StateRemovalOptions,
): Promise<boolean> {
  const requestedStateDir = path.resolve(cleanup.stateDir);
  const requestedPreservePaths = opts?.dryRun
    ? (opts.preservePaths ?? []).map((target) => path.resolve(target))
    : await existingPaths(opts?.preservePaths ?? []);
  if (opts?.dryRun) {
    const stateDir = resolveIdentityPathViaExistingAncestorSync(requestedStateDir);
    const preservePaths = await preservedRemovalEntries(requestedPreservePaths, stateDir);
    if (opts.removeCompletionHooks) {
      for (const profilePath of await removeCompletionRegistrations({
        stateDirs: [...new Set([requestedStateDir, stateDir])],
        preservePaths: [...new Set([...preservePaths, ...requestedPreservePaths])],
        dryRun: true,
      })) {
        runtime.log(
          terminalText`[dry-run] remove completion registration from ${shortenHomeInString(profilePath)}`,
        );
      }
    }
    const stateRemoval = await removePathPreserving(
      preservePaths.length > 0 ? stateDir : cleanup.stateDir,
      preservePaths,
      runtime,
      { dryRun: true, label: cleanup.stateDir },
    );
    let removed = stateRemoval.ok;
    for (const target of linkedCleanupPaths(cleanup)) {
      const result = await removePath(target, runtime, { dryRun: true, label: target });
      removed &&= result.ok;
    }
    return removed;
  }
  if (isUnsafeRemovalTarget(requestedStateDir)) {
    runtime.error(`Refusing to remove unsafe path: ${shortenHomeInString(cleanup.stateDir)}`);
    return false;
  }

  const lock = await acquireStateCleanupOwnership(cleanup);
  let lockHeld = true;
  let removalAdmission: Awaited<ReturnType<typeof prepareOpenClawStateDatabaseRemoval>> | undefined;
  const releaseLock = async () => {
    if (!lockHeld) {
      return;
    }
    lockHeld = false;
    await lock.release();
  };
  const releaseRemovalAdmission = () => {
    const held = removalAdmission;
    removalAdmission = undefined;
    held?.release();
  };
  try {
    const stateDir = lock.stateDir;
    if (isUnsafeRemovalTarget(stateDir)) {
      throw new Error(`Refusing to remove unsafe path: ${shortenHomeInString(stateDir)}`);
    }
    const lockPaths = await resolveStateCleanupLockPaths(lock);
    const lockDirs = [...new Set(lockPaths.map((lockPath) => path.dirname(lockPath)))];
    for (const target of linkedCleanupPaths(cleanup)) {
      await resolveLinkedCleanupPath(target, lockPaths);
    }
    lock.assertCurrent();
    const databasePath = resolveOpenClawStateSqlitePath({
      ...process.env,
      OPENCLAW_STATE_DIR: stateDir,
    });
    if (resolveIdentityPathViaExistingAncestorSync(databasePath) !== databasePath) {
      throw new Error(
        "Cannot remove OpenClaw state because its active database path is redirected. Select the actual state directory before retrying cleanup.",
      );
    }
    const directories = await captureStateCleanupAncestors(
      [
        ...lockDirs,
        path.dirname(lock.stateLockPath),
        ...(process.platform === "win32" ? [] : [resolveGatewayLockDir(stateDir)]),
      ],
      stateDir,
    );
    lock.assertCurrent();
    const admission = await lock.run(() =>
      prepareOpenClawStateDatabaseRemoval(databasePath, lock.assertCurrent),
    );
    removalAdmission = admission;
    const preservePaths = await preservedRemovalEntries(requestedPreservePaths, stateDir);
    const overlappingPreservePath = preservePaths.find((target) =>
      lockDirs.some((lockDir) => isPathInside(lockDir, target) || isPathInside(target, lockDir)),
    );
    if (overlappingPreservePath) {
      throw new Error(
        `Cannot remove OpenClaw state while preserving ${shortenHomeInString(overlappingPreservePath)} because it overlaps the active state lock. Move the workspace outside the lock directory and retry.`,
      );
    }
    if (opts?.removeCompletionHooks) {
      for (const profilePath of await removeCompletionRegistrations({
        stateDirs: [...new Set([requestedStateDir, stateDir])],
        preservePaths: [
          ...preservePaths,
          ...preservePaths.map((target) =>
            path.join(requestedStateDir, path.relative(stateDir, target)),
          ),
        ],
        assertCurrent: () => admission.assertCurrent(),
      })) {
        runtime.log(
          terminalText`Removed completion registration from ${shortenHomeInString(profilePath)}`,
        );
      }
    }
    await retireFileLogForStateRemoval(requestedStateDir, stateDir);
    admission.assertCurrent();
    const stateRemoval = await removePathPreserving(
      stateDir,
      [...preservePaths, ...lockPaths],
      runtime,
      { label: cleanup.stateDir },
    );
    if (!stateRemoval.ok) {
      throw new Error("Failed to remove non-preserved OpenClaw state while ownership was held.");
    }

    removalAdmission.assertCurrent();
    await removeLinkedCleanupPaths(cleanup, runtime, lockPaths, lock.assertCurrent);
    if (preservePaths.length === 0) {
      removalAdmission.assertCurrent();
      await removeStateDirectoryAlias(requestedStateDir, stateDir, lock.assertCurrent);
    }

    removalAdmission.assertCurrent();
    await releaseLock();
    await removeEmptyStateAncestors(directories);
    const remainingLockPaths = await Promise.all(
      [...lockPaths, ...lockDirs.filter((lockDir) => isPathInside(stateDir, lockDir))].map(
        pathExists,
      ),
    );
    const newStateOperationStarted =
      remainingLockPaths.some(Boolean) ||
      (preservePaths.length === 0 && (await pathExists(stateDir)));
    if (newStateOperationStarted) {
      throw stateCleanupInterrupted();
    }
    return true;
  } finally {
    try {
      releaseRemovalAdmission();
    } finally {
      await releaseLock();
    }
  }
}

type WorkspaceRemovalOptions = {
  dryRun?: boolean;
  preserveWorkspace?: boolean;
  removeStateRows?: boolean;
  removeWorkspace?: (workspace: string) => Promise<boolean>;
  retainedState?: RetainedWorkspaceState;
};

export async function removeWorkspaceDirs(
  workspaceDirs: readonly string[],
  runtime: RuntimeEnv,
  opts?: WorkspaceRemovalOptions,
): Promise<string[]> {
  if (!opts?.retainedState || opts.dryRun) {
    return removeWorkspaceEntries(workspaceDirs, runtime, opts);
  }
  const lock = await acquireStateCleanupOwnership(opts.retainedState);
  try {
    return await lock.run(() => removeWorkspaceEntries(workspaceDirs, runtime, opts, lock));
  } finally {
    await lock.release();
  }
}

async function removeWorkspaceEntries(
  workspaceDirs: readonly string[],
  runtime: RuntimeEnv,
  opts?: WorkspaceRemovalOptions,
  lock?: GatewayLockHandle,
): Promise<string[]> {
  const plan =
    opts?.retainedState && !opts.preserveWorkspace
      ? await prepareWorkspaceRemoval(
          workspaceDirs,
          opts.retainedState,
          lock ? await resolveStateCleanupLockPaths(lock) : [],
        )
      : undefined;
  if (
    plan &&
    (workspaceDirs.some(isUnsafeRemovalTarget) ||
      plan.workspaces.some(({ entry }) => isUnsafeRemovalTarget(entry)))
  ) {
    throw new Error(
      "Cannot remove an unsafe workspace path. Choose a dedicated workspace directory.",
    );
  }
  for (const warning of plan?.warnings ?? []) {
    runtime.log(`Resource inventory: ${warning}`);
  }
  await plan?.assertCurrent();
  const failures = new Set<string>();
  const attempt = async <T>(label: string, action: () => T | Promise<T>) => {
    try {
      return await action();
    } catch (error) {
      failures.add(label);
      runtime.error?.(`Failed to clean up ${shortenHomeInString(label)}: ${String(error)}`);
      return undefined;
    }
  };
  const prepareMetadata = async (
    workspace: string,
    removalEntries: string[],
    scope: "workspace" | "alias" = "workspace",
    retainedWorkspaceEntry?: string,
  ) => {
    const legacyLabel = `${workspace} (retired workspace state)`;
    const stateLabel = `${workspace} (workspace state)`;
    return {
      removalEntries,
      legacyLabel,
      stateLabel,
      legacyPlan: await attempt(legacyLabel, () =>
        prepareLegacyWorkspaceStateReset(workspace, {
          scope,
          ...(scope === "alias" && retainedWorkspaceEntry
            ? {
                retainedEntry: {
                  workspaceEntry: retainedWorkspaceEntry,
                  capture: captureCleanupPath,
                },
              }
            : {}),
        }),
      ),
      statePlan: opts?.removeStateRows
        ? await attempt(stateLabel, () => prepareWorkspaceStateDeletion(workspace, scope))
        : undefined,
    };
  };
  const plannedMetadata: Awaited<ReturnType<typeof prepareMetadata>>[] | undefined = plan
    ? []
    : undefined;
  if (plan && plannedMetadata) {
    for (const workspace of plan.metadata) {
      plannedMetadata.push(
        await prepareMetadata(
          workspace.requested,
          workspace.removalEntries,
          workspace.scope,
          workspace.scope === "alias" ? workspace.retainedWorkspaceEntry : undefined,
        ),
      );
    }
    await plan.assertMetadataCurrent();
    await plan.assertCurrent();
  }
  const workspaces = plan ? plan.workspaces.map(({ requested }) => requested) : workspaceDirs;
  const successfulRemovals = new Set<string>();
  for (const [index, workspace] of workspaces.entries()) {
    const prepared = plan?.workspaces[index];
    const entry = prepared?.entry ?? workspace;
    const metadata = plannedMetadata?.filter(
      (candidate) =>
        candidate.removalEntries.includes(entry) &&
        !candidate.removalEntries.some((owner) => successfulRemovals.has(owner)),
    ) ?? [await prepareMetadata(workspace, [entry])];
    if (index > 0) {
      await plan?.assertCurrent(prepared, successfulRemovals);
    }
    const result = opts?.preserveWorkspace
      ? { ok: true }
      : opts?.removeWorkspace
        ? { ok: (await attempt(workspace, () => opts.removeWorkspace!(entry))) === true }
        : await removePath(entry, runtime, { dryRun: opts?.dryRun, label: workspace });
    if (!result.ok) {
      failures.add(workspace);
      continue;
    }
    // A registration can depend on several selected links. Retire it after the
    // first successful removal, without looking up its now-invalid spelling again.
    successfulRemovals.add(entry);
    for (const { legacyLabel, stateLabel, legacyPlan, statePlan } of metadata) {
      if (legacyPlan) {
        const legacyCleanup = await attempt(legacyLabel, () =>
          removeLegacyWorkspaceStateForReset(legacyPlan, {
            dryRun: opts?.dryRun,
            assertCurrent: lock?.assertCurrent,
          }),
        );
        if (legacyCleanup) {
          if (opts?.dryRun) {
            for (const removedPath of legacyCleanup.removedPaths) {
              runtime.log(`[dry-run] remove ${shortenHomeInString(removedPath)}`);
            }
          }
          for (const warning of legacyCleanup.warnings) {
            (opts?.removeWorkspace ? runtime.log : runtime.error)(warning);
            failures.add(warning);
          }
        }
      }
      if (!opts?.dryRun && statePlan) {
        await attempt(stateLabel, () => deleteWorkspaceState(statePlan));
      }
    }
  }
  return [...failures];
}

export async function removeAgentSessions(
  cleanup: AgentSessionCleanup,
  runtime: RuntimeEnv,
): Promise<void> {
  await withStateCleanupOwnership(cleanup, false, () =>
    removeAgentSessionStores(cleanup.cfg, runtime, false),
  );
}

export async function removeConfigCredentialsAndSessions(
  cleanup: AgentSessionCleanup & Pick<CleanupResolvedPaths, "oauthDir">,
  runtime: RuntimeEnv,
  { dryRun, skipped = [] }: { dryRun: boolean; skipped?: readonly IncompatibleOpenClawDatabase[] },
): Promise<boolean> {
  return withStateCleanupOwnership(cleanup, dryRun, async (lock) => {
    const lockPaths = lock ? await resolveStateCleanupLockPaths(lock) : [];
    let removed = true;
    const skippedPaths = skipped.map((db) => db.path);
    if (!skipped.some((db) => db.kind === "state")) {
      try {
        await removeAgentSessionStores(cleanup.cfg, runtime, dryRun, skippedPaths);
      } catch (error) {
        runtime.error(`Failed to reset session history: ${String(error)}`);
        removed = false;
      }
    }
    for (const target of [cleanup.configPath, cleanup.oauthDir]) {
      let entry = target;
      if (lock) {
        try {
          entry = (await resolveLinkedCleanupPath(target, lockPaths)) ?? target;
          if (
            skippedPaths.some((db) =>
              isPathInside(entry, resolveIdentityPathViaExistingAncestorSync(db)),
            )
          ) {
            throw new Error("The path contains a database selected to be kept.");
          }
        } catch (error) {
          runtime.error(`Failed to remove ${shortenHomeInString(target)}: ${String(error)}`);
          removed = false;
          continue;
        }
        lock.assertCurrent();
      }
      const result = await removePath(entry, runtime, { dryRun, label: target });
      removed &&= result.ok;
    }
    return removed;
  });
}
