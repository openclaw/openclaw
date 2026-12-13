import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { takeWorkspaceHashMemo } from "../gateway/worker-environments/workspace-hash-memo.js";
import { isPathInside } from "../infra/path-guards.js";
import { tightenPrivateDirRootSync } from "../infra/private-dir-mode.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import type {
  NodeWorkerPreparedWorkspaceInput,
  NodeWorkerPreparedWorkspaceResult,
} from "../worker/node-workspace-prepared-protocol.js";
import {
  NODE_WORKSPACE_DRAIN_COMMAND,
  NODE_WORKSPACE_VALIDATE_DEVICE_FOLDER_COMMAND,
  type NodeWorkerWorkspaceExecInput,
  type NodeWorkerWorkspaceExecResult,
} from "../worker/node-workspace-protocol.js";
import type {
  NodeWorkerWorkspaceRetainInput,
  NodeWorkerWorkspaceRetainResult,
} from "../worker/node-workspace-retain-protocol.js";
import { isWorkspaceInspectionCommand } from "../worker/workspace-inspection-protocol.js";
import { inspectSessionWorkspace } from "../worker/workspace-inspection.js";
import type { NodeWorkerCommandIsolation } from "./node-worker-command-filesystem.js";
import { NodeWorkerDeviceFolders } from "./node-worker-device-folder.js";
import {
  snapshotNodeWorkerExecutionEnv,
  type NodeWorkerManagedIdentityTransport,
  type NodeWorkerPlatformTrust,
} from "./node-worker-environment.js";
import {
  NodeWorkerGatewayUpstreams,
  resolveWorkerConnectionEndpoint,
} from "./node-worker-gateway-proxy.js";
import {
  createNodeWorkerCredentialScrubber,
  type NodeWorkerCredentialScrubber,
} from "./node-worker-output.js";
import { NodeWorkerPreparedWorkspaceRuntime } from "./node-worker-prepared-workspace.js";
import {
  type NodeWorkerTransferGateway,
  runNodeWorkerWorkspaceTransfer,
  serializeNodeWorkerWorkspace,
} from "./node-worker-transfer-client.js";
import {
  createNodeWorkerWorkspaceAcquirer,
  createNodeWorkerTempWorkspace,
} from "./node-worker-workspace-admission.js";
import {
  executeNodeWorkerWorkspaceCommand,
  projectWorkspaceOperationResult,
} from "./node-worker-workspace-commands.js";
import {
  removeNodeWorkerWorkspaceEntry,
  buildNodeWorkerWorkspaceRetainSnapshot,
  type NodeWorkerWorkspaceRetainSnapshot,
  ensureContainedDirectory,
  ensureNodeWorkerWorkspaceSessionRoot,
  hashNodeWorkerWorkspaceComponent as hashPathComponent,
  nodeWorkerWorkspaceGenerationKey as workspaceGenerationKey,
  nodeWorkerWorkspaceLaunchGenerationKey as launchGenerationKey,
  nodeWorkerWorkspaceSessionKey as workspaceSessionKey,
  parseNodeWorkerWorkspaceGeneration as parseGenerationName,
  parseNodeWorkerWorkspaceTransferGeneration as parseTransferArtifactGeneration,
  type NodeWorkerWorkspaceAcquisition,
  type NodeWorkerManagedWorkspaceRequest,
  type NodeWorkerWorkspaceLaunchReference,
} from "./node-worker-workspace-identity.js";
import { NodeWorkerWorkspaceProcesses } from "./node-worker-workspace-processes.js";
import { NodeWorkerWorkspaceQuiescence } from "./node-worker-workspace-quiescence.js";
import {
  listOwnedEntries,
  listNodeWorkerWorkspaceSessions,
  removeIfEmpty,
  retainNodeWorkerWorkspaceOperation,
} from "./node-worker-workspace-retention.js";
import { runNodeWorkerWorkspaceSeed } from "./node-worker-workspace-seeds.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const WORKSPACE_RETENTION_DELETE_LIMIT = 256;
const MANIFEST_FILE_PATTERN = /^[a-f0-9]{64}\.json$/u;

/** Runs trusted worker transport commands only from a node-owned session workspace. */
export class NodeWorkerWorkspaceRuntime {
  private readonly root: string;
  private readonly seedsRoot: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly isolation?: NodeWorkerCommandIsolation;
  private readonly deviceFolders: NodeWorkerDeviceFolders;
  private readonly platformTrust?: NodeWorkerPlatformTrust;
  private readonly credentialScrubber?: NodeWorkerCredentialScrubber;
  private readonly prepared: NodeWorkerPreparedWorkspaceRuntime;
  private readonly acquireWorkspaceIdentity: ReturnType<typeof createNodeWorkerWorkspaceAcquirer>;
  private readonly retainQueue = new KeyedAsyncQueue();
  private readonly acceptedSnapshots = new Map<string, NodeWorkerWorkspaceRetainSnapshot>();
  private readonly activeWorkspaceOperations = new Map<string, number>();
  private readonly publicationQueue = new KeyedAsyncQueue();
  private readonly latestTransferredManifest = new Map<string, string>();
  // Per-generation capture hash memo; lets upload captures skip re-hashing unchanged trees.
  private readonly workspaceHashMemos = new Map<string, Map<string, string>>();
  private readonly deletingWorkspaceGenerations = new Set<string>();
  private readonly activeRetainProtections = new Map<string, Set<string>>();
  readonly gatewayUpstreams: NodeWorkerGatewayUpstreams;
  readonly processes = new NodeWorkerWorkspaceProcesses();
  readonly quiescence = new NodeWorkerWorkspaceQuiescence();

  constructor(
    options: {
      root?: string;
      gatewayProxyEnv?: NodeJS.ProcessEnv;
      env?: NodeJS.ProcessEnv;
      ephemeral?: boolean;
      folders?: readonly string[];
      managedIdentityTransport?: NodeWorkerManagedIdentityTransport;
      platformTrust?: NodeWorkerPlatformTrust;
      filesystemIsolation?: boolean;
    } = {},
  ) {
    const env = options.env ?? process.env;
    this.gatewayUpstreams = new NodeWorkerGatewayUpstreams(options.gatewayProxyEnv);
    const configuredRoot = path.resolve(
      options.root ?? path.join(resolveStateDir(env), "node-host"),
    );
    fs.mkdirSync(configuredRoot, { recursive: true, mode: 0o700 });
    this.root = fs.realpathSync.native(configuredRoot);
    tightenPrivateDirRootSync(this.root, 0o700);
    // Git artifacts are machine caches, outside the per-lease state scrub boundary.
    const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
    this.seedsRoot = path.resolve(home, ".openclaw-worker", "git-seeds");
    this.platformTrust = options.platformTrust;
    this.env = snapshotNodeWorkerExecutionEnv(
      env,
      options.managedIdentityTransport,
      this.platformTrust,
    );
    this.isolation = options.filesystemIsolation
      ? { bundleRoot: this.root, env: this.env }
      : undefined;
    this.prepared = new NodeWorkerPreparedWorkspaceRuntime(
      home,
      { env },
      this.workspaceHashMemos,
      options.ephemeral === true,
      this.isolation,
    );
    this.credentialScrubber = options.managedIdentityTransport
      ? createNodeWorkerCredentialScrubber(options.managedIdentityTransport.header)
      : undefined;
    this.deviceFolders = new NodeWorkerDeviceFolders({
      privateRoots: [this.root, path.dirname(this.seedsRoot)],
      folders: options.folders,
      env: this.env,
    });
    this.acquireWorkspaceIdentity = createNodeWorkerWorkspaceAcquirer({
      root: this.root,
      preparedRoot: this.prepared.root,
      deviceFolders: this.deviceFolders,
      processes: this.processes,
      env: this.env,
      platformTrust: this.platformTrust,
      redactOutput: this.credentialScrubber?.scrub,
      isDeviceFolder: (directory) => this.isDeviceFolder(directory),
      isDeleting: (generation) => this.deletingWorkspaceGenerations.has(generation),
      retain: (namespace, generation) => this.beginWorkspaceOperation(namespace, generation),
    });
  }

  validateDeviceFolder(folder: string): string {
    return this.deviceFolders.validate(folder);
  }

  private isDeviceFolder(dir: string): boolean {
    return !isPathInside(this.root, dir) && !isPathInside(this.prepared.root, dir);
  }

  async checkAdmission(): Promise<void> {
    const probe = await createNodeWorkerTempWorkspace({
      rootDir: this.root,
      prefix: ".hosting-admission-",
    });
    await probe.cleanup();
  }

  /** Only the fresh provisioning owner may register, before Gateway readiness is committed. */
  async prepare(
    input: NodeWorkerPreparedWorkspaceInput,
    signal?: AbortSignal,
    gateway?: NodeWorkerTransferGateway,
  ): Promise<NodeWorkerPreparedWorkspaceResult> {
    const result = await this.prepared.prepare(input, signal, gateway);
    if (input.action === "bind" && gateway) {
      this.gatewayUpstreams.prepare(
        launchGenerationKey(input),
        resolveWorkerConnectionEndpoint({
          gatewayUrl: gateway.url,
          gatewayTlsFingerprint: gateway.tlsFingerprint,
          gatewayCloudflareAccess: gateway.cloudflareAccess,
        }),
      );
    }
    return result;
  }

  async acquirePreparedWorkspace(
    request: Omit<NodeWorkerManagedWorkspaceRequest, "sessionKey"> & { sessionKey?: string },
  ): Promise<NodeWorkerWorkspaceAcquisition | undefined> {
    if (this.isDeviceFolder(request.workspaceDir)) {
      // Older worker-launch callers did not carry a bound session key. Preserve their
      // unmanaged workspace behavior without interpreting an arbitrary cwd as consent.
      const { sessionKey } = request;
      return sessionKey ? this.acquireWorkspaceIdentity({ ...request, sessionKey }) : undefined;
    }
    if (!(await this.prepared.store?.find(request.environmentId))) {
      if (isPathInside(this.prepared.root, request.workspaceDir)) {
        throw new Error("INVALID_REQUEST: prepared workspace binding is missing");
      }
      return undefined;
    }
    if (!request.sessionKey) {
      throw new Error("INVALID_REQUEST: prepared workspace acquisition requires its bound session");
    }
    return this.acquireManagedWorkspaceAsync({ ...request, sessionKey: request.sessionKey });
  }

  /** @deprecated Retained for the public synchronous plugin workspace capability. */
  acquireManagedWorkspace(request: NodeWorkerManagedWorkspaceRequest) {
    if (this.isDeviceFolder(request.workspaceDir)) {
      return this.acquireWorkspaceIdentity(request);
    }
    const prepared = this.prepared.store?.findSync(request.environmentId);
    return this.acquireWorkspaceIdentity(request, prepared);
  }

  async acquireManagedWorkspaceAsync(
    request: NodeWorkerManagedWorkspaceRequest,
  ): Promise<NodeWorkerWorkspaceAcquisition> {
    if (this.isDeviceFolder(request.workspaceDir)) {
      return this.acquireWorkspaceIdentity(request);
    }
    const captured = { ...request };
    return this.prepared.acquire(captured.environmentId, (row) =>
      this.acquireWorkspaceIdentity(captured, row),
    );
  }

  private beginWorkspaceOperation(gatewayNamespace: string, generationKey: string): () => void {
    return retainNodeWorkerWorkspaceOperation(
      this.activeWorkspaceOperations,
      this.activeRetainProtections.get(gatewayNamespace),
      generationKey,
    );
  }

  private currentLocalProtection(
    gatewayNamespace: string,
    retainedDuringPass?: ReadonlySet<string>,
    launches: readonly NodeWorkerWorkspaceLaunchReference[] = [],
  ): Set<string> {
    const protectedGenerations = new Set(retainedDuringPass);
    for (const generationKey of this.activeWorkspaceOperations.keys()) {
      if (generationKey.startsWith(`${gatewayNamespace}/`)) {
        protectedGenerations.add(generationKey);
      }
    }
    for (const launch of launches) {
      if (launch.gatewayNamespace === gatewayNamespace) {
        protectedGenerations.add(launchGenerationKey(launch));
      }
    }
    return protectedGenerations;
  }

  async applyRetainSnapshot(
    input: NodeWorkerWorkspaceRetainInput,
    listNonterminal: () => Promise<readonly NodeWorkerWorkspaceLaunchReference[]>,
    signal?: AbortSignal,
  ): Promise<NodeWorkerWorkspaceRetainResult> {
    return await this.retainQueue.enqueue(input.gatewayNamespace, async () => {
      signal?.throwIfAborted();
      const next = buildNodeWorkerWorkspaceRetainSnapshot(input);
      const current = this.acceptedSnapshots.get(input.gatewayNamespace);
      if (current?.controllerId === next.controllerId) {
        if (next.sequence < current.sequence) {
          return { applied: false, deleted: 0, hasMore: false };
        }
        if (next.sequence === current.sequence && next.signature !== current.signature) {
          throw new Error("INVALID_REQUEST: workspace retain sequence changed contents");
        }
      }
      this.acceptedSnapshots.set(input.gatewayNamespace, next);
      this.gatewayUpstreams.retain(input.gatewayNamespace, next.retainedGenerations);
      const retainedDuringPass = this.currentLocalProtection(input.gatewayNamespace);
      this.activeRetainProtections.set(input.gatewayNamespace, retainedDuringPass);
      try {
        const result = await this.collectRetainedWorkspaceSnapshot({
          gatewayNamespace: input.gatewayNamespace,
          snapshot: next,
          retainedDuringPass,
          listNonterminal,
          signal,
        });
        signal?.throwIfAborted();
        return { applied: true, ...result };
      } finally {
        this.activeRetainProtections.delete(input.gatewayNamespace);
      }
    });
  }

  private async collectRetainedWorkspaceSnapshot(params: {
    gatewayNamespace: string;
    snapshot: NodeWorkerWorkspaceRetainSnapshot;
    retainedDuringPass: ReadonlySet<string>;
    listNonterminal: () => Promise<readonly NodeWorkerWorkspaceLaunchReference[]>;
    signal?: AbortSignal;
  }): Promise<{ deleted: number; hasMore: boolean }> {
    let launches: readonly NodeWorkerWorkspaceLaunchReference[] = [];
    const refreshLaunches = async () => {
      launches = await params.listNonterminal();
    };
    const currentProtection = () =>
      this.currentLocalProtection(params.gatewayNamespace, params.retainedDuringPass, launches);
    const retired = await this.prepared.collect(
      params.gatewayNamespace,
      (generationKey) =>
        params.snapshot.retainedGenerations.has(generationKey) ||
        currentProtection().has(generationKey),
      params.signal,
      refreshLaunches,
      (generationKey) => {
        this.deletingWorkspaceGenerations.add(generationKey);
        return () => {
          this.deletingWorkspaceGenerations.delete(generationKey);
        };
      },
    );
    for (const generationKey of retired.generationKeys) {
      this.latestTransferredManifest.delete(generationKey);
      this.workspaceHashMemos.delete(generationKey);
    }
    let deleted = retired.deleted;
    let hasMore = false;
    for (const session of await listNodeWorkerWorkspaceSessions(
      this.root,
      params.gatewayNamespace,
    )) {
      params.signal?.throwIfAborted();
      await serializeNodeWorkerWorkspace(session.sessionRoot, async () => {
        params.signal?.throwIfAborted();
        await refreshLaunches();
        const localProtection = currentProtection();
        const entries = await listOwnedEntries(session.sessionRoot);
        const existingGenerations = new Set<number>();
        for (const entry of entries) {
          const generation = parseGenerationName(entry.name);
          if (generation !== undefined && entry.isDirectory()) {
            existingGenerations.add(generation);
          }
        }
        const candidates: Array<{ path: string; generationKey: string }> = [];
        for (const entry of entries) {
          if (!entry.isDirectory()) {
            continue;
          }
          const generation = parseGenerationName(entry.name);
          const targetGeneration = generation ?? parseTransferArtifactGeneration(entry.name);
          if (targetGeneration === undefined) {
            continue;
          }
          const key = workspaceGenerationKey({ ...session, generation: targetGeneration });
          // Transfer artifacts stay recoverable only while their retained target is missing.
          const retained =
            params.snapshot.retainedGenerations.has(key) &&
            (generation !== undefined || !existingGenerations.has(targetGeneration));
          if (!localProtection.has(key) && !retained) {
            candidates.push({
              path: path.join(session.sessionRoot, entry.name),
              generationKey: key,
            });
          }
        }
        for (const candidate of candidates) {
          if (deleted >= WORKSPACE_RETENTION_DELETE_LIMIT) {
            hasMore = true;
            return;
          }
          // A launch or workspace command can claim this generation while filesystem reads await.
          await refreshLaunches();
          if (currentProtection().has(candidate.generationKey)) {
            continue;
          }
          if (
            await removeNodeWorkerWorkspaceEntry(
              this.root,
              candidate.path,
              "directory",
              () => {
                params.signal?.throwIfAborted();
                if (currentProtection().has(candidate.generationKey)) {
                  return false;
                }
                // No claim may begin after this final check and before recursive removal settles.
                this.deletingWorkspaceGenerations.add(candidate.generationKey);
                return true;
              },
              refreshLaunches,
            ).finally(() => this.deletingWorkspaceGenerations.delete(candidate.generationKey))
          ) {
            deleted += 1;
            if (parseGenerationName(path.basename(candidate.path)) !== undefined) {
              this.latestTransferredManifest.delete(candidate.generationKey);
              this.workspaceHashMemos.delete(candidate.generationKey);
            }
          }
        }
        const sessionPrefix = `${params.gatewayNamespace}/${session.environmentHash}/${session.sessionHash}/`;
        const hasCurrentLocalProtection = () =>
          [...currentProtection()].some((key) => key.startsWith(sessionPrefix));
        await refreshLaunches();
        const hasLocalProtection = hasCurrentLocalProtection();
        const retainedManifestRefs = params.snapshot.manifestsBySession.get(
          workspaceSessionKey(session.environmentHash, session.sessionHash),
        );
        if (!hasLocalProtection && retainedManifestRefs !== null) {
          const reachable = new Set(retainedManifestRefs);
          for (const generation of existingGenerations) {
            const latest = this.latestTransferredManifest.get(
              workspaceGenerationKey({ ...session, generation }),
            );
            if (latest) {
              reachable.add(latest);
            }
          }
          const manifestRoot = path.join(session.sessionRoot, ".openclaw-worker", "manifests");
          for (const entry of await listOwnedEntries(manifestRoot)) {
            if (
              !entry.isFile() ||
              !MANIFEST_FILE_PATTERN.test(entry.name) ||
              reachable.has(`sha256:${entry.name.slice(0, -5)}`)
            ) {
              continue;
            }
            if (deleted >= WORKSPACE_RETENTION_DELETE_LIMIT) {
              hasMore = true;
              return;
            }
            if (
              await removeNodeWorkerWorkspaceEntry(
                this.root,
                path.join(manifestRoot, entry.name),
                "file",
                () => {
                  params.signal?.throwIfAborted();
                  return !hasCurrentLocalProtection();
                },
                refreshLaunches,
              )
            ) {
              deleted += 1;
            }
          }
          await removeIfEmpty(manifestRoot, params.signal);
          await removeIfEmpty(path.dirname(manifestRoot), params.signal);
        }
        const remaining = await listOwnedEntries(session.sessionRoot);
        const hasGenerationOrArtifact = remaining.some(
          (entry) =>
            entry.isDirectory() &&
            (parseGenerationName(entry.name) !== undefined ||
              parseTransferArtifactGeneration(entry.name) !== undefined),
        );
        const hasAuthoritativeRetain = [...params.snapshot.retainedGenerations].some((key) =>
          key.startsWith(sessionPrefix),
        );
        await refreshLaunches();
        if (!hasGenerationOrArtifact && !hasAuthoritativeRetain && !hasCurrentLocalProtection()) {
          const metadataRoot = path.join(session.sessionRoot, ".openclaw-worker");
          if (deleted >= WORKSPACE_RETENTION_DELETE_LIMIT) {
            hasMore = true;
            return;
          }
          if (
            await removeNodeWorkerWorkspaceEntry(
              this.root,
              metadataRoot,
              "directory",
              () => {
                params.signal?.throwIfAborted();
                return !hasCurrentLocalProtection();
              },
              refreshLaunches,
            )
          ) {
            deleted += 1;
          }
          await removeIfEmpty(session.sessionRoot, params.signal);
          await removeIfEmpty(session.environmentRoot, params.signal);
          await removeIfEmpty(session.workspacesRoot, params.signal);
        }
      });
      if (hasMore) {
        break;
      }
    }
    return { deleted, hasMore };
  }

  async exec(
    input: NodeWorkerWorkspaceExecInput,
    signal?: AbortSignal,
    gateway?: NodeWorkerTransferGateway,
  ): Promise<NodeWorkerWorkspaceExecResult> {
    signal?.throwIfAborted();
    // Logical drain joins the private operation queue without opening user files.
    // It must still succeed after the user moves the folder or revokes its roots.
    const draining = input.argv[0] === NODE_WORKSPACE_DRAIN_COMMAND;
    const deviceFolder = draining ? input.deviceFolder : this.deviceFolders.validateCommand(input);
    if (input.argv[0] === NODE_WORKSPACE_VALIDATE_DEVICE_FOLDER_COMMAND) {
      return projectWorkspaceOperationResult(deviceFolder!, "validated\n");
    }
    const assertProcessCurrent = this.processes.captureAdmission(input, input.generation);
    const environmentHash = hashPathComponent(input.environmentId, 16);
    const sessionHash = hashPathComponent(input.sessionId, 32);
    const registered = deviceFolder
      ? undefined
      : await this.prepared.store?.find(input.environmentId);
    const sessionRootCandidate = registered
      ? path.dirname(registered.workspace_dir)
      : path.join(this.root, input.gatewayNamespace, "workspaces", environmentHash, sessionHash);
    const generationKey = workspaceGenerationKey({
      gatewayNamespace: input.gatewayNamespace,
      environmentHash,
      sessionHash,
      generation: input.generation,
    });
    if (this.deletingWorkspaceGenerations.has(generationKey)) {
      throw new Error("INVALID_REQUEST: node placement workspace is being removed");
    }
    const finishOperation = this.beginWorkspaceOperation(input.gatewayNamespace, generationKey);
    try {
      const publicationSnapshot =
        input.transfer?.direction === "upload" &&
        Boolean(input.transfer.publicationBaseCommit) &&
        !input.seed &&
        !input.resetWorkspace;
      const execute = async () => {
        signal?.throwIfAborted();
        const prepared = deviceFolder
          ? undefined
          : await this.prepared.store?.find(input.environmentId);
        signal?.throwIfAborted();
        if (
          input.preparationKey !== undefined &&
          prepared?.preparation_key !== input.preparationKey
        ) {
          throw new Error("INVALID_REQUEST: prepared workspace registration is missing or changed");
        }
        // Drain proves prior queued work settled, including an interrupted prepared
        // mutation whose durable row is now retiring; it does not reopen that workspace.
        if (input.argv[0] === NODE_WORKSPACE_DRAIN_COMMAND) {
          const drained = this.publicationQueue.enqueue(sessionRootCandidate, async () => {});
          const workspaceDir =
            deviceFolder ??
            prepared?.workspace_dir ??
            path.join(sessionRootCandidate, String(input.generation));
          return async () => {
            await drained;
            signal?.throwIfAborted();
            return projectWorkspaceOperationResult(workspaceDir, "drained\n");
          };
        }
        let sessionRoot: string;
        let workspacePath: string;
        if (prepared) {
          workspacePath = this.prepared.resolveCommand(input, prepared).workspaceDir;
          sessionRoot = path.dirname(workspacePath);
        } else {
          if (registered) {
            throw new Error("INVALID_REQUEST: prepared workspace registration disappeared");
          }
          sessionRoot = ensureNodeWorkerWorkspaceSessionRoot(
            this.root,
            input.gatewayNamespace,
            input.environmentId,
            input.sessionId,
          );
          workspacePath = deviceFolder
            ? this.validateDeviceFolder(input.deviceFolder!)
            : path.join(sessionRoot, String(input.generation));
        }
        const workspaceName = path.basename(workspacePath);
        const homeDir = deviceFolder
          ? ensureContainedDirectory(sessionRoot, String(input.generation))
          : (prepared?.home_dir ?? sessionRoot);
        const isolation = this.isolation && {
          ...this.isolation,
          placement: {
            gatewayNamespace: input.gatewayNamespace,
            environmentId: input.environmentId,
            sessionId: input.sessionId,
            ownerEpoch: input.generation,
          },
        };
        if (prepared && (input.resetWorkspace !== undefined || input.seed)) {
          throw new Error(
            "INVALID_REQUEST: a consumed prepared workspace cannot be reset or reseeded",
          );
        }
        if (input.transfer || input.resetWorkspace || input.seed) {
          try {
            const stats = fs.lstatSync(workspacePath);
            const resolved = fs.realpathSync.native(workspacePath);
            if (!stats.isDirectory() || !isPathInside(sessionRoot, resolved)) {
              throw new Error("INVALID_REQUEST: node worker workspace path escaped its owner root");
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
          }
        }
        if (input.seed) {
          if (input.seed.action === "apply") {
            await removeNodeWorkerWorkspaceEntry(this.root, workspacePath, "directory");
            ensureContainedDirectory(sessionRoot, workspaceName);
          }
          const stdout = await runNodeWorkerWorkspaceSeed({
            seedsRoot: this.seedsRoot,
            gatewayNamespace: input.gatewayNamespace,
            workspaceDir: workspacePath,
            seed: input.seed,
            signal,
          });
          return projectWorkspaceOperationResult(workspacePath, `${stdout}\n`);
        }
        if (input.transfer) {
          if (input.resetWorkspace) {
            throw new Error("INVALID_REQUEST: workspace transfer owns its atomic replacement");
          }
          if (!gateway?.url) {
            throw new Error("INVALID_REQUEST: workspace transfer gateway is unavailable");
          }
          const selectedTransfer = input.transfer;
          const runTransfer = async () => {
            assertProcessCurrent();
            const stdout = await runNodeWorkerWorkspaceTransfer({
              seedsRoot: this.seedsRoot,
              gatewayNamespace: input.gatewayNamespace,
              gatewayUrl: gateway.url,
              gatewayTlsFingerprint: gateway.tlsFingerprint,
              gatewayCloudflareAccess: gateway.cloudflareAccess,
              environmentId: input.environmentId,
              workspaceDir: workspacePath,
              manifestHome: homeDir,
              baseEnv: this.env,
              isolation,
              ...(prepared && this.prepared.store
                ? { prepared: { row: prepared, store: this.prepared.store } }
                : {}),
              transfer: selectedTransfer,
              assertCurrent: assertProcessCurrent,
              hashMemo: takeWorkspaceHashMemo(this.workspaceHashMemos, generationKey),
              signal,
            });
            // A snapshot sent before this transfer knows only the old base. Keep the latest
            // result across command gaps; supersede it on transfer or drop it with its generation.
            if (
              selectedTransfer.direction !== "publication" &&
              !(selectedTransfer.direction === "download" && selectedTransfer.attachments) &&
              !(selectedTransfer.direction === "upload" && selectedTransfer.publicationBaseCommit)
            ) {
              this.latestTransferredManifest.set(generationKey, stdout);
            }
            return projectWorkspaceOperationResult(workspacePath, `${stdout}\n`);
          };
          if (selectedTransfer.direction !== "publication") {
            return await runTransfer();
          }
          // Register before releasing editing serialization so a queued drain joins
          // the entire transfer, including its finally cleanup, without serializing edits.
          const operation = this.publicationQueue.enqueue(sessionRootCandidate, runTransfer);
          return () => operation;
        }
        if (isWorkspaceInspectionCommand(input.argv)) {
          const stat = fs.lstatSync(workspacePath, { throwIfNoEntry: false });
          if (!stat?.isDirectory()) {
            throw new Error("INVALID_REQUEST: workspace inspection root is unavailable");
          }
          const workspaceDir = fs.realpathSync.native(workspacePath);
          if (
            deviceFolder
              ? workspaceDir !== this.validateDeviceFolder(input.deviceFolder!)
              : !isPathInside(sessionRoot, workspaceDir)
          ) {
            throw new Error("INVALID_REQUEST: workspace inspection root is unavailable");
          }
          const stdout = await inspectSessionWorkspace(workspaceDir, input.input, () =>
            signal?.throwIfAborted(),
          );
          return projectWorkspaceOperationResult(workspaceDir, stdout, input.argv);
        }
        if (input.resetWorkspace) {
          if (input.nativeProcessOwner || input.process) {
            assertProcessCurrent();
          }
          // Reset never accepts a caller path: only the identity-derived workspace can be removed.
          fs.rmSync(workspacePath, { recursive: true, force: true });
        }
        const workspaceDir = deviceFolder
          ? this.validateDeviceFolder(input.deviceFolder!)
          : prepared
            ? workspacePath
            : ensureContainedDirectory(sessionRoot, workspaceName);
        return await executeNodeWorkerWorkspaceCommand({
          input,
          workspaceDir,
          homeDir,
          env: this.env,
          isolation,
          signal,
          timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          assertCurrent: assertProcessCurrent,
          retainWorkspace: () =>
            this.beginWorkspaceOperation(input.gatewayNamespace, generationKey),
          processes: this.processes,
          quiescence: this.quiescence,
        });
      };
      // A publication snapshot only reads the quiesced workspace. Register its whole
      // lifetime with the existing drain owner without waiting for checkpoint upload.
      const admitted = await (publicationSnapshot
        ? this.publicationQueue.enqueue(sessionRootCandidate, execute)
        : serializeNodeWorkerWorkspace(sessionRootCandidate, execute));
      const result = typeof admitted === "function" ? await admitted() : admitted;
      result.stdout = this.credentialScrubber?.scrub(result.stdout) ?? result.stdout;
      result.stderr = this.credentialScrubber?.scrub(result.stderr) ?? result.stderr;
      return result;
    } finally {
      finishOperation();
    }
  }
}
