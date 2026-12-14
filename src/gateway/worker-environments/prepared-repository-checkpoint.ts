import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isMissingPathError } from "../../infra/errors.js";
import { pathEntryExists } from "../../infra/path-existence.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getSessionRepositoryWorkspaceStore } from "../../state/session-repository-workspaces.js";
import type { SessionRepositoryWorkspaceRecord } from "../../state/session-repository-workspaces.types.js";
import { NODE_WORKSPACE_EMPTY_MANIFEST_REF } from "../../worker/node-workspace-transfer-protocol.js";
import type { NodeWorkspaceTransferService } from "./node-workspace-transfer-service.js";
import { removeNodeWorkspaceUpload } from "./node-workspace-upload-reader.js";
import { publicationRef } from "./session-repository-checkpoint-refs.js";
import { stageRepositoryCheckpointArtifacts } from "./session-repository-checkpoints.js";
import type { PreparedRepositoryWorkspace } from "./tunnel-contract.js";
import {
  publishImmutableWorkspaceResultRefs,
  requireWorkspaceResultGit,
  workspaceResultCheckpointInitArgs,
  readWorkspaceResultRefObjects,
} from "./workspace-result-git.js";
import {
  readStagedWorkerWorkspaceResult,
  workerWorkspaceResultRef,
} from "./workspace-result-staging.js";

const workspaceLog = createSubsystemLogger("gateway/worker-workspace");
export type PreparedRepositorySnapshot = { providerId: string; snapshotId: string };
const ownerDigest = (value: string) => createHash("sha256").update(value).digest("hex");

const initialCheckpointRef = workerWorkspaceResultRef("prepared-initial");
const checkpointRefs = [initialCheckpointRef, publicationRef(initialCheckpointRef)];
type PreparedCheckpointIdentity = Pick<
  PreparedRepositoryWorkspace,
  "baseCommit" | "sourceManifestRef" | "preparedManifestRef"
> & { environmentId: string; snapshot?: PreparedRepositorySnapshot };
// Compact receipts only: the path binds the physical state root, snapshot (or
// reserve), commit and both content manifests. Recipe admission stays with bind.
const admittedCheckpoints = new Map<string, ReadonlyMap<string, string>>();

function rememberCheckpoint(root: string, objects: ReadonlyMap<string, string>) {
  admittedCheckpoints.set(root, objects);
  if (admittedCheckpoints.size > 64) {
    admittedCheckpoints.delete(admittedCheckpoints.keys().next().value!);
  }
}

export function preparedRepositoryArtifactPath(
  environmentId: string,
  prepared?: Pick<
    PreparedRepositoryWorkspace,
    "baseCommit" | "sourceManifestRef" | "preparedManifestRef"
  >,
  snapshot?: PreparedRepositorySnapshot,
) {
  const state = path.dirname(getSessionRepositoryWorkspaceStore().path);
  const root = snapshot
    ? path.join(
        state,
        "prepared-repository-snapshots",
        ownerDigest(snapshot.providerId),
        ownerDigest(snapshot.snapshotId),
      )
    : path.join(state, "prepared-repository-checkpoints", ownerDigest(environmentId));
  return prepared
    ? path.join(
        root,
        createHash("sha256")
          .update(
            JSON.stringify([
              prepared.baseCommit,
              prepared.sourceManifestRef,
              prepared.preparedManifestRef,
            ]),
          )
          .digest("hex") + ".git",
      )
    : root;
}

async function removeArtifactRoot(root: string) {
  for (const admitted of admittedCheckpoints.keys()) {
    if (admitted.startsWith(root + path.sep)) {
      admittedCheckpoints.delete(admitted);
    }
  }
  await fs.rm(root, { recursive: true, force: true });
}

export async function removePreparedRepositoryArtifacts(environmentId: string) {
  await removeArtifactRoot(preparedRepositoryArtifactPath(environmentId));
}

/** Admit restored immutable artifacts before READY; misses keep ordinary capture. */
export async function readPreparedRepositoryCheckpoint(params: PreparedCheckpointIdentity) {
  const root = preparedRepositoryArtifactPath(params.environmentId, params, params.snapshot);
  const admitted = admittedCheckpoints.get(root);
  if (admitted) {
    return { root, objects: admitted };
  }
  try {
    const manifest = await readStagedWorkerWorkspaceResult(root, initialCheckpointRef);
    const objects = await readWorkspaceResultRefObjects(root, checkpointRefs);
    if (
      manifest.base.baseCommit !== params.baseCommit ||
      manifest.baseManifestRef !== params.sourceManifestRef ||
      manifest.currentManifestRef !== params.preparedManifestRef ||
      checkpointRefs.some((ref) => !objects.has(ref))
    ) {
      return undefined;
    }
    rememberCheckpoint(root, objects);
    return { root, objects };
  } catch {
    return undefined;
  }
}

/** The existing provider maintenance owner retires artifacts only after its snapshot/holds end. */
export async function collectPreparedRepositorySnapshots(
  providerId: string,
  readRetained: () => Promise<string[]>,
  assertCurrent: () => void,
) {
  const root = path.dirname(
    preparedRepositoryArtifactPath("", undefined, { providerId, snapshotId: "" }),
  );
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch (error) {
    if (isMissingPathError(error)) {
      return;
    }
    throw error;
  }
  const keep = new Set((await readRetained()).map(ownerDigest));
  for (const entry of entries) {
    if (keep.has(entry)) {
      continue;
    }
    assertCurrent();
    await removeArtifactRoot(path.join(root, entry));
  }
}

/** Provisioning owns these bytes until an adopting session has its independent copy. */
export async function prepareRepositoryCheckpoint(params: {
  environmentId: string;
  snapshot?: PreparedRepositorySnapshot;
  ownerEpoch: number;
  provisionOperationId: string;
  baseCommit: string;
  sourceManifestRef: string;
  preparedManifestRef: string;
  transfer: NodeWorkspaceTransferService;
  capture: (tokens?: { checkpointToken: string; publicationToken: string }) => Promise<unknown>;
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  try {
    return await capturePreparedRepositoryCheckpoint(params);
  } catch (error) {
    workspaceLog.warn(
      `Prepared repository checkpoint failed, continuing without preparation artifacts. Session startup will capture the checkpoint: ${String(error)}`,
    );
    await params.capture();
    return undefined;
  }
}

async function capturePreparedRepositoryCheckpoint(
  params: Parameters<typeof prepareRepositoryCheckpoint>[0],
) {
  const { transfer, environmentId, assertCurrent } = params;
  const root = preparedRepositoryArtifactPath(environmentId, params, params.snapshot);
  try {
    await transfer.prepareRepository({
      ...params,
      sessionId: null,
      baseManifestRef: params.sourceManifestRef,
      isAuthorized: () => {
        assertCurrent();
        return true;
      },
    });
    const checkpointToken = transfer.prepareUpload(
      environmentId,
      params.sourceManifestRef,
      assertCurrent,
      2,
    );
    const publicationToken = transfer.prepareUpload(
      environmentId,
      NODE_WORKSPACE_EMPTY_MANIFEST_REF,
      assertCurrent,
    );
    await params.capture({ checkpointToken, publicationToken });
    const uploaded = transfer.takeUpload(environmentId, params.sourceManifestRef);
    try {
      const publication = transfer.takeUpload(environmentId, NODE_WORKSPACE_EMPTY_MANIFEST_REF);
      try {
        assertCurrent();
        if (uploaded.currentManifestRef !== params.preparedManifestRef) {
          throw new Error(
            "Prepared checkpoint differs from completed setup. Rebuild the cloud device.",
          );
        }
        const snapshot = publication.current.entries.find(
          (entry) => entry.path === "snapshot.json",
        );
        if (snapshot?.type !== "file") {
          throw new Error("Prepared publication is missing. Rebuild the cloud device.");
        }
        const prepared = await stageRepositoryCheckpointArtifacts({
          ...uploaded,
          root,
          checkpointRef: initialCheckpointRef,
          assertCurrent,
          workspace: {
            baseCommit: params.baseCommit,
            baseManifestHash: params.sourceManifestRef,
            checkpointRef: null,
            manifestHash: null,
          },
          baseManifestRaw: uploaded.baseRaw,
          currentManifestRaw: uploaded.currentRaw,
          publicationStagingRoot: publication.stagingRoot,
          publicationDigest: `sha256:${snapshot.sha256}`,
        });
        try {
          await prepared.publishArtifacts();
          const refs = await readWorkspaceResultRefObjects(root, checkpointRefs);
          if (checkpointRefs.some((ref) => !refs.has(ref))) {
            throw new Error("Prepared publication could not be saved. Rebuild the cloud device.");
          }
          rememberCheckpoint(root, refs);
          return prepared.checkpointRef;
        } finally {
          await prepared.discard();
        }
      } finally {
        await removeNodeWorkspaceUpload(publication);
      }
    } finally {
      await removeNodeWorkspaceUpload(uploaded);
    }
  } finally {
    await transfer.close(environmentId);
  }
}

/** Import independently of remote Git binding; acceptance must wait for its result. */
export async function prepareRepositoryCheckpointAdoption(params: {
  repository: SessionRepositoryWorkspaceRecord;
  prepared: PreparedRepositoryWorkspace;
  assertCurrent: () => void;
}) {
  const { repository, prepared, assertCurrent } = params;
  if (!prepared.initialCheckpoint || repository.checkpointRef) {
    return undefined;
  }
  const { environmentId } = prepared.initialCheckpoint;
  const checkpointRef = initialCheckpointRef;
  const receipt = await readPreparedRepositoryCheckpoint({
    ...prepared,
    environmentId,
    snapshot: prepared.initialCheckpoint.snapshot,
  });
  assertCurrent();
  if (!receipt) {
    return undefined;
  }
  const { root, objects } = receipt;
  const refs = checkpointRefs;
  const store = getSessionRepositoryWorkspaceStore();
  const target = store.artifactPath(repository.workspaceId);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    if (!(await pathEntryExists(target))) {
      await fs.mkdir(target, { mode: 0o700 });
      // Local cloning hardlinks immutable objects, without alternates. Removing
      // the reserve cannot remove the session's links. Only custom result refs
      // exist at the source; bare clone leaves their publication to the owner below.
      await requireWorkspaceResultGit(
        path.dirname(target),
        ["clone", "--quiet", "--bare", "--local", "--no-tags", "--template=", root, target],
        { beforeRun: assertCurrent },
      );
    } else {
      // An interrupted acceptance may already own artifacts. Import into that
      // repository instead of replacing its immutable refs or object files.
      await requireWorkspaceResultGit(target, workspaceResultCheckpointInitArgs());
      await requireWorkspaceResultGit(
        target,
        [
          "-c",
          "protocol.file.allow=always",
          "fetch",
          "--no-write-fetch-head",
          "--no-auto-maintenance",
          root,
          ...refs,
        ],
        { beforeRun: assertCurrent },
      );
    }
  } catch (error) {
    // Preserve ordinary capture after unexpected artifact loss, without probing
    // admitted immutable files on every successful dispatch.
    if (!(await pathEntryExists(root))) {
      admittedCheckpoints.delete(root);
      assertCurrent();
      return undefined;
    }
    throw error;
  }
  await publishImmutableWorkspaceResultRefs(
    target,
    refs.map((ref) => [ref, objects.get(ref)] as const),
    assertCurrent,
  );
  return async (expectedRevision: number) => {
    assertCurrent();
    await store.acceptCheckpoint({
      workspaceId: repository.workspaceId,
      expectedRevision,
      checkpointRef,
      manifestHash: prepared.preparedManifestRef,
      assertCurrent,
    });
  };
}
