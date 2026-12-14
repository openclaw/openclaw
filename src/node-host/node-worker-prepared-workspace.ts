import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorkspaceHashMemo } from "../gateway/worker-environments/workspace-hash-memo.js";
import { workspaceQuiescenceArgv } from "../gateway/worker-environments/workspace-quiescence-scripts.js";
import { pathEntryExists } from "../infra/path-existence.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import {
  captureIdleProcessExecutionWitness,
  currentProcessExecutionGeneration,
  processExecutionWitnessFallbackReason,
} from "../process/process-execution-witness.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import type {
  NodeWorkerPreparedWorkspaceInput,
  NodeWorkerPreparedWorkspaceResult,
} from "../worker/node-workspace-prepared-protocol.js";
import type {
  NodeWorkerWorkspaceQuiescenceInput,
  NodeWorkerWorkspaceExecInput,
} from "../worker/node-workspace-protocol.js";
import { NODE_WORKSPACE_EMPTY_MANIFEST_REF } from "../worker/node-workspace-transfer-protocol.js";
import { workerGitInspectionArgv } from "../worker/workspace-git-policy.js";
import type { NodeWorkerCommandIsolation } from "./node-worker-command-filesystem.js";
import {
  type NodeWorkerPreparedWorkspaceRow,
  NodeWorkerPreparedWorkspaceStore,
} from "./node-worker-prepared-workspace-store.js";
import {
  runNodeWorkerWorkspaceTransfer,
  serializeNodeWorkerWorkspace,
  type NodeWorkerTransferGateway,
} from "./node-worker-transfer-client.js";
import {
  captureManifest,
  readWorkspaceManifest,
  runWorkspaceCommand,
} from "./node-worker-workspace-commands.js";
import {
  assertNodePreparedWorkspacePaths,
  nodeWorkerWorkspaceLaunchGenerationKey,
  removeNodeWorkerWorkspaceEntry,
  resolveNodePreparedWorkspaceIdentity,
} from "./node-worker-workspace-identity.js";

const log = createSubsystemLogger("node/worker-workspace");

function projectPreparedWorkspace(row: NodeWorkerPreparedWorkspaceRow) {
  return {
    preparationKey: row.preparation_key,
    cacheKey: row.cache_key,
    environmentId: row.environment_id,
    gatewayNamespace: row.gateway_namespace,
    workspaceDir: row.workspace_dir,
    homeDir: row.home_dir,
    sourceManifestRef: row.source_manifest_ref,
    preparedManifestRef: row.prepared_manifest_ref,
  };
}

/** Owns completed registration, one-session binding and durable retirement on one dedicated node. */
export class NodeWorkerPreparedWorkspaceRuntime {
  readonly store?: NodeWorkerPreparedWorkspaceStore;
  readonly root: string;
  private readonly manifestAdmissions = new WeakMap<
    WorkspaceHashMemo,
    {
      workspaceDir: string;
      homeDir: string;
      sourceManifestRef: string;
      preparedManifestRef: string;
      baseCommit: string;
      readyExecution?: object;
    }
  >();
  constructor(
    home: string,
    options: Pick<OpenClawStateDatabaseOptions, "env" | "path">,
    private readonly hashMemos: Map<string, WorkspaceHashMemo>,
    enabled: boolean,
    private readonly isolation?: NodeWorkerCommandIsolation,
  ) {
    this.root = path.resolve(
      enabled ? fs.realpathSync.native(home) : home,
      ".openclaw-worker",
      "prepared",
    );
    if (enabled) {
      this.store = new NodeWorkerPreparedWorkspaceStore(options);
    }
  }

  resolveCommand(input: NodeWorkerWorkspaceExecInput, row: NodeWorkerPreparedWorkspaceRow) {
    if (row.gateway_namespace !== input.gatewayNamespace || !input.sessionKey) {
      throw new Error("INVALID_REQUEST: prepared workspace command requires its bound session");
    }
    return resolveNodePreparedWorkspaceIdentity(this.root, row, {
      workspaceDir: row.workspace_dir,
      environmentId: input.environmentId,
      sessionId: input.sessionId,
      sessionKey: input.sessionKey,
      ownerEpoch: input.generation,
    });
  }

  async acquire<T>(
    environmentId: string,
    publish: (row?: NodeWorkerPreparedWorkspaceRow) => T,
  ): Promise<T> {
    const store = this.store;
    const prepared = await store?.find(environmentId);
    if (!prepared || !store) {
      return publish();
    }
    return serializeNodeWorkerWorkspace(path.dirname(prepared.workspace_dir), async () => {
      const current = await store.find(environmentId);
      if (!current) {
        throw new Error("INVALID_REQUEST: prepared workspace binding is missing");
      }
      return publish(current);
    });
  }

  async prepare(
    input: NodeWorkerPreparedWorkspaceInput,
    signal?: AbortSignal,
    gateway?: NodeWorkerTransferGateway,
  ): Promise<NodeWorkerPreparedWorkspaceResult> {
    const { root, store, hashMemos } = this;
    if (!store) {
      throw new Error("INVALID_REQUEST: prepared workspaces require a dedicated ephemeral node");
    }
    // Compatible snapshots keep absolute build paths; exact preparation stays in the binding row.
    const ownerRoot = path.join(root, input.gatewayNamespace, input.cacheKey);
    return await serializeNodeWorkerWorkspace(ownerRoot, async () => {
      signal?.throwIfAborted();
      const verifyPrepared = async (
        workspace: {
          workspaceDir: string;
          homeDir: string;
          sourceManifestRef: string;
          preparedManifestRef: string;
        },
        hashMemo: WorkspaceHashMemo,
        verification: "contents" | "manifests" | "claim" = "contents",
      ) => {
        let admission = this.manifestAdmissions.get(hashMemo);
        if (
          !admission ||
          admission.workspaceDir !== workspace.workspaceDir ||
          admission.homeDir !== workspace.homeDir ||
          admission.sourceManifestRef !== workspace.sourceManifestRef ||
          admission.preparedManifestRef !== workspace.preparedManifestRef
        ) {
          const { manifest: source } = await readWorkspaceManifest(
            workspace.homeDir,
            workspace.sourceManifestRef,
            signal,
          );
          const { manifest: prepared } = await readWorkspaceManifest(
            workspace.homeDir,
            workspace.preparedManifestRef,
            signal,
          );
          if (!source.baseCommit || source.baseCommit !== prepared.baseCommit) {
            throw new Error(
              "INVALID_REQUEST: prepared workspace source does not match its manifest",
            );
          }
          // Content-addressed node manifests are immutable. A new registration
          // gets a fresh memo; refresh, retirement and process exit end this fact.
          admission = {
            workspaceDir: workspace.workspaceDir,
            homeDir: workspace.homeDir,
            sourceManifestRef: workspace.sourceManifestRef,
            preparedManifestRef: workspace.preparedManifestRef,
            baseCommit: source.baseCommit,
          };
          this.manifestAdmissions.set(hashMemo, admission);
        }
        const baseCommit = admission.baseCommit;
        const readyExecution =
          verification === "claim" ? captureIdleProcessExecutionWitness() : undefined;
        if (
          verification !== "manifests" &&
          (!readyExecution || readyExecution !== admission.readyExecution)
        ) {
          if (verification === "claim") {
            const fallbackReason =
              processExecutionWitnessFallbackReason() ??
              (admission.readyExecution ? "execution since READY" : "READY witness not recorded");
            log.debug(`Prepared workspace claim verification fallback: ${fallbackReason}`);
          }
          const idleBeforeCapture = captureIdleProcessExecutionWitness();
          const verifiedExecution = await withCommandProcessScope(async () => {
            const execution = currentProcessExecutionGeneration();
            if (
              (await captureManifest({
                mode: "eligible",
                workspaceDir: workspace.workspaceDir,
                manifestHome: workspace.homeDir,
                baseCommit,
                referenceManifestRef: workspace.preparedManifestRef,
                baseManifestRef: workspace.sourceManifestRef,
                hashMemo,
                signal,
                isolation: this.isolation,
              })) !== workspace.preparedManifestRef
            ) {
              throw new Error(
                "INVALID_REQUEST: prepared workspace source does not match its manifest",
              );
            }
            return execution;
          }, signal);
          if (verification === "contents") {
            // Root edits outside node-owned execution on this dedicated box are
            // not observed. Any concurrent launch or unknown custody keeps the walk.
            admission.readyExecution =
              idleBeforeCapture && captureIdleProcessExecutionWitness() === verifiedExecution
                ? verifiedExecution
                : undefined;
          }
        }
        return baseCommit;
      };
      let row: NodeWorkerPreparedWorkspaceRow;
      let verifiedInitialState = false;
      if (input.action === "register") {
        const hashMemo: WorkspaceHashMemo = new Map();
        assertNodePreparedWorkspacePaths(root, input);
        // Artifact capture seals its witness below. Exact snapshot reserves must
        // build theirs on the serving node before registration reports READY.
        const baseCommit = await verifyPrepared(
          input,
          hashMemo,
          input.initialCheckpointCapture ? "manifests" : "contents",
        );
        signal?.throwIfAborted();
        assertNodePreparedWorkspacePaths(root, input);
        row = await store.register(input, {
          assertCurrent: () => {
            signal?.throwIfAborted();
            assertNodePreparedWorkspacePaths(root, input);
          },
        });
        if (input.initialCheckpointCapture) {
          if (!gateway) {
            throw new Error(
              "Prepared checkpoint needs its Gateway connection. Rebuild the cloud device.",
            );
          }
          const control = (operation: NodeWorkerWorkspaceQuiescenceInput) =>
            runWorkspaceCommand({
              workspaceDir: input.workspaceDir,
              homeDir: input.homeDir,
              isolation: this.isolation,
              signal: operation.action === "release" ? undefined : signal,
              argv: workspaceQuiescenceArgv(input.workspaceDir, operation, "shared-host"),
            });
          const verifyHead = async () => {
            const head = await runWorkspaceCommand({
              workspaceDir: input.workspaceDir,
              homeDir: input.homeDir,
              isolation: this.isolation,
              signal,
              argv: workerGitInspectionArgv(input.workspaceDir, baseCommit, "head"),
            });
            if (head.trim() !== baseCommit) {
              throw new Error("Prepared repository HEAD changed. Rebuild the cloud device.");
            }
          };
          const { checkpointToken, publicationToken } = input.initialCheckpointCapture;
          // Children take the operation signal; keep cleanup open for release after cancellation.
          await withCommandProcessScope(async () => {
            const acquired = await control({
              action: "acquire",
              nonce: randomBytes(16).toString("hex"),
              timeoutMs: 12 * 60_000,
            });
            const nonce = /^quiesced ([a-f0-9]{32})$/u.exec(acquired.trim())?.[1];
            if (!nonce) {
              throw new Error("Prepared checkpoint could not quiesce. Rebuild the cloud device.");
            }
            try {
              await verifyHead();
              const captures = await Promise.allSettled(
                [false, true].map(async (publication) => {
                  const manifestRef = publication
                    ? NODE_WORKSPACE_EMPTY_MANIFEST_REF
                    : input.sourceManifestRef;
                  const captured = await runNodeWorkerWorkspaceTransfer({
                    gatewayUrl: gateway.url,
                    gatewayTlsFingerprint: gateway.tlsFingerprint,
                    gatewayCloudflareAccess: gateway.cloudflareAccess,
                    environmentId: input.environmentId,
                    workspaceDir: input.workspaceDir,
                    manifestHome: input.homeDir,
                    hashMemo,
                    signal,
                    isolation: this.isolation,
                    prepared: { row, store },
                    transfer: {
                      direction: "upload",
                      token: publication ? publicationToken : checkpointToken,
                      baseManifestRef: manifestRef,
                      referenceManifestRef: publication ? manifestRef : input.preparedManifestRef,
                      ...(publication
                        ? { publicationBaseCommit: baseCommit }
                        : { resultVersion: 2 as const }),
                    },
                  });
                  if (!publication && captured !== input.preparedManifestRef) {
                    throw new Error(
                      "Prepared checkpoint changed during capture. Rebuild the cloud device.",
                    );
                  }
                }),
              );
              // Both transfers retain this quiescence and their upload tokens until settled.
              for (const capture of captures) {
                if (capture.status === "rejected") {
                  throw capture.reason;
                }
              }
              await control({
                action: "renew",
                nonce,
                timeoutMs: 12 * 60_000,
                validationMode: "final",
              });
              await verifyHead();
            } finally {
              await control({ action: "release", nonce });
            }
          });
          // Seal READY after checkpoint commands and their descendants have settled.
          await verifyPrepared(input, hashMemo);
        }
        // Only successful registration publishes hashes; failed verification keeps
        // its candidate memo private and cannot replace an accepted registration.
        hashMemos.set(ownerRoot, hashMemo);
      } else {
        const existing = await store.find(input.environmentId);
        if (!existing) {
          throw new Error("INVALID_REQUEST: prepared workspace registration is missing");
        }
        const registeredWorkspace = projectPreparedWorkspace(existing);
        assertNodePreparedWorkspacePaths(root, registeredWorkspace);
        if (existing.state === "available") {
          // Ready capacity must still match completed setup at its first claim.
          // Exact bind replay belongs to the session and must preserve its later edits.
          const hashMemo = hashMemos.get(ownerRoot) ?? new Map();
          await verifyPrepared(registeredWorkspace, hashMemo, "claim");
          verifiedInitialState = true;
          signal?.throwIfAborted();
          hashMemos.set(ownerRoot, hashMemo);
        }
        row = await store.bind(input, {
          assertCurrent: () => {
            signal?.throwIfAborted();
            assertNodePreparedWorkspacePaths(root, registeredWorkspace);
          },
        });
        const hashMemo = hashMemos.get(ownerRoot);
        if (hashMemo) {
          // Move once, under the workspace fence. Bind replay must not overwrite
          // newer capture hashes already owned by this exact session generation.
          hashMemos.set(nodeWorkerWorkspaceLaunchGenerationKey(input), hashMemo);
          hashMemos.delete(ownerRoot);
        }
      }
      return {
        ...projectPreparedWorkspace(row),
        ...(verifiedInitialState ? { verifiedInitialState: true as const } : {}),
      };
    });
  }

  async collect(
    gatewayNamespace: string,
    isProtected: (generationKey: string) => boolean,
    signal?: AbortSignal,
    prepareProtection?: () => Promise<void>,
    beginRetirement?: (generationKey: string) => () => void,
  ) {
    const generationKeys: string[] = [];
    let deleted = 0;
    const store = this.store;
    if (!store) {
      return { deleted, generationKeys };
    }
    for (const row of await store.list(gatewayNamespace)) {
      if (row.state === "available" || row.state === "retired") {
        continue;
      }
      if (!row.session_id || !row.session_key || row.owner_epoch === null) {
        throw new Error("INVALID_REQUEST: prepared workspace has invalid retirement ownership");
      }
      const generationKey = nodeWorkerWorkspaceLaunchGenerationKey({
        gatewayNamespace: row.gateway_namespace,
        environmentId: row.environment_id,
        sessionId: row.session_id,
        ownerEpoch: row.owner_epoch,
      });
      await prepareProtection?.();
      if (isProtected(generationKey)) {
        continue;
      }
      const ownerRoot = path.join(this.root, row.gateway_namespace, row.cache_key);
      await serializeNodeWorkerWorkspace(ownerRoot, async () => {
        signal?.throwIfAborted();
        await prepareProtection?.();
        signal?.throwIfAborted();
        if (isProtected(generationKey)) {
          return;
        }
        // Also fence legacy synchronous acquisitions while the durable tombstone is awaiting admission.
        const endRetirement = beginRetirement?.(generationKey);
        try {
          // Retain passes serialize. Fence new claims before filesystem awaits;
          // a later retain cannot reopen this durable retirement tombstone.
          const retiring = await store.retire(row, false, {
            assertCurrent: () => {
              signal?.throwIfAborted();
              if (isProtected(generationKey)) {
                throw new Error("INVALID_REQUEST: prepared workspace is protected from retirement");
              }
            },
          });
          const removed = await removeNodeWorkerWorkspaceEntry(
            this.root,
            ownerRoot,
            "directory",
            () => {
              signal?.throwIfAborted();
              return true;
            },
            () => store.assertCurrent(retiring),
          );
          if (!removed && (await pathEntryExists(ownerRoot))) {
            throw new Error("INVALID_REQUEST: prepared workspace retirement path is not owned");
          }
          await store.retire(retiring, true);
          generationKeys.push(generationKey);
          deleted += Number(removed);
        } finally {
          endRetirement?.();
        }
      });
    }
    return { deleted, generationKeys };
  }
}
