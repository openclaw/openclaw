import { lstatSync } from "node:fs";
import nodePath from "node:path";
import { readGitMetadataDirectories } from "../../infra/git-root.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { stagedInputPathDirectory } from "../../media/staged-inputs.js";
import { shellEscape } from "../../shared/shell-quote.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import {
  decodeLocalWorkspaceSourcePathSet,
  decodeLocalWorkspaceTree,
  localWorkspaceDigestBytes,
  localWorkspaceDigestReference,
  prepareLocalWorkspaceTreePacks,
  prepareLocalWorkspaceTreeUpdate,
} from "./local-workspace-cas.js";
import {
  readLocalWorkspaceSourcePathsZstd,
  readLocalWorkspaceTree,
} from "./local-workspace-cas.kernel.js";
import {
  prepareLocalWorkspaceFingerprints,
  rebindClonedWorkspaceFingerprints,
} from "./local-workspace-fingerprints.js";
import {
  prepareLocalWorkspaceArchive,
  localWorkspaceManifestDocument as manifestDocument,
  parseLocalWorkspaceSourcePaths,
  selectLocalWorkspaceCanonicalPaths,
  readLocalWorkspaceGitExclusions,
} from "./local-workspace-inventory.js";
import {
  createLocalWorkspaceManifestTree,
  createLocalWorkspaceBaselineTree,
  localWorkspaceManifestRootReference,
  updateLocalWorkspaceManifestTree,
  type LocalWorkspaceManifestChange,
  type LocalWorkspaceManifestNode,
  type LocalWorkspaceManifestRecord,
} from "./local-workspace-manifest-tree.js";
import { prepareLocalWorkspaceUpdate } from "./local-workspace-publication.js";
import type {
  LocalWorkspaceCheckpointReceipt,
  LocalWorkspaceManifestAction,
  LocalWorkspaceManifestCheckpoint,
  LocalWorkspaceManifestInput,
  LocalWorkspaceManifestScan,
  LocalWorkspaceManifestValue,
  LocalWorkspaceMutation,
  LocalWorkspacePreparedEntry,
} from "./local-workspace-store.types.js";
import {
  scanActualWorkspaceManifest,
  WorkspaceInventoryByteLimitError,
} from "./workspace-actual-manifest.js";
import {
  pruneWorkspaceHashMemo,
  withWorkspaceHashMemo,
  workspaceCtimeIsReusable,
  workspaceStatIdentity,
  type WorkspaceHashMemo,
} from "./workspace-hash-memo.js";
import {
  MAX_WORKSPACE_RESULT_CHANGED_PATHS,
  OVERSIZED_WORKSPACE_FILE_ERROR_CODE,
  WORKSPACE_INVENTORY_BYTE_LIMIT_CODE,
} from "./workspace-inventory-limits.js";
import { hasPathAncestor, sameEntry } from "./workspace-manifest-comparison.js";
import {
  gitFileMode,
  manifestPath,
  MAX_RECONCILIATION_FILE_BYTES,
  parseWorkerWorkspaceManifest,
  type WorkerWorkspaceManifest,
} from "./workspace-manifest.js";
import { workspacePathAncestors } from "./workspace-path-ancestors.js";
import {
  buildCacheInputPaths,
  IGNORED_WORKSPACE_BUILD_OUTPUT_ROOTS,
  isIgnoredWorkspaceBuildOutput,
  LEGACY_DERIVED_ELIGIBILITY_SUBSETS,
} from "./workspace-path-exclusions.js";

export function readLocalWorkspaceManifestRows(
  db: EngineConnection,
  input: LocalWorkspaceManifestInput,
) {
  return runSqliteReadSnapshotSync(db, () => readManifestRowsInSnapshot(db, input));
}

function readManifestRowsInSnapshot(db: EngineConnection, input: LocalWorkspaceManifestInput) {
  const query = getNodeSqliteKysely<DB>(db);
  const target =
    input.action.kind === "scan" || input.action.kind === "probe"
      ? input.action.target
      : input.action.kind === "archive"
        ? "canonical"
        : undefined;
  const needsSourcePaths =
    target !== undefined ||
    input.action.kind === "convert" ||
    input.action.kind === "repair" ||
    input.action.kind === "expire";
  const needsBothFingerprints = input.action.kind === "scan" && !input.action.prehash;
  const row = executeSqliteQueryTakeFirstSync(
    db,
    query
      .selectFrom("local_workspace_projections")
      .select([
        "revision",
        "projection_path",
        "base_commit",
        "baseline_json",
        "baseline_ref",
        "tree_root_digest",
        "source_paths_digest",
        "pending_ref",
      ])
      .select((eb) => [
        (needsSourcePaths ? eb.ref("source_paths_json") : eb.val("[]")).as("source_paths_json"),
        (target === "projection" || needsBothFingerprints
          ? eb.ref("canonical_fingerprints")
          : eb.val(null)
        ).as("canonical_fingerprints"),
        (target === "canonical" || needsBothFingerprints
          ? eb.ref("projection_fingerprints")
          : eb.val(null)
        ).as("projection_fingerprints"),
      ])
      .$if(input.action.kind === "repair", (builder) => builder.select("checkpoint_json"))
      .where("worktree_id", "=", input.id),
  );
  if (!row || row.revision !== input.revision) {
    throw new Error("Local workspace binding changed");
  }
  const snapshot: { row: typeof row; sourcePathsZstd?: Uint8Array } =
    needsSourcePaths && row.source_paths_digest
      ? { row, sourcePathsZstd: readLocalWorkspaceSourcePathsZstd(db, row.source_paths_digest) }
      : { row };
  if (
    row.tree_root_digest &&
    input.knownTreeRoot === localWorkspaceDigestReference(row.tree_root_digest) &&
    ["scan", "probe", "materialize", "archive"].includes(input.action.kind)
  ) {
    return { ...snapshot, records: undefined, knownPacks: undefined };
  }
  let records: string[] = [];
  const replacing =
    input.action.kind === "replace" ||
    input.action.kind === "repair" ||
    (input.action.kind === "prepare" && input.action.manifest.replace);
  if (row.tree_root_digest && (!replacing || input.action.kind === "repair")) {
    records = readLocalWorkspaceTree(db, row.tree_root_digest, {
      allowMissing: input.action.kind === "repair",
    });
  } else if (!row.baseline_json && !replacing) {
    for (const { node_json } of executeSqliteQuerySync(
      db,
      query
        .selectFrom("local_workspace_manifest_nodes")
        .select("node_json")
        .where("worktree_id", "=", input.id),
    ).rows) {
      records.push(node_json);
    }
  }
  const knownPacks =
    row.tree_root_digest && input.action.kind === "replace"
      ? readLocalWorkspaceTree(db, row.tree_root_digest, {
          referencesOnly: true,
          allowMissing: true,
        })
      : undefined;
  return { ...snapshot, records, ...(knownPacks ? { knownPacks } : {}) };
}

function prepareBaselineReplacement(
  row: Pick<
    ReturnType<typeof readLocalWorkspaceManifestRows>["row"],
    "revision" | "baseline_ref" | "tree_root_digest"
  >,
  manifest: WorkerWorkspaceManifest,
  patch: Extract<LocalWorkspaceMutation, { kind: "update" }>["patch"],
  knownPacks: ReadonlySet<string>,
  options?: Pick<
    Extract<LocalWorkspaceManifestAction, { kind: "replace" }>,
    "preparedDirectories" | "clonedDevice" | "manifestRef"
  >,
) {
  const records = createLocalWorkspaceBaselineTree(manifest, options?.preparedDirectories);
  const treeRoot = records.get("")!.treeRef;
  if (options?.clonedDevice !== undefined) {
    patch.projection_fingerprints = rebindClonedWorkspaceFingerprints(
      patch.projection_fingerprints,
      options.manifestRef,
      treeRoot,
      options.clonedDevice,
    );
  }
  return prepareLocalWorkspaceUpdate(
    {
      kind: "update",
      revision: row.revision,
      patch,
      manifest: {
        previousRoot: row.baseline_ref,
        resultingRoot: localWorkspaceManifestRootReference(records, manifest.baseCommit),
        records: [],
        removed: [],
        treeRoot,
        previousTreeRoot: row.tree_root_digest
          ? localWorkspaceDigestReference(row.tree_root_digest)
          : null,
        replace: true,
      },
    },
    prepareLocalWorkspaceTreePacks(records, undefined, knownPacks),
  );
}

type CanonicalInventory = {
  root: string;
  index: string | undefined;
  sourcePaths: string;
  sourceDigest?: string;
  paths: Set<string>;
  retained: string[];
  addedSourcePaths?: string;
  baseline?: { treeRef: string; directories: Set<string>; extra: string[] };
};

export type LocalWorkspaceScanReuse = {
  hashes: WorkspaceHashMemo;
  directories?: Map<string, string[]>;
  inventory?: CanonicalInventory;
};

function indexIdentity(root: string) {
  if (process.env.GIT_INDEX_FILE || process.env.GIT_DIR) {
    return undefined;
  }
  const metadata = readGitMetadataDirectories(root);
  if (!metadata) {
    return undefined;
  }
  try {
    const index = nodePath.join(metadata.gitDir, "index");
    const stats = lstatSync(index, { bigint: true, throwIfNoEntry: false });
    if (!stats) {
      return `${index}:absent`;
    }
    return stats.isFile() ? `${index}:${workspaceStatIdentity("gateway", stats)}` : undefined;
  } catch {
    return undefined;
  }
}

async function canonicalInventory(
  root: string,
  sourcePaths: string,
  reuse?: LocalWorkspaceScanReuse,
): Promise<CanonicalInventory> {
  const index = reuse && indexIdentity(root);
  const previous = reuse?.inventory;
  if (
    index &&
    previous?.index === index &&
    previous.root === root &&
    previous.sourcePaths === sourcePaths
  ) {
    return previous;
  }
  const admittedPaths = parseLocalWorkspaceSourcePaths(sourcePaths);
  const paths = await selectLocalWorkspaceCanonicalPaths({
    root,
    admittedPaths,
    assertCurrent: () => undefined,
  });
  const retained = [...buildCacheInputPaths(paths)];
  const inventory: CanonicalInventory = { root, index, sourcePaths, paths, retained };
  if (retained.length) {
    const known = new Set(admittedPaths);
    const added = retained.filter((entryPath) => !known.has(entryPath));
    if (added.length) {
      inventory.addedSourcePaths = JSON.stringify([...admittedPaths, ...added]);
    }
  }
  if (reuse) {
    reuse.inventory = inventory;
  }
  return inventory;
}

function readBaselinePaths(
  inventory: CanonicalInventory,
  records: ReadonlyMap<string, LocalWorkspaceManifestRecord>,
) {
  const treeRef = records.get("")!.treeRef;
  if (inventory.baseline?.treeRef === treeRef) {
    return inventory.baseline;
  }
  const directories = new Set<string>();
  const extra: string[] = [];
  for (const [entryPath, { node }] of records) {
    if (!entryPath) {
      continue;
    }
    if (node.type === "directory") {
      directories.add(entryPath);
    }
    if (!inventory.paths.has(entryPath)) {
      extra.push(entryPath);
    }
  }
  inventory.baseline = { treeRef, directories, extra };
  return inventory.baseline;
}

export async function executeLocalWorkspaceManifestRead(
  snapshot: ReturnType<typeof readLocalWorkspaceManifestRows>,
  action: LocalWorkspaceManifestAction,
  preparedRecords?: Map<string, LocalWorkspaceManifestRecord>,
  reuse?: LocalWorkspaceScanReuse,
): Promise<LocalWorkspaceManifestValue> {
  const { row } = snapshot;
  if (!preparedRecords && !snapshot.records) {
    throw new Error("Local workspace prepared baseline is unavailable");
  }
  const sourceDigest =
    reuse && row.source_paths_digest
      ? localWorkspaceDigestReference(row.source_paths_digest)
      : undefined;
  if (snapshot.sourcePathsZstd !== undefined) {
    row.source_paths_json =
      sourceDigest && reuse?.inventory?.sourceDigest === sourceDigest
        ? reuse.inventory.sourcePaths
        : decodeLocalWorkspaceSourcePathSet(snapshot.sourcePathsZstd);
    snapshot.sourcePathsZstd = undefined;
  }
  const baselineRecords =
    preparedRecords ?? decodeLocalWorkspaceTree(snapshot.records!, !row.tree_root_digest);
  snapshot.records = [];
  if (action.kind === "expire") {
    if (row.baseline_ref && !row.baseline_json && baselineRecords.size === 0) {
      throw new Error("Local workspace baseline nodes are missing");
    }
    const { checkLocalWorkspaceExpiry } = await import("./local-workspace-expiry.js");
    const checked = await checkLocalWorkspaceExpiry(row, action, baselineRecords);
    if (checked.kind === "replace" || !checked.accepted) {
      return checked.kind === "replace" ? checked : { kind: "expire" };
    }
    const knownPacks = new Set<string>();
    if (row.tree_root_digest) {
      knownPacks.add(localWorkspaceDigestReference(row.tree_root_digest));
      for (const { children } of baselineRecords.values()) {
        const child = children === null ? undefined : baselineRecords.get(children);
        if (child) {
          knownPacks.add(child.treeRef);
        }
      }
    }
    return {
      kind: "expire",
      accepted: prepareBaselineReplacement(
        row,
        checked.accepted,
        { pending_target: null, checkpoint_json: null },
        knownPacks,
      ),
    };
  }
  if (action.kind === "repair") {
    if (!row.baseline_ref) {
      throw new Error("Local workspace repair requires its saved baseline reference");
    }
    const expectedRoot = row.tree_root_digest
      ? localWorkspaceDigestReference(row.tree_root_digest)
      : row.baseline_ref;
    const retained = buildCacheInputPaths(parseLocalWorkspaceSourcePaths(row.source_paths_json));
    const receipt = row.checkpoint_json
      ? (JSON.parse(row.checkpoint_json) as LocalWorkspaceCheckpointReceipt) // SAFETY: Owner-written checkpoint.
      : undefined;
    const checkpoint =
      receipt?.kind === "rejected"
        ? receipt.checkpoint
          ? (JSON.parse(receipt.checkpoint) as LocalWorkspaceManifestCheckpoint) // SAFETY: Preserved owner-written checkpoint.
          : undefined
        : receipt;
    const documents = checkpoint
      ? [
          parseWorkerWorkspaceManifest(
            checkpoint.baseManifestRaw,
            checkpoint.baseManifestRef,
            [...retained],
            "stored",
          ),
          parseWorkerWorkspaceManifest(
            checkpoint.currentManifestRaw,
            checkpoint.currentManifestRef,
            [...retained],
            "stored",
          ),
        ].map(
          (manifest) =>
            new Map<string, LocalWorkspaceManifestNode>([
              ...manifest.entries.map((node) => [node.path, node] as const),
              ...(manifest.directories ?? []).map(
                (entryPath) =>
                  [entryPath, { path: entryPath, type: "directory" as const }] as const,
              ),
            ]),
        )
      : [];
    const baselinePaths = new Set(baselineRecords.keys());
    baselinePaths.delete("");
    const knownDirectories = new Set(
      [...baselineRecords.values()]
        .filter(({ node }) => node.type === "directory" && node.path !== "")
        .map(({ node }) => node.path),
    );
    for (const node of documents[1]?.values() ?? []) {
      if (node.type === "directory") {
        knownDirectories.add(node.path);
      }
    }
    let canonicalPaths: Set<string> | undefined;
    let scanFailure: unknown;
    for (const legacyDerivedEligibilitySubset of LEGACY_DERIVED_ELIGIBILITY_SUBSETS) {
      let projectionPaths: Set<string> | undefined;
      let projectionDirectories: Set<string> | undefined;
      for (const candidate of [
        "projection",
        "canonical",
        "canonicalWithProjectionPaths",
      ] as const) {
        const extendCanonical = candidate === "canonicalWithProjectionPaths";
        if (extendCanonical && !projectionPaths) {
          continue;
        }
        const root = candidate === "projection" ? row.projection_path : action.canonicalRoot;
        const nodes: LocalWorkspaceManifestNode[] = [];
        try {
          let includePaths: Set<string> | undefined;
          const preserveDirectories = new Set(knownDirectories);
          if (candidate !== "projection") {
            canonicalPaths ??= await selectLocalWorkspaceCanonicalPaths({
              root,
              admittedPaths: parseLocalWorkspaceSourcePaths(row.source_paths_json),
              baselinePaths,
              assertCurrent: () => undefined,
            });
            includePaths = new Set(canonicalPaths);
            if (extendCanonical) {
              for (const entryPath of projectionPaths!) {
                includePaths.add(entryPath);
              }
              for (const entryPath of projectionDirectories!) {
                preserveDirectories.add(entryPath);
              }
            }
            for (const document of documents) {
              for (const entryPath of document.keys()) {
                includePaths.add(entryPath);
              }
            }
          }
          await scanActualWorkspaceManifest({
            root,
            baseCommit: row.base_commit,
            includePaths,
            preserveDirectories,
            buildCacheInputs: retained,
            legacyDerivedEligibilitySubset,
            onEntry: (node) => nodes.push(node),
          });
        } catch (error) {
          scanFailure = error;
          continue;
        }
        if (candidate === "projection") {
          projectionPaths = new Set(nodes.map((node) => node.path));
          projectionDirectories = new Set(
            nodes.filter((node) => node.type === "directory").map((node) => node.path),
          );
        }
        const records = createLocalWorkspaceManifestTree(nodes);
        if (
          checkpoint &&
          records.get("")!.treeRef === checkpoint.treeRoot &&
          expectedRoot === checkpoint.previousTreeRoot
        ) {
          const [base, result] = documents;
          updateLocalWorkspaceManifestTree(
            records,
            [...new Set([...base!.keys(), ...result!.keys()])].map((entryPath) => ({
              path: entryPath,
              node: base!.get(entryPath),
            })),
          );
        }
        const treeRoot = records.get("")!.treeRef;
        const repairedNodes = [...records.values()]
          .map(({ node }) => node)
          .filter((node) => node.path !== "");
        const rebuiltRoot = row.tree_root_digest
          ? treeRoot
          : row.baseline_json
            ? manifestDocument(repairedNodes, row.base_commit, undefined, "stored").manifestRef
            : localWorkspaceManifestRootReference(records, row.base_commit);
        if (rebuiltRoot === expectedRoot) {
          return {
            kind: "replace",
            update: prepareLocalWorkspaceUpdate(
              {
                kind: "update",
                revision: row.revision,
                patch: {
                  tree_root_digest: localWorkspaceDigestBytes(treeRoot),
                  ...(!row.tree_root_digest && !row.pending_ref ? { baseline_json: null } : {}),
                  canonical_fingerprints: null,
                  projection_fingerprints: null,
                },
              },
              prepareLocalWorkspaceTreePacks(records),
            ),
          };
        }
      }
    }
    throw new Error(
      "Local workspace baseline nodes are missing and neither workspace matches the saved baseline or a verified checkpoint. " +
        `Both workspaces were preserved: canonical ${action.canonicalRoot}; sandbox ${row.projection_path}. ` +
        "A Gateway administrator must recover the saved baseline inventory before retrying the session. Inspect the preserved changes with: " +
        `diff -ru -- ${shellEscape(action.canonicalRoot)} ${shellEscape(row.projection_path)}. ` +
        "Do not recreate or delete either workspace; retrying cannot safely choose between divergent edits.",
      { cause: scanFailure },
    );
  }
  if (action.kind === "replace") {
    const manifest = parseWorkerWorkspaceManifest(
      action.rawManifest,
      action.manifestRef,
      action.buildCacheInputs,
    );
    return {
      kind: "replace",
      update: prepareBaselineReplacement(
        row,
        manifest,
        action.patch,
        new Set(snapshot.knownPacks),
        action,
      ),
    };
  }
  if (action.kind === "materialize" && row.baseline_json && row.baseline_ref) {
    return { kind: "materialize", rawManifest: row.baseline_json, manifestRef: row.baseline_ref };
  }
  let records = baselineRecords;
  const replacing = action.kind === "prepare" && action.manifest.replace;
  if (replacing) {
    records = new Map(action.manifest.records.map((record) => [record.node.path, record]));
  }
  if (!replacing && !row.tree_root_digest && row.baseline_json && row.baseline_ref) {
    const baseline = parseWorkerWorkspaceManifest(
      row.baseline_json,
      row.baseline_ref,
      undefined,
      "stored",
    );
    records = createLocalWorkspaceBaselineTree(baseline);
  } else if (records.size === 0) {
    if (row.baseline_ref) {
      throw new Error("Local workspace baseline nodes are missing");
    }
    records = createLocalWorkspaceManifestTree([]);
  }
  if (action.kind === "convert") {
    const nodes = Array.from(records.values(), ({ node }) => node).filter(
      (node) => node.path !== "",
    );
    if (!row.baseline_json) {
      records = createLocalWorkspaceManifestTree(nodes);
    }
    const rebuiltRef = row.baseline_json
      ? manifestDocument(nodes, row.base_commit, undefined, "stored").manifestRef
      : localWorkspaceManifestRootReference(records, row.base_commit);
    if (rebuiltRef !== row.baseline_ref) {
      return { kind: "rescan" };
    }
    return {
      kind: "replace",
      update: prepareLocalWorkspaceUpdate(
        {
          kind: "update",
          revision: row.revision,
          patch: {
            tree_root_digest: localWorkspaceDigestBytes(records.get("")!.treeRef),
            baseline_json: row.pending_ref ? row.baseline_json : null,
            baseline_ref: row.baseline_ref,
            source_paths_json: row.source_paths_json,
          },
        },
        prepareLocalWorkspaceTreePacks(records),
      ),
    };
  }
  if (action.kind === "prepare") {
    const manifest = action.manifest;
    if (!manifest.replace) {
      for (const entryPath of manifest.removed) {
        records.delete(entryPath);
      }
      for (const record of manifest.records) {
        records.set(record.node.path, record);
      }
    }
    return {
      kind: "replace",
      update: prepareLocalWorkspaceUpdate(
        {
          kind: "update",
          revision: row.revision,
          patch: action.patch,
          manifest: {
            ...manifest,
            records: [],
            removed: [],
            treeRoot: records.get("")!.treeRef,
            previousTreeRoot: row.tree_root_digest
              ? localWorkspaceDigestReference(row.tree_root_digest)
              : null,
          },
        },
        prepareLocalWorkspaceTreePacks(records),
      ),
    };
  }
  if (action.kind === "materialize") {
    return {
      kind: "materialize",
      ...manifestDocument(
        Array.from(records.values(), ({ node }) => node).filter((node) => node.path !== ""),
        row.base_commit,
        undefined,
        "stored",
      ),
    };
  }

  const target = action.kind === "archive" ? "canonical" : action.target;
  const inventory = await canonicalInventory(action.canonicalRoot, row.source_paths_json, reuse);
  inventory.sourceDigest = sourceDigest;
  const { paths: canonicalPaths, retained, addedSourcePaths } = inventory;
  const baseline = readBaselinePaths(inventory, records);
  const capture = action.kind === "scan" ? action.capture : undefined;
  const root =
    capture?.root ?? (target === "canonical" ? row.projection_path : action.canonicalRoot);
  const includePaths =
    target === "projection"
      ? baseline.extra.length
        ? new Set(canonicalPaths)
        : canonicalPaths
      : undefined;
  const loadGitIgnore = () =>
    readLocalWorkspaceGitExclusions(action.canonicalRoot, root, canonicalPaths);
  const needsGitIgnore = IGNORED_WORKSPACE_BUILD_OUTPUT_ROOTS.some((output) => {
    const topLevel = output.split("/", 1)[0]!;
    return includePaths ? includePaths.has(topLevel) || records.has(topLevel) : records.has(output);
  });
  const gitIgnore = needsGitIgnore ? await loadGitIgnore() : undefined;
  const excluded = new Set<string>();
  let preserveDirectories = baseline.directories;
  for (const entryPath of baseline.extra) {
    if (gitIgnore && isIgnoredWorkspaceBuildOutput(entryPath, gitIgnore.paths)) {
      excluded.add(entryPath);
      if (preserveDirectories.has(entryPath)) {
        if (preserveDirectories === baseline.directories) {
          preserveDirectories = new Set(preserveDirectories);
        }
        preserveDirectories.delete(entryPath);
      }
    } else {
      includePaths?.add(entryPath);
    }
  }
  const fingerprintTarget = target === "canonical" ? "projection" : "canonical";
  const previousFingerprints =
    fingerprintTarget === "canonical" ? row.canonical_fingerprints : row.projection_fingerprints;
  const seen = new Set<string>();
  let changes: LocalWorkspaceManifestChange[] = [];
  const omitOversizedFiles = action.kind !== "archive" && action.omitOversizedFiles;
  let omittedBySize = 0;
  const trackOversizedChanges = action.kind === "scan" && !omitOversizedFiles;
  let changedOversizedFile = false;
  const oversizedFiles: NonNullable<LocalWorkspaceManifestScan["oversizedFiles"]> = [];
  const previousTreeRoot = row.tree_root_digest
    ? localWorkspaceDigestReference(row.tree_root_digest)
    : null;
  const scanStartedAtMs = capture?.capturedAtMs ?? Date.now();
  const fingerprintScan = prepareLocalWorkspaceFingerprints(
    records,
    previousTreeRoot ?? records.get("")!.treeRef,
    previousTreeRoot ? previousFingerprints : null,
    scanStartedAtMs,
    capture,
  );
  const changedDuringProbe = new Error("Workspace changed during reuse probe");
  const prepared = new Map(
    action.kind === "scan" ? action.preparedEntries?.map((file) => [file.entry.path, file]) : [],
  );
  const preparedEntries: LocalWorkspacePreparedEntry[] = [];
  const existingObjects: Array<[string, string]> = [];
  if (reuse && action.kind === "probe" && !includePaths) {
    reuse.directories = new Map();
  }
  const scan = () =>
    scanActualWorkspaceManifest({
      root,
      baseCommit: row.base_commit,
      includePaths,
      gitIgnore,
      loadGitIgnore: !includePaths && !gitIgnore ? loadGitIgnore : undefined,
      preserveDirectories,
      buildCacheInputs: new Set(retained),
      reuseFile: (entryPath, stats) => {
        if (
          stats.size > MAX_RECONCILIATION_FILE_BYTES &&
          (target === "canonical" || trackOversizedChanges)
        ) {
          const previous = records.get(entryPath)?.node;
          if (previous?.type !== "file" || previous.size !== Number(stats.size)) {
            if (omitOversizedFiles) {
              manifestPath(entryPath);
              seen.add(entryPath);
              oversizedFiles.push([
                entryPath,
                canonicalPaths.has(entryPath) || previous !== undefined,
                String(stats.ctimeNs),
              ]);
              omittedBySize++;
              return "omit";
            }
            if (action.kind === "probe") {
              throw changedDuringProbe;
            }
            changedOversizedFile = trackOversizedChanges;
          } else if (
            trackOversizedChanges &&
            previous.mode !== gitFileMode(Number(stats.mode & 0o777n))
          ) {
            changedOversizedFile = true;
          }
        }
        const file = prepared.get(entryPath);
        if (
          file?.entry.type === "file" &&
          file.identity === workspaceStatIdentity("gateway", stats) &&
          workspaceCtimeIsReusable(stats.ctimeNs, scanStartedAtMs)
        ) {
          fingerprintScan.observe(entryPath, file.identity);
          return file.entry;
        }
        return fingerprintScan.reuseFile(entryPath, stats);
      },
      unchangedProbe: action.kind === "probe",
      probeDirectories: !includePaths && !capture ? reuse?.directories : undefined,
      btrfsSnapshot: capture !== undefined,
      onEntry(node, identity, reusable) {
        seen.add(node.path);
        const previous = records.get(node.path);
        const oversized = node.type === "file" && node.size > MAX_RECONCILIATION_FILE_BYTES;
        if (!sameEntry(previous?.node, node)) {
          const parentOfOmission = node.type === "directory" && oversizedFiles.length > 0;
          if (action.kind === "probe" && !parentOfOmission && !(omitOversizedFiles && oversized)) {
            throw changedDuringProbe;
          }
          changes.push({ path: node.path, node });
          if (oversized && trackOversizedChanges) {
            changedOversizedFile = true;
          }
          if (oversized && target === "canonical") {
            oversizedFiles.push([
              node.path,
              canonicalPaths.has(node.path) || records.has(node.path),
              identity?.split(":").at(-1) ?? node.sha256,
            ]);
            return;
          }
          if (node.type !== "directory") {
            if (action.kind === "scan" && action.prehash) {
              preparedEntries.push({ entry: node, identity: reusable ? identity : undefined });
            }
            const preparedEntry = prepared.get(node.path);
            if (preparedEntry?.objectId && sameEntry(preparedEntry.entry, node)) {
              existingObjects.push([node.path, preparedEntry.objectId]);
            }
          }
        }
        if (identity !== undefined) {
          fingerprintScan.observe(node.path, identity);
        }
      },
    });
  try {
    if (reuse) {
      await withWorkspaceHashMemo(reuse.hashes, scan);
    } else {
      await scan();
    }
  } catch (error) {
    if (error === changedDuringProbe) {
      return { kind: "rescan", entryCount: records.size };
    }
    // Keep staging's path validation and changed-path limit ahead of the file limit.
    if (error instanceof WorkspaceInventoryByteLimitError) {
      // The inventory can fill before the walker reaches the changed file.
      throw Object.assign(error, {
        code: changedOversizedFile
          ? OVERSIZED_WORKSPACE_FILE_ERROR_CODE
          : WORKSPACE_INVENTORY_BYTE_LIMIT_CODE,
      });
    }
    throw error;
  } finally {
    if (reuse?.hashes.size) {
      pruneWorkspaceHashMemo(reuse.hashes);
    }
  }
  if (inventory.index && inventory.index !== indexIdentity(action.canonicalRoot)) {
    if (action.kind === "probe") {
      return { kind: "rescan", entryCount: records.size };
    }
    return executeLocalWorkspaceManifestRead(snapshot, action, records);
  }
  if (changes.length || omittedBySize || seen.size !== records.size - 1) {
    for (const entryPath of records.keys()) {
      if (entryPath !== "" && !seen.has(entryPath)) {
        if (action.kind === "probe" && !oversizedFiles.length) {
          return { kind: "rescan", entryCount: records.size };
        }
        changes.push({ path: entryPath });
      }
    }
  }
  if (action.kind === "archive") {
    if (changes.length) {
      throw new Error("Local workspace changed before archive capture");
    }
    return await prepareLocalWorkspaceArchive({
      root: action.archiveRoot,
      snapshotCommit: action.snapshotCommit,
      records,
      baseCommit: row.base_commit,
      buildCacheInputs: retained,
    });
  }

  if (omitOversizedFiles && oversizedFiles.length) {
    if (changes.length + omittedBySize > MAX_WORKSPACE_RESULT_CHANGED_PATHS) {
      if (action.kind === "probe") {
        return { kind: "rescan", entryCount: records.size };
      }
      return executeLocalWorkspaceManifestRead(
        snapshot,
        { ...action, omitOversizedFiles: undefined },
        records,
      );
    }
    const preserved = new Set<string>();
    for (const [entryPath] of oversizedFiles) {
      preserved.add(entryPath);
      for (const ancestor of workspacePathAncestors(entryPath)) {
        if (records.get(ancestor)?.node.type !== "directory") {
          preserved.add(ancestor);
        }
      }
    }
    for (const entryPath of seen) {
      if (!preserved.has(entryPath)) {
        for (const ancestor of workspacePathAncestors(entryPath)) {
          preserved.delete(ancestor);
        }
      }
    }
    changes = changes.filter(
      ({ path }) => !preserved.has(path) && !hasPathAncestor(preserved, path),
    );
  }
  if (action.kind === "probe" && changes.length) {
    return { kind: "rescan", entryCount: records.size };
  }
  const inspected = new Set<string>();
  for (const change of changes) {
    inspected.add(change.path);
    for (const ancestor of workspacePathAncestors(change.path)) {
      inspected.add(ancestor);
    }
    const stagedDirectory = stagedInputPathDirectory(change.path);
    if (stagedDirectory) {
      inspected.add(`${stagedDirectory}/.gitignore`);
      for (const ancestor of workspacePathAncestors(`${stagedDirectory}/.gitignore`)) {
        inspected.add(ancestor);
      }
    }
  }
  const previousNodes: LocalWorkspaceManifestNode[] = [];
  for (const entryPath of inspected) {
    const previous = records.get(entryPath);
    if (previous && !excluded.has(entryPath)) {
      previousNodes.push(previous.node);
    }
  }
  const prehash = action.kind === "scan" && action.prehash;
  const oppositeFingerprints =
    !prehash && changes.length && previousTreeRoot
      ? prepareLocalWorkspaceFingerprints(
          records,
          previousTreeRoot,
          fingerprintTarget === "canonical"
            ? row.projection_fingerprints
            : row.canonical_fingerprints,
          scanStartedAtMs,
        )
      : undefined;
  let preparations: Uint8Array[] | undefined;
  if (prehash && changes.length) {
    records = new Map(records);
    updateLocalWorkspaceManifestTree(records, changes);
  } else {
    preparations = prepareLocalWorkspaceTreeUpdate(records, changes, inspected, previousTreeRoot);
  }
  const currentNodes: LocalWorkspaceManifestNode[] = [];
  for (const entryPath of inspected) {
    const current = records.get(entryPath);
    if (current) {
      currentNodes.push(current.node);
    }
  }
  const base = manifestDocument(previousNodes, row.base_commit, retained, "stored");
  const current = manifestDocument(currentNodes, row.base_commit, retained);
  const replace = row.tree_root_digest === null;
  const treeRoot = records.get("")!.treeRef;
  const resultingRoot = localWorkspaceManifestRootReference(records, row.base_commit);
  const blob = prehash && changes.length ? null : fingerprintScan.encode(records, treeRoot);
  const changedFingerprint =
    blob !== null &&
    blob !== previousFingerprints &&
    (!previousFingerprints || !blob.equals(previousFingerprints));
  const fingerprints: LocalWorkspaceManifestScan["fingerprints"] =
    blob && changedFingerprint
      ? { target: fingerprintTarget, blob: blob.toString("base64") }
      : undefined;
  if (fingerprints && oppositeFingerprints) {
    const rebound = oppositeFingerprints.encode(
      records,
      treeRoot,
      new Set(changes.map(({ path }) => path)),
    );
    if (rebound) {
      fingerprints.oppositeBlob = rebound.toString("base64");
    }
  }
  const unchanged = resultingRoot === row.baseline_ref;
  const observation =
    addedSourcePaths || (unchanged && changedFingerprint)
      ? prepareLocalWorkspaceUpdate({
          kind: "update",
          revision: row.revision,
          patch: {
            ...(addedSourcePaths ? { source_paths_json: addedSourcePaths } : {}),
            ...(unchanged && changedFingerprint
              ? {
                  [fingerprintTarget === "canonical"
                    ? "canonical_fingerprints"
                    : "projection_fingerprints"]: blob,
                }
              : {}),
          },
        })
      : undefined;
  return {
    version: 1,
    kind: "scan",
    ...(prehash ? { preparedEntries } : {}),
    ...(existingObjects.length ? { existingObjects } : {}),
    ...(oversizedFiles.length ? { oversizedFiles } : {}),
    previousRoot: row.baseline_ref,
    resultingRoot,
    treeRoot,
    previousTreeRoot,
    ...(fingerprints ? { fingerprints } : {}),
    preparations,
    records: [],
    observation,
    removed: [],
    ...(replace ? { replace: true } : {}),
    baseManifestRaw: base.rawManifest,
    baseManifestRef: base.manifestRef,
    currentManifestRaw: current.rawManifest,
    currentManifestRef: current.manifestRef,
    buildCacheInputs: retained,
  };
}
