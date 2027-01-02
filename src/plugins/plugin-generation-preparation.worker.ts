import { receiveMessageOnPort, workerData, type MessagePort } from "node:worker_threads";
import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import { serveOwnedWorkerTasks } from "../infra/worker-task-server.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { withPluginInstallRoots } from "./install-root-context.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { createPluginCaptureResourceClient } from "./plugin-capture-native-resource.client.js";
import { PLUGIN_CAPTURE_RESOURCE_PORT } from "./plugin-capture-native-resource.types.js";
import {
  createPluginGenerationArtifact,
  capturePluginSourceSnapshot,
} from "./plugin-generation-capture.js";
import { capturePluginSnapshotGeneration } from "./plugin-generation-frozen-source.js";
import {
  createPluginGenerationMetrics,
  withPluginGenerationMetrics,
} from "./plugin-generation-metrics.js";
import {
  markPluginSourceCaptureOperation,
  type PluginRecoverySource,
  type PluginSourceCustodyFork,
} from "./plugin-generation-source-lookup.js";
import { GenerationCodec } from "./plugin-generation-worker-codec.js";
import type {
  GenerationWorkerInput,
  GenerationWorkerReply,
  GenerationWorkerCallback,
} from "./plugin-generation-worker-contract.js";
import { isPluginSourceAcquisitionError } from "./plugin-instance-error.js";
import {
  nativeAdmissionStateFor,
  settlePluginNativeAdmissions,
  type PluginNativeAdmissionTransfer,
} from "./plugin-native-admission-state.js";
import { retainPluginNativeRoot } from "./plugin-native-root-lease.js";
import { withPluginSourceCaptureDirectory } from "./plugin-package-metadata-capture.js";
import { withPluginSourceAdmissionPublisher } from "./plugin-source-admission-context.js";
import { withPluginSourceCaptureStorage } from "./plugin-source-capture-context.js";
import { recordPluginNativeLoad } from "./plugin-source-capture-native-loads.js";
import {
  acquirePluginSourceSnapshot,
  pluginSourceSnapshotClosureDigest,
  stagePluginSourceSnapshot,
} from "./plugin-source-snapshot-artifact.js";
import type { PluginSourceSnapshotBinding } from "./plugin-source-snapshot.types.js";

const captureResource = createPluginCaptureResourceClient(workerData[PLUGIN_CAPTURE_RESOURCE_PORT]);

type Resource = { dispose(): void; disposeAsync(): Promise<void> };
type CaptureCommand = Extract<GenerationWorkerInput, { operation: "capture" }>;

function preparationFailure(failure: unknown, sourcePreparation: boolean) {
  const exception = failure instanceof Error ? failure : new Error(String(failure));
  return {
    error: {
      message: exception.message,
      name: exception.name,
      stack: exception.stack,
      ...("code" in exception && typeof exception.code === "string"
        ? { code: exception.code }
        : {}),
      ...("artifactPath" in exception && typeof exception.artifactPath === "string"
        ? { artifactPath: exception.artifactPath }
        : {}),
      ...("modulePath" in exception && typeof exception.modulePath === "string"
        ? { modulePath: exception.modulePath }
        : {}),
    },
    ...(sourcePreparation && isPluginSourceAcquisitionError(failure)
      ? { sourceAcquisitionFailure: true as const }
      : {}),
  };
}

function createPreparationSession(
  context: CaptureCommand & { scratch: string; managedRoot?: string },
) {
  const resources = new Set<Resource>();
  const orphaned = new Set<Resource>();
  const owned = new WeakSet<Resource>();
  const sentReceipts: PluginNativeAdmissionTransfer["receipts"] = new Map();
  const sentRoots = new Set<string>();
  const borrowedRootIds = new WeakMap<object, number>();
  const snapshotReaders = new Set<Awaited<ReturnType<typeof acquirePluginSourceSnapshot>>>();
  let forkSourceCustody: (() => PluginSourceCustodyFork) | undefined;

  function borrowNativeRoot(root: PluginNativeAdmissionTransfer["roots"][number]): number {
    let id = borrowedRootIds.get(root);
    if (id === undefined) {
      const reference = requestHost({
        kind: "native-root-reference",
        directory: root.directory,
      }).root;
      if (!reference) {
        throw new Error("Plugin native root is not owned by the preparation host");
      }
      id = reference.id;
      borrowedRootIds.set(root, id);
    }
    return id;
  }

  function admissionChanges() {
    const state = nativeAdmissionStateFor();
    const receipts = new Map(
      [...state.receipts].filter(([key, receipt]) => sentReceipts.get(key) !== receipt),
    );
    const publications = [...state.publications];
    if (!receipts.size && !publications.length) {
      return undefined;
    }
    const directories = new Set(
      [...receipts.values()].flatMap((receipt) => Object.keys(receipt.nativeNamespaces)),
    );
    const roots = [...state.roots]
      .filter((root) => directories.has(root.directory) && !sentRoots.has(root.directory))
      .map((root) => {
        sentRoots.add(root.directory);
        return retainPluginNativeRoot(root);
      });
    const unindexedPluginIds = new Map<string, string>();
    for (const [key, receipt] of receipts) {
      const pluginId = state.unindexedPluginIds.get(receipt);
      if (pluginId) {
        unindexedPluginIds.set(key, pluginId);
      }
      sentReceipts.set(key, receipt);
    }
    const encoded = codec.encode({
      receipts,
      unindexedPluginIds,
      roots,
      publications: publications.map(([, publication]) => publication.data),
    } satisfies PluginNativeAdmissionTransfer);
    for (const [key, publication] of publications) {
      if (state.publications.get(key) === publication) {
        state.publications.delete(key);
      }
    }
    return encoded;
  }
  function release(resource: Resource) {
    codec.releaseResource(resource);
    resources.delete(resource);
    orphaned.delete(resource);
  }
  function own<T extends Resource>(resource: T): T {
    if (owned.has(resource)) {
      return resource;
    }
    owned.add(resource);
    codec.retainResource(resource);
    resources.add(resource);
    const dispose = resource.dispose.bind(resource);
    const disposeAsync = resource.disposeAsync.bind(resource);
    resource.dispose = () => {
      dispose();
      release(resource);
    };
    resource.disposeAsync = async () => {
      await disposeAsync();
      release(resource);
    };
    return resource;
  }
  function ownRecovery(resource: PluginRecoverySource): PluginRecoverySource {
    if (owned.has(resource)) {
      return resource;
    }
    own(resource);
    const fork = resource.fork.bind(resource);
    resource.fork = markPluginSourceCaptureOperation(() => ownRecovery(fork()));
    return resource;
  }
  const codec = new GenerationCodec(
    () => {
      throw new Error("Host functions cannot enter plugin preparation");
    },
    {
      exportRoot: borrowNativeRoot,
      importRoot() {
        throw new Error("Native root leases cannot enter plugin preparation");
      },
    },
  );
  const cache = createPluginCache();
  const callbacks: MessagePort | undefined = context.callbackPort;
  let nextCallback = 0;
  function observe(message: GenerationWorkerCallback): void {
    if (message.kind === "native-load") {
      recordPluginNativeLoad(message.filename);
    }
  }
  function requestHost(request: {
    kind: "native-root-reference";
    directory: string;
  }): Extract<GenerationWorkerCallback, { kind: "callback-result" }> {
    if (!callbacks) {
      throw new Error("Plugin preparation host is unavailable");
    }
    const id = ++nextCallback;
    const signal = new Int32Array(new SharedArrayBuffer(4));
    callbacks.postMessage(
      {
        ...request,
        id,
        signal,
      } satisfies GenerationWorkerCallback,
      [],
    );
    const progressSignal = context?.progressSignal;
    if (progressSignal) {
      Atomics.add(progressSignal, 0, 1);
      Atomics.notify(progressSignal, 0);
    }
    const deadline = performance.now() + 15_000;
    for (;;) {
      // SAFETY: This private port is transferred only to the matching host callback protocol.
      const message = receiveMessageOnPort(callbacks)?.message as
        | GenerationWorkerCallback
        | undefined;
      if (message?.kind === "callback-result" && message.id === id) {
        if (message.error) {
          throw new Error(message.error);
        }
        return message;
      }
      if (message) {
        observe(message);
      }
      if (performance.now() > deadline) {
        throw new Error("Plugin preparation callback timed out");
      }
      Atomics.wait(signal, 0, 0, 2);
    }
  }
  function createNativeRoot() {
    const reference = captureResource.requestSync({
      type: "native",
      captureId: context.captureId,
      storage: context.storage,
    });
    if (!reference) {
      throw new Error("Plugin preparation host did not allocate native custody");
    }
    const root = {
      directory: reference.directory,
      commit() {},
      dispose() {},
      async disposeAsync() {},
    };
    borrowedRootIds.set(root, reference.id);
    return root;
  }
  function scoped<T>(run: () => T): T {
    const current = context;
    return withPluginCache(cache, () =>
      withPluginSourceAdmissionPublisher(
        async () => false,
        () =>
          withPluginInstallRoots(current.installRoots, () =>
            withPluginSourceCaptureStorage(current.storage, () =>
              withPluginSourceCaptureDirectory(
                current.scratch,
                () => (current.readOnly ? withArtifactPreservingStateReads(run) : run()),
                current.managedRoot,
              ),
            ),
          ),
      ),
    );
  }
  async function close(): Promise<void> {
    await settlePluginNativeAdmissions();
    const outcomes = await Promise.allSettled(
      [...resources].map((resource) => resource.disposeAsync()),
    );
    await cache.sourceAdmissions?.dispose();
    throwSettledAggregate(outcomes, "Plugin preparation resources failed to close");
    for (const snapshot of snapshotReaders) {
      await snapshot.releaseAsync();
    }
    snapshotReaders.clear();
  }
  async function execute(command: GenerationWorkerInput): Promise<GenerationWorkerReply> {
    const metrics = createPluginGenerationMetrics();
    const started = performance.now();
    const reply = await withPluginGenerationMetrics(metrics, () =>
      scoped(async () => {
        for (const filename of command.nativeLoads ?? []) {
          recordPluginNativeLoad(filename);
        }
        let result: unknown;
        let failedCapture: Resource | undefined;
        try {
          if (command.operation === "capture") {
            const state = nativeAdmissionStateFor();
            state.createRoot = createNativeRoot;
            state.receiptInventoryComplete = false;
            for (const key of [
              "owners",
              "managedRoots",
              "receipts",
              "files",
              "namespaces",
            ] as const) {
              const target: Map<string, unknown> = state[key];
              command.admission[key].forEach((value, name) => target.set(name, value));
              command.admission[key].clear();
            }
            for (const [key, receipt] of state.receipts) {
              sentReceipts.set(key, receipt);
              for (const [id, persisted] of Object.entries(receipt.nativeNamespaces)) {
                const current = state.namespaces.get(id);
                if (current && current !== persisted && current.members === persisted.members) {
                  Object.freeze(current.members);
                }
              }
            }
            if (command.inspection) {
              const { inspectPluginGenerationSources, inspectPluginSourceDependencies } =
                await import("./plugin-generation-source-inspection.js");
              const inspection = command.inspection;
              const unresolvedAncestors: Array<{ name: string; importer: string }> = [];
              result = {
                inspection:
                  inspection.kind === "sources"
                    ? inspectPluginGenerationSources(inspection.entries)
                    : inspectPluginSourceDependencies(
                        inspection.entries,
                        inspection.dependencyRoot !== undefined
                          ? {
                              root: inspection.dependencyRoot,
                              onUnresolvable: (name, importer) =>
                                unresolvedAncestors.push({ name, importer }),
                            }
                          : undefined,
                      ),
                unresolvedAncestors,
              };
            } else if (command.snapshotPublication) {
              const capture = capturePluginSourceSnapshot(command.rootDir);
              const publication = command.snapshotPublication;
              const snapshot = own({
                contentDigest: capture.sourceDigest,
                dependencyClosureDigest: pluginSourceSnapshotClosureDigest(capture),
                stage: markPluginSourceCaptureOperation(
                  async (binding: PluginSourceSnapshotBinding) =>
                    own(
                      await stagePluginSourceSnapshot({
                        stateDir: publication.stateDir,
                        capture,
                        binding,
                        assertCurrent: () => {},
                      }),
                    ),
                ),
                dispose: () => capture.dispose(),
                disposeAsync: () => capture.disposeAsync(),
              });
              failedCapture = snapshot;
              result = snapshot;
            } else {
              const snapshot = command.sourceSnapshot
                ? await acquirePluginSourceSnapshot({
                    ...command.sourceSnapshot,
                    assertCurrent: () => {},
                  })
                : undefined;
              if (snapshot) {
                snapshotReaders.add(snapshot);
              }
              const retained =
                command.sourceCustodyId === undefined
                  ? undefined
                  : sessions.get(command.sourceCustodyId)?.forkSourceCustody();
              if (command.sourceCustodyId !== undefined && !retained) {
                throw new Error("Plugin preparation source custody has closed");
              }
              if (retained) {
                failedCapture = retained.source;
                retained.source.native?.retain(cache);
                for (const root of state.roots) {
                  borrowNativeRoot(root);
                }
              }
              if (retained && !command.independentOperationSource) {
                ownRecovery(retained.source);
                result = retained;
              } else {
                const artifact = own(
                  snapshot
                    ? capturePluginSnapshotGeneration(
                        snapshot,
                        command.entryFile,
                        (run) => run(),
                        undefined,
                      )
                    : createPluginGenerationArtifact(
                        { rootDir: command.rootDir, pluginId: command.pluginId },
                        command.entryFile,
                        (run) => run(),
                        undefined,
                        undefined,
                        undefined,
                        command.bundledReloadSource,
                        undefined,
                        retained,
                        true,
                      ),
                );
                failedCapture = artifact;
                if (command.hostRoot) {
                  artifact.linkHost(command.hostRoot);
                }
                snapshot?.assertCurrent();
                if (
                  command.sourceCustodyDigest !== undefined &&
                  artifact.sourceDigest !== command.sourceCustodyDigest
                ) {
                  throw new Error("Plugin source custody digest changed during preparation");
                }
                if (command.retainSourceCustody) {
                  forkSourceCustody = artifact.retainSourceCustody.bind(artifact);
                }
                const captureRecovery = artifact.captureRecoverySource.bind(artifact);
                artifact.captureRecoverySource = markPluginSourceCaptureOperation(() =>
                  ownRecovery(captureRecovery()),
                );
                const retainCustody = artifact.retainSourceCustody.bind(artifact);
                artifact.retainSourceCustody = markPluginSourceCaptureOperation(() => {
                  const custody = retainCustody();
                  ownRecovery(custody.source);
                  return custody;
                });
                if (command.retainSourceCustody) {
                  result = { sourceDigest: artifact.sourceDigest };
                } else if (command.independentOperationSource) {
                  if (!artifact.describeSourceCustody) {
                    throw new Error("Plugin operation source custody is unavailable");
                  }
                  const transfer = artifact.describeSourceCustody();
                  if (transfer.source.native) {
                    own(transfer.source.native);
                  }
                  result = transfer;
                } else if (artifact.takeSourceCustody) {
                  const custody = artifact.takeSourceCustody();
                  failedCapture = ownRecovery(custody.source);
                  release(artifact);
                  result = custody;
                } else {
                  const custody = artifact.retainSourceCustody();
                  failedCapture = custody.source;
                  result = custody;
                  await artifact.disposeAsync();
                }
              }
            }
          } else {
            if (command.asynchronous) {
              await settlePluginNativeAdmissions();
            }
            result = await codec.call(command.handle, command.args);
          }
          if (command.operation !== "call" || command.asynchronous) {
            await settlePluginNativeAdmissions();
          }
          const value =
            command.operation === "call"
              ? codec.encodeResult(result, command.handle)
              : codec.encode(result);
          const admission = admissionChanges();
          return {
            value,
            admission,
            resources: resources.size - orphaned.size,
            released: codec.takeReleasedHandles(),
          };
        } catch (error) {
          let failure = error;
          if (failedCapture) {
            try {
              await failedCapture.disposeAsync();
            } catch (cleanupError) {
              orphaned.add(failedCapture);
              failure = new AggregateError(
                [error, cleanupError],
                "Plugin capture and cleanup failed",
              );
            }
          }
          return {
            ...preparationFailure(
              failure,
              command.operation === "capture" || codec.isSourcePreparationCall(command.handle),
            ),
            resources: resources.size - orphaned.size,
            released: codec.takeReleasedHandles(),
          };
        }
      }),
    );
    metrics.workerMs = performance.now() - started;
    return { ...reply, metrics };
  }
  callbacks?.on("message", observe);
  callbacks?.unref();
  return {
    execute,
    forkSourceCustody() {
      if (!forkSourceCustody) {
        throw new Error("Plugin preparation source custody is unavailable");
      }
      return forkSourceCustody();
    },
    async close() {
      await scoped(close);
      callbacks?.close();
    },
  };
}

const sessions = new Map<number, ReturnType<typeof createPreparationSession>>();

async function closeSession(captureId: number): Promise<void> {
  const session = sessions.get(captureId);
  if (session) {
    await session.close();
    sessions.delete(captureId);
  }
}

serveOwnedWorkerTasks<GenerationWorkerReply>(
  async (input) => {
    // SAFETY: The matching internal host submits only GenerationWorkerInput to this pool.
    const command = input as GenerationWorkerInput;
    if (command.operation === "capture") {
      try {
        const { root: source } = await captureResource.request({
          type: "source",
          captureId: command.captureId,
          storage: command.storage,
          prefix: "plugin-preparation-",
        });
        if (!source) {
          throw new Error("Plugin capture owner returned no source root");
        }
        sessions.set(
          command.captureId,
          createPreparationSession({
            ...command,
            scratch: source.directory,
            managedRoot: source.managedRoot,
          }),
        );
      } catch (error) {
        if (!isPluginSourceAcquisitionError(error)) {
          throw error;
        }
        return { ...preparationFailure(error, true), resources: 0 };
      }
    }
    const session = sessions.get(command.captureId);
    if (!session) {
      return {
        error: { name: "Error", message: "Plugin preparation capture has closed" },
        resources: 0,
      };
    }
    return session.execute(command);
  },
  {
    async closeResource(key) {
      if (key !== undefined) {
        await closeSession(Number(key));
        return;
      }
      const outcomes = await Promise.allSettled([...sessions.keys()].map(closeSession));
      throwSettledAggregate(outcomes, "Plugin preparation resources failed to close");
    },
    retireOnError: false,
  },
);
