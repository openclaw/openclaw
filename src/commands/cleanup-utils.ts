import type { BigIntStats, Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hasNodeErrorCode, isPathInside } from "@openclaw/fs-safe/path";
import type { AgentsDeleteResult } from "../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { resolveDefaultAgentWorkspaceDir } from "../agents/workspace-default.js";
import {
  applyLegacyWorkspaceReset,
  isLegacyWorkspaceAttestationDirectory,
  LEGACY_WORKSPACE_ATTESTATION_DIRNAME,
  prepareLegacyWorkspaceStateReset,
  removeLegacyWorkspaceStateForReset,
} from "../agents/workspace-legacy-state.js";
import {
  deleteWorkspaceState,
  prepareWorkspaceStateDeletion,
} from "../agents/workspace-state-store.js";
import { removeCompletionRegistrations } from "../cli/completion-runtime.js";
import { resolveGatewayLockDir, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveMacosInstallationPaths } from "../daemon/launchd-gateway-ownership.js";
import { managedGatewayStartupEntries, resolveTaskScriptPath } from "../daemon/schtasks-layout.js";
import { resolveWindowsGatewayTerminalCliInstallationPaths } from "../daemon/terminal-cli.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import { formatErrorMessage, isMissingPathError } from "../infra/errors.js";
import { movePathToTrash } from "../infra/fs-safe.js";
import {
  acquireGatewayLock,
  GatewayLockError,
  type GatewayLockHandle,
} from "../infra/gateway-lock.js";
import {
  GIT_RELEASE_LAUNCHER,
  servingGitReleaseSlot,
  resolveGitReleasePrefixForRoot,
} from "../infra/git-release-paths.js";
import { resolveEffectiveHomeDir } from "../infra/home-dir.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { readPackageName } from "../infra/package-json.js";
import { packageReleaseGlobalRoot } from "../infra/package-release-slot-path.js";
import { isOpenClawOwnedPackagePrefix } from "../infra/package-release-slot.js";
import {
  lstatIfExists,
  pathEntryExists as pathExists,
  realpathOrResolve,
  resolveIdentityPathViaExistingAncestorSync,
} from "../infra/path-existence.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import { retireFileLogForStateRemoval } from "../logging/logger.js";
import { isValidAgentId } from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
import type { IncompatibleOpenClawDatabase } from "../state/openclaw-database-preflight.types.js";
import { prepareOpenClawStateDatabaseRemoval } from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { shortenHomeInString, shortenHomePath } from "../utils.js";
import {
  assertCleanupUnlistedLinkCurrent,
  captureCleanupPath,
  cleanupEntryMayRemoveUnlistedLink,
  collectCleanupPathDependencies,
  isCleanupEntryInside,
  type CleanupPathEntry,
  type CleanupUnlistedLink,
} from "./cleanup-path-dependencies.js";
import { prepareAgentSessionCleanup, removeAgentSessionStores } from "./cleanup-session-stores.js";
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
  configInputPaths?: readonly string[];
  oauthDir: string;
  configInsideState: boolean;
  oauthInsideState: boolean;
  env?: NodeJS.ProcessEnv;
};

type StateCleanupPaths = Pick<CleanupResolvedPaths, "configPath" | "stateDir" | "env">;
type AgentSessionCleanup = StateCleanupPaths & { cfg: OpenClawConfig };

type RemovalOptions = {
  configFile?: boolean;
  dryRun?: boolean;
  label?: string;
  env?: NodeJS.ProcessEnv;
};

type StateRemovalOptions = {
  workspaceCleanup?: {
    dirs: readonly string[];
    complete: (failures: string[]) => void;
  };
  dryRun?: boolean;
  preservePaths?: readonly string[];
  preserveInstallation?: "cli" | "service";
  preserveDefaultWorkspaces?: boolean;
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
  env?: NodeJS.ProcessEnv;
}) {
  const cfg = params.cfg;
  return {
    configInsideState: isPathInside(params.stateDir, params.configPath),
    oauthInsideState: isPathInside(params.stateDir, params.oauthDir),
    workspaceDirs: cfg
      ? [
          ...new Set(
            listAgentIds(cfg).map((agentId) => resolveAgentWorkspaceDir(cfg, agentId, params.env)),
          ),
        ]
      : [resolveDefaultAgentWorkspaceDir(params.env)],
  };
}

function isUnsafeRemovalTarget(target: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!target.trim()) {
    return true;
  }
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  if (resolved === root) {
    return true;
  }
  const home = resolveEffectiveHomeDir(env, os.homedir);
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
    ...(cleanup.env ?? process.env),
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

function assertConfigFile(stat: Stats) {
  if (!stat.isFile() && !stat.isSymbolicLink()) {
    throw new Error(
      "Cannot remove the selected config because it is not a file or symlink. Check OPENCLAW_CONFIG_PATH and retry with the config file path.",
    );
  }
}

async function removePathPreserving(
  target: string,
  preservePaths: readonly string[],
  runtime: RuntimeEnv,
  opts?: RemovalOptions & { preserveEntries?: readonly string[] },
): Promise<RemovalResult> {
  if (!target?.trim()) {
    return { ok: false };
  }
  const resolved = path.resolve(target);
  const label = opts?.label ?? resolved;
  const displayLabel = shortenHomeInString(label);
  if (isUnsafeRemovalTarget(resolved, opts?.env)) {
    runtime.error(`Refusing to remove unsafe path: ${displayLabel}`);
    return { ok: false };
  }
  if (preservePaths.some((preservePath) => isCleanupEntryInside(preservePath, resolved))) {
    return { ok: true };
  }
  const preserveEntries = opts?.preserveEntries ?? [];
  const keepEntry = preserveEntries.includes(resolved);
  const nestedPreservedPaths = [...new Set([...preservePaths, ...preserveEntries])].filter(
    (preservePath) => isCleanupEntryInside(resolved, preservePath),
  );
  try {
    if (opts?.configFile) {
      const stat = await lstatIfExists(resolved, "ENOENT");
      if (stat) {
        assertConfigFile(stat);
      }
      if (!opts.dryRun) {
        if (stat) {
          await fs.unlink(resolved);
        }
        runtime.log(stat ? `Removed ${displayLabel}` : `Not found: ${displayLabel}`);
        return { ok: true };
      }
    }
    if (opts?.dryRun) {
      const suffix = nestedPreservedPaths.length
        ? ` preserving ${nestedPreservedPaths.map((preservePath) => shortenHomeInString(preservePath)).join(", ")}`
        : "";
      runtime.log(`[dry-run] remove ${displayLabel}${suffix}`);
      return { ok: true };
    }
    if (
      (keepEntry || nestedPreservedPaths.length > 0) &&
      (await fs.lstat(resolved)).isDirectory()
    ) {
      for (const entry of await fs.readdir(resolved)) {
        const result = await removePathPreserving(
          path.join(resolved, entry),
          preservePaths,
          runtime,
          { preserveEntries, env: opts?.env },
        );
        if (!result.ok) {
          return result;
        }
      }
      runtime.log(`Removed contents of ${displayLabel}`);
    } else if (!keepEntry) {
      const existed = await pathExists(resolved);
      await fs.rm(resolved, { recursive: true, force: true });
      runtime.log(existed ? `Removed ${displayLabel}` : `Not found: ${displayLabel}`);
    }
    return { ok: true };
  } catch (err) {
    if (opts?.configFile && hasNodeErrorCode(err, "ENOENT")) {
      runtime.log(`Not found: ${displayLabel}`);
      return { ok: true };
    }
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
  const lexicalDirectories = new Map<string, BigIntStats>();
  // Resolving a lock ancestor first would hide a redirected ownership path.
  // Validate the complete requested namespace before capturing canonical entries.
  for (const lockDir of lockDirs) {
    for (let current = lockDir; isPathInside(stateDir, current); current = path.dirname(current)) {
      if (!lexicalDirectories.has(current)) {
        const observed = await fs.lstat(current, { bigint: true });
        if (!observed.isDirectory()) {
          throw new Error(
            `Cannot remove OpenClaw state because its active lock directory is redirected or not a real directory: ${shortenHomeInString(current)}. Restore a real lock directory and retry.`,
          );
        }
        lexicalDirectories.set(current, observed);
      }
      if (current === stateDir) {
        break;
      }
    }
  }
  const directories = new Map<string, CleanupDirectoryIdentity>();
  for (const [current, observed] of lexicalDirectories) {
    const captured = await captureCleanupPath(current);
    if (
      !captured.stat?.isDirectory() ||
      captured.stat.dev !== observed.dev ||
      captured.stat.ino !== observed.ino ||
      captured.stat.mode !== observed.mode
    ) {
      throw stateCleanupInterrupted();
    }
    directories.set(captured.entry, {
      path: captured.entry,
      dev: observed.dev,
      ino: observed.ino,
    });
  }
  return [...directories.values()].toSorted((left, right) => right.path.length - left.path.length);
}

async function removeEmptyStateAncestors(
  directories: readonly CleanupDirectoryIdentity[],
  preservePaths: readonly string[],
  preserveEntries: readonly string[],
) {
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
      if (
        preservePaths.some((target) => isCleanupEntryInside(target, expected.path)) ||
        preserveEntries.includes(expected.path)
      ) {
        continue;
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

async function resolveStateCleanupLockPaths(lock: GatewayLockHandle): Promise<string[]> {
  return Promise.all(
    [...new Set([lock.lockPath, lock.stateLockPath])].map(
      async (target) => (await captureCleanupPath(target)).entry,
    ),
  );
}

async function resolveLinkedCleanupEntry(
  target: string,
  lockPaths: readonly string[],
  missingErrors: Parameters<typeof lstatIfExists>[1] = "ENOENT",
) {
  if (!(await lstatIfExists(target, missingErrors))) {
    return undefined;
  }
  const captured = await captureCleanupPath(path.resolve(target));
  if (!captured.stat) {
    return undefined;
  }
  const entry = captured.entry;
  assertCleanupEntryOutsideLocks(entry, target, lockPaths);
  return captured;
}

function assertCleanupEntryOutsideLocks(
  entry: string,
  target: string,
  lockPaths: readonly string[],
) {
  if (lockPaths.some((lockPath) => isCleanupEntryInside(entry, lockPath))) {
    throw new Error(
      `Cannot remove linked cleanup path ${shortenHomeInString(target)} because it contains an active state lock. Move the linked path outside the lock directory and retry.`,
    );
  }
}

async function resolveSelectedStateEntries(
  cleanup: CleanupResolvedPaths,
  stateDir: string,
  workspaceEntries: readonly string[],
  dependencyEntries: readonly string[],
  lockPaths: readonly string[],
  requiresConfigForRetry: boolean,
): Promise<{
  config?: CleanupPathEntry;
  retainedConfigDependencies?: Awaited<ReturnType<typeof collectCleanupPathDependencies>>;
  credentials?: CleanupPathEntry;
  configCoveredByState: boolean;
  preservedCredentials: string[];
  preservedCredentialEntries: string[];
  removalEntries: CleanupPathEntry[];
}> {
  const configEntry = await resolveLinkedCleanupEntry(cleanup.configPath, lockPaths);
  const config = configEntry?.entry;
  if (config) {
    assertConfigFile(await fs.lstat(config));
    if ([...dependencyEntries, ...workspaceEntries].includes(config)) {
      throw new Error(
        "Cannot remove the selected config because a preserved workspace needs that path. Select a separate config file and retry.",
      );
    }
  }
  let retainedConfigDependencies:
    | Awaited<ReturnType<typeof collectCleanupPathDependencies>>
    | undefined;
  if (config && cleanup.configInsideState && requiresConfigForRetry) {
    const dependencies = await collectCleanupPathDependencies([
      ...new Set([cleanup.configPath, ...(cleanup.configInputPaths ?? [])]),
    ]);
    const protectedLookup = dependencies.inputs[0]!.entries.some(
      (entry) =>
        entry.requested !== cleanup.configPath &&
        isPathInside(entry.requested, cleanup.configPath) &&
        workspaceEntries.some((workspace) => isCleanupEntryInside(workspace, entry.entry)),
    );
    if (protectedLookup) {
      // The base kept this lookup inside a workspace. Keep its config and
      // reachable aliases when it is the only record protecting custom paths.
      if (
        dependencies.entries.some(
          (entry) =>
            entry.stat &&
            isCleanupEntryInside(stateDir, entry.entry) &&
            !dependencyEntries.includes(entry.entry) &&
            !workspaceEntries.some((workspace) => isCleanupEntryInside(workspace, entry.entry)),
        )
      ) {
        throw new Error(
          "Cannot preserve the configuration needed to identify custom workspaces because its lookup depends on removable state. Move the custom workspaces outside the state directory, update the configuration, and retry.",
        );
      }
      retainedConfigDependencies = dependencies;
    }
  }
  const candidateEntry = await resolveLinkedCleanupEntry(
    cleanup.oauthDir,
    cleanup.oauthInsideState ? [] : lockPaths,
    // A file blocking an in-state credentials leaf belongs to the state
    // walker. Missing external paths retain their stricter admission policy.
    cleanup.oauthInsideState ? "ENOENT_OR_ENOTDIR" : "ENOENT",
  );
  const candidate = candidateEntry?.entry;
  if (
    candidate &&
    dependencyEntries.includes(candidate) &&
    (await fs.lstat(candidate)).isSymbolicLink()
  ) {
    throw new Error(
      "Cannot remove credentials because a preserved workspace needs that link. Select a separate credentials directory and retry.",
    );
  }
  // The state walker already removes contents of required ancestor directories.
  // Only external credentials or contents inside a preserved subtree need another pass.
  const credentials =
    candidate &&
    (!isCleanupEntryInside(stateDir, candidate) ||
      workspaceEntries.some((entry) => isCleanupEntryInside(entry, candidate)))
      ? candidate
      : undefined;
  if (credentials) {
    assertCleanupEntryOutsideLocks(credentials, cleanup.oauthDir, lockPaths);
    if (isUnsafeRemovalTarget(credentials, cleanup.env)) {
      throw new Error(
        `Cannot remove credentials at ${shortenHomeInString(cleanup.oauthDir)} because the selected path is unsafe. Select the actual credentials directory and retry.`,
      );
    }
  }
  if (credentials && workspaceEntries.includes(credentials)) {
    throw new Error(
      "Cannot remove credentials because the credentials directory is also a preserved workspace. Select a separate credentials directory and retry.",
    );
  }
  return {
    config: configEntry,
    retainedConfigDependencies,
    credentials: credentials ? candidateEntry : undefined,
    configCoveredByState: Boolean(
      config &&
      isCleanupEntryInside(stateDir, config) &&
      !workspaceEntries.some((entry) => isCleanupEntryInside(entry, config)),
    ),
    preservedCredentials: credentials
      ? workspaceEntries.filter((entry) => isCleanupEntryInside(credentials, entry))
      : [],
    preservedCredentialEntries: credentials
      ? [
          ...dependencyEntries,
          ...(retainedConfigDependencies?.entries
            .filter((entry) => entry.stat)
            .map((entry) => entry.entry) ?? []),
        ].filter((entry) => isCleanupEntryInside(credentials, entry))
      : [],
    removalEntries: [
      ...(configEntry ? [configEntry] : []),
      ...(credentials && candidateEntry ? [candidateEntry] : []),
    ],
  };
}

async function assertSelectedCleanupEntryCurrent(
  expected: CleanupPathEntry,
  lookup = expected.requested,
): Promise<void> {
  assertSameCleanupEntry(expected, await captureCleanupPath(lookup));
}

function assertSameCleanupEntry(expected: CleanupPathEntry, current: CleanupPathEntry) {
  if (
    current.entry !== expected.entry ||
    current.parent !== expected.parent ||
    !expected.stat ||
    !current.stat ||
    current.stat.dev !== expected.stat.dev ||
    current.stat.ino !== expected.stat.ino ||
    current.stat.mode !== expected.stat.mode
  ) {
    throw new Error(
      `Cannot remove selected path ${shortenHomeInString(expected.requested)} because it changed after cleanup planning. Stop concurrent path changes and retry.`,
    );
  }
}

async function assertSelectedConfigEntriesCurrent(
  selected: Awaited<ReturnType<typeof resolveSelectedStateEntries>>,
): Promise<void> {
  if (selected.config) {
    await assertSelectedCleanupEntryCurrent(selected.config);
  }
  for (const input of selected.retainedConfigDependencies?.inputs.slice(1) ?? []) {
    const entry = input.entries.find((candidate) => candidate.requested === input.requested);
    if (entry?.stat) {
      await assertSelectedCleanupEntryCurrent(entry);
    }
  }
}

async function assertSelectedCleanupEntriesCurrent(
  selected: Awaited<ReturnType<typeof resolveSelectedStateEntries>>,
): Promise<void> {
  await assertSelectedConfigEntriesCurrent(selected);
  if (selected.credentials) {
    await assertSelectedCleanupEntryCurrent(selected.credentials);
  }
}

async function removeSelectedStateEntries(
  selected: Awaited<ReturnType<typeof resolveSelectedStateEntries>>,
  cleanup: CleanupResolvedPaths,
  runtime: RuntimeEnv,
  dryRun: boolean,
  assertCurrent: () => void,
): Promise<void> {
  if (selected.retainedConfigDependencies) {
    if (!dryRun && selected.config) {
      // The state walk may remove an OAuth lookup alias. Retained config must
      // still resolve; credentials are checked by their physical effect below.
      await assertSelectedConfigEntriesCurrent(selected);
      assertCurrent();
    }
    runtime.error(
      terminalText`${dryRun ? "[dry-run] " : ""}Retained config ${shortenHomeInString(cleanup.configPath)} because it is needed to identify custom workspaces. Other safe cleanup continues. On retry, explicitly supply the same OPENCLAW_CONFIG_PATH, OPENCLAW_STATE_DIR, OPENCLAW_WORKSPACE_DIR, and other path-resolution environment context; removed environment files may no longer supply them. Move the custom workspaces outside the state directory and update the configuration, or intentionally select --workspace to remove them.`,
    );
  } else if (selected.config) {
    if (dryRun) {
      runtime.log(`[dry-run] remove ${shortenHomeInString(cleanup.configPath)}`);
    } else if (selected.configCoveredByState) {
      runtime.log(
        `Selected config handled by state cleanup: ${shortenHomeInString(cleanup.configPath)}`,
      );
    } else {
      // State cleanup may remove the requested alias. Recheck the captured
      // physical entry that this operation will actually unlink.
      await assertSelectedCleanupEntryCurrent(selected.config, selected.config.entry);
      assertCurrent();
      try {
        // Config is selected state even inside a workspace. Unlink only its
        // entry so a replacement directory or symlink target cannot be erased.
        await fs.unlink(selected.config.entry);
        runtime.log(`Removed ${shortenHomeInString(cleanup.configPath)}`);
      } catch (error) {
        if (!isMissingPathError(error)) {
          throw error;
        }
      }
    }
  }
  if (selected.credentials) {
    if (!dryRun) {
      await assertSelectedCleanupEntryCurrent(selected.credentials, selected.credentials.entry);
    }
    assertCurrent();
    const result = await removePathPreserving(
      selected.credentials.entry,
      selected.preservedCredentials,
      runtime,
      {
        dryRun,
        label: cleanup.oauthDir,
        preserveEntries: selected.preservedCredentialEntries,
        env: cleanup.env,
      },
    );
    if (!result.ok) {
      throw new Error("Failed to remove the selected credentials directory.");
    }
  }
}

function isDefaultWorkspaceName(name: string): boolean {
  return (
    name === "workspace" ||
    (name.startsWith("workspace-") && isValidAgentId(name.slice("workspace-".length)))
  );
}

function ignoreLauncherLoop(error: unknown): undefined {
  if (!hasNodeErrorCode(error, "ELOOP")) {
    throw error;
  }
}

async function resolveStateCleanupWorkspaces(
  stateDir: string,
  cleanup: StateCleanupPaths,
  opts?: StateRemovalOptions,
) {
  const requestedStateDir = path.resolve(cleanup.stateDir);
  const configuredTargets = new Set(opts?.preservePaths?.map((target) => path.resolve(target)));
  const workspaceTargets = new Map<string, boolean>(
    [...configuredTargets].map((target) => [target, false]),
  );
  const discoveredTargets = new Set<string>();
  let hasLegacyStateDirectory = false;
  // Default workspaces outlive config and roster cleanup. The reserved legacy
  // directory is not a workspace when it contains only attestation markers.
  if (opts?.preserveDefaultWorkspaces) {
    const children = await fs.readdir(stateDir, { withFileTypes: true }).catch((error: unknown) => {
      if (isMissingPathError(error)) {
        return [];
      }
      throw error;
    });
    for (const child of children) {
      // Preserve workspace links themselves without inspecting their targets.
      const canonicalName = child.name.toLowerCase();
      if (
        (!child.isDirectory() && !child.isSymbolicLink()) ||
        !isDefaultWorkspaceName(canonicalName)
      ) {
        continue;
      }
      const dir = path.join(stateDir, child.name);
      let canonicalEntry = child.name === canonicalName;
      if (!canonicalEntry) {
        // A differently cased default is equivalent only when the filesystem
        // resolves both spellings to the same entry.
        const alias = await captureCleanupPath(path.join(stateDir, canonicalName));
        canonicalEntry = Boolean(alias.stat && alias.entry === dir);
        if (!canonicalEntry && !isDefaultWorkspaceName(child.name)) {
          continue;
        }
      }
      const legacyDirectory =
        canonicalEntry &&
        canonicalName === LEGACY_WORKSPACE_ATTESTATION_DIRNAME &&
        child.isDirectory();
      hasLegacyStateDirectory ||= legacyDirectory;
      if (legacyDirectory && (await isLegacyWorkspaceAttestationDirectory(stateDir))) {
        continue;
      }
      for (const discovered of [dir, path.join(requestedStateDir, child.name)]) {
        discoveredTargets.add(discovered);
        if (!workspaceTargets.has(discovered)) {
          workspaceTargets.set(discovered, true);
        }
      }
    }
  }
  const kept =
    opts?.preserveInstallation && process.platform === "darwin"
      ? await resolveMacosInstallationPaths(cleanup.env ?? process.env, opts.preserveInstallation)
      : undefined;
  const paths = new Set([...workspaceTargets.keys(), ...(kept?.preserveInstallations ?? [])]);
  if (process.platform === "win32" && opts?.preserveInstallation) {
    for (const installation of await resolveWindowsGatewayTerminalCliInstallationPaths({
      ...(cleanup.env ?? process.env),
      OPENCLAW_STATE_DIR: stateDir,
    })) {
      paths.add(installation);
    }
  }
  const launcher = path.join(stateDir, "bin", "openclaw");
  const tools = path.join(stateDir, "tools");
  const node = path.join(tools, "node");
  const prefix = await realpathOrResolve(node);
  if (
    path.dirname(prefix) === tools &&
    isOpenClawOwnedPackagePrefix(prefix, stateDir) &&
    (await lstatIfExists(launcher).catch(ignoreLauncherLoop))?.isFile() &&
    (await readPackageName(path.join(packageReleaseGlobalRoot(prefix), "openclaw"))) === "openclaw"
  ) {
    paths.add(launcher);
    paths.add(node);
  }
  const present = opts?.dryRun ? [...paths] : await existingPaths([...paths]);
  present.push(...(await existingPaths(kept?.preserveEntries ?? [])));
  const dependencies = await collectCleanupPathDependencies(present);
  const inputSubtrees = (input: (typeof dependencies.inputs)[number]) => {
    const entry = input.entries.find((candidate) => candidate.requested === input.requested);
    return [
      ...(entry ? [entry.entry] : []),
      ...(input.resolution.kind === "resolved" ? [input.resolution.path] : []),
    ];
  };
  const subtrees = dependencies.inputs
    .filter((input) => paths.has(input.requested))
    .flatMap(inputSubtrees);
  // Configured defaults are also rediscoverable. Track the actual scan separately
  // from claim-cleanup ownership so a roster entry cannot hide that fact.
  const discoveredInputs = dependencies.inputs.filter((input) =>
    discoveredTargets.has(input.requested),
  );
  const discoveredSubtrees = discoveredInputs.flatMap(inputSubtrees);
  const discoveredEntries = new Set(
    discoveredInputs.flatMap((input) =>
      input.entries.filter((entry) => entry.stat).map((entry) => entry.entry),
    ),
  );
  const coveredSubtree = (entry: string) =>
    discoveredSubtrees.some((subtree) => isCleanupEntryInside(subtree, entry));
  const requiresConfigForRetry = dependencies.inputs.some((input) => {
    if (!configuredTargets.has(input.requested)) {
      return false;
    }
    const root = input.entries.find((entry) => entry.requested === input.requested);
    if (!root?.stat && !input.links.some((link) => link.requested === input.requested)) {
      return false;
    }
    const workspaceSubtrees = [
      ...(root?.stat?.isDirectory() ? [root.entry] : []),
      ...(input.resolution.kind === "resolved" ? [input.resolution.path] : []),
    ];
    return (
      workspaceSubtrees.some(
        (entry) => isCleanupEntryInside(stateDir, entry) && !coveredSubtree(entry),
      ) ||
      input.entries.some(
        (entry) =>
          entry.stat &&
          isCleanupEntryInside(stateDir, entry.entry) &&
          !coveredSubtree(entry.entry) &&
          !discoveredEntries.has(entry.entry),
      )
    );
  });
  return {
    // Discovered names own claims only in a real state namespace. Preserve
    // their entries even when that namespace is absent or redirected.
    workspaceTargets: [...workspaceTargets]
      .filter(([, stateDirOnly]) => !stateDirOnly || hasLegacyStateDirectory)
      .map(([workspacePath, stateDirOnly]) => ({ path: workspacePath, stateDirOnly })),
    configuredTargets,
    subtrees: [...new Set(subtrees)],
    requiresConfigForRetry,
    entries: [
      ...new Set(dependencies.entries.filter((entry) => entry.stat).map((entry) => entry.entry)),
    ],
    dependencies,
  };
}

function stateCleanupRemovalFootprints(
  stateEntry: CleanupPathEntry,
  preservePaths: readonly string[],
  selected: Awaited<ReturnType<typeof resolveSelectedStateEntries>>,
) {
  return [
    { target: stateEntry, preservePaths },
    ...selected.removalEntries
      .map((target) => ({
        target,
        preservePaths: target === selected.credentials ? selected.preservedCredentials : [],
      }))
      .filter(({ target }) => target !== selected.config || !selected.retainedConfigDependencies),
  ];
}

async function assertWorkspaceDependencies(
  workspaces: Awaited<ReturnType<typeof resolveStateCleanupWorkspaces>>,
  removals: ReturnType<typeof stateCleanupRemovalFootprints>,
  selected: Awaited<ReturnType<typeof resolveSelectedStateEntries>>,
) {
  const inputs = [
    ...workspaces.dependencies.inputs,
    ...(selected.retainedConfigDependencies?.inputs ?? []),
  ];
  for (const link of inputs.flatMap((input) =>
    input.links.filter(
      (dependencyLink): dependencyLink is CleanupUnlistedLink => dependencyLink.kind === "unlisted",
    ),
  )) {
    await assertCleanupUnlistedLinkCurrent(link);
    if (
      removals.some(
        ({ target, preservePaths }) =>
          cleanupEntryMayRemoveUnlistedLink(target, link) &&
          // Only whole-subtree exclusions protect every possible leaf name.
          // Traversal-only entries still let the walker remove children.
          !preservePaths.some((preserved) => isCleanupEntryInside(preserved, link.parent)),
      )
    ) {
      throw new Error(
        `Cannot remove selected state because a preserved workspace needs the link ${shortenHomeInString(link.requested)}. Restore read access to its parent directory and retry.`,
      );
    }
  }
  const removalRoots = removals.map(({ target }) => target.entry);
  const disjoint = (candidate: string) =>
    removalRoots.every((root) => !isPathInside(root, candidate) && !isPathInside(candidate, root));
  for (const input of inputs) {
    const terminalLink = input.links.some((link) => link.requested === input.requested);
    for (const unresolved of input.unresolved) {
      const parent = unresolved.lastResolvedParent;
      const hasParentTraversal = [unresolved.frontier.prefix, unresolved.rawSuffix].some((value) =>
        value.split(path.sep === "\\" ? /[\\/]/ : "/").includes(".."),
      );
      if (
        !hasParentTraversal &&
        terminalLink &&
        unresolved.via?.cycle &&
        unresolved.frontier.reason === "link-loop"
      ) {
        continue;
      }
      if (
        !hasParentTraversal &&
        unresolved.frontier.reason !== "parent-after-missing" &&
        disjoint(unresolved.frontier.prefix) &&
        (!parent || removalRoots.every((root) => !isPathInside(root, parent)))
      ) {
        continue;
      }
      throw new Error(
        `Cannot verify preserved workspace path ${shortenHomeInString(unresolved.requested)}. Use the exact on-disk entry spelling, restore access or repair its links, then retry.`,
      );
    }
  }
}

async function resolveCleanupRelease(
  stateDir: string,
  preservePaths: readonly string[],
  lockPaths: readonly string[],
  cleanup?: StateRemovalOptions["workspaceCleanup"],
) {
  if (!cleanup) {
    return;
  }
  const packageRoot = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  const prefix = packageRoot && resolveGitReleasePrefixForRoot(packageRoot);
  if (!packageRoot || !prefix || path.dirname(prefix) !== stateDir) {
    return;
  }
  const release = await resolveLinkedCleanupEntry(prefix, lockPaths);
  if (!release?.stat?.isDirectory() || release.parent !== stateDir) {
    return;
  }
  if (!preservePaths.some((dir) => isCleanupEntryInside(dir, release.entry))) {
    return { release, retained: false };
  }
  const slot = servingGitReleaseSlot(prefix);
  const dependencies = await collectCleanupPathDependencies([slot]);
  const serving = dependencies.inputs[0]!.resolution;
  if (serving.kind !== "resolved" || dependencies.unresolved.length) {
    throw new Error("Cannot verify the retained update installation.");
  }
  const protectedPaths = [
    packageRoot,
    path.join(prefix, GIT_RELEASE_LAUNCHER),
    slot,
    serving.path,
    ...dependencies.entries.filter(({ stat }) => stat?.isSymbolicLink()).map(({ entry }) => entry),
  ];
  for (const workspace of cleanup.dirs) {
    const target = await captureCleanupPath(workspace);
    const parents = await collectCleanupPathDependencies([path.dirname(workspace)]);
    const leavesRelease =
      !isCleanupEntryInside(prefix, target.entry) &&
      parents.entries.some(({ entry }) => isCleanupEntryInside(prefix, entry));
    if (
      leavesRelease ||
      protectedPaths.some(
        (item) =>
          isCleanupEntryInside(target.entry, item) || isCleanupEntryInside(item, target.entry),
      )
    ) {
      throw new Error("Cannot remove a workspace that overlaps the retained update installation.");
    }
  }
  return { release, retained: true };
}

export async function removeStateAndLinkedPaths(
  cleanup: CleanupResolvedPaths,
  runtime: RuntimeEnv,
  opts?: StateRemovalOptions,
): Promise<boolean> {
  const requestedStateDir = path.resolve(cleanup.stateDir);
  const preserveDefaultWorkspaces = opts?.preserveDefaultWorkspaces === true;
  const resetLoginItems = async () => {
    if (process.platform !== "win32" || opts?.preserveInstallation !== "cli") {
      return [];
    }
    const env = { ...(cleanup.env ?? process.env), OPENCLAW_STATE_DIR: requestedStateDir };
    const scriptPath = resolveTaskScriptPath(env);
    if (!isPathInside(requestedStateDir, scriptPath)) {
      return [];
    }
    const entries = await managedGatewayStartupEntries(env, scriptPath);
    if (!entries) {
      throw new Error(
        "OpenClaw couldn’t verify the Windows login item. Check the Gateway launcher in your Startup folder before resetting.",
      );
    }
    return entries;
  };
  if (opts?.dryRun) {
    const stateDir = resolveIdentityPathViaExistingAncestorSync(requestedStateDir);
    const stateEntry = await captureCleanupPath(stateDir);
    const workspaces = await resolveStateCleanupWorkspaces(stateDir, cleanup, opts);
    const preservePaths = workspaces.subtrees.filter((entry) =>
      isCleanupEntryInside(stateDir, entry),
    );
    const preserveEntries = workspaces.entries.filter((entry) =>
      isCleanupEntryInside(stateDir, entry),
    );
    const selected = await resolveSelectedStateEntries(
      cleanup,
      stateDir,
      workspaces.subtrees,
      workspaces.entries,
      [],
      workspaces.requiresConfigForRetry,
    );
    await assertSelectedCleanupEntriesCurrent(selected);
    await assertWorkspaceDependencies(
      workspaces,
      stateCleanupRemovalFootprints(stateEntry, preservePaths, selected),
      selected,
    );
    await resolveCleanupRelease(stateDir, preservePaths, [], opts.workspaceCleanup);
    const legacyFailures = preserveDefaultWorkspaces
      ? await removePreservedWorkspaceState(workspaces.workspaceTargets, stateDir, runtime, true, {
          env: cleanup.env,
        })
      : [];
    if (opts.removeCompletionHooks) {
      for (const profilePath of await removeCompletionRegistrations({
        stateDirs: [...new Set([requestedStateDir, stateDir])],
        preservePaths: [...new Set([...preservePaths, ...workspaces.configuredTargets])],
        dryRun: true,
        env: cleanup.env,
      })) {
        runtime.log(
          terminalText`[dry-run] remove completion registration from ${shortenHomeInString(profilePath)}`,
        );
      }
    }
    for (const file of await resetLoginItems()) {
      runtime.log(terminalText`[dry-run] remove Windows login item ${shortenHomeInString(file)}`);
    }
    const stateRemoval = await removePathPreserving(
      preservePaths.length > 0 || preserveEntries.length > 0 ? stateDir : cleanup.stateDir,
      preservePaths,
      runtime,
      { dryRun: true, label: cleanup.stateDir, preserveEntries, env: cleanup.env },
    );
    await removeSelectedStateEntries(selected, cleanup, runtime, true, () => {});
    return stateRemoval.ok && legacyFailures.length === 0 && !selected.retainedConfigDependencies;
  }
  if (isUnsafeRemovalTarget(requestedStateDir, cleanup.env)) {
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
    if (isUnsafeRemovalTarget(stateDir, cleanup.env)) {
      throw new Error(`Refusing to remove unsafe path: ${shortenHomeInString(stateDir)}`);
    }
    const stateEntry = await captureCleanupPath(stateDir);
    const lockPaths = await resolveStateCleanupLockPaths(lock);
    const lockDirs = [...new Set(lockPaths.map((lockPath) => path.dirname(lockPath)))];
    lock.assertCurrent();
    const databasePath = resolveOpenClawStateSqlitePath({
      ...(cleanup.env ?? process.env),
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
    const workspaces = await resolveStateCleanupWorkspaces(stateDir, cleanup, opts);
    const preservePaths = workspaces.subtrees.filter((entry) =>
      isCleanupEntryInside(stateDir, entry),
    );
    const preserveEntries = workspaces.entries.filter((entry) =>
      isCleanupEntryInside(stateDir, entry),
    );
    const selected = await resolveSelectedStateEntries(
      cleanup,
      stateDir,
      workspaces.subtrees,
      workspaces.entries,
      lockPaths,
      workspaces.requiresConfigForRetry,
    );
    const removals = stateCleanupRemovalFootprints(stateEntry, preservePaths, selected);
    await assertSelectedCleanupEntriesCurrent(selected);
    await assertWorkspaceDependencies(workspaces, removals, selected);
    const overlappingPreservePath = preservePaths.find((target) =>
      lockDirs.some(
        (lockDir) => isCleanupEntryInside(lockDir, target) || isCleanupEntryInside(target, lockDir),
      ),
    );
    if (overlappingPreservePath) {
      throw new Error(
        `Cannot remove OpenClaw state while preserving ${shortenHomeInString(overlappingPreservePath)} because it overlaps the active state lock. Move the workspace outside the lock directory and retry.`,
      );
    }
    const workspaceCleanup = opts?.workspaceCleanup;
    const installation = await resolveCleanupRelease(
      stateDir,
      preservePaths,
      lockPaths,
      workspaceCleanup,
    );
    const deferred = installation?.release;
    const releaseWorkspaces =
      installation && workspaceCleanup
        ? await planReleaseWorkspaces(
            workspaceCleanup.dirs,
            stateDir,
            lockPaths,
            installation.retained ? undefined : installation.release.entry,
            cleanup.env,
          )
        : undefined;
    let legacyFailures: string[] = [];
    if (preserveDefaultWorkspaces) {
      // The same discovered identities own preservation and legacy cleanup;
      // using only the vanished config roster would leave blocking claims.
      legacyFailures = await lock.run(() =>
        removePreservedWorkspaceState(workspaces.workspaceTargets, stateDir, runtime, false, {
          env: cleanup.env,
          assertCurrent: () => admission.assertCurrent(),
        }),
      );
    }
    await assertSelectedCleanupEntriesCurrent(selected);
    admission.assertCurrent();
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
        env: cleanup.env,
      })) {
        runtime.log(
          terminalText`Removed completion registration from ${shortenHomeInString(profilePath)}`,
        );
      }
    }
    for (const file of await resetLoginItems()) {
      admission.assertCurrent();
      await fs.unlink(file);
    }
    await retireFileLogForStateRemoval(requestedStateDir, stateDir);
    await assertSelectedCleanupEntriesCurrent(selected);
    await assertWorkspaceDependencies(workspaces, removals, selected);
    const protectedPaths = [...preservePaths, ...lockPaths];
    admission.assertCurrent();
    const stateRemoval = await removePathPreserving(
      stateDir,
      deferred ? [...protectedPaths, deferred.entry] : protectedPaths,
      runtime,
      { label: cleanup.stateDir, preserveEntries, env: cleanup.env },
    );
    if (!stateRemoval.ok) {
      throw new Error("Failed to remove non-preserved OpenClaw state while ownership was held.");
    }

    await assertWorkspaceDependencies(workspaces, removals, selected);
    removalAdmission.assertCurrent();
    await removeSelectedStateEntries(selected, cleanup, runtime, false, lock.assertCurrent);
    if (deferred && workspaceCleanup && releaseWorkspaces) {
      removalAdmission.assertCurrent();
      const failures = await lock.run(() =>
        removeWorkspaceEntries(
          workspaceCleanup.dirs,
          runtime,
          { env: cleanup.env, releaseWorkspaces },
          lock,
        ),
      );
      await assertSelectedCleanupEntryCurrent(deferred);
      removalAdmission.assertCurrent();
      const result = await removePathPreserving(deferred.entry, protectedPaths, runtime, {
        preserveEntries,
        env: cleanup.env,
      });
      workspaceCleanup.complete([
        ...failures,
        ...(await releaseWorkspaces.settle(runtime, lock.assertCurrent)),
      ]);
      if (!result.ok) {
        throw new Error("Failed to remove the update installation after workspace cleanup.");
      }
    }
    const preservesState = preservePaths.length > 0 || preserveEntries.length > 0;
    if (!preservesState) {
      removalAdmission.assertCurrent();
      await removeStateDirectoryAlias(requestedStateDir, stateDir, lock.assertCurrent);
    }

    removalAdmission.assertCurrent();
    await releaseLock();
    await removeEmptyStateAncestors(directories, preservePaths, preserveEntries);
    const remainingLockPaths = await Promise.all(
      [
        ...lockPaths,
        ...lockDirs.filter(
          (lockDir) =>
            isCleanupEntryInside(stateDir, lockDir) && !preserveEntries.includes(lockDir),
        ),
      ].map(pathExists),
    );
    const newStateOperationStarted =
      remainingLockPaths.some(Boolean) || (!preservesState && (await pathExists(stateDir)));
    if (newStateOperationStarted) {
      throw stateCleanupInterrupted();
    }
    if (releaseWorkspaces) {
      await releaseWorkspaces.finish(preservePaths, preserveEntries);
    }
    return legacyFailures.length === 0 && !selected.retainedConfigDependencies;
  } finally {
    try {
      releaseRemovalAdmission();
    } finally {
      await releaseLock();
    }
  }
}

async function planReleaseWorkspaces(
  dirs: readonly string[],
  stateDir: string,
  lockPaths: readonly string[],
  sweepDir: string | undefined,
  env?: NodeJS.ProcessEnv,
) {
  const targets = await Promise.allSettled(
    dirs.map(async (workspace) => {
      const target = await captureCleanupPath(workspace);
      if (isUnsafeRemovalTarget(workspace, env) || isUnsafeRemovalTarget(target.entry, env)) {
        throw new Error("Cannot remove an unsafe workspace path.");
      }
      const containsState =
        target.stat?.isDirectory() && isCleanupEntryInside(target.entry, stateDir);
      for (const protectedPath of lockPaths) {
        if (containsState && isCleanupEntryInside(stateDir, protectedPath)) {
          continue;
        }
        if (
          target.stat &&
          (isCleanupEntryInside(target.entry, protectedPath) ||
            isCleanupEntryInside(protectedPath, target.entry))
        ) {
          throw new Error("Cannot remove a workspace that overlaps the active state lock.");
        }
      }
      const ancestors = containsState
        ? await captureStateCleanupAncestors([path.dirname(stateDir)], target.entry)
        : [];
      return { target, ancestors, preserve: containsState ? [stateDir] : [] };
    }),
  );
  const claims: {
    owner: string;
    plan: Awaited<ReturnType<typeof prepareLegacyWorkspaceStateReset>>;
  }[] = [];
  let ancestors: CleanupDirectoryIdentity[] = [];
  async function checkWorkspace(index: number) {
    const workspace = dirs[index]!;
    const planned = targets[index]!;
    if (sweepDir) {
      const parents = await collectCleanupPathDependencies([path.dirname(workspace)]);
      const throughRelease = parents.entries.some(({ entry }) =>
        isCleanupEntryInside(sweepDir, entry),
      );
      const target = planned.status === "fulfilled" ? planned.value.target : undefined;
      const insideRelease = target && isCleanupEntryInside(sweepDir, target.entry);
      if (throughRelease || insideRelease) {
        const owner = insideRelease ? target.entry : workspace;
        for (const name of new Set([workspace, owner])) {
          const plan = await prepareLegacyWorkspaceStateReset(name, {
            stateDir,
            env,
            scope: "claims",
          });
          claims.push({ owner, plan });
        }
        return undefined;
      }
    }
    if (planned.status === "rejected") {
      if (!(await lstatIfExists(workspace, "ENOENT"))) {
        return undefined;
      }
      throw planned.reason;
    }
    const { target, ancestors: chain, preserve } = planned.value;
    const current = await captureCleanupPath(target.requested);
    if (current.stat) {
      assertSameCleanupEntry(target, current);
      if (chain.length > ancestors.length) {
        ancestors = chain;
      }
    }
    return {
      entry: target.entry,
      preserve,
      skipRemoval: !current.stat,
      scope: target.stat?.isSymbolicLink() ? ("alias" as const) : ("workspace" as const),
    };
  }
  return {
    checkWorkspace,
    async settle(runtime: RuntimeEnv, assertCurrent: () => void) {
      const failures: string[] = [];
      for (const { owner, plan } of claims) {
        if ((await existingPaths([owner])).length) {
          failures.push(owner);
          continue;
        }
        const result = await applyLegacyWorkspaceReset(
          { kind: "legacy-reset", plan },
          assertCurrent,
        );
        for (const warning of result.warnings) {
          runtime.error(
            `Could not ${warning.action} retired workspace state at ${warning.sourcePath}: ${warning.error}`,
          );
          failures.push(owner);
        }
      }
      return failures;
    },
    finish: (paths: readonly string[], entries: readonly string[]) =>
      removeEmptyStateAncestors(ancestors, paths, entries),
  };
}

type WorkspaceRemovalOptions = {
  releaseWorkspaces?: Awaited<ReturnType<typeof planReleaseWorkspaces>>;
  dryRun?: boolean;
  preserveWorkspace?: boolean;
  removeStateRows?: boolean;
  removeWorkspace?: (workspace: string) => Promise<boolean>;
  retainedState?: RetainedWorkspaceState;
  env?: NodeJS.ProcessEnv;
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
  legacyContext?: {
    stateDir: string;
    stateDirOnly: ReadonlySet<string>;
    assertCurrent?: () => void;
  },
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
    (workspaceDirs.some((workspace) => isUnsafeRemovalTarget(workspace, opts?.env)) ||
      plan.workspaces.some(({ entry }) => isUnsafeRemovalTarget(entry, opts?.env)))
  ) {
    throw new Error(
      "Cannot remove an unsafe workspace path. Choose a dedicated workspace directory.",
    );
  }
  for (const warning of plan?.warnings ?? []) {
    runtime.log(`Resource inventory: ${warning}`);
  }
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
    stateDirOnly = legacyContext?.stateDirOnly.has(workspace) ?? false,
  ) => {
    const legacyLabel = `${workspace} (retired workspace state)`;
    const stateLabel = `${workspace} (workspace state)`;
    return {
      removalEntries,
      legacyLabel,
      stateLabel,
      legacyPlan: await attempt(legacyLabel, () =>
        prepareLegacyWorkspaceStateReset(workspace, {
          stateDir:
            legacyContext?.stateDir ?? opts?.retainedState?.stateDir ?? resolveStateDir(opts?.env),
          stateDirOnly,
          env: opts?.env,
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
          workspace.stateDirOnly,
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
    const release = opts?.releaseWorkspaces;
    const removal = release
      ? await attempt(workspace, () => release.checkWorkspace(index))
      : { entry, preserve: [], skipRemoval: false, scope: undefined };
    if (!removal) {
      continue;
    }
    const metadata = plannedMetadata?.filter(
      (candidate) =>
        candidate.removalEntries.includes(entry) &&
        !candidate.removalEntries.some((owner) => successfulRemovals.has(owner)),
    ) ?? [await prepareMetadata(workspace, [entry], removal.scope)];
    if (index > 0) {
      await plan?.assertCurrent(prepared, opts?.dryRun ? undefined : successfulRemovals);
    }
    const result =
      opts?.preserveWorkspace || removal.skipRemoval
        ? { ok: true }
        : opts?.removeWorkspace
          ? { ok: (await attempt(workspace, () => opts.removeWorkspace!(entry))) === true }
          : await removePathPreserving(removal.entry, removal.preserve, runtime, {
              dryRun: opts?.dryRun,
              label: workspace,
              env: opts?.env,
            });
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
            assertCurrent: legacyContext?.assertCurrent ?? lock?.assertCurrent,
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

async function removePreservedWorkspaceState(
  workspaceTargets: readonly { path: string; stateDirOnly: boolean }[],
  stateDir: string,
  runtime: RuntimeEnv,
  dryRun: boolean,
  options?: { assertCurrent?: () => void; env?: NodeJS.ProcessEnv },
): Promise<string[]> {
  return removeWorkspaceEntries(
    workspaceTargets.map(({ path: workspacePath }) => workspacePath),
    runtime,
    { dryRun, preserveWorkspace: true, env: options?.env },
    undefined,
    {
      stateDir,
      stateDirOnly: new Set(
        workspaceTargets
          .filter((target) => target.stateDirOnly)
          .map(({ path: workspacePath }) => workspacePath),
      ),
      assertCurrent: options?.assertCurrent,
    },
  );
}

export async function removeAgentSessions(
  cleanup: AgentSessionCleanup,
  runtime: RuntimeEnv,
): Promise<void> {
  await withStateCleanupOwnership(cleanup, false, async () => {
    const sessions = await prepareAgentSessionCleanup(cleanup.cfg, cleanup.env);
    await removeAgentSessionStores(sessions, runtime, false);
  });
}

async function assertCredentialsPreserveResetData(
  credentials: CleanupPathEntry,
  workspaces: readonly string[],
  databases: readonly string[],
  registryAvailable: boolean,
) {
  const retained = await existingPaths([
    ...new Set([...workspaces, ...databases.flatMap(resolveSqliteDatabaseFilePaths)]),
  ]);
  const dependencies = await collectCleanupPathDependencies(retained);
  if (
    dependencies.entries.some(({ entry }) => isCleanupEntryInside(credentials.entry, entry)) ||
    dependencies.inputs.some(({ links }) =>
      links.some(
        (link) => link.kind === "unlisted" && cleanupEntryMayRemoveUnlistedLink(credentials, link),
      ),
    )
  ) {
    throw new Error(
      `Cannot remove credentials at ${shortenHomeInString(credentials.requested)} because a workspace or database depends on this path. Check OPENCLAW_OAUTH_DIR and select a separate credentials directory before retrying.`,
    );
  }
  if (!registryAvailable) {
    const suffixes = resolveSqliteDatabaseFilePaths(".sqlite");
    const possibleDatabase = (name: string) =>
      suffixes.some((suffix) => name.toLowerCase().endsWith(suffix));
    const conflict = credentials.stat?.isDirectory()
      ? (await listDirectoryTreeStrict(credentials.entry)).some(
          ({ dirent }) => dirent.isFile() && possibleDatabase(dirent.name),
        )
      : credentials.stat?.isFile() && possibleDatabase(credentials.entry);
    if (conflict) {
      throw new Error(
        "Cannot verify which agent databases to keep because the registry is unavailable. Check OPENCLAW_OAUTH_DIR and select a credentials directory without SQLite files before retrying.",
      );
    }
  }
}

export async function removeConfigCredentialsAndSessions(
  cleanup: AgentSessionCleanup & { oauthDir: string; workspaceDirs: readonly string[] },
  runtime: RuntimeEnv,
  options: {
    dryRun: boolean;
    skipped: readonly IncompatibleOpenClawDatabase[];
    agentDatabasePaths: readonly string[];
    registryAvailable: boolean;
  },
): Promise<boolean> {
  const { dryRun, skipped, agentDatabasePaths, registryAvailable } = options;
  return withStateCleanupOwnership(cleanup, dryRun, async (lock) => {
    const lockPaths = lock ? await resolveStateCleanupLockPaths(lock) : [];
    let removed = true;
    const skippedPaths = skipped.map((db) => db.path);
    const credentials = await resolveLinkedCleanupEntry(cleanup.oauthDir, []);
    let sessions;
    if (credentials) {
      if (isUnsafeRemovalTarget(credentials.entry, cleanup.env)) {
        throw new Error(`Refusing to remove unsafe path: ${shortenHomeInString(cleanup.oauthDir)}`);
      }
      sessions = await prepareAgentSessionCleanup(cleanup.cfg, cleanup.env);
      await assertCredentialsPreserveResetData(
        credentials,
        cleanup.workspaceDirs,
        [
          resolveOpenClawStateSqlitePath(cleanup.env),
          ...agentDatabasePaths,
          ...sessions.candidates.map((candidate) => candidate.path),
          ...(sessions.recoveryExclusions?.databasePaths ?? []),
          ...skippedPaths,
        ],
        registryAvailable,
      );
    }
    if (!skipped.some((db) => db.kind === "state")) {
      try {
        sessions ??= await prepareAgentSessionCleanup(cleanup.cfg, cleanup.env);
        await removeAgentSessionStores(sessions, runtime, dryRun, skippedPaths);
      } catch (error) {
        runtime.error(`Failed to reset session history: ${String(error)}`);
        removed = false;
      }
    }
    for (const target of new Set([cleanup.configPath, cleanup.oauthDir])) {
      let entry = target;
      if (lock) {
        try {
          if (target === cleanup.oauthDir) {
            if (!credentials) {
              runtime.log(`Not found: ${shortenHomeInString(target)}`);
              continue;
            }
            await assertSelectedCleanupEntryCurrent(credentials);
            assertCleanupEntryOutsideLocks(credentials.entry, target, lockPaths);
            entry = credentials.entry;
          } else {
            entry = (await resolveLinkedCleanupEntry(target, lockPaths))?.entry ?? target;
          }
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
      const result = await removePath(entry, runtime, {
        dryRun,
        label: target,
        env: cleanup.env,
        configFile: target === cleanup.configPath,
      });
      removed &&= result.ok;
    }
    return removed;
  });
}
