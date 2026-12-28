import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerSignalExitFinalizer } from "../cli/signal-exit-barrier.js";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { PluginCaptureReclaimCandidate } from "../infra/fs-safe-copy-worker-contract.js";
import type { GatewayScheduler, GatewaySchedulerScope } from "../infra/gateway-scheduler.js";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { createSqliteLifecycleAggregateError } from "../infra/sqlite-lifecycle-errors.js";
import {
  acquireSqliteStagingToken,
  SQLITE_STAGING_TOKEN_FILES,
  type SqliteStagingToken,
} from "../infra/sqlite-staging-token.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import {
  isPluginSourceAcquisitionError,
  markPluginSourceAcquisitionError,
} from "./plugin-instance-error.js";
import type {
  PluginNativeCaptureRoot,
  PluginSourceCaptureStorage,
} from "./plugin-native-root.types.js";
import {
  pluginSourceCaptureMaintenance,
  pluginSourceCaptureOwnedRoots,
  resolvePluginSourceCaptureStorage,
} from "./plugin-source-capture-context.js";
import {
  createPluginNativeCaptureCustody,
  reclaimLegacyPluginCapture,
  type NativeCaptureMaintenance,
} from "./plugin-source-capture-native-loads.js";
import {
  compactPluginGenerationId,
  resolvePluginCaptureContentsDirectory,
  isLegacyPluginSourceCaptureName,
  mkdtempPluginCaptureSync,
  PLUGIN_SOURCE_CAPTURE_PREFIX,
  PLUGIN_SOURCE_SNAPSHOT_PREFIX,
  PLUGIN_SOURCE_SNAPSHOT_STAGING_PREFIX,
  resolvePluginSourceCaptureFallbackPrefix,
  resolvePluginSourceCaptureFallbackPrefixAsync,
  resolvePluginSourceCapturesDirectory,
} from "./plugin-source-capture-path.js";

const CAPTURE_GRACE_MS = 60 * 60 * 1_000;

type Instance = {
  storage: PluginSourceCaptureStorage;
  compactGeneration: boolean;
  references: Set<{ scheduler: GatewayScheduler | null }>;
  pendingNative: Set<string>;
  closing?: boolean;
  scheduler?: GatewayScheduler;
  cleanupScope?: GatewaySchedulerScope;
  root?: string;
  managedRoot?: string;
  redirectedGeneration?: PluginNativeCaptureRoot["redirectedGeneration"];
  token?: SqliteStagingToken;
  releaseSignalExit?: () => void;
};
const {
  instances,
  ownedRoots,
  reclaimInstance,
  reclaimPluginCaptureSweep,
  isPluginSourceCaptureRetained,
  inspectRetentionForTest,
  retainLoadedPluginSourceCapture,
  retainPluginNativeCapturePath,
  sweeps,
} = resolveGlobalSingleton(Symbol.for("openclaw.pluginSourceCaptureInstances"), () => {
  const instanceRoots = pluginSourceCaptureOwnedRoots;
  const nativeCustody = createPluginNativeCaptureCustody(instanceRoots);
  registerProcessExitCleanup(() => {
    for (const [key, instance] of instances) {
      retireInstanceForExit(key, instance);
    }
  });
  return {
    instances: new Map<string, Instance>(),
    ownedRoots: instanceRoots,
    ...nativeCustody,
    sweeps: new Map<string, Promise<void>>(),
  };
});

export {
  isPluginSourceCaptureRetained,
  retainLoadedPluginSourceCapture,
  retainPluginNativeCapturePath,
};

// The qualification fixture observes only its own canonical generation. A missing
// local instance leaves custody in another process unclassified.
export function inspectLocalPluginCaptureForTest(root: string) {
  const instance = [...instances.values()].find((candidate) => candidate.root === root);
  return {
    owned: ownedRoots.has(root),
    retained: isPluginSourceCaptureRetained(root),
    references: instance?.references.size ?? 0,
    pendingNative: instance?.pendingNative.size ?? 0,
    ...inspectRetentionForTest(root),
  };
}

function retireInstanceForExit(key: string, instance: Instance): void {
  try {
    const root = retireInstance(key, instance);
    if (root) {
      removeInstanceSync(root, instance.pendingNative);
    }
  } catch (error) {
    process.stderr.write(`Plugin source capture exit cleanup failed: ${String(error)}\n`);
  }
}

function retireInstance(key: string, instance: Instance): string | undefined {
  if (instance.root && retainLoadedPluginSourceCapture(instance.root)) {
    instance.references.clear();
    scheduleCaptureCleanup(key, instance);
    return undefined;
  }
  instance.closing = true;
  let removalRoot = instance.root;
  try {
    instance.token?.(true);
  } catch (error) {
    ignoreMissingPath(error);
    instance.token?.();
    removalRoot = undefined;
  }
  if (instance.root) {
    ownedRoots.delete(instance.root);
  }
  instance.references.clear();
  if (instances.get(key) === instance) {
    instances.delete(key);
  }
  instance.releaseSignalExit?.();
  scheduleCaptureCleanup(key, instance);
  return removalRoot;
}

function warn(error: unknown) {
  process.emitWarning(`Plugin source capture cleanup: ${String(error)}`);
}

function removeInstanceSync(root: string, pendingNative: Iterable<string> = []): void {
  if (retainLoadedPluginSourceCapture(root)) {
    return;
  }
  fs.rmSync(resolvePluginCaptureContentsDirectory(root), { recursive: true, force: true });
  for (const directory of pendingNative) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  const native = path.join(root, "native");
  if (!fs.existsSync(native) || fs.readdirSync(native).length === 0) {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function reclaimInstances(
  root: string,
  recordFailure: (error: unknown) => void,
  legacy = false,
  nativeMaintenance?: NativeCaptureMaintenance,
  admits?: (name: string) => boolean,
  collect?: (candidate: PluginCaptureReclaimCandidate) => void,
): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fsPromises.readdir(root, { withFileTypes: true });
  } catch (error) {
    ignoreMissingPath(error);
    return;
  }
  if (entries.length === 0) {
    return;
  }
  const cutoff = Date.now() - CAPTURE_GRACE_MS;
  const lstatIfPresent = (file: string) => fsPromises.lstat(file).catch(ignoreMissingPath);
  for (const entry of entries) {
    const snapshotStage =
      !legacy && !admits && entry.name.startsWith(PLUGIN_SOURCE_SNAPSHOT_STAGING_PREFIX);
    if (
      !entry.isDirectory() ||
      (entry.name.startsWith(PLUGIN_SOURCE_SNAPSHOT_PREFIX) && !snapshotStage) ||
      (legacy && !isLegacyPluginSourceCaptureName(entry.name)) ||
      (admits && !admits(entry.name))
    ) {
      continue;
    }
    const directory = path.join(root, entry.name);
    try {
      const stat = await fsPromises.lstat(directory);
      const changed = legacy
        ? Math.max(stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs)
        : stat.mtimeMs;
      if (!stat.isDirectory() || (changed > cutoff && !nativeMaintenance?.startup)) {
        continue;
      }
      const canonical = await fsPromises.realpath(directory);
      if (ownedRoots.has(canonical) || retainLoadedPluginSourceCapture(canonical)) {
        continue;
      }
      const tokenPath = path.join(canonical, SQLITE_STAGING_TOKEN_FILES[0]);
      const nativeStat = await lstatIfPresent(path.join(canonical, "native"));
      const tokenStat = await lstatIfPresent(tokenPath);
      if (legacy && tokenStat) {
        continue;
      }
      if (!tokenStat) {
        if (snapshotStage) {
          continue;
        }
        if (admits || changed > cutoff) {
          continue;
        }
        if (nativeStat) {
          continue;
        }
        const candidate: PluginCaptureReclaimCandidate = {
          directory: canonical,
          identity: { dev: stat.dev, ino: stat.ino, uid: stat.uid },
          kind: "legacy",
        };
        if (collect) {
          collect(candidate);
        } else {
          await nativeMaintenance?.assertCurrent();
          await reclaimLegacyPluginCapture(candidate);
        }
        continue;
      }
      if (collect) {
        collect({
          directory: canonical,
          identity: { dev: stat.dev, ino: stat.ino, uid: stat.uid },
          kind: "managed",
        });
      } else {
        await reclaimInstance(canonical, stat, nativeMaintenance);
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !isSqliteLockError(error)) {
        recordFailure(error);
      }
    }
  }
}

export async function hasPluginNativeCaptureCleanupCandidates(stateDir: string): Promise<boolean> {
  const fallback = resolvePluginSourceCaptureFallbackPrefix(stateDir);
  let failure: unknown;
  for (const { directory: root, admits } of [
    { directory: resolvePluginSourceCapturesDirectory(stateDir), admits: undefined },
    { directory: tmpdir(), admits: (name: string) => name.startsWith(fallback) },
  ]) {
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(root, { withFileTypes: true });
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        failure ??= error;
      }
      continue;
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        (entry.name.startsWith(PLUGIN_SOURCE_SNAPSHOT_PREFIX) &&
          (admits || !entry.name.startsWith(PLUGIN_SOURCE_SNAPSHOT_STAGING_PREFIX))) ||
        (admits && !admits(entry.name))
      ) {
        continue;
      }
      try {
        if (!ownedRoots.has(await fsPromises.realpath(path.join(root, entry.name)))) {
          return true;
        }
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          failure ??= error;
        }
      }
    }
  }
  if (failure !== undefined) {
    throw failure instanceof Error ? failure : new Error(formatErrorMessage(failure));
  }
  return false;
}

export async function hasPluginNativeCaptureReclaimCandidates(stateDir: string): Promise<boolean> {
  let found = false;
  let failure: unknown;
  const recordFailure = (error: unknown) => {
    failure ??= error;
  };
  const collect = () => {
    found = true;
  };
  await reclaimInstances(
    resolvePluginSourceCapturesDirectory(stateDir),
    recordFailure,
    false,
    undefined,
    undefined,
    collect,
  ).catch(recordFailure);
  const fallback = resolvePluginSourceCaptureFallbackPrefix(stateDir);
  await reclaimInstances(
    tmpdir(),
    recordFailure,
    false,
    undefined,
    (name) => name.startsWith(fallback),
    collect,
  ).catch(recordFailure);
  if (!found && failure !== undefined) {
    throw failure instanceof Error ? failure : new Error(formatErrorMessage(failure));
  }
  return found;
}

export async function prunePluginNativeCaptureDirectories(
  stateDir: string,
  retainedPaths: ReadonlySet<string>,
  assertCurrent: () => void | Promise<void>,
  options: { startup?: boolean; stateRoots?: readonly string[] } = {},
) {
  const removed: string[] = [];
  const warnings: string[] = [];
  await assertCurrent();
  const recordFailure = (error: unknown) => warnings.push(formatErrorMessage(error));
  const maintenance = { retainedPaths, assertCurrent, removed, ...options };
  const directory = resolvePluginSourceCapturesDirectory(stateDir);
  if (!options.stateRoots || options.stateRoots.includes(directory)) {
    await reclaimInstances(directory, recordFailure, false, maintenance).catch(recordFailure);
  }
  const fallback = resolvePluginSourceCaptureFallbackPrefix(stateDir);
  await reclaimInstances(tmpdir(), recordFailure, false, maintenance, (name) =>
    name.startsWith(fallback),
  ).catch(recordFailure);
  return { removed, warnings };
}

function sweepPluginSourceCaptureDirectories(stateDir: string): Promise<void> {
  const root = path.resolve(resolvePluginSourceCapturesDirectory(stateDir));
  let sweep = sweeps.get(root);
  if (!sweep) {
    let failures = 0;
    let firstFailure: unknown;
    const recordFailure = (error: unknown) => {
      if (failures++ === 0) {
        firstFailure = error;
      }
    };
    const candidates: PluginCaptureReclaimCandidate[] = [];
    const collect = (candidate: PluginCaptureReclaimCandidate) => candidates.push(candidate);
    sweep = reclaimInstances(root, recordFailure, false, undefined, undefined, collect)
      .catch(recordFailure)
      .then(async () => {
        const prefix = await resolvePluginSourceCaptureFallbackPrefixAsync(stateDir);
        await reclaimInstances(
          tmpdir(),
          recordFailure,
          false,
          undefined,
          (name) => name.startsWith(prefix),
          collect,
        ).catch(recordFailure);
      })
      .then(async () => {
        const visited = new Set<string>();
        for (const candidate of [path.join(stateDir, "tmp"), tmpdir()]) {
          try {
            const directory = await fsPromises.realpath(candidate);
            if (!visited.has(directory)) {
              visited.add(directory);
              await reclaimInstances(directory, recordFailure, true, undefined, undefined, collect);
            }
          } catch (error) {
            if (!hasErrnoCode(error, "ENOENT")) {
              recordFailure(error);
            }
          }
        }
      })
      .then(() => reclaimPluginCaptureSweep(candidates))
      .then((result) => {
        if (result.failures > 0) {
          firstFailure ??= result.firstFailure;
          failures += result.failures;
        }
      })
      .catch(recordFailure)
      .then(() => {
        if (failures === 0) {
          return;
        }
        warn(
          `${failures} cleanup failure(s) in ${root}; will retry. First: ${formatErrorMessage(firstFailure)}`,
        );
      })
      .finally(() => sweeps.delete(root));
    sweeps.set(root, sweep);
  }
  return sweep;
}

function createCaptureDirectory(instance: Instance, prefix: string, kind = "captures"): string {
  const { stateDir, placement } = instance.storage;
  if (instance.root) {
    const captures =
      kind === "captures"
        ? resolvePluginCaptureContentsDirectory(instance.root)
        : path.join(instance.root, kind);
    try {
      return mkdtempPluginCaptureSync(path.join(captures, prefix));
    } catch (error) {
      ignoreMissingPath(error);
      fs.mkdirSync(captures, { mode: 0o700 });
      return mkdtempPluginCaptureSync(path.join(captures, prefix));
    }
  }
  const prepare = (target: "state" | "temporary"): string => {
    let directory: string | undefined;
    let token: SqliteStagingToken | undefined;
    let managedRoot: string | undefined;
    try {
      if (target === "temporary") {
        directory = mkdtempPluginCaptureSync(
          path.join(tmpdir(), resolvePluginSourceCaptureFallbackPrefix(stateDir)),
        );
      } else {
        const parent = resolvePluginSourceCapturesDirectory(stateDir);
        fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
        const physical = fs.realpathSync.native(parent);
        // Redirected state remains valid, but neighboring files at its physical
        // destination are package inputs. Only this allocation may be excluded.
        const canonicalStateParent = resolvePluginSourceCapturesDirectory(
          fs.realpathSync.native(stateDir),
        );
        const insideState = path.relative(physical, canonicalStateParent) === "";
        const uuid = randomUUID();
        const id =
          instance.compactGeneration && insideState ? compactPluginGenerationId(uuid) : uuid;
        const candidate = path.join(physical, id);
        managedRoot = insideState ? physical : candidate;
        fs.mkdirSync(candidate, { mode: 0o700 });
        directory = candidate;
      }
      const canonical = fs.realpathSync.native(directory);
      // This private root has one token owner. Keep its lock through retirement.
      let redirectedGeneration: PluginNativeCaptureRoot["redirectedGeneration"];
      token = acquireSqliteStagingToken(canonical, "create", {
        exclusiveCreate: true,
        // A redirected parent can contain real package files. Keep the allocator's
        // own inode witnesses so a later admission can exclude precisely this child.
        onAcquired:
          target === "state" && managedRoot === canonical
            ? (directoryIdentity, tokenIdentity) => {
                redirectedGeneration = { root: canonical, directoryIdentity, tokenIdentity };
              }
            : undefined,
      });
      const captures =
        kind === "captures"
          ? resolvePluginCaptureContentsDirectory(canonical)
          : path.join(canonical, kind);
      fs.mkdirSync(captures, { mode: 0o700 });
      const capture = mkdtempPluginCaptureSync(path.join(captures, prefix));
      instance.managedRoot = managedRoot ?? (instance.compactGeneration ? canonical : undefined);
      instance.redirectedGeneration = redirectedGeneration;
      instance.root = canonical;
      instance.token = token;
      ownedRoots.add(canonical);
      return capture;
    } catch (error) {
      try {
        token?.(true);
      } catch (releaseError) {
        instance.root = directory;
        instance.token = token;
        instance.closing = true;
        if (directory) {
          ownedRoots.add(directory);
        }
        throw createSqliteLifecycleAggregateError(
          [error, releaseError],
          "Plugin source preparation cleanup failed",
          error,
        );
      }
      if (directory) {
        try {
          removeInstanceSync(directory);
        } catch (cleanupError) {
          warn(cleanupError);
        }
      }
      throw error;
    }
  };
  if (placement === "temporary") {
    return prepare("temporary");
  }
  try {
    return prepare("state");
  } catch (error) {
    if (instance.closing) {
      throw error;
    }
    warn(error);
  }
  try {
    return prepare("temporary");
  } catch (error) {
    if (!instance.compactGeneration || instance.closing || isPluginSourceAcquisitionError(error)) {
      throw error;
    }
    let guidance = "Check the Gateway state directory and configured TEMP, then retry.";
    if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
      guidance =
        "The configured TEMP directory denied the write. Select a writable TEMP directory for the Gateway and retry.";
    } else if (hasErrnoCode(error, "ENOSPC") || hasErrnoCode(error, "EDQUOT")) {
      guidance =
        "The configured TEMP volume has no available space or quota. Free space or select another TEMP volume and retry.";
    }
    throw markPluginSourceAcquisitionError(
      new Error(`Cannot allocate Windows plugin capture storage. ${guidance}`, { cause: error }),
    );
  }
}

function scheduleCaptureCleanup(key: string, instance: Instance): void {
  const scheduler =
    [...instance.references].findLast(
      (reference) => reference.scheduler && !reference.scheduler.signal.aborted,
    )?.scheduler ?? undefined;
  if (instance.scheduler === scheduler) {
    return;
  }
  instance.scheduler = scheduler;
  instance.cleanupScope?.beginClose();
  instance.cleanupScope = undefined;
  if (!scheduler || instance.storage.placement === "temporary") {
    return;
  }
  const scope = scheduler.scope();
  instance.cleanupScope = scope;
  scope.signal.addEventListener("abort", () => scheduleCaptureCleanup(key, instance), {
    once: true,
  });
  runInDetachedAsyncContext(() =>
    scope.schedule({
      id: `plugin-source-captures:${key}`,
      delayMs: CAPTURE_GRACE_MS,
      everyMs: CAPTURE_GRACE_MS,
      run: () => sweepPluginSourceCaptureDirectories(instance.storage.stateDir),
    }),
  );
}

export function retainPluginSourceCaptureInstance(
  stateDir?: string,
  placement?: PluginSourceCaptureStorage["placement"],
  purpose: "source" | "native" | "compact-generation" = "source",
) {
  const updateTmp = process.env.TMPDIR?.trim();
  const storage = resolvePluginSourceCaptureStorage(
    stateDir,
    purpose !== "native" &&
      process.env.OPENCLAW_UPDATE_IN_PROGRESS === "1" &&
      updateTmp &&
      path.isAbsolute(updateTmp)
      ? "temporary"
      : placement,
  );
  // Generation packages need a short state-owned path on Windows. Native admissions
  // keep their durable owner even when both resource types open concurrently.
  const compactGeneration = purpose === "compact-generation";
  const key = JSON.stringify(
    compactGeneration
      ? [storage.stateDir, storage.placement, purpose]
      : [storage.stateDir, storage.placement],
  );
  const maintenance = pluginSourceCaptureMaintenance.getStore();
  const scheduler = maintenance?.scheduler;
  scheduler?.signal.throwIfAborted();
  let instance = instances.get(key);
  if (instance?.closing) {
    throw new Error(
      "Plugin source instance cleanup is incomplete; retry cleanup before creating captures",
    );
  }
  if (!instance) {
    instance = { storage, compactGeneration, references: new Set(), pendingNative: new Set() };
    instances.set(key, instance);
    const created = instance;
    created.releaseSignalExit = registerSignalExitFinalizer(async () =>
      retireInstanceForExit(key, created),
    );
    if (storage.placement === "state") {
      if (maintenance) {
        void maintenance.run(() => sweepPluginSourceCaptureDirectories(storage.stateDir));
      } else {
        void sweepPluginSourceCaptureDirectories(storage.stateDir);
      }
    }
  }
  const reference: { scheduler: GatewayScheduler | null } = { scheduler: scheduler ?? null };
  instance.references.add(reference);
  scheduleCaptureCleanup(key, instance);
  const retained = instance;
  let released = false;
  const retire = () => {
    if (released) {
      return undefined;
    }
    if (retained.references.size > 1) {
      retained.references.delete(reference);
      scheduleCaptureCleanup(key, retained);
      released = true;
      return undefined;
    }
    const root = retireInstance(key, retained);
    released = true;
    return root;
  };
  return {
    startMaintenance(ownerScheduler: GatewayScheduler) {
      if (released || retained.closing) {
        throw new Error("Plugin source instance has been released");
      }
      ownerScheduler.signal.throwIfAborted();
      reference.scheduler = ownerScheduler;
      scheduleCaptureCleanup(key, retained);
      return storage.placement === "temporary"
        ? Promise.resolve()
        : sweepPluginSourceCaptureDirectories(storage.stateDir);
    },
    get managedRoot() {
      return retained.managedRoot;
    },
    createDirectory(prefix = PLUGIN_SOURCE_CAPTURE_PREFIX) {
      if (released || retained.closing) {
        throw new Error("Plugin source instance has been released");
      }
      return createCaptureDirectory(retained, prefix);
    },
    createNativeDirectory() {
      if (released || retained.closing) {
        throw new Error("Plugin source instance has been released");
      }
      const directory = createCaptureDirectory(retained, "admission-", "native");
      retained.pendingNative.add(directory);
      return {
        directory,
        generationRoot: retained.root!,
        redirectedGeneration: retained.redirectedGeneration,
        commit: () => retained.pendingNative.delete(directory),
      };
    },
    release() {
      const root = retire();
      if (root) {
        removeInstanceSync(root, retained.pendingNative);
      }
    },
    async releaseAsync() {
      const scope = retained.cleanupScope;
      const root = retire();
      if (scope !== retained.cleanupScope) {
        await scope?.stop();
      }
      if (retained.references.size === 0) {
        await sweeps.get(path.resolve(resolvePluginSourceCapturesDirectory(storage.stateDir)));
      }
      if (root) {
        try {
          await fsPromises.rm(resolvePluginCaptureContentsDirectory(root), {
            recursive: true,
            force: true,
          });
          for (const directory of retained.pendingNative) {
            await fsPromises.rm(directory, { recursive: true, force: true });
          }
          const native = await fsPromises
            .readdir(path.join(root, "native"))
            .catch((error: unknown) => {
              ignoreMissingPath(error);
              return [];
            });
          if (native.length === 0) {
            await fsPromises.rm(root, { recursive: true, force: true });
          }
        } catch (error) {
          warn(error);
        }
      }
    },
  };
}

const loadTemporaryArtifactCleanup = createLazyRuntimeModule(
  () => import("../infra/temp-artifact-cleanup.js"),
);
const prepareTemporaryArtifactCleanup = () => void loadTemporaryArtifactCleanup().catch(() => {});

export function createPluginNativeCaptureRoot(
  stateDir?: string,
  placement?: PluginSourceCaptureStorage["placement"],
) {
  const instance = retainPluginSourceCaptureInstance(stateDir, placement, "native");
  try {
    const root = instance.createNativeDirectory();
    prepareTemporaryArtifactCleanup();
    let committed = false;
    let disposed = false;
    return {
      directory: root.directory,
      generationRoot: root.generationRoot,
      redirectedGeneration: root.redirectedGeneration,
      commit(): void {
        if (disposed) {
          throw new Error("Plugin native capture has been disposed");
        }
        root.commit();
        committed = true;
      },
      dispose() {
        if (!disposed) {
          if (!committed && !retainLoadedPluginSourceCapture(root.directory)) {
            fs.rmSync(root.directory, { recursive: true, force: true });
          }
          disposed = true;
          instance.release();
        }
      },
      async disposeAsync() {
        const { removeTemporaryArtifacts } = await loadTemporaryArtifactCleanup();
        if (!disposed) {
          if (!committed && !retainLoadedPluginSourceCapture(root.directory)) {
            await removeTemporaryArtifacts(root.directory, "Plugin native capture");
          }
          disposed = true;
          await instance.releaseAsync();
        }
      },
    };
  } catch (error) {
    instance.release();
    throw error;
  }
}

export function createPluginSourceCaptureRoot(
  stateDir: string,
  prefix: string,
  placement?: PluginSourceCaptureStorage["placement"],
  purpose?: "module-preparation",
) {
  const compactGeneration = purpose === "module-preparation" && process.platform === "win32";
  const instance = retainPluginSourceCaptureInstance(
    stateDir,
    placement,
    compactGeneration ? "compact-generation" : "source",
  );
  try {
    const directory = instance.createDirectory(compactGeneration ? "p" : prefix);
    prepareTemporaryArtifactCleanup();
    return {
      directory,
      managedRoot: instance.managedRoot,
      release: async () => {
        const { removeTemporaryArtifacts } = await loadTemporaryArtifactCleanup();
        if (!retainLoadedPluginSourceCapture(directory)) {
          await removeTemporaryArtifacts(directory, "Plugin source worker");
        }
        await instance.releaseAsync();
      },
    };
  } catch (error) {
    instance.release();
    throw error;
  }
}
