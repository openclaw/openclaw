import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import path from "node:path";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { splitNullBuffer } from "../../agents/worktrees/git-path-inventory.js";
import { requireGitBuffer, runGit } from "../../agents/worktrees/git.js";
import { startWorktreePreparationPhase } from "../../agents/worktrees/preparation-timing.js";
import type { ManagedWorktreeRecord } from "../../agents/worktrees/types.js";
import { listDirectoryTreeStrict } from "../../infra/directory-walk.js";
import type { LocalWorkspaceSyncTarget } from "./local-workspace-checkpoint.js";
import type {
  LocalWorkspaceManifestRecord,
  LocalWorkspaceManifestNode,
} from "./local-workspace-manifest-tree.js";
import type { LocalWorkspaceStore } from "./local-workspace-store.js";
import type {
  LocalWorkspaceManifestAction,
  LocalWorkspacePreparedUpdate,
  LocalWorkspaceManifestValue,
  LocalWorkspaceProjection,
} from "./local-workspace-store.types.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import {
  serializeWorkerWorkspaceManifest,
  type WorkerWorkspaceManifest,
  type WorkspaceManifestPathPolicy,
} from "./workspace-manifest.js";
import { workspacePathAncestors } from "./workspace-path-ancestors.js";
import {
  BUN_CACHE_ROOT,
  buildCacheInputPaths,
  IGNORED_WORKSPACE_BUILD_OUTPUT_ROOTS,
  isBunCacheFile,
} from "./workspace-path-exclusions.js";

export function createLocalWorkspaceManifestReader(params: {
  store: LocalWorkspaceStore;
  current: () => LocalWorkspaceProjection;
  owner: LocalWorkspaceOwner;
  accept: (update: LocalWorkspacePreparedUpdate) => Promise<LocalWorkspaceProjection>;
}) {
  const repair = async () => {
    const replacement = await params.store.manifest(params.current(), {
      kind: "repair",
      canonicalRoot: params.owner.worktree.path,
    });
    if (replacement.kind !== "replace") {
      throw new Error("Local workspace baseline repair is missing");
    }
    await params.accept(replacement.update);
  };
  const probeUnchanged = async (
    targets: readonly LocalWorkspaceSyncTarget[],
    markProbe?: (target: LocalWorkspaceSyncTarget) => void,
  ) => {
    let row = params.store.get();
    if (
      !row?.baseline_ref ||
      !row.tree_root_digest ||
      row.pending_ref ||
      row.journal_json ||
      row.paused_runtimes_json
    ) {
      return undefined;
    }
    params.current();
    let omissions: LocalWorkspaceStore["omissions"];
    const pending = [...targets];
    while (pending.length) {
      const target = pending.shift()!;
      let finish: (() => void) | undefined;
      const probe = (direction: LocalWorkspaceSyncTarget): LocalWorkspaceManifestAction => {
        finish?.();
        markProbe?.(direction);
        finish = startWorktreePreparationPhase(
          direction === "canonical" ? "synchronizeCanonical" : "synchronizeProjection",
        );
        return {
          kind: "probe",
          target: direction,
          omitOversizedFiles: direction === "canonical" ? true : undefined,
          canonicalRoot: params.owner.worktree.path,
        };
      };
      let snapshot: LocalWorkspaceManifestValue;
      try {
        snapshot = await params.store.manifest(
          row,
          probe(target),
          undefined,
          target === "canonical" && pending[0] === "projection"
            ? () => probe(pending.shift()!)
            : undefined,
        );
      } catch {
        params.store.signal.throwIfAborted();
        params.store.assertCurrent();
        return undefined;
      } finally {
        finish?.();
      }
      params.store.assertCurrent();
      if (snapshot.kind !== "scan" || snapshot.resultingRoot !== snapshot.previousRoot) {
        return undefined;
      }
      if (target === "canonical") {
        omissions = snapshot.oversizedFiles;
      }
      if (snapshot.observation) {
        row = await params.accept(snapshot.observation);
      }
    }
    params.store.omissions = omissions;
    return row.projection_path;
  };
  return {
    repair,
    probeUnchanged,
    read: async (action: LocalWorkspaceManifestAction, assertCurrent?: () => void) => {
      try {
        return await params.store.manifest(params.current(), action, assertCurrent);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !error.message.includes("Local workspace baseline nodes are missing")
        ) {
          throw error;
        }
        await repair();
        return await params.store.manifest(params.current(), action, assertCurrent);
      }
    },
  };
}

function decodeLocalWorkspaceGitPaths(listed: Buffer): string[] {
  if (!isUtf8(listed)) {
    throw new Error(
      "Local sandbox source paths must be UTF-8; rename the invalid Git path before retrying",
    );
  }
  return listed.toString("utf8").split("\0").filter(Boolean);
}

export function parseLocalWorkspaceSourcePaths(value: string): string[] {
  const paths: unknown = JSON.parse(value);
  if (!isStringArray(paths)) {
    throw new Error("Invalid local workspace source admission");
  }
  return paths;
}

export async function readLocalWorkspaceGitExclusions(
  root: string,
  projection: string,
  retainedPaths: ReadonlySet<string>,
  selectedPath?: string,
) {
  const listed = await requireGitBuffer(root, [
    `--work-tree=${projection}`,
    "ls-files",
    "--full-name",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
    ...(selectedPath === undefined
      ? ["--directory", "--", ...IGNORED_WORKSPACE_BUILD_OUTPUT_ROOTS]
      : ["--", `:(literal)${selectedPath}`]),
  ]);
  return { paths: new Set(decodeLocalWorkspaceGitPaths(listed)), retainedPaths };
}

export async function readRetiredBunCacheExclusions(
  repoRoot: string,
  projection: string,
  isSaved: (entryPath: string) => boolean,
) {
  const cached = await listDirectoryTreeStrict(path.join(projection, BUN_CACHE_ROOT)).catch(
    () => [],
  );
  const paths = new Set<string>();
  for (const { dirent, relativePath } of cached) {
    const entryPath = path.join(BUN_CACHE_ROOT, relativePath).replaceAll(path.sep, "/");
    if (dirent.isFile() && isBunCacheFile(entryPath) && !isSaved(entryPath)) {
      paths.add(entryPath);
    }
  }
  if (!paths.size) {
    return undefined;
  }
  const ignored = await runGit(repoRoot, [
    `--work-tree=${projection}`,
    "check-ignore",
    "--no-index",
    "--quiet",
    BUN_CACHE_ROOT,
  ]);
  return ignored.termination === "exit" && ignored.code === 0
    ? { paths, retainedPaths: new Set<string>() }
    : undefined;
}

export async function admitLocalWorkspaceSourcePaths(params: {
  root: string;
  signal: AbortSignal;
  assertCurrent: () => void;
}): Promise<string> {
  const listed = await requireGitBuffer(
    params.root,
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { signal: params.signal, beforeRun: params.assertCurrent },
  );
  params.assertCurrent();
  return JSON.stringify([...new Set(decodeLocalWorkspaceGitPaths(listed))]);
}

export async function selectLocalWorkspaceCanonicalPaths(params: {
  root: string;
  admittedPaths?: readonly string[];
  preparedPaths?: ReadonlySet<string>;
  baselinePaths?: ReadonlySet<string>;
  signal?: AbortSignal;
  assertCurrent: () => void;
}): Promise<Set<string>> {
  params.signal?.throwIfAborted();
  params.assertCurrent();
  let paths: Set<string>;
  if (params.preparedPaths) {
    paths = new Set(params.preparedPaths);
  } else {
    const listed = await requireGitBuffer(params.root, ["ls-files", "--cached", "-z"], {
      signal: params.signal,
      beforeRun: params.assertCurrent,
    });
    params.assertCurrent();
    paths = new Set(params.admittedPaths);
    for (const entryPath of decodeLocalWorkspaceGitPaths(listed)) {
      paths.add(entryPath);
    }
  }
  if (params.baselinePaths) {
    for (const entryPath of params.baselinePaths) {
      paths.add(entryPath);
    }
  }
  for (const entryPath of paths) {
    const separator = entryPath.lastIndexOf("/");
    if (separator !== -1) {
      paths.add(entryPath.slice(0, separator));
    }
  }
  return paths;
}

export async function prepareLocalWorkspaceBuildInputs(params: {
  worktree: Pick<ManagedWorktreeRecord, "path" | "repoRoot" | "removedAt" | "snapshotRef">;
  projection: Pick<LocalWorkspaceProjection, "source_paths_json" | "baseline_ref">;
  signal?: AbortSignal;
  assertCurrent: () => void;
  retainSourcePaths: (sourcePaths: string) => Promise<void>;
}) {
  const { worktree, projection, signal, assertCurrent } = params;
  const admitted = parseLocalWorkspaceSourcePaths(projection.source_paths_json);
  const paths =
    worktree.removedAt === undefined
      ? await selectLocalWorkspaceCanonicalPaths({
          root: worktree.path,
          admittedPaths: admitted,
          signal,
          assertCurrent,
        })
      : new Set(admitted);
  const retained = buildCacheInputPaths(paths);
  if (worktree.snapshotRef && projection.baseline_ref) {
    const archived = await requireGitBuffer(
      worktree.repoRoot,
      ["ls-tree", "-r", "-z", "--name-only", worktree.snapshotRef],
      { signal, beforeRun: assertCurrent },
    );
    assertCurrent();
    for (const entryPath of buildCacheInputPaths(decodeLocalWorkspaceGitPaths(archived))) {
      retained.add(entryPath);
      paths.add(entryPath);
    }
  }
  if (retained.size) {
    const admittedCount = admitted.length;
    const known = new Set(admitted);
    for (const entryPath of retained) {
      if (!known.has(entryPath)) {
        admitted.push(entryPath);
      }
    }
    if (admitted.length > admittedCount) {
      await params.retainSourcePaths(JSON.stringify(admitted));
    }
  }
  return {
    paths,
    retained: [...retained],
  };
}

type ArchiveBaselineInput = {
  root: string;
  snapshotCommit: string;
  manifest: WorkerWorkspaceManifest;
  signal?: AbortSignal;
  assertCurrent: () => void;
};

async function selectArchiveManifest(params: ArchiveBaselineInput) {
  const { signal, assertCurrent } = params;
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(params.snapshotCommit)) {
    throw new Error("Invalid archive snapshot commit");
  }
  const listed = await requireGitBuffer(
    params.root,
    ["ls-tree", "-r", "-z", "--name-only", params.snapshotCommit],
    {
      signal,
      beforeRun: assertCurrent,
      maxOutputBytes: 64 * 1024 * 1024,
    },
  );
  assertCurrent();
  const paths = new Set(splitNullBuffer(listed).map((entry) => entry.toString("hex")));
  const entries = params.manifest.entries.filter((entry) =>
    paths.has(Buffer.from(entry.path).toString("hex")),
  );
  const directories = new Set<string>();
  for (const entry of entries) {
    for (const parent of workspacePathAncestors(entry.path)) {
      directories.add(parent);
    }
  }
  if (
    entries.length === params.manifest.entries.length &&
    directories.size === (params.manifest.directories?.length ?? 0) &&
    params.manifest.directories?.every((directory) => directories.has(directory)) !== false
  ) {
    return params.manifest;
  }
  return {
    ...params.manifest,
    entries,
    directories: [...directories].toSorted(),
  };
}

export function localWorkspaceManifestDocument(
  nodes: Iterable<LocalWorkspaceManifestNode>,
  baseCommit: string,
  retained?: string[],
  pathPolicy: WorkspaceManifestPathPolicy = "current",
) {
  return archiveDocument(localWorkspaceManifestFromNodes(nodes, baseCommit, retained), pathPolicy);
}

export function localWorkspaceManifestFromNodes(
  nodes: Iterable<LocalWorkspaceManifestNode>,
  baseCommit: string,
  retained?: string[],
): WorkerWorkspaceManifest {
  const manifest: WorkerWorkspaceManifest = {
    version: 1,
    baseCommit,
    entries: [],
    directories: [],
    ...(retained ? { buildCacheInputs: retained } : {}),
  };
  for (const node of nodes) {
    if (node.type === "directory") {
      manifest.directories!.push(node.path);
    } else {
      manifest.entries.push(node);
    }
  }
  return manifest;
}

function archiveDocument(
  manifest: WorkerWorkspaceManifest,
  pathPolicy: WorkspaceManifestPathPolicy = "current",
) {
  const rawManifest = serializeWorkerWorkspaceManifest(manifest, pathPolicy);
  return {
    rawManifest,
    manifestRef: "sha256:" + createHash("sha256").update(rawManifest).digest("hex"),
  };
}

export async function captureLocalWorkspaceArchiveBaseline(params: ArchiveBaselineInput) {
  return archiveDocument(await selectArchiveManifest(params));
}

export async function prepareLocalWorkspaceArchive(params: {
  root: string;
  snapshotCommit: string;
  records: ReadonlyMap<string, LocalWorkspaceManifestRecord>;
  baseCommit: string;
  buildCacheInputs: string[];
}): Promise<Extract<LocalWorkspaceManifestValue, { kind: "archive" }>> {
  const manifest: WorkerWorkspaceManifest = {
    version: 1,
    baseCommit: params.baseCommit,
    buildCacheInputs: params.buildCacheInputs,
    entries: [],
    directories: [],
  };
  for (const { node } of params.records.values()) {
    if (node.type !== "directory") {
      manifest.entries.push(node);
    } else if (node.path !== "") {
      manifest.directories!.push(node.path);
    }
  }
  const base = await selectArchiveManifest({ ...params, manifest, assertCurrent: () => undefined });
  return base === manifest
    ? { kind: "archive" }
    : {
        kind: "archive",
        overlay: { base: archiveDocument(base), accepted: archiveDocument(manifest) },
      };
}
