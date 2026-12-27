import fsp from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  commandError,
  gitEnvironment,
  requireGit,
  resolveGitRepositoryPaths,
  runGit,
} from "../../agents/worktrees/git.js";
import { normalizeCloudRepo } from "../../config/cloud-worker-project-profiles.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { ignoreMissingPath } from "../../infra/errno.js";
import { executeGitCommand, requireGitCommandOutput } from "../../infra/git-exec.js";
import type { RepositoryWorkerProjectSnapshot } from "./repository-project-source.schema.js";
import { workerSshCommandOptions } from "./ssh.js";
import { workspaceInventoryError } from "./workspace-inventory-error.js";
import {
  MAX_WORKSPACE_INVENTORY_PATH_BYTES,
  MAX_WORKSPACE_INVENTORY_TOTAL_BYTES,
} from "./workspace-inventory-limits.js";
import { runWorkspaceInventoryCommandToFile } from "./workspace-sync-inventory.js";

const getGitTimeoutMs = () => resolveTimeoutMs("gateway.workspace-git-base.git", 10 * 60_000);
const COMMIT_PATTERN = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;

export type WorkerLocalProjectSnapshot = {
  key: string;
  root: string;
  baseCommit: string;
  label?: string;
};
export type WorkerProjectSnapshot = WorkerLocalProjectSnapshot | RepositoryWorkerProjectSnapshot;

export function workerProjectSeedKey(project: Pick<WorkerProjectSnapshot, "key" | "baseCommit">) {
  return sha256Hex(`${project.key}\0${project.baseCommit}`);
}

export function workerLocalProjectKey(namespace: string, commonDir: string): string {
  return sha256Hex(JSON.stringify([namespace, commonDir]));
}

export async function prepareWorkerProjectSnapshot(params: {
  localPath: string;
  namespace: string;
  baseCommit?: string;
  signal?: AbortSignal;
}): Promise<WorkerLocalProjectSnapshot | null | undefined> {
  params.signal?.throwIfAborted();
  const root = await fsp.realpath(params.localPath);
  const options = {
    timeoutMs: getGitTimeoutMs(),
    signal: params.signal,
    env: workerSshCommandOptions({ timeoutMs: getGitTimeoutMs() }).baseEnv,
  };
  const gitAdmin = await fsp.lstat(path.join(root, ".git")).catch(ignoreMissingPath);
  if (!gitAdmin) {
    const bare = await runGit(root, ["rev-parse", "--is-bare-repository"], options);
    params.signal?.throwIfAborted();
    if (bare.code !== 0 || bare.stdout.trim() !== "true") {
      if (params.baseCommit === undefined) {
        return undefined;
      }
      throw new Error("Pinned worker project snapshot is no longer available");
    }
  }
  const gitRoot = await fsp.realpath(
    await requireGit(
      root,
      ["rev-parse", gitAdmin ? "--show-toplevel" : "--absolute-git-dir"],
      options,
    ),
  );
  if (gitRoot !== root) {
    throw new Error("Worker git workspace sync requires the managed worktree root");
  }
  if (params.baseCommit !== undefined && !COMMIT_PATTERN.test(params.baseCommit)) {
    throw new Error("Worker project snapshot is not a commit id");
  }
  const head = await runGit(
    root,
    ["rev-parse", "--verify", "--quiet", `${params.baseCommit ?? "HEAD"}^{commit}`],
    options,
  );
  if (head.code === 1 && params.baseCommit === undefined) {
    return undefined;
  }
  if (head.code !== 0) {
    throw commandError("git rev-parse", head);
  }
  const baseCommit = head.stdout.trim();
  if (!COMMIT_PATTERN.test(baseCommit)) {
    throw new Error("Worker workspace Git base is not a commit id");
  }
  if ((await requireGit(root, ["cat-file", "-s", `${baseCommit}^{tree}`], options)) === "0") {
    return null;
  }
  const { canonicalRoot, commonDir } = await resolveGitRepositoryPaths(root, options);
  const origin = await runGit(canonicalRoot, ["remote", "get-url", "origin"], options);
  const label =
    (origin.code === 0 ? normalizeCloudRepo(origin.stdout) : undefined) ??
    path.basename(canonicalRoot);
  params.signal?.throwIfAborted();
  const key = workerLocalProjectKey(params.namespace, commonDir);
  return { key, root: canonicalRoot, baseCommit, label };
}

type PrepareWorkerWorkspaceGitPackBaseParams = {
  root: string;
  baseCommit: string;
  retainedCommit?: string;
  fastLocalPack?: boolean;
  idleIoPriority?: boolean;
  temporaryRoot: string;
  outputPackPath?: string;
  signal: AbortSignal;
  baseEnv?: NodeJS.ProcessEnv;
};

export type PrepareWorkerWorkspaceGitPackParams =
  | (PrepareWorkerWorkspaceGitPackBaseParams & { outputPackPrefix: string })
  | (PrepareWorkerWorkspaceGitPackBaseParams & { outputPackPrefix?: undefined });

export type PreparedWorkerWorkspaceIndexedGitPack = {
  packPath: string;
  indexedPackId?: string;
};

export function prepareWorkerWorkspaceGitPack(
  params: PrepareWorkerWorkspaceGitPackBaseParams & { outputPackPrefix: string },
): Promise<PreparedWorkerWorkspaceIndexedGitPack>;
export function prepareWorkerWorkspaceGitPack(
  params: PrepareWorkerWorkspaceGitPackBaseParams & { outputPackPrefix?: undefined },
): Promise<string>;
export function prepareWorkerWorkspaceGitPack(
  params: PrepareWorkerWorkspaceGitPackParams,
): Promise<string | PreparedWorkerWorkspaceIndexedGitPack>;
export async function prepareWorkerWorkspaceGitPack(
  params: PrepareWorkerWorkspaceGitPackParams,
): Promise<string | PreparedWorkerWorkspaceIndexedGitPack> {
  const { root, baseCommit, signal } = params;
  if (!COMMIT_PATTERN.test(baseCommit)) {
    throw new Error("Worker workspace Git base is not a commit id");
  }
  if (
    params.retainedCommit !== undefined &&
    (!COMMIT_PATTERN.test(params.retainedCommit) ||
      params.retainedCommit.length !== baseCommit.length)
  ) {
    throw new Error("Worker workspace retained Git base is not a compatible commit id");
  }
  const objectListPath = path.join(params.temporaryRoot, `${baseCommit}.objects`);
  const objectSizesPath = path.join(params.temporaryRoot, `${baseCommit}.object-sizes`);
  const packIdPath = path.join(params.temporaryRoot, `${baseCommit}.pack-id`);
  const packPath = params.outputPackPath ?? path.join(params.temporaryRoot, `${baseCommit}.pack`);
  let producedPrefix: string | undefined;
  const removeProducedPack = async (prefix: string | undefined) => {
    if (!prefix) {
      return;
    }
    for (const extension of [".pack", ".idx", ".rev"]) {
      await fsp.rm(`${prefix}${extension}`, { force: true });
    }
  };
  const removeDirectPrefixOutputs = async (prefix: string | undefined) => {
    if (!prefix) {
      return;
    }
    const directory = path.dirname(prefix);
    const stemPrefix = `${path.basename(prefix)}-`;
    const entries = await fsp.readdir(directory).catch(() => []);
    for (const entry of entries) {
      if (entry.startsWith(stemPrefix)) {
        await fsp.rm(path.join(directory, entry), { force: true });
      }
    }
  };
  try {
    let retainedCommit = params.retainedCommit;
    if (retainedCommit) {
      const donor = requireGitCommandOutput(
        "git cat-file",
        await executeGitCommand(root, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
          idleIoPriority: params.idleIoPriority,
          input: `${retainedCommit}\n`,
          baseEnv: params.baseEnv,
          env: gitEnvironment({ GIT_NO_LAZY_FETCH: "1" }),
          signal,
          timeoutMs: getGitTimeoutMs(),
        }),
      ).trim();
      if (donor === `${retainedCommit} missing`) {
        retainedCommit = undefined;
      } else if (donor !== `${retainedCommit} commit`) {
        throw new Error("Worker workspace retained Git base is not a commit");
      }
    }
    if (retainedCommit) {
      await fsp.writeFile(
        objectListPath,
        `--shallow ${baseCommit}\n--shallow ${retainedCommit}\n${baseCommit}\n^${retainedCommit}\n`,
      );
    } else {
      await runWorkspaceInventoryCommandToFile({
        idleIoPriority: params.idleIoPriority,
        argv: [
          "git",
          "-C",
          root,
          "rev-list",
          "--objects",
          "--no-object-names",
          `${baseCommit}^{tree}`,
        ],
        outputPath: objectListPath,
        baseEnv: params.baseEnv,
        signal,
        timeoutMs: getGitTimeoutMs(),
        maxOutputBytes: MAX_WORKSPACE_INVENTORY_PATH_BYTES,
      });
      await fsp.appendFile(objectListPath, `${baseCommit}\n`);
    }
    const scopedCommonDir = params.baseEnv?.GIT_COMMON_DIR;
    let directPrefix = !retainedCommit && scopedCommonDir ? params.outputPackPrefix : undefined;
    let directPackEnv: NodeJS.ProcessEnv | undefined;
    if (directPrefix && scopedCommonDir) {
      // Stage git pack-objects temporary files inside the destination object directory while
      // reading source objects via the caller's scoped GIT_COMMON_DIR alternate, keeping the host
      // object store read-only and avoiding cross-mount EXDEV on rename.
      const sourceObjects = path.join(scopedCommonDir, "objects");
      const destinationObjects = path.dirname(path.dirname(directPrefix));
      const existingAlternates = params.baseEnv?.GIT_ALTERNATE_OBJECT_DIRECTORIES;
      directPackEnv = {
        ...params.baseEnv,
        GIT_OBJECT_DIRECTORY: destinationObjects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: existingAlternates
          ? `${JSON.stringify(sourceObjects)}${path.delimiter}${existingAlternates}`
          : JSON.stringify(sourceObjects),
      };
    }
    if (directPrefix) {
      // Only write an indexed pack directly when the uncompressed upper bound fits the byte limit;
      // otherwise (or if the pre-check fails) keep the bounded --stdout writer.
      try {
        await runWorkspaceInventoryCommandToFile({
          idleIoPriority: params.idleIoPriority,
          argv: ["git", "-C", root, "cat-file", "--batch-check=%(objectsize)"],
          inputPath: objectListPath,
          outputPath: objectSizesPath,
          baseEnv: params.baseEnv,
          signal,
          timeoutMs: getGitTimeoutMs(),
          maxOutputBytes: MAX_WORKSPACE_INVENTORY_PATH_BYTES,
        });
        const sizeLines = (await fsp.readFile(objectSizesPath, "utf8")).split("\n");
        // RFC 1951 deflate expands incompressible data by at most 5 bytes per 16 KiB (~0.031%);
        // reserve 1% + 64 bytes per object plus 64 bytes for the pack header/trailer.
        let upperBoundBytes = 64;
        let bounded = true;
        for (const line of sizeLines) {
          if (!line) {
            continue;
          }
          if (!/^\d+$/u.test(line)) {
            bounded = false;
            break;
          }
          const objectSize = Number(line);
          upperBoundBytes += objectSize + Math.ceil(objectSize / 100) + 64;
          if (upperBoundBytes > MAX_WORKSPACE_INVENTORY_TOTAL_BYTES) {
            bounded = false;
            break;
          }
        }
        if (!bounded) {
          directPrefix = undefined;
        }
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        await fsp.rm(objectSizesPath, { force: true });
        directPrefix = undefined;
      }
    }
    const runPackObjects = async (
      fast: boolean,
    ): Promise<PreparedWorkerWorkspaceIndexedGitPack> => {
      if (directPrefix) {
        try {
          await fsp.rm(packIdPath, { force: true });
          await runWorkspaceInventoryCommandToFile({
            idleIoPriority: params.idleIoPriority,
            argv: [
              "git",
              "-C",
              root,
              ...(fast ? ["-c", "pack.compression=1"] : []),
              "pack-objects",
              ...(fast ? ["--window=0", "--no-reuse-delta"] : []),
              directPrefix,
            ],
            inputPath: objectListPath,
            baseEnv: directPackEnv,
            outputPath: packIdPath,
            signal,
            timeoutMs: getGitTimeoutMs(),
            maxOutputBytes: 4096,
          });
          const packId = (await fsp.readFile(packIdPath, "utf8")).trim();
          if (packId.length !== baseCommit.length || !/^[a-f0-9]+$/u.test(packId)) {
            throw new Error("Git returned an invalid workspace pack identity");
          }
          producedPrefix = `${directPrefix}-${packId}`;
          const producedPackPath = `${producedPrefix}.pack`;
          const stats = await fsp.stat(producedPackPath);
          if (stats.size > MAX_WORKSPACE_INVENTORY_TOTAL_BYTES) {
            await removeProducedPack(producedPrefix);
            producedPrefix = undefined;
            throw workspaceInventoryError(
              `Worker workspace pack exceeds the ${MAX_WORKSPACE_INVENTORY_TOTAL_BYTES} byte limit`,
            );
          }
          return { packPath: producedPackPath, indexedPackId: packId };
        } catch (error) {
          if (
            signal.aborted ||
            (error instanceof Error &&
              error.name === "WorkerWorkspacePreflightError" &&
              error.message.includes("exceeds the"))
          ) {
            throw error;
          }
          // Equal-device bind mounts (EXDEV) or read-only source object dirs can reject direct
          // pack installation; clean any partial outputs and fall back to the bounded --stdout writer.
          await fsp.rm(packIdPath, { force: true });
          await removeProducedPack(producedPrefix);
          await removeDirectPrefixOutputs(directPrefix);
          producedPrefix = undefined;
          directPrefix = undefined;
        }
      }
      await runWorkspaceInventoryCommandToFile({
        idleIoPriority: params.idleIoPriority,
        argv: [
          "git",
          "-C",
          root,
          ...(fast ? ["-c", "pack.compression=1"] : []),
          "pack-objects",
          "--stdout",
          ...(retainedCommit
            ? ["--revs", "--thin", "--shallow", "--delta-base-offset"]
            : fast
              ? ["--window=0", "--no-reuse-delta"]
              : []),
        ],
        inputPath: objectListPath,
        baseEnv: params.baseEnv,
        outputPath: packPath,
        signal,
        timeoutMs: getGitTimeoutMs(),
        maxOutputBytes: MAX_WORKSPACE_INVENTORY_TOTAL_BYTES,
      });
      return { packPath };
    };
    const useFastLocalPack = !retainedCommit && params.fastLocalPack === true;
    const formatResult = (result: PreparedWorkerWorkspaceIndexedGitPack) =>
      params.outputPackPrefix ? result : result.packPath;
    try {
      return formatResult(await runPackObjects(useFastLocalPack));
    } catch (error) {
      if (
        !useFastLocalPack ||
        signal.aborted ||
        !(error instanceof Error) ||
        error.name !== "WorkerWorkspacePreflightError" ||
        !error.message.includes("exceeds the")
      ) {
        throw error;
      }
      await removeProducedPack(producedPrefix);
      producedPrefix = undefined;
      await fsp.rm(packPath, { force: true });
      return formatResult(await runPackObjects(false));
    }
  } catch (error) {
    await fsp.rm(objectListPath, { force: true });
    await fsp.rm(objectSizesPath, { force: true });
    await fsp.rm(packIdPath, { force: true });
    await removeProducedPack(producedPrefix);
    await removeDirectPrefixOutputs(params.outputPackPrefix);
    await fsp.rm(packPath, { force: true });
    throw error;
  }
}
