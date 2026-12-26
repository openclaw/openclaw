import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { root, type Root } from "@openclaw/fs-safe/root";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import { resolveConfigPath, resolveOAuthDir } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { withFileLock } from "../../infra/file-lock.js";
import { resolveUserPath } from "../../infra/home-dir.js";
import { tryResolvePathCaseInsensitive } from "../../infra/path-case.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  listAgentIds,
  resolveAgentWorkspaceDir,
  resolveEffectiveAgentDir,
} from "../agent-scope-config.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import {
  LEGACY_WORKSPACE_STATE_CURRENT_FILENAME,
  WORKSPACE_DOCTOR_CLAIM_SUFFIX,
} from "../workspace-legacy-state.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import {
  createSandboxHostPathIdentityReader,
  getSandboxHostIdentityKey,
  getSandboxHostPathPolicyKey,
  isSandboxHostPathInside,
  normalizeSandboxHostPath,
  readSandboxHostPathIdentity,
  sameSandboxHostPath,
  resolveSandboxHostPathViaExistingAncestor,
} from "./host-paths.js";
import { captureSandboxWorkspaceRuntimeAdmission } from "./registry-currentness.js";
import { waitForSandboxWorkspaceActivation } from "./registry-lifecycle.js";
import {
  readBrowserRegistry,
  readRegistry,
  readSharedWorkspaceFilesMigration,
  type SandboxRegistryEntry,
  writeSharedWorkspaceFilesMigration,
} from "./registry.js";
import type { SharedWorkspaceFilesMigration } from "./shared-workspace-migration.types.js";
import { captureSharedWorkspaceProgress } from "./shared-workspace-progress.js";
import { resolveSandboxWorkspaceDir } from "./shared.js";
import type { SandboxConfig } from "./types.js";

const log = createSubsystemLogger("sandbox");
const managedLeaf = /^(?:workspace-[a-f0-9]{32}|[a-z0-9._-]{1,32}-[a-f0-9]{8})$/iu;

function defaultWorkspaceRoot(stateDir: string): string {
  return normalizeSandboxHostPath(
    path.join(resolveSandboxHostPathViaExistingAncestor(stateDir), "sandboxes"),
  );
}

async function readMountPoints(): Promise<Set<string> | null> {
  if (process.platform !== "linux") {
    return new Set();
  }
  try {
    if ((await fs.statfs("/proc/self/mountinfo")).type !== 0x9fa0) {
      return null;
    }
    const mounts = await fs.readFile("/proc/self/mountinfo", "utf8");
    if (!mounts.trim()) {
      return null;
    }
    return new Set(
      mounts.split("\n").flatMap((line) => {
        const mountPoint = line.split(" ")[4];
        return mountPoint ? [decodeMountInfoPath(mountPoint)] : [];
      }),
    );
  } catch {
    return null;
  }
}

async function isSeparateMount(
  parent: string,
  directory: string,
  mountPoints: Set<string> | null,
): Promise<boolean> {
  const [parentIdentity, identity] = await Promise.all([
    readSandboxHostPathIdentity(parent),
    readSandboxHostPathIdentity(directory),
  ]);
  return Boolean(
    identity &&
    (!parentIdentity ||
      parentIdentity.dev !== identity.dev ||
      !mountPoints ||
      mountPoints.has(resolveSandboxHostPathViaExistingAncestor(directory))),
  );
}

async function isDefaultWorkspaceRoot(
  rootDir: string,
  stateDir: string,
  mountPoints?: Set<string> | null,
): Promise<boolean> {
  const expected = defaultWorkspaceRoot(stateDir);
  const identity = await fs.lstat(expected).catch((error: unknown) => {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  });
  if (!identity?.isDirectory() || !(await sameSandboxHostPath(rootDir, expected))) {
    return false;
  }
  const mounts = mountPoints === undefined ? await readMountPoints() : mountPoints;
  const stateRoot = resolveSandboxHostPathViaExistingAncestor(stateDir);
  const expectedRoot = resolveSandboxHostPathViaExistingAncestor(expected);
  return (
    !(await isSeparateMount(stateRoot, expectedRoot, mounts)) &&
    (rootDir === expectedRoot || !(await isSeparateMount(stateRoot, rootDir, mounts)))
  );
}

function isRetainedEntryError(error: unknown): boolean {
  return ["already-exists", "EEXIST", "hardlink", "EXDEV", "EBUSY"].some((code) =>
    hasErrnoCode(error, code),
  );
}

function isDirectoryAccessError(error: unknown): boolean {
  return ["helper-unavailable", "permission-denied", "permission-unverified"].some((code) =>
    hasErrnoCode(error, code),
  );
}

function isDirectoryListingError(error: unknown): boolean {
  return (
    isDirectoryAccessError(error) ||
    ["invalid-path", "EACCES", "EPERM"].some((code) => hasErrnoCode(error, code))
  );
}

function migrationTarget(rootDir: string, workspaceDir: string) {
  const key =
    "sandbox-shared-files-v1:" +
    createHash("sha256")
      .update(
        JSON.stringify([normalizeSandboxHostPath(rootDir), normalizeSandboxHostPath(workspaceDir)]),
      )
      .digest("hex");
  return { key, rootDir, workspaceDir };
}

function retainedRootWarning(rootDir: string, workspaceDir: string): string {
  return `Your existing workspace files remain at ${rootDir}. Recover any files needed by shared sandboxes into ${workspaceDir}.`;
}

export async function readSharedWorkspaceFilePreparation(
  params: { rootDir: string; workspaceDir: string },
  runtime?: { config: OpenClawConfig; cfg: SandboxConfig },
  migrations?: readonly SharedWorkspaceFilesMigration[],
): Promise<SharedWorkspaceFilesMigration | undefined> {
  const target = migrationTarget(
    resolveSandboxHostPathViaExistingAncestor(params.rootDir),
    resolveSandboxHostPathViaExistingAncestor(params.workspaceDir),
  );
  const migration = await readSharedWorkspaceFilesMigration(target, migrations, Boolean(runtime));
  if (migration?.phase !== "completed") {
    return undefined;
  }
  if (runtime && !captureSandboxWorkspaceRuntimeAdmission({ ...runtime, ...target }).verified) {
    return undefined;
  }
  return migration;
}

export async function sharedWorkspaceFilesReady(params: {
  rootDir: string;
  workspaceDir: string;
}): Promise<boolean> {
  return Boolean(await readSharedWorkspaceFilePreparation(params));
}

export function createSharedWorkspaceOriginalPathCheck(migration: SharedWorkspaceFilesMigration) {
  const key = (value: string) =>
    getSandboxHostPathPolicyKey(value)
      .normalize("NFD")
      .toLowerCase()
      .toUpperCase()
      .toLowerCase()
      .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
      .normalize("NFC");
  const parts = (value: string) =>
    path.relative(migration.rootDir, value).split(path.sep).filter(Boolean);
  const plainName = (name: string) => /^[A-Za-z0-9._-]+$/u.test(name);
  const excluded = [
    migration.workspaceDir,
    path.join(migration.rootDir, LEGACY_WORKSPACE_STATE_CURRENT_FILENAME),
    path.join(
      migration.rootDir,
      LEGACY_WORKSPACE_STATE_CURRENT_FILENAME + WORKSPACE_DOCTOR_CLAIM_SUFFIX,
    ),
    ...(migration.protectedPaths ?? []),
    ...migration.skipped.map((relative) => path.resolve(migration.rootDir, relative)),
  ].map((value) => ({ parts: parts(value), key: key(value) }));
  return async (relative: string) => {
    const original = path.resolve(migration.rootDir, relative);
    const originalKey = key(original);
    const requested = parts(original);
    const identities = new Map<string, Promise<BigIntStats | undefined>>();
    const read = (value: string) => {
      let identity = identities.get(value);
      if (!identity) {
        identity = fs.lstat(value, { bigint: true }).catch((error: unknown) => {
          if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
            return undefined;
          }
          throw error;
        });
        identities.set(value, identity);
      }
      return identity;
    };
    const aliases = async (rootDir: string, retained: string[], foldedMatch: boolean) => {
      let left = rootDir;
      let right = rootDir;
      for (const [index, firstName] of retained.entries()) {
        const secondName = requested[index]!;
        left = path.join(left, firstName);
        right = path.join(right, secondName);
        const second = await read(right);
        if (!second && !foldedMatch) {
          return false;
        }
        const first = await read(left);
        if (!first || !second) {
          if (first || second) {
            return false;
          }
          const asciiCase =
            firstName !== secondName &&
            /^[ -~]+$/u.test(firstName + secondName) &&
            firstName.toLowerCase() === secondName.toLowerCase();
          return (
            !asciiCase ||
            tryResolvePathCaseInsensitive(left, { allowTemporaryProbe: false }) !== false
          );
        }
        if (
          first.ino !== 0n &&
          second.ino !== 0n &&
          (process.platform !== "win32" || (first.dev !== 0n && second.dev !== 0n)) &&
          getSandboxHostIdentityKey(first) !== getSandboxHostIdentityKey(second)
        ) {
          return false;
        }
        if (!first.isDirectory() || !second.isDirectory()) {
          return true;
        }
      }
      return true;
    };
    const comparisons: { parts: string[]; foldedMatch: boolean }[] = [];
    for (const { parts: retained, key: excludedKey } of excluded) {
      const foldedMatch = isPathInside(excludedKey, originalKey);
      if (retained[0] === ".." || path.isAbsolute(retained.join(path.sep))) {
        if (foldedMatch) {
          return false;
        }
        continue;
      }
      if (retained.length > requested.length) {
        continue;
      }
      if (retained.every((part, index) => part === requested[index])) {
        return false;
      }
      if (
        !foldedMatch &&
        process.platform !== "win32" &&
        retained.every((part, index) => plainName(part) && plainName(requested[index]!))
      ) {
        continue;
      }
      comparisons.push({ parts: retained, foldedMatch });
    }
    try {
      for (let index = 0; index < comparisons.length; index += 8) {
        const matches = await Promise.all(
          comparisons
            .slice(index, index + 8)
            .map(
              async ({ parts: retained, foldedMatch }) =>
                (await aliases(migration.rootDir, retained, foldedMatch)) ||
                (await aliases(migration.workspaceDir, retained, foldedMatch)),
            ),
        );
        if (matches.some(Boolean)) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  };
}

function fileRecoveryWarning(migration: {
  rootDir: string;
  workspaceDir: string;
  skipped: string[];
}): string | undefined {
  if (!migration.skipped.length) {
    return undefined;
  }
  return migration.skipped.includes(".")
    ? retainedRootWarning(migration.rootDir, migration.workspaceDir)
    : `OpenClaw left ${migration.skipped.length} ${migration.skipped.length === 1 ? "item" : "items"} at ${migration.rootDir}. Recover any files you need into ${migration.workspaceDir}. Retained items: ${migration.skipped.slice(0, 10).join(", ")}${migration.skipped.length > 10 ? ", and more" : ""}.`;
}

export async function sharedWorkspaceFilesRecoveryWarning(
  params: { rootDir: string; workspaceDir: string },
  migrations?: readonly SharedWorkspaceFilesMigration[],
): Promise<string | undefined> {
  const migration = await readSharedWorkspaceFilePreparation(params, undefined, migrations);
  return migration && fileRecoveryWarning(migration);
}

type RecordedWorkspace = Pick<SandboxRegistryEntry, "sessionKey" | "workspaceDir">;

async function workspaceFileExclusions(
  config: OpenClawConfig | undefined,
  workspaces: RecordedWorkspace[],
  workspaceDir: string,
  readIdentity: ReturnType<typeof createSandboxHostPathIdentityReader>,
) {
  const privateRoots = new Set<string>();
  const canonicalProtectedPaths = new Set<string>();
  for (const { sessionKey, workspaceDir: recorded } of workspaces) {
    if (recorded) {
      const canonical = resolveSandboxHostPathViaExistingAncestor(recorded);
      if (sessionKey !== "shared") {
        privateRoots.add(canonical);
      } else if (await sameSandboxHostPath(canonical, workspaceDir, readIdentity)) {
        continue;
      }
      canonicalProtectedPaths.add(canonical);
    }
  }
  if (config) {
    for (const agentId of listAgentIds(config)) {
      const checkout = resolveSandboxHostPathViaExistingAncestor(
        resolveAgentWorkspaceDir(config, agentId),
      );
      privateRoots.add(checkout);
      canonicalProtectedPaths.add(checkout);
      canonicalProtectedPaths.add(
        resolveSandboxHostPathViaExistingAncestor(
          resolveUserPath(resolveSandboxConfigForAgent(config, agentId).workspaceRoot),
        ),
      );
    }
  }
  return { privateRoots, canonicalProtectedPaths };
}

export async function protectSharedWorkspaceFiles(params: {
  config?: OpenClawConfig;
  workspaces: RecordedWorkspace[];
  waitForLock?: boolean;
  guard?: WorkspaceStateGuard;
  assertCurrent?: () => void;
}): Promise<void> {
  params.assertCurrent?.();
  const stateDir = captureOpenClawStateWorkerContext().environment.OPENCLAW_STATE_DIR;
  const rootDir = resolveSandboxHostPathViaExistingAncestor(defaultWorkspaceRoot(stateDir));
  const workspaceDir = resolveSandboxWorkspaceDir(rootDir, "shared");
  const target = migrationTarget(rootDir, workspaceDir);
  const prior = await readSharedWorkspaceFilesMigration(target);
  params.assertCurrent?.();
  if (prior && prior.phase !== "pending") {
    return;
  }
  if (!(await isDefaultWorkspaceRoot(rootDir, stateDir))) {
    return;
  }
  const readIdentity = createSandboxHostPathIdentityReader();
  const { privateRoots, canonicalProtectedPaths } = await workspaceFileExclusions(
    params.config,
    params.workspaces,
    workspaceDir,
    readIdentity,
  );
  const protectedPaths: string[] = [];
  for (const value of canonicalProtectedPaths) {
    if (
      privateRoots.has(value) &&
      (await isSandboxHostPathInside(value, rootDir, undefined, readIdentity))
    ) {
      protectedPaths.push(rootDir);
      break;
    }
    if (
      !(await sameSandboxHostPath(value, rootDir, readIdentity)) &&
      (await isSandboxHostPathInside(rootDir, value, undefined, readIdentity))
    ) {
      protectedPaths.push(value);
    }
  }
  params.assertCurrent?.();
  if (protectedPaths.every((value) => prior?.protectedPaths?.includes(value))) {
    return;
  }
  await withWorkspaceFilesLock(target, params, async () => {
    params.assertCurrent?.();
    const current = await readSharedWorkspaceFilesMigration(target);
    if (current && current.phase !== "pending") {
      return;
    }
    await writeSharedWorkspaceFilesMigration(
      {
        ...current,
        ...target,
        key: current?.key ?? target.key,
        phase: "pending",
        protectedPaths,
        skipped: [],
      },
      params.guard,
    );
  });
}

async function withWorkspaceFilesLock<T>(
  target: ReturnType<typeof migrationTarget>,
  params: { waitForLock?: boolean; assertCurrent?: () => void },
  action: () => Promise<T>,
): Promise<T> {
  const context = captureOpenClawStateWorkerContext();
  const identity = await readSandboxHostPathIdentity(target.rootDir, true);
  const key = identity
    ? `sandbox-shared-files-${identity.dev}-${identity.ino}`
    : target.key.replace(":", "-");
  return withFileLock(
    `${context.admission.databasePath}.${key}`,
    {
      retries: {
        retries: params.waitForLock === false ? 0 : 9000,
        factor: 1,
        minTimeout: 100,
        maxTimeout: 100,
      },
      assertAcquireAllowed: params.assertCurrent,
      stale: 0,
      staleRecovery: "remove-if-definitely-stale",
    },
    action,
  );
}

function sharedWorkspaceLinkTarget(relative: string, target: string): string | undefined {
  return path.isAbsolute(target) || target.split(/[\\/]/u).includes("..")
    ? undefined
    : path
        .normalize(path.join(path.dirname(relative), target))
        .split(path.sep)
        .join("/");
}

async function migrateSharedWorkspaceLink(params: {
  source: Root;
  workspaceDir: string;
  relative: string;
  target: string;
  relativeTarget: string;
  temporaryDirectory: () => Promise<string>;
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<boolean> {
  const { source, workspaceDir, relative, target, relativeTarget } = params;
  const targetPath = path.resolve(workspaceDir, relativeTarget);
  if (!isPathInside(workspaceDir, resolveSandboxHostPathViaExistingAncestor(targetPath))) {
    return false;
  }
  const existing = async (pathname: string) =>
    fs.lstat(pathname).catch((error: unknown) => {
      if (hasErrnoCode(error, "ENOENT")) {
        return undefined;
      }
      throw error;
    });
  const originalTarget = await existing(path.join(source.rootReal, relativeTarget));
  if (originalTarget || !(await existing(targetPath))?.isFile()) {
    return false;
  }
  const destinationPath = path.join(workspaceDir, relative);
  const published = await existing(destinationPath);
  if (published) {
    const parent = path.dirname(destinationPath);
    if (
      !published.isSymbolicLink() ||
      published.nlink !== 1 ||
      getSandboxHostPathPolicyKey(resolveSandboxHostPathViaExistingAncestor(parent)) !==
        getSandboxHostPathPolicyKey(parent) ||
      (await fs.readlink(destinationPath)) !== target ||
      (await fs.readlink(path.join(source.rootReal, relative))) !== target
    ) {
      return false;
    }
    await source.remove(`./${relative}`, { signal: params.signal });
    return true;
  }
  const destination = await root(workspaceDir, {
    mutationSymlinks: "reject",
    maxBytes: Number.MAX_SAFE_INTEGER,
    assertBeforeMutation: params.assertCurrent,
    allowDrvfsRenameRecovery: true,
  });
  const link = path.join(await params.temporaryDirectory(), "source");
  try {
    await fs.symlink(target, link);
  } catch (error) {
    if (process.platform === "win32" && hasErrnoCode(error, "EPERM")) {
      return false;
    }
    throw error;
  }
  try {
    await destination.copyIn(`./${relative}`, link, {
      overwrite: false,
      sourceSymlinks: "copy-link",
      signal: params.signal,
    });
    await source.remove(`./${relative}`, { signal: params.signal });
    return true;
  } finally {
    await fs.unlink(link);
  }
}

export async function migrateSharedWorkspaceFiles(params: {
  rootDir: string;
  workspaceDir: string;
  config?: OpenClawConfig;
  waitForLock?: boolean;
  guard?: WorkspaceStateGuard;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  chooseSeparateWorkspace?: (params: {
    rootDir: string;
    workspaceDir: string;
    reason: "access" | "existing" | "inventory";
  }) => Promise<"fresh" | undefined>;
}): Promise<{ recovery?: string } | undefined> {
  const context = captureOpenClawStateWorkerContext();
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
    params.guard?.assertHost?.();
    context.admission.assertCurrent();
  };
  assertCurrent();
  const rootExisted = await fs.lstat(params.rootDir).then(
    () => true,
    (error: unknown) => {
      if (hasErrnoCode(error, "ENOENT")) {
        return false;
      }
      throw error;
    },
  );
  await runWorkspaceFilesystemOperation({ kind: "mkdir", dir: params.rootDir }, params.guard);
  assertCurrent();
  const source = await root(resolveSandboxHostPathViaExistingAncestor(params.rootDir), {
    symlinks: "reject",
    assertBeforeMutation: assertCurrent,
  });
  const destinationRelative = path.relative(
    path.resolve(params.rootDir),
    path.resolve(params.workspaceDir),
  );
  const workspaceDir = path.resolve(source.rootReal, destinationRelative);
  if (source.rootReal === workspaceDir || !isPathInside(source.rootReal, workspaceDir)) {
    throw new Error("Shared workspace destination must be inside its managed root");
  }
  const filesTarget = migrationTarget(source.rootReal, workspaceDir);
  if ((await readSharedWorkspaceFilesMigration(filesTarget))?.phase === "completed") {
    await source.mkdir(destinationRelative, { mutationSymlinks: "reject" });
    return undefined;
  }
  await waitForSandboxWorkspaceActivation(context, params.signal);
  assertCurrent();
  return await withWorkspaceFilesLock(
    filesTarget,
    { waitForLock: params.waitForLock, assertCurrent },
    async () => {
      assertCurrent();
      const prior = await readSharedWorkspaceFilesMigration(filesTarget);
      if (prior && prior.phase !== "pending") {
        await source.mkdir(destinationRelative, { mutationSymlinks: "reject" });
        return undefined;
      }
      const key = prior?.key ?? filesTarget.key;
      const config = params.config ?? (await captureRuntimeConfigAsyncReader({ assertCurrent })());
      const sourceRoot = resolveSandboxHostPathViaExistingAncestor(source.rootReal);
      const readIdentity = createSandboxHostPathIdentityReader();
      const inside = (parent: string, child: string) =>
        isSandboxHostPathInside(parent, child, undefined, readIdentity);
      const stateDir = context.environment.OPENCLAW_STATE_DIR;
      const env = context.initializationEnvironment ?? process.env;
      const agentIds = listAgentIds(config);
      const gatewayData = [
        path.dirname(context.admission.databasePath),
        resolveConfigPath(env, stateDir),
        resolveOAuthDir(env, stateDir),
        path.join(stateDir, "agents"),
        ...agentIds.map((agentId) => resolveEffectiveAgentDir(config, agentId, { env, stateDir })),
      ].map(resolveSandboxHostPathViaExistingAncestor);
      const mountPoints = await readMountPoints();
      let retainRoot = !(await isDefaultWorkspaceRoot(sourceRoot, stateDir, mountPoints));
      for (const value of new Set(gatewayData)) {
        if ((await inside(workspaceDir, value)) || (await inside(value, workspaceDir))) {
          throw new Error(
            `Shared workspace ${workspaceDir} overlaps Gateway data at ${value}. Choose a separate sandbox workspaceRoot.`,
          );
        }
        if (await inside(sourceRoot, value)) {
          retainRoot = true;
        }
      }
      if (await isSeparateMount(sourceRoot, workspaceDir, mountPoints)) {
        throw new Error(
          `Shared workspace ${workspaceDir} uses a separate mount. Choose a separate sandbox workspaceRoot.`,
        );
      }
      const [containers, browsers] = await Promise.all([readRegistry(), readBrowserRegistry()]);
      const { privateRoots, canonicalProtectedPaths } = await workspaceFileExclusions(
        config,
        [...containers.entries, ...browsers.entries],
        workspaceDir,
        readIdentity,
      );
      for (const value of prior?.protectedPaths ?? []) {
        privateRoots.add(value);
        canonicalProtectedPaths.add(value);
      }
      const protectedPaths: string[] = [];
      const protectedDirectories = new Set<string>();
      const protectedFiles = new Set<string>();
      for (const value of canonicalProtectedPaths) {
        if (await inside(value, sourceRoot)) {
          retainRoot ||= privateRoots.has(value);
          continue;
        }
        if ((await inside(workspaceDir, value)) || (await inside(value, workspaceDir))) {
          throw new Error(
            `Shared workspace ${workspaceDir} overlaps another workspace at ${value}. Choose a separate sandbox workspaceRoot.`,
          );
        }
        if (retainRoot || !(await inside(sourceRoot, value))) {
          continue;
        }
        protectedPaths.push(value);
        const identity = await readSandboxHostPathIdentity(value);
        if (identity) {
          (identity.isDirectory() ? protectedDirectories : protectedFiles).add(
            getSandboxHostIdentityKey(identity),
          );
        }
      }
      if (retainRoot) {
        protectedPaths.push(sourceRoot);
      }
      const protectedIdentity = (
        kind: "directory" | "file",
        identity: { dev: bigint; ino: bigint },
      ) =>
        (kind === "directory" ? protectedDirectories : protectedFiles).has(
          getSandboxHostIdentityKey(identity),
        );
      const protectedEntry = (relative: string) =>
        relative === LEGACY_WORKSPACE_STATE_CURRENT_FILENAME ||
        relative === LEGACY_WORKSPACE_STATE_CURRENT_FILENAME + WORKSPACE_DOCTOR_CLAIM_SUFFIX ||
        isPathInside(workspaceDir, path.resolve(source.rootReal, relative)) ||
        protectedPaths.some((protectedPath) =>
          isPathInside(protectedPath, path.resolve(source.rootReal, relative)),
        );
      const managedName = (relative: string, file: boolean) =>
        relative
          .split("/")
          .slice(0, file ? -1 : undefined)
          .some((part) => managedLeaf.test(part));
      const skipped: string[] = [];
      const blocked: string[] = [];
      const links: Array<{ relative: string; target: string; relativeTarget: string }> = [];
      const ownership =
        process.platform === "darwin" && process.geteuid?.() !== 0 ? "caller-observed" : "exact";
      let linkDirectory: string | undefined;
      let finish:
        | Awaited<ReturnType<ReturnType<typeof captureSharedWorkspaceProgress>["begin"]>>
        | undefined;
      let failure: unknown;
      let destinationWasEmpty = prior?.destinationWasEmpty;
      let plannedLinks = prior?.plannedLinks ? new Map(prior.plannedLinks) : undefined;
      const directoryEmpty = async (relative: string, except?: string) => {
        try {
          for await (const entry of source.entries(relative, { signal: params.signal })) {
            if (entry.name !== except) {
              return false;
            }
          }
          return true;
        } catch (error) {
          if (isDirectoryListingError(error)) {
            return false;
          }
          throw error;
        }
      };
      const recordPending = () =>
        writeSharedWorkspaceFilesMigration(
          {
            key,
            phase: "pending",
            rootDir: source.rootReal,
            workspaceDir,
            protectedPaths,
            skipped: [],
            ...(destinationWasEmpty === undefined ? {} : { destinationWasEmpty }),
            ...(plannedLinks ? { plannedLinks: [...plannedLinks] } : {}),
          },
          params.guard,
        );
      const start = async () => {
        if (finish) {
          return;
        }
        assertCurrent();
        await recordPending();
        finish = await captureSharedWorkspaceProgress().begin(
          sourceRoot,
          "Preparing workspace files",
        );
        assertCurrent();
      };
      const confirmSeparateWorkspace = async (
        reason: "access" | "existing" | "inventory",
        message: string,
        cause?: unknown,
      ) => {
        const decision = await params.chooseSeparateWorkspace?.({
          rootDir: source.rootReal,
          workspaceDir,
          reason,
        });
        assertCurrent();
        if (decision !== "fresh") {
          throw new Error(message, { cause });
        }
      };
      const completeRetainedRoot = async (unlisted = false) => {
        const retained =
          unlisted ||
          (rootExisted && !(await directoryEmpty(".", destinationRelative).catch(() => false)));
        assertCurrent();
        await writeSharedWorkspaceFilesMigration(
          {
            key,
            phase: "completed",
            rootDir: source.rootReal,
            workspaceDir,
            protectedPaths: [sourceRoot],
            skipped: retained ? ["."] : [],
          },
          params.guard,
        );
        const recovery = retained ? retainedRootWarning(source.rootReal, workspaceDir) : undefined;
        if (recovery) {
          log.warn(recovery);
        }
        return { recovery };
      };
      try {
        let confirmed = false;
        if (rootExisted) {
          await start();
          try {
            await source.mkdir(destinationRelative, {
              accessFrom: { path: ".", exclusiveAccess: true, ownership },
            });
          } catch (cause) {
            if (!isDirectoryAccessError(cause)) {
              throw cause;
            }
            await confirmSeparateWorkspace(
              "access",
              `OpenClaw could not verify directory access. Run openclaw doctor --fix to retry or use a separate workspace. Your existing files remain at ${source.rootReal}.`,
              cause,
            );
            await source.mkdir(destinationRelative, { mutationSymlinks: "reject" });
            retainRoot = true;
            confirmed = true;
          }
        } else {
          await source.mkdir(destinationRelative, { mutationSymlinks: "reject" });
        }
        if (retainRoot) {
          if (!confirmed && !(await directoryEmpty(destinationRelative))) {
            await confirmSeparateWorkspace(
              "existing",
              `Shared workspace ${workspaceDir} already contains files. Run openclaw doctor --fix to confirm they can be shared, or choose a different sandbox workspaceRoot.`,
            );
          }
          return await completeRetainedRoot();
        }
        if (destinationWasEmpty === undefined) {
          destinationWasEmpty = await directoryEmpty(destinationRelative);
          if (finish) {
            await recordPending();
          }
        }
        const pendingFiles: string[] | undefined =
          destinationWasEmpty || plannedLinks ? undefined : [];
        const sourceIdentity = await readIdentity(sourceRoot);
        const nestedMounts = new Set(
          [...(mountPoints ?? [])].filter((mounted) => isPathInside(sourceRoot, mounted)),
        );
        const moveFile = async (relative: string) => {
          await start();
          try {
            await source.move(`./${relative}`, `./${path.join(destinationRelative, relative)}`, {
              overwrite: false,
              mutationSymlinks: "reject",
            });
          } catch (error) {
            if (!isRetainedEntryError(error)) {
              throw error;
            }
            skipped.push(relative);
          }
        };
        for await (const entry of source.walk(".", {
          symlinkPolicy: "include",
          signal: params.signal,
          onDirectoryError: "skip-and-report",
          limitBehavior: "throw",
          entryFilter: async (candidate) => {
            const relative = candidate.relativePath;
            if (
              protectedEntry(relative) ||
              blocked.some((parent) => isPathInside(parent, relative))
            ) {
              return "skip-subtree";
            }
            const kind = candidate.kind;
            const candidatePath = path.resolve(source.rootReal, relative);
            const destinationPath = path.resolve(workspaceDir, relative);
            if (
              managedName(relative, kind === "file") ||
              (nestedMounts.size > 0 &&
                (nestedMounts.has(candidatePath) ||
                  nestedMounts.has(resolveSandboxHostPathViaExistingAncestor(destinationPath))))
            ) {
              skipped.push(relative);
              return "skip-subtree";
            }
            const checkDevice = kind === "directory" && process.platform !== "linux";
            if (
              checkDevice ||
              (kind === "directory" && protectedDirectories.size) ||
              (kind === "file" && protectedFiles.size)
            ) {
              const identity = await readSandboxHostPathIdentity(candidatePath);
              if (
                identity &&
                (kind === "directory" || kind === "file") &&
                protectedIdentity(kind, identity)
              ) {
                protectedPaths.push(candidatePath);
                return "skip-subtree";
              }
              if (checkDevice) {
                const destinationIdentity = await readIdentity(destinationPath);
                if (
                  sourceIdentity &&
                  ((identity && identity.dev !== sourceIdentity.dev) ||
                    (destinationIdentity && destinationIdentity.dev !== sourceIdentity.dev))
                ) {
                  skipped.push(relative);
                  return "skip-subtree";
                }
              }
            }
            return "include";
          },
        })) {
          assertCurrent();
          const relative = entry.relativePath;
          if (entry.kind === "directory-error") {
            if (!isDirectoryListingError(entry.error)) {
              throw entry.error;
            }
            if (relative !== ".") {
              if (!skipped.includes(relative)) {
                skipped.push(relative);
              }
              continue;
            }
            await start();
            await confirmSeparateWorkspace(
              "inventory",
              `OpenClaw could not list the existing workspace files. Run openclaw doctor --fix to retry or use a separate workspace. Any remaining files stay at ${source.rootReal}.`,
              entry.error,
            );
            retainRoot = true;
            break;
          }
          if (entry.kind === "truncated") {
            throw new Error("Shared workspace migration inventory was truncated");
          }
          if (entry.kind === "other") {
            skipped.push(relative);
            continue;
          }
          try {
            if (entry.kind === "directory") {
              const existing = await fs
                .lstat(path.join(workspaceDir, relative))
                .catch((error: unknown) => {
                  if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "not-found")) {
                    return undefined;
                  }
                  throw error;
                });
              if (existing && !existing.isDirectory()) {
                blocked.push(relative);
                skipped.push(relative);
                continue;
              }
              await start();
              await source.mkdir(`./${path.join(destinationRelative, relative)}`, {
                accessFrom: {
                  path: `./${relative}`,
                  exclusiveAccess: true,
                  ownership,
                },
              });
            } else if (entry.kind === "file") {
              if (pendingFiles) {
                pendingFiles.push(relative);
              } else {
                await moveFile(relative);
              }
            } else {
              const target = await fs.readlink(path.join(source.rootReal, relative));
              const relativeTarget = sharedWorkspaceLinkTarget(relative, target);
              if (
                !relativeTarget ||
                protectedEntry(relativeTarget) ||
                managedName(relativeTarget, true)
              ) {
                skipped.push(relative);
                continue;
              }
              links.push({ relative, target, relativeTarget });
            }
          } catch (error) {
            if (
              isRetainedEntryError(error) ||
              (entry.kind === "directory" && isDirectoryAccessError(error))
            ) {
              if (entry.kind === "directory") {
                blocked.push(relative);
              }
              skipped.push(relative);
              continue;
            }
            throw error;
          }
        }
        if (retainRoot) {
          return await completeRetainedRoot(true);
        }
        if (pendingFiles) {
          plannedLinks = new Map();
          const absent = async (relative: string) =>
            fs.lstat(path.join(workspaceDir, relative)).then(
              () => false,
              (error: unknown) => {
                if (hasErrnoCode(error, "ENOENT")) {
                  return true;
                }
                if (hasErrnoCode(error, "ENOTDIR")) {
                  return false;
                }
                throw error;
              },
            );
          for (const { relative, target, relativeTarget } of links) {
            if ((await absent(relative)) && (await absent(relativeTarget))) {
              plannedLinks.set(relative, target);
            }
          }
          await recordPending();
          for (const relative of pendingFiles) {
            assertCurrent();
            await moveFile(relative);
          }
        }
        for (const { relative, target, relativeTarget } of links) {
          assertCurrent();
          await start();
          try {
            if (plannedLinks && plannedLinks.get(relative) !== target) {
              skipped.push(relative);
              continue;
            }
            const moved = await migrateSharedWorkspaceLink({
              source,
              workspaceDir,
              relative,
              target,
              relativeTarget,
              assertCurrent,
              signal: params.signal,
              temporaryDirectory: async () =>
                (linkDirectory ??= await fs.mkdtemp(
                  path.join(os.tmpdir(), "openclaw-workspace-link-"),
                )),
            });
            if (!moved) {
              skipped.push(relative);
            }
          } catch (error) {
            if (!isRetainedEntryError(error) && !hasErrnoCode(error, "helper-unavailable")) {
              throw error;
            }
            skipped.push(relative);
          }
        }
        assertCurrent();
        await writeSharedWorkspaceFilesMigration(
          {
            key,
            phase: "completed",
            rootDir: source.rootReal,
            workspaceDir,
            protectedPaths,
            skipped,
          },
          params.guard,
        );
        if (skipped.length) {
          log.warn(
            `Shared workspace migration retained ${skipped.length} entries in ${source.rootReal}; the originals remain available`,
          );
        }
        return {
          recovery: fileRecoveryWarning({
            rootDir: source.rootReal,
            workspaceDir,
            skipped,
          }),
        };
      } catch (error) {
        failure = params.signal?.aborted ? undefined : error;
        throw error;
      } finally {
        await finish?.({ error: failure });
        if (linkDirectory) {
          await fs.rm(linkDirectory, { recursive: true, force: true });
        }
      }
    },
  );
}
