import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  captureWorkspaceFilesystemEvidence,
  createWorkspaceFilesystemSource,
} from "../../agents/workspace-state-guard.js";
import type { WorktreeWorkerAuthority } from "../../agents/worktrees/types.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { hasErrnoCode } from "../../infra/errno.js";
import {
  stagedInputDirectoriesFromEntries,
  stagedInputPathDirectory,
} from "../../media/staged-inputs.js";
import { AcceptedWorkspacePublicationIndeterminateError } from "./workspace-accepted-publication.js";
import { withWorkspaceHashContext } from "./workspace-hash-memo.js";
import {
  MAX_WORKSPACE_RESULT_CHANGED_PATHS,
  WorkspaceResultLimitError,
} from "./workspace-inventory-limits.js";
import type { WorkspaceReconciliationPreparation } from "./workspace-manifest-comparison.js";
import type { WorkspaceReconciliationOperations } from "./workspace-manifest-computation.js";
import {
  captureWorkspaceManifest,
  prepareWorkspacePatch,
  prepareWorkspaceTemporaryDirectory,
  runWorkspaceFilesystemComputation,
} from "./workspace-manifest-worker.js";
import type {
  WorkerWorkspaceManifest,
  WorkerWorkspaceManifestEntry,
  WorkerWorkspaceReconciliationJournal,
  WorkerWorkspaceReconciliationJournalAdapter,
} from "./workspace-manifest.js";
import {
  createWorkspaceManifestVerifier,
  preflightWorkspaceApply,
  prepareWorkspaceDirectoryChanges,
  retainedConflictPaths,
  type WorkerWorkspaceApplyResult,
} from "./workspace-reconcile-core.js";
import { reconciliationDirectories } from "./workspace-reconcile-derived-paths.js";
import { removeCutOffWorkspaceFiles } from "./workspace-reconcile-fs.js";
import { recoverWorkerWorkspaceReconciliation } from "./workspace-reconcile-recovery.js";

type WorkspaceApplyParameters = {
  root: string;
  stagingRoot: string;
  baseManifestRef: string;
  currentManifestRef: string;
  reconciliation: WorkspaceReconciliationPreparation;
  current: WorkerWorkspaceManifest;
  additionalPaths?: ReadonlySet<string>;
  journal: WorkerWorkspaceReconciliationJournalAdapter;
  assertCurrent?: () => void;
  workerAuthority?: WorktreeWorkerAuthority;
  freezeTarget?: () => Promise<void>;
  onPhase?: (phase: "preflight" | "patch" | "capture" | "verification" | "apply") => void;
  acceptance:
    | {
        kind: "reconcile";
        publish?: (accepted: {
          manifestRef: string;
          manifest: WorkerWorkspaceManifest;
          conflictPaths: string[];
        }) => Promise<void>;
      }
    | { kind: "exact-target"; verify: () => Promise<void> }
    | {
        kind: "checkpoint";
        verifyOnly?: boolean;
        publish: (conflictPaths: string[]) => Promise<void>;
      };
};

export function applyStagedWorkerWorkspace(
  params: WorkspaceApplyParameters & { acceptance: { kind: "checkpoint" } },
): Promise<Pick<WorkerWorkspaceApplyResult, "conflictPaths">>;
export function applyStagedWorkerWorkspace(
  params: WorkspaceApplyParameters & { acceptance: { kind: "reconcile" | "exact-target" } },
): Promise<WorkerWorkspaceApplyResult>;
export function applyStagedWorkerWorkspace(
  params: WorkspaceApplyParameters,
): Promise<Pick<WorkerWorkspaceApplyResult, "conflictPaths">>;
export async function applyStagedWorkerWorkspace(
  params: WorkspaceApplyParameters,
): Promise<Pick<WorkerWorkspaceApplyResult, "conflictPaths">> {
  const { preflight: preflightInput, includePaths: preparedPaths } = params.reconciliation;
  if (preflightInput.changedPaths.length > MAX_WORKSPACE_RESULT_CHANGED_PATHS) {
    throw new WorkspaceResultLimitError(
      `Workspace result changes ${preflightInput.changedPaths.length} files/directories (limit ${MAX_WORKSPACE_RESULT_CHANGED_PATHS}).`,
    );
  }
  return await withWorkspaceHashContext(async () => {
    const target =
      params.workerAuthority?.workspaceEvidence?.find(
        (evidence) => evidence.workspaceDir === params.root,
      ) ?? (await captureWorkspaceFilesystemEvidence(params.root));
    const root = target.canonical;
    const filesystemAuthority = {
      workerAuthority: params.workerAuthority,
      assertCurrent: composeSessionSourceAssertion([
        params.assertCurrent,
        createWorkspaceFilesystemSource(target, () => {}),
      ]),
    };
    const baseNodes = new Map(preflightInput.baseNodes);
    const currentNodes = new Map(preflightInput.currentNodes);
    const changed = new Set(preflightInput.changedPaths);
    const buildCacheInputs =
      preflightInput.buildCacheInputs === undefined
        ? undefined
        : new Set(preflightInput.buildCacheInputs);
    const stagedInputDirectories = stagedInputDirectoriesFromEntries(params.current.entries);
    const acceptance = params.acceptance;
    const acceptExactTarget = async (
      verify: () => Promise<void>,
    ): Promise<WorkerWorkspaceApplyResult> => {
      await verify();
      params.assertCurrent?.();
      await params.journal.commit(params.currentManifestRef);
      return {
        manifest: params.current,
        manifestRef: params.currentManifestRef,
        conflictPaths: [],
        verifyLocalStable: verify,
      };
    };
    const candidates: WorkspaceReconciliationOperations["workspace.reconcile.ownership"]["input"]["candidates"] =
      [];
    if (stagedInputDirectories.size > 0) {
      for (const entryPath of currentNodes.keys()) {
        const directory = stagedInputPathDirectory(entryPath);
        if (directory && stagedInputDirectories.has(directory)) {
          candidates.push({
            path: entryPath,
            directory,
            changesMarker: entryPath === `${directory}/.gitignore` && changed.has(entryPath),
            isNew: !baseNodes.has(entryPath),
          });
        }
      }
    }
    const assertInputOwnership = async () => {
      if (stagedInputDirectories.size === 0) {
        return;
      }
      await runWorkspaceFilesystemComputation(
        {
          type: "workspace.reconcile.ownership",
          input: { root: params.root, stagedInputDirectories, candidates },
        },
        filesystemAuthority,
      );
    };
    await assertInputOwnership();
    const preserveDirectories = new Set(
      reconciliationDirectories(
        params.current.directories,
        stagedInputDirectories,
        buildCacheInputs && [...buildCacheInputs],
      ),
    );
    const inspectPaths = () => {
      params.onPhase?.("preflight");
      return preflightWorkspaceApply({ root, ...preflightInput });
    };
    // A Files reservation permits no other writes. Even applicable deletions
    // must stay pending until the administrator and the staged result agree.
    const verifyOnly = acceptance.kind === "checkpoint" && acceptance.verifyOnly;
    if (verifyOnly) {
      await params.freezeTarget?.();
    }
    const preflight = await inspectPaths();
    const includePaths =
      preparedPaths && new Set([...preparedPaths, ...(params.additionalPaths ?? [])]);
    if (includePaths) {
      for (const entryPath of currentNodes.keys()) {
        if (
          !baseNodes.has(entryPath) &&
          !params.additionalPaths?.has(entryPath) &&
          !preflight.applyPaths.has(entryPath)
        ) {
          includePaths.delete(entryPath);
        }
      }
      for (const entryPath of includePaths) {
        const separator = entryPath.lastIndexOf("/");
        if (separator !== -1) {
          includePaths.add(entryPath.slice(0, separator));
        }
      }
    }
    const acceptReconciled = async (
      reconcile: Extract<typeof acceptance, { kind: "reconcile" | "checkpoint" }>,
      preparedPreflight?: Awaited<ReturnType<typeof inspectPaths>>,
    ) => {
      if (reconcile.kind === "checkpoint") {
        const finalPreflight = preparedPreflight ?? (await inspectPaths());
        params.assertCurrent?.();
        const conflictPaths = retainedConflictPaths(
          finalPreflight,
          verifyOnly ? undefined : preflight.applyPaths,
        );
        await reconcile.publish(conflictPaths);
        params.assertCurrent?.();
        await params.journal.commit(params.currentManifestRef);
        return { conflictPaths };
      }
      params.onPhase?.("capture");
      const actual = await captureWorkspaceManifest({
        root,
        baseCommit: params.current.baseCommit,
        preserveDirectories,
        includePaths,
        buildCacheInputs,
      });
      const finalPreflight = preparedPreflight ?? (await inspectPaths());
      const verifyLocalStable = createWorkspaceManifestVerifier({
        root,
        expectedRef: actual.manifestRef,
        baseCommit: actual.manifest.baseCommit,
        preserveDirectories,
        includePaths,
        buildCacheInputs,
      });
      if (!params.freezeTarget) {
        params.onPhase?.("verification");
        await verifyLocalStable();
      }
      const conflictPaths = retainedConflictPaths(finalPreflight, preflight.applyPaths);
      params.assertCurrent?.();
      await reconcile.publish?.({ ...actual, conflictPaths });
      params.assertCurrent?.();
      await params.journal.commit(actual.manifestRef);
      return {
        ...actual,
        conflictPaths,
        verifyLocalStable,
      };
    };
    if (verifyOnly) {
      return await acceptReconciled(acceptance, preflight);
    }
    if (preflight.applyPaths.size === 0 && preflight.conflictPaths.length === 0) {
      await params.freezeTarget?.();
      return acceptance.kind === "exact-target"
        ? await acceptExactTarget(acceptance.verify)
        : await acceptReconciled(acceptance, changed.size === 0 ? preflight : undefined);
    }
    const baseEntries = [...baseNodes.values()].filter(
      (entry): entry is WorkerWorkspaceManifestEntry =>
        entry.type !== "directory" &&
        changed.has(entry.path) &&
        preflight.applyPaths.has(entry.path),
    );
    const appliedEntries = [...currentNodes.values()].filter(
      (entry): entry is WorkerWorkspaceManifestEntry =>
        entry.type !== "directory" &&
        changed.has(entry.path) &&
        preflight.applyPaths.has(entry.path),
    );
    const baseDirectories = [...preflight.applyPaths]
      .filter((entryPath) => baseNodes.get(entryPath)?.type === "directory")
      .toSorted();
    const appliedDirectories = [...preflight.applyPaths]
      .filter((entryPath) => currentNodes.get(entryPath)?.type === "directory")
      .toSorted();
    params.onPhase?.("patch");
    const snapshot = await prepareWorkspacePatch({
      root,
      stagingRoot: params.stagingRoot,
      baseEntries,
      appliedEntries,
      publicationCopy:
        acceptance.kind === "checkpoint" && typeof params.journal.begin === "function",
    });
    await params.freezeTarget?.();
    const confirmedPreflight = await inspectPaths();
    if (!isDeepStrictEqual(confirmedPreflight, preflight)) {
      throw new Error("Gateway workspace changed while cloud reconciliation was being prepared");
    }
    await assertInputOwnership();
    const journal: WorkerWorkspaceReconciliationJournal = {
      version: 1,
      temporaryNonce: randomBytes(16).toString("hex"),
      baseManifestRef: params.baseManifestRef,
      currentManifestRef: params.currentManifestRef,
      baseEntries,
      appliedEntries,
      baseDirectories,
      appliedDirectories,
      baseTree: snapshot.baseTree,
      basePackSha256: snapshot.basePackSha256,
      basePack: snapshot.basePack,
    };
    params.assertCurrent?.();
    await params.journal.begin?.(journal, snapshot.publicationPack?.slice());
    let filesWritten = false;
    try {
      params.onPhase?.("apply");
      const temporary = await prepareWorkspaceTemporaryDirectory("openclaw-workspace-apply-input-");
      try {
        const patchPath = path.join(temporary, "patch");
        await fs.writeFile(patchPath, snapshot.patch);
        await runWorkspaceFilesystemComputation(
          {
            type: "workspace.reconcile.apply",
            input: {
              root: params.root,
              directories: prepareWorkspaceDirectoryChanges({
                baseNodes,
                currentNodes,
                applyPaths: preflight.applyPaths,
              }),
              appliedEntries: appliedEntries.filter((entry) => {
                const base = baseNodes.get(entry.path);
                return !base || base.type === "directory";
              }),
              buildCacheInputs,
              patchPath,
            },
          },
          filesystemAuthority,
        );
        filesWritten = true;
      } finally {
        await fs.rm(temporary, { recursive: true, force: true });
      }
      if (acceptance.kind === "exact-target") {
        await inspectPaths();
      } else {
        return await acceptReconciled(acceptance);
      }
    } catch (error) {
      if (
        error instanceof AcceptedWorkspacePublicationIndeterminateError ||
        hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED") ||
        hasErrnoCode(error, "WORKSPACE_ALIAS_REPOINTED")
      ) {
        throw error;
      }
      params.assertCurrent?.();
      try {
        if (!filesWritten) {
          await removeCutOffWorkspaceFiles({
            root,
            stagingRoot: params.stagingRoot,
            baseNodes,
            appliedEntries,
            assertCurrent: filesystemAuthority.assertCurrent,
          });
        }
        await recoverWorkerWorkspaceReconciliation({
          root: params.root,
          journal,
          buildCacheInputs: buildCacheInputs && [...buildCacheInputs],
          ...filesystemAuthority,
        });
        params.assertCurrent?.();
        await params.journal.abort();
      } catch (rollbackError) {
        const recoveryError = new Error("Cloud reconciliation failed and rollback needs recovery", {
          cause: error,
        });
        Object.defineProperty(recoveryError, "rollbackError", { value: rollbackError });
        throw recoveryError;
      }
      throw error;
    }
    return await acceptExactTarget(acceptance.verify);
  });
}
