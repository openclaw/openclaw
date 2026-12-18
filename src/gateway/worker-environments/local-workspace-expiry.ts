import { assertLocalWorkspaceDirectory } from "./local-workspace-checkout.js";
import {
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
  serializeWorkerWorkspaceManifest,
  serializeWorkerWorkspaceManifestDocument,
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
  const capture = async (
    directories: readonly string[],
    gitIgnore?: Awaited<ReturnType<typeof readLocalWorkspaceGitExclusions>>,
    inspectFile?: Parameters<typeof readActualWorkspaceManifestImpl>[1],
    checkDiscoveredCount?: (count: number) => void,
  ) => {
    await assertLocalWorkspaceDirectory(row.projection_path);
    return readActualWorkspaceManifestImpl(
      {
        root: row.projection_path,
        baseCommit: row.base_commit,
        preserveDirectories: new Set(directories),
        buildCacheInputs: new Set(retained),
        gitIgnore,
        checkDiscoveredCount,
      },
      inspectFile,
    );
  };
  const assertUnchanged = (unchanged: boolean) => {
    if (!unchanged) {
      throw new Error("Local sandbox has unaccepted edits; restore its worktree before cleanup");
    }
  };
  // An added ordinary file must survive manifest projection. Leave staged inputs and
  // derived paths to the full comparison because their inclusion can depend on siblings.
  const checkAddedFile = (path: string) => {
    assertUnchanged(isDerivedWorkspacePath(path, false, true));
  };
  if (
    action.worktree.removedAt !== undefined &&
    row.tree_root_digest &&
    !row.baseline_json &&
    !row.pending_ref
  ) {
    const { rawManifest, entries } = serializeWorkerWorkspaceManifestDocument(
      localWorkspaceManifestFromNodes(nodes, row.base_commit, retained),
    );
    let includedPaths: Set<string> | undefined;
    const actual = await capture(
      entries.filter((entry) => entry.type === "directory").map((entry) => entry.path),
      undefined,
      (path, stats) => {
        const node = records.get(path)?.node;
        if (!node) {
          checkAddedFile(path);
        } else if (node.type === "file" && node.size !== Number(stats.size)) {
          includedPaths ??= new Set(entries.map((entry) => entry.path));
          assertUnchanged(!includedPaths.has(path));
        }
        return undefined;
      },
      (count) => assertUnchanged(count >= entries.length),
    );
    assertUnchanged(actual.rawManifest === rawManifest);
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
  let checkReceiptCount: ((count: number) => void) | undefined;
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
      checkReceiptCount = (count) => {
        // A stored receipt can include derived paths. Both accepted forms must
        // be too large before a short inventory proves an edit.
        if (count < currentNodes.size) {
          assertUnchanged(
            count >= serializeWorkerWorkspaceManifestDocument(receipt.current).entries.length,
          );
        }
      };
      inspectReceiptFile = (path, stats) => {
        const entry = currentNodes.get(path);
        if (!entry) {
          checkAddedFile(path);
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
    const gitIgnore =
      action.worktree.removedAt === undefined
        ? await readLocalWorkspaceGitExclusions(
            action.worktree.path,
            row.projection_path,
            await selectLocalWorkspaceCanonicalPaths({
              root: action.worktree.path,
              preparedPaths: paths,
              baselinePaths: new Set([
                ...directories,
                ...manifest.entries.map((entry) => entry.path),
              ]),
              assertCurrent: () => {},
            }),
          )
        : undefined;
    const actual = await capture(directories, gitIgnore, inspectReceiptFile, checkReceiptCount);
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
