import fs from "node:fs/promises";
import path from "node:path";
import {
  nativeWorktreeFilesystem,
  prepareWorktreeFilesystemMutation,
} from "../../agents/worktrees/filesystem-native.js";
import type { WorktreeWorkerAuthority } from "../../agents/worktrees/types.js";
import {
  composeSessionSourceAssertion,
  prepareSessionSourceEffect,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { runBestEffortCleanup } from "../../infra/non-fatal-cleanup.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { openCommandStdinFile } from "../../process/command-stdin-file.js";
import { runCommandWithTimeout, runExec } from "../../process/exec.js";
import type { WorkerLocalWorkspaceReconcileRequest } from "./tunnel-contract.js";
import { boundedWorkerError } from "./worker-error.js";
import {
  activeWorkspaceHashContext,
  withWorkspaceHashContext,
  withWorkspaceHashMemo,
} from "./workspace-hash-memo.js";
import { parseChangedWorkspaceResult } from "./workspace-manifest-comparison.js";
import type { WorkspaceStageInputSource } from "./workspace-manifest-computation.js";
import {
  prepareWorkspaceStageInput,
  prepareWorkspaceTemporaryDirectory,
  computeWorkspaceManifest,
} from "./workspace-manifest-worker.js";
import type {
  WorkerWorkspaceManifest,
  WorkerWorkspaceReconciliationJournalAdapter,
} from "./workspace-manifest.js";
import {
  applyStagedWorkerWorkspace,
  inspectAcceptedWorkerWorkspace,
  type WorkerWorkspaceApplyResult,
} from "./workspace-reconcile.js";
import {
  readWorkspaceResultRefObjects,
  requireWorkspaceResultGit as requireGit,
  updateWorkspaceResultRefs,
  withWorkspaceResultRefMutation,
  workspaceResultGitCommand as gitCommand,
  WORKSPACE_RESULT_GIT_TIMEOUT_MS as PATCH_TIMEOUT_MS,
} from "./workspace-result-git.js";
import { importWorkerWorkspaceHistory } from "./workspace-result-history.js";
import type {
  WorkerWorkspaceGitHistory,
  StagedWorkerWorkspaceInventory,
  StagedWorkerWorkspaceResult,
} from "./workspace-result-inventory.js";
import {
  requireWorkerResultStorageRef,
  WORKER_RESULT_CANDIDATE_REF_PREFIX,
  WORKER_RESULT_CLEANUP_REF_PREFIX,
  WORKER_RESULT_REF_PREFIX,
  WORKER_RESULT_REPLACED_REF_PREFIX,
} from "./workspace-result-inventory.js";
export { adoptStagedWorkerWorkspaceHistory } from "./workspace-result-history.js";

export const WORKER_INPUT_RESULT_SUFFIX = "-inputs";
const WORKER_RESULT_CLAIM_ID_PATTERN = /^[A-Za-z0-9-]+$/u;
const workspaceLog = createSubsystemLogger("gateway/worker-workspace");

export function workerWorkspaceTransferPaths(
  current: WorkerWorkspaceManifest,
  base: WorkerWorkspaceManifest,
  signal?: AbortSignal,
): string[] {
  signal?.throwIfAborted();
  return parseChangedWorkspaceResult(base, current, false).entries.map((entry) => entry.path);
}

function requireWorkerResultRef(ref: string): string {
  if (!ref.startsWith(`${WORKER_RESULT_REF_PREFIX}/`)) {
    throw new Error("Cloud workspace staged result reference is invalid");
  }
  return requireWorkerResultStorageRef(ref);
}

export function workerWorkspaceResultRef(claimId: string): string {
  if (!WORKER_RESULT_CLAIM_ID_PATTERN.test(claimId)) {
    throw new Error("Cloud workspace result claim id is invalid");
  }
  return `${WORKER_RESULT_REF_PREFIX}/${claimId}`;
}

export function preparedWorkerWorkspaceResultRef(stagedResultRef: string): string {
  const ref = requireWorkerResultRef(stagedResultRef);
  return `${WORKER_RESULT_CANDIDATE_REF_PREFIX}/${ref.slice(WORKER_RESULT_REF_PREFIX.length + 1)}`;
}

export function cleanupWorkerWorkspaceResultRef(stagedResultRef: string): string {
  const ref = requireWorkerResultRef(stagedResultRef);
  return `${WORKER_RESULT_CLEANUP_REF_PREFIX}/${ref.slice(WORKER_RESULT_REF_PREFIX.length + 1)}`;
}

export function isWorkerWorkspaceResultCleanupRef(ref: string): boolean {
  return ref.startsWith(`${WORKER_RESULT_CLEANUP_REF_PREFIX}/`);
}

async function hasGitAdminPath(root: string): Promise<boolean> {
  let current = root;
  while (true) {
    try {
      await fs.lstat(path.join(current, ".git"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

export async function hasWorkerWorkspaceResultRef(params: {
  root: string;
  stagedResultRef: string;
}): Promise<boolean> {
  let root: string;
  try {
    root = await fs.realpath(params.root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
  if (!(await hasGitAdminPath(root))) {
    const bare = await runCommandWithTimeout(
      gitCommand(root, ["rev-parse", "--is-bare-repository"]),
      {
        timeoutMs: resolveTimeoutMs("gateway.workspace-result-git", PATCH_TIMEOUT_MS),
        maxOutputBytes: 1024,
      },
    );
    if (bare.termination !== "exit" || bare.code !== 0 || bare.stdout.trim() !== "true") {
      return false;
    }
  }
  const result = await runCommandWithTimeout(
    gitCommand(root, [
      "show-ref",
      "--verify",
      "--quiet",
      requireWorkerResultStorageRef(params.stagedResultRef),
    ]),
    {
      timeoutMs: resolveTimeoutMs("gateway.workspace-result-git", PATCH_TIMEOUT_MS),
      maxOutputBytes: 1024 * 1024,
    },
  );
  if (result.termination === "exit" && result.code === 0) {
    return true;
  }
  if (result.termination === "exit" && result.code === 1) {
    return false;
  }
  throw new Error((result.stderr || result.stdout || "git show-ref failed").trim());
}

type StageWorkerWorkspaceResultParams = WorkspaceStageInputSource<string> & {
  root: string;
  stagingRoot: string;
  stagedResultRef: string;
  buildCacheInputs?: string[];
  assertCurrent?: SessionSourceAssertion;
  workerAuthority?: WorktreeWorkerAuthority;
  gitHistory?: WorkerWorkspaceGitHistory;
  gitPackPath?: string;
  parentCommit?: string;
  blobsOnly?: true;
};
async function stageWorkerWorkspaceResult(
  params: StageWorkerWorkspaceResultParams & { blobsOnly: true },
): Promise<Map<string, string>>;
async function stageWorkerWorkspaceResult(
  params: StageWorkerWorkspaceResultParams & { blobsOnly?: never },
): Promise<string>;
async function stageWorkerWorkspaceResult(
  params: StageWorkerWorkspaceResultParams,
): Promise<string | Map<string, string>> {
  const root = await fs.realpath(params.root);
  const baseEnv = { ...process.env };
  const probe = await runCommandWithTimeout(gitCommand(root, ["rev-parse", "--git-common-dir"]), {
    timeoutMs: resolveTimeoutMs("gateway.workspace-result-git", PATCH_TIMEOUT_MS),
    maxOutputBytes: 1024 * 1024,
    baseEnv,
  });
  const commonDir =
    probe.termination === "exit" && probe.code === 0 ? probe.stdout.trim() : undefined;
  if (commonDir === undefined) {
    await requireGit(root, ["init", "--quiet", "--object-format=sha1"], {
      baseEnv,
      beforeRun: params.assertCurrent,
      workerAuthority: params.workerAuthority,
    });
  }
  params.assertCurrent?.();
  const temporary = await prepareWorkspaceTemporaryDirectory("openclaw-workspace-import-", params);
  try {
    const inputPath = path.join(temporary, "fast-import");
    await importWorkerWorkspaceHistory({ ...params, root });
    params.assertCurrent?.();
    const paths = await prepareWorkspaceStageInput({ ...params, inputPath }, params);
    await using input = await openCommandStdinFile(inputPath);
    const { stdout } = await withWorkspaceResultRefMutation(
      root,
      async (queuedEnv) => {
        const commitGuard = composeSessionSourceAssertion([
          params.assertCurrent,
          params.workerAuthority?.assertCurrent,
        ]);
        const source = await prepareSessionSourceEffect(commitGuard);
        await using _ = {
          [Symbol.asyncDispose]: async () => await source.release?.(),
        };
        await prepareWorktreeFilesystemMutation(
          {
            commitGuard,
            workerAuthority: params.workerAuthority,
            signal: params.workerAuthority?.signal,
          },
          source,
        );
        source.assertCurrent();
        return await runExec("git", gitCommand(root, ["fast-import", "--quiet"]).slice(1), {
          baseEnv: queuedEnv,
          stdinFile: input.stdinFile,
          timeoutMs: resolveTimeoutMs("gateway.workspace-result-git", PATCH_TIMEOUT_MS),
          maxBuffer: 1024 * 1024,
        });
      },
      { commonDir, baseEnv },
    );
    const output = stdout.trim();
    if (!params.blobsOnly) {
      return output;
    }
    const objects = output ? output.split("\n") : [];
    if (!paths || paths.length !== objects.length) {
      throw new Error("Workspace checkpoint blob preparation is incomplete");
    }
    return new Map(paths.map((entryPath, index) => [entryPath, objects[index]!]));
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

export async function readStagedWorkerWorkspaceResult(
  root: string,
  stagedResultRef: string,
  buildCacheInputs?: string[],
) {
  return await computeWorkspaceManifest({
    type: "workspace.manifest.result",
    input: { root, ref: stagedResultRef, buildCacheInputs },
  });
}

type StagedWorkspaceSource = { root: string; stagedResultRef: string; buildCacheInputs?: string[] };

export async function withStagedWorkerWorkspaceResult<T>(
  params: StagedWorkspaceSource,
  use: (snapshot: StagedWorkerWorkspaceResult & { stagingRoot: string }) => Promise<T>,
): Promise<T> {
  return withMaterializedWorkerWorkspaceResult(
    (stagingRoot) =>
      computeWorkspaceManifest({
        type: "workspace.manifest.result",
        input: {
          root: params.root,
          ref: params.stagedResultRef,
          buildCacheInputs: params.buildCacheInputs,
          stagingRoot,
        },
      }),
    use,
  );
}

export async function withStagedWorkerWorkspaceManifest<T>(
  params: StagedWorkspaceSource & {
    reconciliation?: { baseManifestRef: string; alreadyAccepted?: boolean };
  },
  use: (snapshot: StagedWorkerWorkspaceInventory & { stagingRoot: string }) => Promise<T>,
): Promise<T> {
  return withMaterializedWorkerWorkspaceResult(
    (stagingRoot) =>
      computeWorkspaceManifest({
        type: "workspace.manifest.staged",
        input: {
          root: params.root,
          ref: params.stagedResultRef,
          buildCacheInputs: params.buildCacheInputs,
          stagingRoot,
          reconciliation: params.reconciliation,
        },
      }),
    use,
  );
}

async function withMaterializedWorkerWorkspaceResult<Snapshot, T>(
  read: (stagingRoot: string) => Promise<Snapshot>,
  use: (snapshot: Snapshot & { stagingRoot: string }) => Promise<T>,
): Promise<T> {
  const stagingRoot = await prepareWorkspaceTemporaryDirectory("openclaw-checkpoint-payload-");
  try {
    const snapshot = await read(stagingRoot);
    return await use({ ...snapshot, stagingRoot });
  } finally {
    await runBestEffortCleanup({
      cleanup: () => nativeWorktreeFilesystem.remove(stagingRoot, { commitGuard: () => {} }),
      onError: (error) =>
        workspaceLog.warn(`worker workspace staging cleanup failed: ${boundedWorkerError(error)}`),
    });
  }
}

export async function applyStagedWorkerWorkspaceResult(params: {
  root: string;
  stagedResultRef: string;
  expectedBaseManifestRef: string;
  alreadyAccepted?: boolean;
  additionalPaths?: ReadonlySet<string>;
  journal: WorkerWorkspaceReconciliationJournalAdapter;
  assertCurrent?: SessionSourceAssertion;
  workerAuthority?: WorktreeWorkerAuthority;
  publishAcceptedManifest?: (
    accepted: Omit<WorkerWorkspaceApplyResult, "verifyLocalStable">,
  ) => Promise<void>;
}): Promise<WorkerWorkspaceApplyResult & { changed: boolean }> {
  return await withWorkspaceHashContext(async () => {
    const root = await fs.realpath(params.root);
    return await withStagedWorkerWorkspaceManifest(
      {
        root,
        stagedResultRef: params.stagedResultRef,
        reconciliation: {
          baseManifestRef: params.expectedBaseManifestRef,
          alreadyAccepted: params.alreadyAccepted,
        },
      },
      async (staged) => {
        if (params.alreadyAccepted || staged.baseManifestRef !== params.expectedBaseManifestRef) {
          const accepted = await inspectAcceptedWorkerWorkspace({
            root,
            expectedManifestRef: params.expectedBaseManifestRef,
            allowAdvancedLocalState: true,
            reconciliation: staged.reconciliation,
            current: staged.current,
            additionalPaths: params.additionalPaths,
          });
          if (!accepted) {
            throw new Error("Cloud workspace staged result does not match the placement base");
          }
          params.assertCurrent?.();
          return {
            ...accepted,
            changed: staged.changed,
          };
        }
        const applied = await applyStagedWorkerWorkspace({
          root,
          stagingRoot: staged.stagingRoot,
          baseManifestRef: staged.baseManifestRef,
          currentManifestRef: staged.currentManifestRef,
          reconciliation: staged.reconciliation,
          current: staged.current,
          additionalPaths: params.additionalPaths,
          journal: params.journal,
          assertCurrent: params.assertCurrent,
          workerAuthority: params.workerAuthority,
          acceptance: { kind: "reconcile", publish: params.publishAcceptedManifest },
        });
        return { ...applied, changed: staged.changed };
      },
    );
  });
}

async function prepareRequestedWorkerWorkspaceResult(params: {
  request: WorkerLocalWorkspaceReconcileRequest;
  stagingRoot: string;
  currentManifestRef: string;
  baseManifestRaw: string;
  currentManifestRaw: string;
  gitHistory?: WorkerWorkspaceGitHistory;
  gitPackPath?: string;
  unchanged?: WorkerWorkspaceApplyResult;
  additionalPaths?: ReadonlySet<string>;
  publishAcceptedManifest?: (
    accepted: Omit<WorkerWorkspaceApplyResult, "verifyLocalStable">,
  ) => Promise<void>;
}) {
  const stagedResult = params.request.stagedResult;
  const candidateRef = preparedWorkerWorkspaceResultRef(stagedResult.ref);
  const { memo: hashMemo = new Map(), metrics } = activeWorkspaceHashContext() ?? {};
  let appliedWorkspaceResult: WorkerWorkspaceApplyResult | undefined;
  const root = await fs.realpath(params.request.localPath);
  const unchanged = params.unchanged;
  const commit = unchanged
    ? undefined
    : await stageWorkerWorkspaceResult({
        root,
        stagingRoot: params.stagingRoot,
        stagedResultRef: candidateRef,
        baseManifestRef: params.request.baseManifestRef,
        currentManifestRef: params.currentManifestRef,
        baseManifestRaw: params.baseManifestRaw,
        currentManifestRaw: params.currentManifestRaw,
        gitHistory: params.gitHistory,
        gitPackPath: params.gitPackPath,
        assertCurrent: params.request.assertCurrent,
      });
  const applyPreparedStagedResult = async () => {
    if (unchanged) {
      await unchanged.verifyLocalStable();
      params.request.assertCurrent?.();
      await params.request.journal.commit(unchanged.manifestRef);
      appliedWorkspaceResult = unchanged;
      return;
    }
    appliedWorkspaceResult = await withWorkspaceHashMemo(
      hashMemo,
      async () =>
        await applyStagedWorkerWorkspaceResult({
          root,
          stagedResultRef: candidateRef,
          expectedBaseManifestRef: params.request.baseManifestRef,
          additionalPaths: params.additionalPaths,
          journal: params.request.journal,
          assertCurrent: params.request.assertCurrent,
          publishAcceptedManifest: params.publishAcceptedManifest,
        }),
      metrics,
    );
  };
  const publishStagedResult = async () => {
    if (unchanged) {
      return;
    }
    await updateWorkspaceResultRefs(
      root,
      [{ ref: stagedResult.ref, objectId: commit }, { ref: candidateRef }],
      params.request.assertCurrent,
    );
    params.request.assertCurrent?.();
    await stagedResult.record(stagedResult.ref);
    params.request.assertCurrent?.();
  };
  return {
    applyPreparedStagedResult,
    ...(unchanged ? { acceptUnchangedStagedResult: applyPreparedStagedResult } : {}),
    getAppliedWorkspaceResult: () => appliedWorkspaceResult,
    verifyLocalStable: async () => {
      const local = appliedWorkspaceResult ?? unchanged;
      if (!local) {
        throw new Error("Cloud workspace staged result has not been applied");
      }
      await local.verifyLocalStable();
    },
    publishStagedResult,
    discardPreparedStagedResult: async () => {
      if (!unchanged) {
        if (appliedWorkspaceResult) {
          await publishStagedResult();
          return;
        }
        await deleteStagedWorkerWorkspaceResult({
          root: params.request.localPath,
          stagedResultRef: candidateRef,
          assertCurrent: params.request.assertCurrent,
        });
      }
    },
  };
}

export async function deleteStagedWorkerWorkspaceResult(params: {
  root: string;
  stagedResultRef: string;
  assertCurrent?: SessionSourceAssertion;
  workerAuthority?: WorktreeWorkerAuthority;
}): Promise<void> {
  const root = await fs.realpath(params.root);
  const stagedResultRef = requireWorkerResultStorageRef(params.stagedResultRef);
  await updateWorkspaceResultRefs(
    root,
    [
      { ref: stagedResultRef },
      ...(stagedResultRef.startsWith(`${WORKER_RESULT_REF_PREFIX}/`)
        ? [{ ref: preparedWorkerWorkspaceResultRef(stagedResultRef) }]
        : []),
    ],
    params.assertCurrent,
    params.workerAuthority,
  );
}

export async function moveStagedWorkerWorkspaceResultToCleanup(params: {
  root: string;
  stagedResultRef: string;
  assertCurrent?: SessionSourceAssertion;
  workerAuthority?: WorktreeWorkerAuthority;
}): Promise<string> {
  const root = await fs.realpath(params.root);
  const stagedResultRef = requireWorkerResultRef(params.stagedResultRef);
  const cleanupRef = cleanupWorkerWorkspaceResultRef(stagedResultRef);
  const commit = await requireGit(root, ["rev-parse", `${stagedResultRef}^{commit}`]);
  await updateWorkspaceResultRefs(
    root,
    [
      { ref: cleanupRef, objectId: commit },
      { ref: stagedResultRef },
      { ref: preparedWorkerWorkspaceResultRef(stagedResultRef) },
    ],
    params.assertCurrent,
    params.workerAuthority,
  );
  return cleanupRef;
}

export async function restoreStagedWorkerWorkspaceResultFromCleanup(params: {
  root: string;
  cleanupRef: string;
  stagedResultRef: string;
  assertCurrent?: SessionSourceAssertion;
  workerAuthority?: WorktreeWorkerAuthority;
}): Promise<void> {
  const root = await fs.realpath(params.root);
  const cleanupRef = requireWorkerResultStorageRef(params.cleanupRef);
  if (!isWorkerWorkspaceResultCleanupRef(cleanupRef)) {
    throw new Error("Cloud workspace cleanup result reference is invalid");
  }
  const stagedResultRef = requireWorkerResultRef(params.stagedResultRef);
  const commit = await requireGit(root, ["rev-parse", `${cleanupRef}^{commit}`]);
  await updateWorkspaceResultRefs(
    root,
    [{ ref: stagedResultRef, objectId: commit }, { ref: cleanupRef }],
    params.assertCurrent,
    params.workerAuthority,
  );
}

export async function publishAppliedWorkerWorkspaceResult(params: {
  root: string;
  claimId: string;
  assertCurrent?: SessionSourceAssertion;
}): Promise<string | undefined> {
  const root = await fs.realpath(params.root);
  for (const claimId of [params.claimId, `${params.claimId}${WORKER_INPUT_RESULT_SUFFIX}`]) {
    const stagedResultRef = workerWorkspaceResultRef(claimId);
    const preparedRef = preparedWorkerWorkspaceResultRef(stagedResultRef);
    if (await hasWorkerWorkspaceResultRef({ root, stagedResultRef: preparedRef })) {
      const objectId = await requireGit(root, ["rev-parse", `${preparedRef}^{commit}`]);
      await updateWorkspaceResultRefs(
        root,
        [{ ref: stagedResultRef, objectId }, { ref: preparedRef }],
        params.assertCurrent,
      );
      return stagedResultRef;
    }
  }
  return undefined;
}

export async function markWorkerWorkspaceResultReplaced(params: {
  root: string;
  stagedResultRef: string;
  assertCurrent?: SessionSourceAssertion;
}): Promise<void> {
  const root = await fs.realpath(params.root);
  const ref = requireWorkerResultRef(params.stagedResultRef);
  const id = ref.slice(WORKER_RESULT_REF_PREFIX.length + 1);
  await updateWorkspaceResultRefs(
    root,
    async () => {
      const objectId = (await readWorkspaceResultRefObjects(root, [ref])).get(ref);
      return objectId
        ? [{ ref: `${WORKER_RESULT_REPLACED_REF_PREFIX}/${Date.now()}/${id}`, objectId }]
        : [];
    },
    params.assertCurrent,
  );
}

export async function deleteExpiredReplacedWorkspaceResults(params: {
  root: string;
  expiresBefore: number;
  assertCurrent?: SessionSourceAssertion;
}): Promise<void> {
  const root = await fs.realpath(params.root);
  const output = await requireGit(root, [
    "for-each-ref",
    "--format=%(refname)",
    `${WORKER_RESULT_REPLACED_REF_PREFIX}/`,
  ]);
  const expired = output.split("\n").flatMap((marker) => {
    const [replacedAt, id] = marker.slice(WORKER_RESULT_REPLACED_REF_PREFIX.length + 1).split("/");
    return id && Number(replacedAt) < params.expiresBefore
      ? [marker, workerWorkspaceResultRef(id)]
      : [];
  });
  if (expired.length > 0) {
    await updateWorkspaceResultRefs(
      root,
      [...new Set(expired)].map((ref) => ({ ref })),
      params.assertCurrent,
    );
  }
}

export async function deleteWorkerWorkspaceResultCleanupRefs(params: {
  root: string;
  retainedRefs?: () => ReadonlySet<string> | Promise<ReadonlySet<string>>;
}): Promise<void> {
  const root = await fs.realpath(params.root);
  const output = await requireGit(root, [
    "for-each-ref",
    "--format=%(refname)",
    `${WORKER_RESULT_CLEANUP_REF_PREFIX}/`,
  ]);
  const cleanupRefs = output.split("\n").filter(Boolean);
  if (cleanupRefs.length > 0) {
    await updateWorkspaceResultRefs(root, async () => {
      const retainedRefs = await params.retainedRefs?.();
      return cleanupRefs
        .map(requireWorkerResultStorageRef)
        .filter((ref) => !retainedRefs?.has(ref))
        .map((ref) => ({ ref }));
    });
  }
}

export const workerWorkspaceResultStaging = {
  prepareRequestedWorkerWorkspaceResult,
  stageWorkerWorkspaceResult,
};
