import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH,
  PACKAGE_LIFECYCLE_MARKER_CONTRACT_RELATIVE_PATH,
  PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH,
} from "../../scripts/lib/package-lifecycle-marker.mjs";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { getFileLockProcessStartTime, isPidAlive } from "../shared/pid-alive.js";
import { sleep } from "../utils/sleep.js";
import { asFsSafeFileLockRoot, createFileLockManager } from "./file-lock-manager.js";
import { root } from "./fs-safe.js";
import { isPackageLifecyclePending } from "./package-lifecycle-pending.js";
import { runtimeProcessExternalPackageEntrypoints } from "./runtime-process-manifest.js";
import { resolveExternalPackageRuntimeEntrypointUrl } from "./runtime-process-url.js";
import { resolveRuntimeArgs } from "./runtime-worker-url.js";

const PACKAGE_LIFECYCLE_LOCK_RELATIVE_PATH = ".openclaw-lifecycle-lock";
const getDefaultPackageLifecycleScriptTimeoutMs = () =>
  resolveTimeoutMs("infra.package-lifecycle-script", 20 * 60_000);
const PACKAGE_LIFECYCLE_LOCK_POLL_MS = 100;
const PACKAGE_LIFECYCLE_LOCK_WAIT_GRACE_MS = 20 * 60_000;
const lifecycleLocks = createFileLockManager("openclaw.package-lifecycle");

export class PackageLifecycleOwnershipError extends Error {
  readonly packageRoot: string;

  constructor(packageRoot: string, reason: string, cause?: unknown) {
    const lockPath = path.join(packageRoot, PACKAGE_LIFECYCLE_LOCK_RELATIVE_PATH);
    super(
      `OpenClaw package lifecycle ownership is uncertain (${reason}). Preserved package: ${packageRoot}. ` +
        `Wait for its lifecycle writers to settle before retrying or recovering ${lockPath}; lock age or a dead parent alone does not establish settlement.`,
      { cause },
    );
    this.name = "PackageLifecycleOwnershipError";
    this.packageRoot = packageRoot;
  }
}

type LifecycleLockOwner = { pid: number; starttime: number };

function parseLifecycleLockOwner(raw: string): LifecycleLockOwner | null {
  try {
    const owner = asNullableRecord(JSON.parse(raw));
    return owner?.kind === "openclaw-package-lifecycle" &&
      owner.version === 1 &&
      typeof owner.pid === "number" &&
      Number.isSafeInteger(owner.pid) &&
      owner.pid > 0 &&
      typeof owner.starttime === "number" &&
      Number.isFinite(owner.starttime) &&
      owner.starttime >= 0
      ? { pid: owner.pid, starttime: owner.starttime }
      : null;
  } catch {
    return null;
  }
}

export type PackageLifecycleScript = Readonly<{
  name: "preinstall" | "postinstall";
  relativePath: string;
}>;

const PACKAGE_LIFECYCLE_SCRIPTS: readonly PackageLifecycleScript[] = [
  {
    name: "preinstall",
    relativePath: path.normalize(runtimeProcessExternalPackageEntrypoints.preinstall),
  },
  {
    name: "postinstall",
    relativePath: path.normalize(runtimeProcessExternalPackageEntrypoints.postinstall),
  },
];
function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

function resolveLifecyclePaths(packageRoot: string) {
  return {
    packageRoot,
    pending: path.join(packageRoot, PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH),
    legacyGuard: path.join(packageRoot, LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH),
    lock: path.join(packageRoot, PACKAGE_LIFECYCLE_LOCK_RELATIVE_PATH),
  };
}

type LifecycleRoot = ReturnType<typeof asFsSafeFileLockRoot>;

async function bindLifecycleRoot(packageRoot: string): Promise<LifecycleRoot | undefined> {
  try {
    return asFsSafeFileLockRoot(await root(packageRoot));
  } catch (error) {
    if (hasErrorCode(error, "not-found")) {
      return undefined;
    }
    throw new PackageLifecycleOwnershipError(packageRoot, "package root cannot be bound", error);
  }
}

async function assertLifecycleRoot(packageRoot: string, packageDirectory: LifecycleRoot) {
  try {
    await packageDirectory.resolve(".");
  } catch (error) {
    throw new PackageLifecycleOwnershipError(packageRoot, "package root cannot be verified", error);
  }
}

async function assertLifecycleAuthority(
  paths: ReturnType<typeof resolveLifecyclePaths>,
  packageDirectory: LifecycleRoot,
  lock: Awaited<ReturnType<typeof acquireLifecycleLock>>,
): Promise<void> {
  await assertLifecycleRoot(paths.packageRoot, packageDirectory);
  await assertLifecycleLockOwnership(paths.packageRoot, lock);
}

async function ensurePendingMarker(
  paths: ReturnType<typeof resolveLifecyclePaths>,
  packageDirectory: LifecycleRoot,
  lock: Awaited<ReturnType<typeof acquireLifecycleLock>>,
): Promise<void> {
  await assertLifecycleAuthority(paths, packageDirectory, lock);
  try {
    await fs.writeFile(paths.pending, "pending\n", { flag: "wx", mode: 0o644 });
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) {
      throw error;
    }
  }
}

async function acquireLifecycleLock(
  paths: ReturnType<typeof resolveLifecyclePaths>,
  scriptTimeoutMs: number,
  waitForOwner = true,
  lockRoot?: LifecycleRoot,
) {
  const waitBudgetMs =
    scriptTimeoutMs * PACKAGE_LIFECYCLE_SCRIPTS.length +
    resolveTimeoutMs(
      "infra.package-lifecycle-lock-wait-grace",
      PACKAGE_LIFECYCLE_LOCK_WAIT_GRACE_MS,
    );
  if (!Number.isFinite(scriptTimeoutMs) || scriptTimeoutMs < 0 || !Number.isFinite(waitBudgetMs)) {
    throw new RangeError("Package lifecycle script timeout must be finite and non-negative");
  }
  const waitDeadline = performance.now() + waitBudgetMs;
  while (true) {
    if (performance.now() >= waitDeadline) {
      throw new PackageLifecycleOwnershipError(paths.packageRoot, "admission wait expired");
    }
    const observation: { owner: LifecycleLockOwner | null } = { owner: null };
    try {
      return await lifecycleLocks.acquire(paths.lock, {
        lockPath: paths.lock,
        ...(lockRoot ? { lockRoot } : {}),
        staleMs: 0,
        retry: { retries: 0 },
        staleRecovery: "fail-closed",
        shouldReclaim: () => false,
        retainOnExit: true,
        payload: () => ({
          kind: "openclaw-package-lifecycle",
          version: 1,
          pid: process.pid,
          starttime: getFileLockProcessStartTime(process.pid),
        }),
        parsePayload: (raw) => {
          observation.owner = parseLifecycleLockOwner(raw);
          return observation.owner;
        },
      });
    } catch (error) {
      if (!hasErrorCode(error, "file_lock_timeout")) {
        if (lockRoot) {
          await assertLifecycleRoot(paths.packageRoot, lockRoot);
        }
        try {
          await fs.lstat(paths.lock);
        } catch (inspectionError) {
          if (hasErrorCode(inspectionError, "ENOENT")) {
            throw error;
          }
        }
        throw new PackageLifecycleOwnershipError(
          paths.packageRoot,
          "lock cannot be inspected",
          error,
        );
      }
      if (!waitForOwner) {
        throw new PackageLifecycleOwnershipError(
          paths.packageRoot,
          "lifecycle admission prevents stage disposal",
          error,
        );
      }
      const owner = observation.owner;
      if (
        !owner ||
        !isPidAlive(owner.pid) ||
        getFileLockProcessStartTime(owner.pid) !== owner.starttime
      ) {
        try {
          await fs.lstat(paths.lock);
        } catch (inspectionError) {
          if (hasErrorCode(inspectionError, "ENOENT")) {
            continue;
          }
        }
        throw new PackageLifecycleOwnershipError(
          paths.packageRoot,
          "owner cannot be verified",
          error,
        );
      }
      const remainingMs = waitDeadline - performance.now();
      if (remainingMs <= 0) {
        throw new PackageLifecycleOwnershipError(
          paths.packageRoot,
          "admission wait expired",
          error,
        );
      }
      await sleep(Math.min(PACKAGE_LIFECYCLE_LOCK_POLL_MS, remainingMs));
    }
  }
}

function runPackageLifecycleScript(
  packageRoot: string,
  script: PackageLifecycleScript,
  timeoutMs: number,
): void {
  const scriptPath = fileURLToPath(
    resolveExternalPackageRuntimeEntrypointUrl(script.name, packageRoot),
  );
  const result = spawnSync(process.execPath, [...resolveRuntimeArgs(), scriptPath], {
    cwd: packageRoot,
    env: process.env,
    stdio: "inherit",
    timeout: timeoutMs,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `OpenClaw package ${script.name} failed${result.signal ? ` with ${result.signal}` : ` with exit code ${result.status ?? "unknown"}`}`,
    );
  }
}

async function assertLifecycleLockOwnership(
  packageRoot: string,
  lock: Awaited<ReturnType<typeof acquireLifecycleLock>>,
): Promise<void> {
  try {
    if (await lock.verifyStillHeld()) {
      return;
    }
  } catch (error) {
    throw new PackageLifecycleOwnershipError(packageRoot, "ownership check failed", error);
  }
  throw new PackageLifecycleOwnershipError(packageRoot, "lock generation changed");
}

export async function discardPendingPackageLifecycle(params: {
  packageRoots: readonly string[];
  discard: () => Promise<void>;
}): Promise<void> {
  const owned: Array<{
    paths: ReturnType<typeof resolveLifecyclePaths>;
    packageDirectory: LifecycleRoot;
    lock: Awaited<ReturnType<typeof acquireLifecycleLock>>;
    retiredWork: boolean;
  }> = [];
  let failure: { error: unknown } | undefined;
  try {
    for (const packageRoot of params.packageRoots) {
      const paths = resolveLifecyclePaths(path.resolve(packageRoot));
      const packageDirectory = await bindLifecycleRoot(paths.packageRoot);
      if (!packageDirectory) {
        continue;
      }
      const lock = await acquireLifecycleLock(
        paths,
        getDefaultPackageLifecycleScriptTimeoutMs(),
        false,
      );
      owned.push({ paths, packageDirectory, lock, retiredWork: false });
    }
    for (const entry of owned) {
      for (const marker of [entry.paths.pending, entry.paths.legacyGuard]) {
        await assertLifecycleAuthority(entry.paths, entry.packageDirectory, entry.lock);
        if (await pathExists(marker)) {
          await assertLifecycleAuthority(entry.paths, entry.packageDirectory, entry.lock);
          await fs.rm(marker, { force: true });
          entry.retiredWork = true;
        }
      }
    }
    for (const { paths, packageDirectory, lock } of owned) {
      await assertLifecycleAuthority(paths, packageDirectory, lock);
    }
    await params.discard();
  } catch (error) {
    failure = { error };
    for (const entry of owned) {
      try {
        await assertLifecycleAuthority(entry.paths, entry.packageDirectory, entry.lock);
        if (entry.retiredWork) {
          await ensurePendingMarker(entry.paths, entry.packageDirectory, entry.lock);
        }
      } catch (recoveryError) {
        failure = {
          error:
            recoveryError instanceof PackageLifecycleOwnershipError
              ? recoveryError
              : new PackageLifecycleOwnershipError(
                  entry.paths.packageRoot,
                  "discarded work cannot be recovered",
                  recoveryError,
                ),
        };
      }
    }
  }
  for (const { paths, lock } of owned.toReversed()) {
    try {
      await lock.release();
    } catch (error) {
      failure = {
        error: new PackageLifecycleOwnershipError(paths.packageRoot, "lock release failed", error),
      };
    }
  }
  if (failure) {
    throw failure.error;
  }
}

export async function completePendingPackageLifecycle(params: {
  packageRoot: string;
  runScript?: (script: PackageLifecycleScript) => void | Promise<void>;
  timeoutMs?: number;
}): Promise<void> {
  const packageRoot = path.resolve(params.packageRoot);
  const scriptTimeoutMs = params.timeoutMs ?? getDefaultPackageLifecycleScriptTimeoutMs();
  const paths = resolveLifecyclePaths(packageRoot);
  const packageDirectory = await bindLifecycleRoot(packageRoot);
  if (!packageDirectory) {
    return;
  }
  if (!(await isPackageLifecyclePending(packageRoot))) {
    try {
      await fs.lstat(paths.lock);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        await assertLifecycleRoot(packageRoot, packageDirectory);
        return;
      }
      throw new PackageLifecycleOwnershipError(packageRoot, "lock cannot be inspected", error);
    }
  }

  const lock = await acquireLifecycleLock(paths, scriptTimeoutMs, true, packageDirectory);
  const assertOwnership = () => assertLifecycleAuthority(paths, packageDirectory, lock);
  let observedPendingWork = false;
  const completeWhileHeld = async () => {
    observedPendingWork = await isPackageLifecyclePending(packageRoot);
    if (!observedPendingWork) {
      await assertOwnership();
      return;
    }
    const finalizeLegacyMarker = !(await pathExists(
      path.join(packageRoot, PACKAGE_LIFECYCLE_MARKER_CONTRACT_RELATIVE_PATH),
    ));
    await ensurePendingMarker(paths, packageDirectory, lock);
    const runScript =
      params.runScript ??
      ((script) => runPackageLifecycleScript(packageRoot, script, scriptTimeoutMs));
    for (const script of PACKAGE_LIFECYCLE_SCRIPTS) {
      await assertOwnership();
      await runScript(script);
    }
    await assertOwnership();
    if (finalizeLegacyMarker) {
      await fs.rm(paths.pending, { force: true });
    }
    if (await isPackageLifecyclePending(packageRoot)) {
      throw new Error("OpenClaw package postinstall did not complete its lifecycle marker");
    }
  };
  let failure: { error: unknown } | undefined;
  try {
    await completeWhileHeld();
  } catch (error) {
    failure = { error };
  }
  try {
    await assertOwnership();
  } catch (error) {
    failure = { error };
  }
  if (failure && observedPendingWork) {
    try {
      await ensurePendingMarker(paths, packageDirectory, lock);
    } catch (error) {
      if (error instanceof PackageLifecycleOwnershipError) {
        failure = { error };
      } else {
        try {
          await assertOwnership();
        } catch (ownershipError) {
          failure = { error: ownershipError };
        }
      }
    }
  }
  try {
    await lock.release();
  } catch (error) {
    if (observedPendingWork) {
      await ensurePendingMarker(paths, packageDirectory, lock).catch(() => undefined);
    }
    throw new PackageLifecycleOwnershipError(packageRoot, "lock release failed", error);
  }
  if (failure) {
    throw failure.error;
  }
}
