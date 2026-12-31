import { createHash } from "node:crypto";
import { fstatSync, lstatSync, opendirSync, realpathSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { isMainThread, Worker } from "node:worker_threads";
import { readFileWindowFully } from "@openclaw/fs-safe/advanced";
import { sha256File } from "../../infra/directory-durability.js";
import {
  FsSafeError,
  resolveOpenedFileRealPathForHandle,
  root as fsRoot,
} from "../../infra/fs-safe.js";
import { hasNodeErrorCode } from "../../infra/path-guards.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerThreadExecArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { acquireWorkerComputeSlots } from "../../infra/worker-task-capacity.js";
import { createStagedInputPathMatcher } from "../../media/staged-inputs.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import {
  finalizeWorkspaceFileSnapshot,
  resolveWorkspaceFileReadPlan,
  WORKSPACE_FILE_OPEN_FLAGS,
  WORKSPACE_HASH_ABORT_BYTE_LIMIT,
  WORKSPACE_HASH_ABORT_STOP,
  type WorkspaceFileHashWorkerInput,
  type WorkspaceFileHashWorkerResult,
  type WorkspaceFileSnapshot,
} from "./workspace-file-read-policy.js";
import {
  activeWorkspaceHashContext,
  withWorkspaceHashMemo,
  workspaceCtimeIsReusable,
  workspaceStatIdentity,
  type WorkspaceHashMetrics,
} from "./workspace-hash-memo.js";
import {
  MAX_WORKSPACE_INVENTORY_ENTRIES,
  MAX_WORKSPACE_INVENTORY_PATH_BYTES,
  MAX_WORKSPACE_INVENTORY_TOTAL_BYTES,
} from "./workspace-inventory-limits.js";
import {
  gitFileMode,
  serializeWorkerWorkspaceManifest,
  type WorkerWorkspaceManifest,
  type WorkerWorkspaceManifestEntry,
} from "./workspace-manifest.js";
import {
  isDerivedWorkspacePath,
  isIgnoredWorkspaceBuildOutput,
  isWorkspaceBuildOutput,
  buildCacheInputPaths,
  type LegacyDerivedEligibilitySubset,
} from "./workspace-path-exclusions.js";

type WorkspaceFileContents =
  | (Extract<WorkspaceFileSnapshot, { type: "file" }> & { content: Buffer })
  | { type: "unsupported" };

type WorkspaceFileRead = {
  expectedPath: string;
  maxBytes: number | ((openedSize: number) => number);
  root?: string;
  signal?: AbortSignal;
  onIdentity?: (identity: string, reusable: boolean) => void;
  startedAtMs?: number;
};

export function isPortableRootContainedSymlink(
  root: string,
  entryPath: string,
  target: string,
): boolean {
  if (
    !target ||
    target.includes("\\") ||
    path.posix.isAbsolute(target) ||
    path.win32.parse(target).root !== ""
  ) {
    return false;
  }
  const resolved = path.resolve(path.dirname(path.join(root, entryPath)), target);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

function recordContentHash(metrics: WorkspaceHashMetrics | undefined, size: number): void {
  void size;
  if (metrics) {
    metrics.contentHashCount += 1;
  }
}

export async function readWorkspaceFileSnapshotWithLimit(
  expectedPath: string,
  maxBytes: number | ((openedSize: number) => number),
  root?: string,
  signal?: AbortSignal,
  onIdentity?: (identity: string, reusable: boolean) => void,
  startedAtMs?: number,
): Promise<WorkspaceFileSnapshot> {
  return await readWorkspaceFile({
    expectedPath,
    maxBytes,
    root,
    signal,
    contents: false,
    onIdentity,
    startedAtMs,
  });
}

export async function readWorkspaceFileContentsWithLimit(
  expectedPath: string,
  maxBytes: number,
): Promise<WorkspaceFileContents> {
  return await readWorkspaceFile({ expectedPath, maxBytes, contents: true });
}

function readWorkspaceFile(
  params: WorkspaceFileRead & { contents: true },
): Promise<WorkspaceFileContents>;
function readWorkspaceFile(
  params: WorkspaceFileRead & { contents: false },
): Promise<WorkspaceFileSnapshot>;
async function readWorkspaceFile(
  params: WorkspaceFileRead & { contents: boolean },
): Promise<WorkspaceFileSnapshot | WorkspaceFileContents> {
  const { expectedPath, maxBytes, root, signal } = params;
  const startedAtMs = params.startedAtMs ?? Date.now();
  signal?.throwIfAborted();
  const handle = await fs.open(expectedPath, WORKSPACE_FILE_OPEN_FLAGS);
  let buffer: Buffer | undefined;
  try {
    signal?.throwIfAborted();
    const { memo: hashMemo, metrics, owner = "gateway" } = activeWorkspaceHashContext() ?? {};
    const before = isMainThread
      ? await handle.stat({ bigint: true })
      : fstatSync(handle.fd, { bigint: true });
    const realPath = await resolveOpenedFileRealPathForHandle(handle, expectedPath);
    const plan = resolveWorkspaceFileReadPlan({
      before,
      realPath,
      root,
      maxBytes,
      owner,
      startedAtMs,
      hashMemo,
      metrics,
      needContents: params.contents,
    });
    if (plan.type === "unsupported") {
      return plan;
    }
    let sha256 = plan.cachedSha256;
    let size = Number(before.size);
    if (!sha256) {
      if (params.contents) {
        buffer = Buffer.allocUnsafe(Number(before.size) + 1);
        size = await readFileWindowFully(handle, buffer, 0, { signal });
        if (size > plan.byteLimit) {
          return { type: "unsupported" };
        }
        sha256 = createHash("sha256").update(buffer.subarray(0, size)).digest("hex");
      } else {
        try {
          ({ bytes: size, digest: sha256 } = await sha256File(handle, {
            maxBytes: plan.byteLimit,
            signal,
          }));
        } catch (error) {
          signal?.throwIfAborted();
          if (!(error instanceof FsSafeError) || error.code !== "too-large") {
            throw error;
          }
          if (typeof maxBytes !== "number") {
            throw new Error("Gateway workspace file changed while it was being read", {
              cause: error,
            });
          }
          return { type: "unsupported" };
        }
      }
      recordContentHash(metrics, size);
    }
    const after = isMainThread
      ? await handle.stat({ bigint: true })
      : fstatSync(handle.fd, { bigint: true });
    signal?.throwIfAborted();
    const snapshot = finalizeWorkspaceFileSnapshot({
      owner,
      size,
      after,
      identity: plan.identity,
      reusable: plan.reusable,
      sha256,
      hashMemo,
      onIdentity: params.onIdentity,
    });
    return params.contents && buffer
      ? { ...snapshot, content: buffer.subarray(0, size) }
      : snapshot;
  } finally {
    await handle.close();
  }
}

type ActualWorkspaceManifestOptions = {
  root: string;
  baseCommit: string | null;
  preserveDirectories?: ReadonlySet<string>;
  includePaths?: ReadonlySet<string>;
  buildCacheInputs?: ReadonlySet<string>;
  gitIgnore?: { paths: ReadonlySet<string>; retainedPaths: ReadonlySet<string> };
  skipFile?: (relative: string) => boolean | Promise<boolean>;
  checkDiscoveredCount?: (count: number) => void;
  signal?: AbortSignal;
};

type ActualWorkspaceNode = WorkerWorkspaceManifestEntry | { path: string; type: "directory" };

export class WorkspaceInventoryByteLimitError extends Error {
  constructor() {
    super("Gateway workspace manifest exceeds its eligible byte limit");
  }
}

const PARALLEL_HASH_MIN_FILES = 256;
const MAX_PARALLEL_HASH_WORKERS = 6;

async function hashWorkspaceFilesInParallel(params: {
  root: string;
  rootPrefix: string;
  filePaths: readonly string[];
  owner: "gateway" | "worker";
  initialTotalBytes: number;
  signal: AbortSignal;
}): Promise<WorkspaceFileHashWorkerResult[][] | undefined> {
  const desiredWorkers = Math.min(
    MAX_PARALLEL_HASH_WORKERS,
    os.availableParallelism(),
    Math.max(2, Math.ceil(params.filePaths.length / 128)),
  );
  const computeSlots = await acquireWorkerComputeSlots(desiredWorkers);
  const workerCount = computeSlots.parentPermitCount + computeSlots.granted;
  if (workerCount < 2) {
    await computeSlots.release();
    return undefined;
  }
  const workerUrl = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.workspaceFileHash);
  const execArgv = resolveRuntimeWorkerThreadExecArgv(workerUrl);
  const abortFlag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const sharedTotalBytes = new BigInt64Array(
    new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT),
  );
  Atomics.store(sharedTotalBytes, 0, BigInt(params.initialTotalBytes));
  const startedAtMs = Date.now();
  const chunkSize = Math.ceil(params.filePaths.length / workerCount);
  const workers: Worker[] = [];
  const terminateAll = () => {
    Atomics.compareExchange(abortFlag, 0, 0, WORKSPACE_HASH_ABORT_STOP);
    for (const worker of workers) {
      void worker.terminate();
    }
  };
  let firstError: Error | undefined;
  const recordFailure = (error: unknown) => {
    firstError ??= error instanceof Error ? error : new Error(String(error));
    terminateAll();
  };
  const onAbort = () => {
    terminateAll();
  };
  params.signal.addEventListener("abort", onAbort, { once: true });
  const promises: Array<Promise<WorkspaceFileHashWorkerResult[]>> = [];
  try {
    params.signal.throwIfAborted();
    for (let shardIndex = 0; shardIndex < workerCount; shardIndex++) {
      const slice = params.filePaths.slice(shardIndex * chunkSize, (shardIndex + 1) * chunkSize);
      let worker: Worker;
      try {
        const workerData: WorkspaceFileHashWorkerInput = {
          root: params.root,
          rootPrefix: params.rootPrefix,
          files: slice,
          owner: params.owner,
          startedAtMs,
          maxTotalBytes: BigInt(MAX_WORKSPACE_INVENTORY_TOTAL_BYTES),
          abortFlag,
          sharedTotalBytes,
        };
        worker = new Worker(workerUrl, {
          execArgv,
          resourceLimits: { maxOldGenerationSizeMb: 128 },
          workerData,
        });
      } catch (error) {
        recordFailure(error);
        break;
      }
      workers.push(worker);
      promises.push(
        new Promise<WorkspaceFileHashWorkerResult[]>((resolve) => {
          let received: WorkspaceFileHashWorkerResult[] | undefined;
          let errored = false;
          worker.on("message", (value: WorkspaceFileHashWorkerResult[]) => {
            received = value;
          });
          worker.on("error", (error: unknown) => {
            errored = true;
            recordFailure(error);
          });
          worker.on("exit", (code) => {
            if (!errored && received !== undefined && code === 0) {
              resolve(received);
              return;
            }
            if (!errored && !params.signal.aborted && firstError === undefined) {
              recordFailure(new Error(`Workspace hash worker exited unexpectedly (code ${code})`));
            }
            resolve([]);
          });
        }),
      );
    }
    const results = await Promise.all(promises);
    params.signal.throwIfAborted();
    if (Atomics.load(abortFlag, 0) === WORKSPACE_HASH_ABORT_BYTE_LIMIT) {
      return [[{ kind: "byteLimit" }]];
    }
    if (firstError !== undefined) {
      throw firstError;
    }
    return results;
  } finally {
    params.signal.removeEventListener("abort", onAbort);
    terminateAll();
    await computeSlots.release();
  }
}

export async function scanActualWorkspaceManifest(
  params: ActualWorkspaceManifestOptions & {
    onEntry: (entry: ActualWorkspaceNode, identity?: string, reusable?: boolean) => void;
    legacyDerivedEligibilitySubset?: LegacyDerivedEligibilitySubset;
    unchangedProbe?: boolean;
    probeDirectories?: Map<string, string[]>;
    disableParallelHash?: boolean;
    btrfsSnapshot?: boolean;
    loadGitIgnore?: () => Promise<NonNullable<ActualWorkspaceManifestOptions["gitIgnore"]>>;
    reuseFile?: (
      entryPath: string,
      stats: BigIntStats,
    ) => Extract<WorkerWorkspaceManifestEntry, { type: "file" }> | "omit" | undefined;
  },
): Promise<void> {
  const startedAtMs = Date.now();
  params.signal?.throwIfAborted();
  let root: string;
  let isStagedInput: ReturnType<typeof createStagedInputPathMatcher>;
  try {
    root = await fs.realpath(params.root);
    isStagedInput = createStagedInputPathMatcher(await fsRoot(root));
  } catch (error) {
    params.signal?.throwIfAborted();
    throw error;
  }
  const retained = buildCacheInputPaths(params.buildCacheInputs);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  const absolutePath = (relative: string) =>
    path.sep === "/" ? rootPrefix + relative : path.join(root, relative);
  let pendingGitIgnore: ReturnType<NonNullable<typeof params.loadGitIgnore>> | undefined;
  const isExcluded = async (relative: string): Promise<boolean> => {
    const retainedInput = retained.has(relative) || (await isStagedInput(relative));
    if (
      isDerivedWorkspacePath(
        relative,
        retainedInput,
        params.buildCacheInputs !== undefined,
        params.legacyDerivedEligibilitySubset,
      )
    ) {
      return true;
    }
    if (retainedInput) {
      return false;
    }
    const gitIgnore =
      params.gitIgnore ??
      (params.loadGitIgnore && isWorkspaceBuildOutput(relative)
        ? await (pendingGitIgnore ??= params.loadGitIgnore())
        : undefined);
    return Boolean(
      gitIgnore?.paths.size &&
      !gitIgnore.retainedPaths.has(relative) &&
      isIgnoredWorkspaceBuildOutput(relative, gitIgnore.paths),
    );
  };
  let entryCount = 0;
  let totalBytes = 0;
  let manifestPathBytes = 0;
  let traversedEntries = 0;
  let traversedPathBytes = 0;
  const addBytes = (bytes: number): void => {
    totalBytes += bytes;
    if (totalBytes > MAX_WORKSPACE_INVENTORY_TOTAL_BYTES) {
      throw new WorkspaceInventoryByteLimitError();
    }
  };
  const addEntry = (
    entry: ActualWorkspaceNode,
    bytes = 0,
    identity?: string,
    reusable?: boolean,
  ): void => {
    addBytes(bytes);
    manifestPathBytes += Buffer.byteLength(entry.path);
    if (manifestPathBytes > MAX_WORKSPACE_INVENTORY_PATH_BYTES) {
      throw new Error("Gateway workspace manifest paths exceed their byte limit");
    }
    entryCount += 1;
    if (entryCount > MAX_WORKSPACE_INVENTORY_ENTRIES) {
      throw new Error("Gateway workspace manifest has too many entries");
    }
    params.onEntry(entry, identity, reusable);
  };
  const scanController = new AbortController();
  const scanSignal = params.signal
    ? AbortSignal.any([params.signal, scanController.signal])
    : scanController.signal;
  const checkTraversal = (relative: string): void => {
    scanSignal.throwIfAborted();
    traversedEntries += 1;
    traversedPathBytes += Buffer.byteLength(relative);
    if (traversedEntries > MAX_WORKSPACE_INVENTORY_ENTRIES) {
      throw new Error("Gateway workspace manifest has too many entries");
    }
    if (traversedPathBytes > MAX_WORKSPACE_INVENTORY_PATH_BYTES) {
      throw new Error("Gateway workspace manifest paths exceed their byte limit");
    }
  };
  const filePaths: string[] = [];
  const duplicateIdentityPaths: string[] = [];
  const seenPendingIdentities = new Set<string>();
  const hashContext = activeWorkspaceHashContext();
  const scanConcurrency = 4;
  const discoveryBatchSize = 32;
  let metadataReads = 0;
  let metadataYield: Promise<void> | undefined;
  const readMetadata = !isMainThread
    ? async (absolute: string): Promise<BigIntStats> => {
        if (metadataYield) {
          await metadataYield;
        }
        scanSignal.throwIfAborted();
        const stats = lstatSync(absolute, { bigint: true });
        if (++metadataReads % discoveryBatchSize === 0) {
          metadataYield = setImmediate().then(() => {
            metadataYield = undefined;
          });
        }
        return stats;
      }
    : (absolute: string) => fs.lstat(absolute, { bigint: true });
  let taskFailureWasFirst = false;
  const runScans = async (
    start: number,
    end: number,
    scan: (index: number) => Promise<void>,
  ): Promise<void> => {
    let next = start;
    const result = await runTasksWithConcurrency({
      tasks: Array.from({ length: Math.min(scanConcurrency, end - start) }, () => async () => {
        while (next < end && !scanSignal.aborted) {
          await scan(next++);
        }
      }),
      limit: scanConcurrency,
      errorMode: "stop",
      onTaskError: (error) => {
        if (!scanController.signal.aborted) {
          taskFailureWasFirst = !params.signal?.aborted;
        }
        scanController.abort(error);
      },
    });
    if (result.hasError) {
      if (!taskFailureWasFirst) {
        params.signal?.throwIfAborted();
      }
      throw result.firstError;
    }
    scanSignal.throwIfAborted();
  };
  const addFile = async (relative: string): Promise<void> => {
    let identity: string | undefined;
    let reusable: boolean | undefined;
    const snapshot = await readWorkspaceFileSnapshotWithLimit(
      absolutePath(relative),
      (size) => {
        addBytes(size);
        return size;
      },
      root,
      scanSignal,
      (value, canReuse) => {
        identity = value;
        reusable = canReuse;
      },
    );
    if (snapshot.type === "file") {
      addEntry({ path: relative, ...snapshot }, 0, identity, reusable);
      return;
    }
    throw new WorkspaceInventoryByteLimitError();
  };
  const addLeaf = async (
    relative: string,
    absolute: string,
    stats: BigIntStats,
  ): Promise<boolean> => {
    if (stats.isSymbolicLink()) {
      const target = await fs.readlink(absolute);
      if (!isPortableRootContainedSymlink(root, relative, target)) {
        return false;
      }
      addEntry({ path: relative, type: "symlink", mode: 0o777, target }, Buffer.byteLength(target));
    } else if (stats.isFile()) {
      const reusable = params.reuseFile?.(relative, stats);
      if (reusable === "omit") {
        if (realpathSync.native(absolute) !== absolute) {
          throw new Error("Gateway workspace file changed while it was being read");
        }
        addBytes(Number(stats.size));
        return true;
      }
      const identity = reusable
        ? undefined
        : workspaceStatIdentity(hashContext?.owner ?? "gateway", stats);
      const sha256 =
        reusable?.sha256 ??
        (identity !== undefined && workspaceCtimeIsReusable(stats.ctimeNs, startedAtMs)
          ? hashContext?.memo.get(identity)
          : undefined);
      if (sha256) {
        if (!reusable && realpathSync.native(absolute) !== absolute) {
          throw new Error("Gateway workspace file changed while it was being read");
        }
        addEntry(
          reusable ?? {
            path: relative,
            type: "file",
            mode: gitFileMode(Number(stats.mode & 0o777n)),
            size: Number(stats.size),
            sha256,
          },
          Number(stats.size),
          identity,
        );
        if (hashContext?.metrics) {
          hashContext.metrics.memoHitCount += 1;
        }
      } else if (params.unchangedProbe) {
        await addFile(relative);
      } else if (
        identity !== undefined &&
        workspaceCtimeIsReusable(stats.ctimeNs, startedAtMs) &&
        seenPendingIdentities.has(identity)
      ) {
        duplicateIdentityPaths.push(relative);
      } else {
        if (identity !== undefined && workspaceCtimeIsReusable(stats.ctimeNs, startedAtMs)) {
          seenPendingIdentities.add(identity);
        }
        filePaths.push(relative);
      }
    } else {
      return false;
    }
    return true;
  };
  const addIncludedPath = async (
    relative: string,
    includedParents: ReadonlySet<string>,
    derivedOnlyDirectories: ReadonlySet<string>,
  ): Promise<"included" | "derived-only" | "absent"> => {
    if (await isExcluded(relative)) {
      return "derived-only";
    }
    checkTraversal(relative);
    const absolute = absolutePath(relative);
    const stats = await readMetadata(absolute).catch((error: unknown) => {
      if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
        return undefined;
      }
      throw error;
    });
    if (!stats) {
      return "absent";
    }
    if (stats.isDirectory() && !stats.isSymbolicLink()) {
      if (params.btrfsSnapshot && stats.ino === 2n) {
        throw Object.assign(new Error("Btrfs snapshot omitted a nested subvolume"), {
          code: "WORKSPACE_SNAPSHOT_INCOMPLETE",
        });
      }
      if (params.preserveDirectories?.has(relative) || includedParents.has(relative)) {
        addEntry({ path: relative, type: "directory" });
        return "included";
      }
      for await (const entry of await fs.opendir(absolute)) {
        scanSignal.throwIfAborted();
        const child = `${relative}/${entry.name}`;
        if ((await isExcluded(child)) || derivedOnlyDirectories.has(child)) {
          return "derived-only";
        }
      }
      addEntry({ path: relative, type: "directory" });
      return "included";
    }
    return (await addLeaf(relative, absolute, stats)) ? "included" : "absent";
  };
  const directoryKey = (stats: BigIntStats) =>
    workspaceCtimeIsReusable(stats.ctimeNs, startedAtMs)
      ? workspaceStatIdentity("gateway", stats)
      : undefined;
  const walk = async (
    relativeDirectory: string,
    directoryIdentity?: string,
  ): Promise<{ hasDerivedEntry: boolean; included: boolean }> => {
    const absoluteDirectory = relativeDirectory ? absolutePath(relativeDirectory) : root;
    let hasDerivedEntry = false;
    let hasNonDerivedEntry = false;
    const batch: string[] = [];
    const scanBatch = async () => {
      const directories: Array<string | undefined> = [];
      const identities: Array<string | undefined> | undefined = params.probeDirectories
        ? []
        : undefined;
      await runScans(0, batch.length, async (index) => {
        const relative = batch[index]!;
        if (await isExcluded(relative)) {
          hasDerivedEntry = true;
          return;
        }
        const absolute = absolutePath(relative);
        const stats = await readMetadata(absolute);
        if (stats.isDirectory() && !stats.isSymbolicLink()) {
          if (params.btrfsSnapshot && stats.ino === 2n) {
            throw Object.assign(new Error("Btrfs snapshot omitted a nested subvolume"), {
              code: "WORKSPACE_SNAPSHOT_INCOMPLETE",
            });
          }
          directories[index] = relative;
          if (identities) {
            identities[index] = directoryKey(stats);
          }
        } else if (stats.isFile() && (await params.skipFile?.(relative))) {
          hasDerivedEntry = true;
        } else {
          hasNonDerivedEntry = true;
          await addLeaf(relative, absolute, stats);
        }
      });
      for (let index = 0; index < directories.length; index++) {
        const relative = directories[index];
        if (relative === undefined) {
          continue;
        }
        const child = await walk(relative, identities?.[index]);
        if (child.included || params.preserveDirectories?.has(relative)) {
          addEntry({ path: relative, type: "directory" });
          hasNonDerivedEntry = true;
        } else {
          hasDerivedEntry ||= child.hasDerivedEntry;
        }
      }
      batch.length = 0;
    };
    const observed = directoryIdentity
      ? params.probeDirectories?.get(directoryIdentity)
      : undefined;
    const names: string[] | undefined = directoryIdentity && params.unchangedProbe ? [] : undefined;
    const directory = observed
      ? undefined
      : isMainThread
        ? await fs.opendir(absoluteDirectory)
        : opendirSync(absoluteDirectory);
    try {
      for (let index = 0; ; index++) {
        const name = directory
          ? (isMainThread ? await directory.read() : directory.readSync())?.name
          : observed![index];
        if (name === undefined) {
          break;
        }
        names?.push(name);
        const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name;
        checkTraversal(relative);
        if (!relativeDirectory && name === ".git") {
          continue;
        }
        batch.push(relative);
        if (batch.length === discoveryBatchSize) {
          await scanBatch();
        }
      }
      if (names && directoryIdentity) {
        params.probeDirectories?.set(directoryIdentity, names);
      }
    } finally {
      if (isMainThread) {
        await directory?.close();
      } else {
        directory?.closeSync();
      }
    }
    if (batch.length) {
      await scanBatch();
    }
    return {
      hasDerivedEntry,
      included: hasNonDerivedEntry || !hasDerivedEntry,
    };
  };
  if (params.includePaths) {
    const includedParents = new Set<string>();
    const derivedOnlyDirectories = new Set<string>();
    const depths: string[][] = [];
    for (const relative of params.includePaths) {
      let depth = 0;
      for (
        let index = relative.indexOf("/");
        index !== -1;
        index = relative.indexOf("/", index + 1)
      ) {
        depth++;
      }
      (depths[depth] ??= []).push(relative);
    }
    for (let depth = depths.length - 1; depth >= 0; depth--) {
      const paths = depths[depth];
      if (!paths) {
        continue;
      }
      await runScans(0, paths.length, async (index) => {
        const relative = paths[index]!;
        const state = await addIncludedPath(relative, includedParents, derivedOnlyDirectories);
        if (state === "included") {
          includedParents.add(path.posix.dirname(relative));
        } else if (state === "derived-only") {
          derivedOnlyDirectories.add(relative);
        }
      });
    }
  } else {
    await runScans(0, 1, async () => {
      await walk("", params.probeDirectories ? directoryKey(await readMetadata(root)) : undefined);
    });
  }
  // Directory entries, links and memoized files are already counted. Each
  // pending file can contribute at most one more entry to the final manifest.
  params.checkDiscoveredCount?.(entryCount + filePaths.length + duplicateIdentityPaths.length);
  const scanMemo = hashContext?.memo ?? new Map<string, string>();
  await withWorkspaceHashMemo(scanMemo, async () => {
    if (
      !params.disableParallelHash &&
      process.platform !== "win32" &&
      filePaths.length >= PARALLEL_HASH_MIN_FILES &&
      os.availableParallelism() >= 2
    ) {
      const shards = await hashWorkspaceFilesInParallel({
        root,
        rootPrefix,
        filePaths,
        owner: hashContext?.owner ?? "gateway",
        initialTotalBytes: totalBytes,
        signal: scanSignal,
      });
      scanSignal.throwIfAborted();
      if (shards === undefined) {
        await runScans(0, filePaths.length, (index) => addFile(filePaths[index]!));
      } else {
        for (const shard of shards) {
          for (const item of shard) {
            if (item.kind === "byteLimit") {
              throw new WorkspaceInventoryByteLimitError();
            }
            if (item.reusable) {
              scanMemo.set(item.identity, item.sha256);
            }
            if (item.memoHit) {
              if (hashContext?.metrics) {
                hashContext.metrics.memoHitCount += 1;
              }
            } else {
              recordContentHash(hashContext?.metrics, item.size);
            }
            addEntry(
              {
                path: item.path,
                type: "file",
                mode: item.mode,
                size: item.size,
                sha256: item.sha256,
              },
              item.size,
              item.identity,
              item.reusable,
            );
          }
        }
      }
    } else {
      await runScans(0, filePaths.length, (index) => addFile(filePaths[index]!));
    }
    if (duplicateIdentityPaths.length > 0) {
      await runScans(0, duplicateIdentityPaths.length, (index) =>
        addFile(duplicateIdentityPaths[index]!),
      );
    }
  });
  scanSignal.throwIfAborted();
}

export async function readActualWorkspaceManifestImpl(
  params: ActualWorkspaceManifestOptions & {
    checkFileDigest?: (path: string, sha256: string) => void;
  },
  reuseFile?: Parameters<typeof scanActualWorkspaceManifest>[0]["reuseFile"],
  observeFile?: (path: string, identity: string, reusable?: boolean) => void,
): Promise<{ manifest: WorkerWorkspaceManifest; manifestRef: string; rawManifest: string }> {
  const entries: WorkerWorkspaceManifestEntry[] = [];
  const directories: string[] = [];
  await scanActualWorkspaceManifest({
    ...params,
    disableParallelHash: Boolean(params.checkFileDigest),
    reuseFile,
    onEntry(entry, identity, reusable) {
      if (entry.type === "directory") {
        directories.push(entry.path);
      } else {
        if (entry.type === "file") {
          params.checkFileDigest?.(entry.path, entry.sha256);
        }
        entries.push(entry);
      }
      if (identity !== undefined) {
        observeFile?.(entry.path, identity, reusable);
      }
    },
  });
  const manifest: WorkerWorkspaceManifest = {
    version: 1,
    baseCommit: params.baseCommit,
    ...(params.buildCacheInputs !== undefined
      ? { buildCacheInputs: [...buildCacheInputPaths(params.buildCacheInputs)] }
      : {}),
    entries: entries.toSorted((left, right) => left.path.localeCompare(right.path)),
    directories: directories.toSorted((left, right) => left.localeCompare(right)),
  };
  const raw = serializeWorkerWorkspaceManifest(manifest);
  const manifestRef = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
  return {
    manifestRef,
    manifest,
    rawManifest: raw,
  };
}
