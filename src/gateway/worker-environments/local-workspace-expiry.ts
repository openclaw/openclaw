import { assertLocalWorkspaceDirectory } from "./local-workspace-checkout.js";
import {
  createRetiredBunCacheFilter,
  localWorkspaceManifestDocument,
  localWorkspaceManifestFromNodes,
  prepareLocalWorkspaceBuildInputs,
  readLocalWorkspaceGitExclusions,
  selectLocalWorkspaceCanonicalPaths,
} from "./local-workspace-inventory.js";
import type { LocalWorkspaceManifestRecord } from "./local-workspace-manifest-tree.js";
import { prepareLocalWorkspaceUpdate } from "./local-workspace-publication.js";
import type {
  LocalWorkspaceManifestAction,
  LocalWorkspaceManifestValue,
  LocalWorkspaceProjection,
} from "./local-workspace-store.types.js";
import { readActualWorkspaceManifestImpl } from "./workspace-actual-manifest.js";
import {
  parseWorkerWorkspaceManifest,
  prepareWorkerWorkspaceManifestDocument,
  serializeWorkerWorkspaceManifest,
  type WorkerWorkspaceManifest,
} from "./workspace-manifest.js";
import { isDerivedWorkspacePath } from "./workspace-path-exclusions.js";
import { loadStagedWorkerWorkspace } from "./workspace-result-inventory.runtime.js";

export async function checkLocalWorkspaceExpiry(
  row: Pick<
    LocalWorkspaceProjection,
    | "revision"
    | "projection_path"
    | "base_commit"
    | "baseline_ref"
    | "baseline_json"
    | "tree_root_digest"
    | "pending_ref"
    | "source_paths_json"
  >,
  action: Extract<LocalWorkspaceManifestAction, { kind: "expire" }>,
  records: ReadonlyMap<string, LocalWorkspaceManifestRecord>,
): Promise<
  | Extract<LocalWorkspaceManifestValue, { kind: "replace" }>
  | { kind: "expire"; accepted?: WorkerWorkspaceManifest }
> {
  let sourcePaths: string | undefined;
  const { paths, retained } = await prepareLocalWorkspaceBuildInputs({
    worktree: action.worktree,
    projection: row,
    assertCurrent: () => {},
    retainSourcePaths: async (serializedPaths) => {
      sourcePaths = serializedPaths;
    },
  });
  if (sourcePaths !== undefined) {
    return {
      kind: "replace",
      update: prepareLocalWorkspaceUpdate({
        kind: "update",
        revision: row.revision,
        patch: { source_paths_json: sourcePaths },
      }),
    };
  }

  const nodes = Array.from(records.values(), ({ node }) => node).filter((node) => node.path);
  type RetiredChecks = {
    checkDiscoveredCount: (count: number) => void;
    findNode: (path: string) => LocalWorkspaceManifestRecord["node"] | undefined;
  };
  const capture = async (
    directories: readonly string[],
    isSaved: (entryPath: string) => boolean,
    gitIgnore?: Awaited<ReturnType<typeof readLocalWorkspaceGitExclusions>>,
    inspectFile?: Parameters<typeof readActualWorkspaceManifestImpl>[1],
    retired?: RetiredChecks,
  ) => {
    await assertLocalWorkspaceDirectory(row.projection_path);
    return readActualWorkspaceManifestImpl(
      {
        root: row.projection_path,
        baseCommit: row.base_commit,
        preserveDirectories: new Set(directories),
        buildCacheInputs: new Set(retained),
        gitIgnore,
        skipFile:
          action.worktree.removedAt === undefined
            ? undefined
            : createRetiredBunCacheFilter(action.worktree.repoRoot, row.projection_path, isSaved),
        checkDiscoveredCount: retired?.checkDiscoveredCount,
        checkFileDigest:
          retired &&
          ((path, sha256) => {
            const node = retired.findNode(path);
            if (node?.type === "file" && node.sha256 !== sha256) {
              assertMayBeExcluded(path);
            }
          }),
      },
      inspectFile,
    );
  };
  const assertUnchanged = (unchanged: boolean) => {
    if (!unchanged) {
      throw new Error("Local sandbox has unaccepted edits; restore its worktree before cleanup");
    }
  };
  // An ordinary file must survive manifest projection. Leave staged inputs and
  // derived paths to the full comparison because their inclusion can depend on siblings.
  const assertMayBeExcluded = (path: string) => {
    assertUnchanged(isDerivedWorkspacePath(path, false, true));
  };
  if (
    action.worktree.removedAt !== undefined &&
    row.tree_root_digest &&
    !row.baseline_json &&
    !row.pending_ref
  ) {
    // Check paths and sizes now. Only encode the full baseline if the scan reaches the comparison.
    const expected = prepareWorkerWorkspaceManifestDocument(
      localWorkspaceManifestFromNodes(nodes, row.base_commit, retained),
    );
    const { entries } = expected;
    let includedPaths: Set<string> | undefined;
    const actual = await capture(
      entries.filter((entry) => entry.type === "directory").map((entry) => entry.path),
      (entryPath) => records.has(entryPath),
      undefined,
      (path, stats) => {
        const node = records.get(path)?.node;
        if (!node) {
          assertMayBeExcluded(path);
        } else if (node.type === "file" && node.size !== Number(stats.size)) {
          includedPaths ??= new Set(entries.map((entry) => entry.path));
          assertUnchanged(!includedPaths.has(path));
        }
        return undefined;
      },
      {
        checkDiscoveredCount: (count) => assertUnchanged(count >= entries.length),
        findNode: (path) => records.get(path)?.node,
      },
    );
    assertUnchanged(actual.rawManifest === JSON.stringify(expected));
    return { kind: "expire" };
  }

  const baseline = row.baseline_ref
    ? row.baseline_json
      ? { rawManifest: row.baseline_json, manifestRef: row.baseline_ref }
      : localWorkspaceManifestDocument(nodes, row.base_commit, undefined, "stored")
    : undefined;
  let accepted = baseline;
  let manifest: WorkerWorkspaceManifest | undefined;
  let inspectReceiptFile: Parameters<typeof readActualWorkspaceManifestImpl>[1];
  let receiptChecks: RetiredChecks | undefined;
  if (action.checkReceipt && row.pending_ref) {
    const receipt = await loadStagedWorkerWorkspace(
      action.worktree.repoRoot,
      row.pending_ref,
      retained,
    );
    if (
      receipt.baseManifestRef !== baseline?.manifestRef &&
      receipt.currentManifestRef !== baseline?.manifestRef
    ) {
      throw new Error("Archive retention receipt changed");
    }
    if (
      row.baseline_json &&
      baseline &&
      !(
        baseline.manifestRef === receipt.currentManifestRef &&
        baseline.rawManifest === receipt.currentManifestRaw
      ) &&
      !(
        baseline.manifestRef === receipt.baseManifestRef &&
        baseline.rawManifest === receipt.baseManifestRaw
      )
    ) {
      parseWorkerWorkspaceManifest(baseline.rawManifest, baseline.manifestRef, retained);
    }
    accepted = { rawManifest: receipt.currentManifestRaw, manifestRef: receipt.currentManifestRef };
    manifest = receipt.current;
    if (action.worktree.removedAt !== undefined) {
      const { currentNodes } = receipt.nodes;
      receiptChecks = {
        findNode: (path) => currentNodes.get(path),
        checkDiscoveredCount: (count) => {
          // A stored receipt can include derived paths. Both accepted forms must
          // be too large before a short inventory proves an edit.
          if (count < currentNodes.size) {
            assertUnchanged(
              count >= prepareWorkerWorkspaceManifestDocument(receipt.current).entries.length,
            );
          }
        },
      };
      inspectReceiptFile = (path, stats) => {
        const entry = currentNodes.get(path);
        if (!entry) {
          assertMayBeExcluded(path);
        } else if (entry.type === "file") {
          assertUnchanged(entry.size === Number(stats.size));
        }
        return undefined;
      };
    }
  } else if (accepted) {
    manifest = parseWorkerWorkspaceManifest(accepted.rawManifest, accepted.manifestRef, retained);
  }
  if (accepted && manifest) {
    const directories = manifest.directories ?? [];
    const savedPaths = new Set([...directories, ...manifest.entries.map((entry) => entry.path)]);
    const gitIgnore =
      action.worktree.removedAt === undefined
        ? await readLocalWorkspaceGitExclusions(
            action.worktree.path,
            row.projection_path,
            await selectLocalWorkspaceCanonicalPaths({
              root: action.worktree.path,
              preparedPaths: paths,
              baselinePaths: savedPaths,
              assertCurrent: () => {},
            }),
          )
        : undefined;
    const actual = await capture(
      directories,
      (entryPath) => savedPaths.has(entryPath),
      gitIgnore,
      inspectReceiptFile,
      receiptChecks,
    );
    assertUnchanged(
      actual.rawManifest === accepted.rawManifest ||
        actual.rawManifest === serializeWorkerWorkspaceManifest(manifest),
    );
  }
  return {
    kind: "expire",
    accepted: row.pending_ref ? manifest : undefined,
  };
}
