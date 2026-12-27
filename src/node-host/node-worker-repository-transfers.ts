import fs from "node:fs/promises";
import path from "node:path";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { prepareWorkspaceReconciliation } from "../gateway/worker-environments/workspace-manifest-comparison.js";
import type {
  WorkerWorkspaceManifest,
  WorkerWorkspaceReconciliationJournal,
} from "../gateway/worker-environments/workspace-manifest.js";
import { applyStagedWorkerWorkspace } from "../gateway/worker-environments/workspace-reconcile.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import {
  NODE_WORKSPACE_EMPTY_MANIFEST,
  NODE_WORKSPACE_EMPTY_MANIFEST_REF,
} from "../worker/node-workspace-transfer-protocol.js";
import type { NodeWorkerCommandIsolation } from "./node-worker-command-filesystem.js";
import { withNodeWorkerTempWorkspace } from "./node-worker-workspace-admission.js";
import { readWorkspaceManifest, runWorkspaceCommand } from "./node-worker-workspace-commands.js";

export async function readNodeRepositoryCheckpointBase(params: {
  manifestHome: string;
  baseManifestRef: string;
  current: WorkerWorkspaceManifest;
}): Promise<WorkerWorkspaceManifest> {
  const { manifest: base } = await readWorkspaceManifest(
    params.manifestHome,
    params.baseManifestRef,
  );
  if (!base.baseCommit || base.baseCommit !== params.current.baseCommit) {
    throw new Error("Repository checkpoint does not match the cloned commit");
  }
  return base;
}

export async function applyNodeRepositoryCheckpoint(params: {
  workspaceDir: string;
  stagingRoot: string;
  baseManifestRef: string;
  currentManifestRef: string;
  base: WorkerWorkspaceManifest;
  current: WorkerWorkspaceManifest;
  signal?: AbortSignal;
}): Promise<void> {
  params.signal?.throwIfAborted();
  let journal: WorkerWorkspaceReconciliationJournal | undefined;
  const applied = await applyStagedWorkerWorkspace({
    root: params.workspaceDir,
    assertCurrent: () => params.signal?.throwIfAborted(),
    stagingRoot: params.stagingRoot,
    baseManifestRef: params.baseManifestRef,
    currentManifestRef: params.currentManifestRef,
    reconciliation: prepareWorkspaceReconciliation(params.base, params.current),
    current: params.current,
    acceptance: { kind: "reconcile" },
    journal: {
      load: async () => journal,
      begin: async (next) => {
        journal = next;
      },
      commit: async () => {
        journal = undefined;
      },
      abort: async () => {
        journal = undefined;
      },
    },
  });
  params.signal?.throwIfAborted();
  if (applied.conflictPaths.length || applied.manifestRef !== params.currentManifestRef) {
    throw new Error("Repository checkpoint conflicts with its freshly cloned base");
  }
  await applied.verifyLocalStable();
  params.signal?.throwIfAborted();
}

export async function withNodeRepositoryPublication<T>(
  params: {
    workspaceDir: string;
    manifestHome: string;
    baseCommit: string;
    baseManifestRef: string;
    signal?: AbortSignal;
    isolation?: NodeWorkerCommandIsolation;
  },
  upload: (root: string) => Promise<T>,
): Promise<T> {
  if (params.baseManifestRef !== NODE_WORKSPACE_EMPTY_MANIFEST_REF) {
    throw new Error("Publication transfer baseline is invalid");
  }
  return await withNodeWorkerTempWorkspace(
    {
      rootDir: path.join(params.manifestHome, ".openclaw-worker", "publication"),
      prefix: "worker-publication-",
    },
    async (publication) => {
      await runWorkspaceCommand({
        workspaceDir: params.workspaceDir,
        homeDir: params.manifestHome,
        isolation: params.isolation,
        outputDirectories: [publication.dir],
        argv: [
          process.execPath,
          ...resolveRuntimeWorkerArgv(
            resolveRuntimeProcessEntrypointUrl("nodeWorkspacePublicationSnapshot"),
          ),
          params.workspaceDir,
          params.baseCommit,
          publication.dir,
          String(resolveTimeoutMs("gateway.publication.snapshot-git", 60_000)),
        ],
        signal: params.signal,
      });
      const manifests = path.join(params.manifestHome, ".openclaw-worker", "manifests");
      await fs.mkdir(manifests, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        path.join(manifests, `${NODE_WORKSPACE_EMPTY_MANIFEST_REF.slice("sha256:".length)}.json`),
        NODE_WORKSPACE_EMPTY_MANIFEST,
        { mode: 0o600 },
      );
      return await upload(publication.dir);
    },
  );
}
