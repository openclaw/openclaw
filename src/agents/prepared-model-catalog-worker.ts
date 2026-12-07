import {
  getConfigResolutionFacts,
  serializeConfigResolutionFacts,
} from "../config/resolution-facts.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../config/runtime-source-projection.js";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import type { Model } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { captureRemoteModelCatalogSnapshot } from "../model-catalog/remote-overlay.js";
import { captureRemoteModelCatalogWorkerTransfer } from "../model-catalog/remote-startup-snapshot.js";
import { resolveInstalledManifestRegistryIndexFingerprint } from "../plugins/manifest-registry-installed.js";
import {
  getPluginCacheRetirementSignal,
  getPluginMetadataSnapshotCache,
  retainPluginCache,
} from "../plugins/plugin-cache.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { overlayPluginNativeAdmissions } from "../plugins/plugin-native-admission-state.js";
import type { NativeReferenceProgress } from "../plugins/plugin-native-reference.js";
import { invalidateLiveCatalogResponses } from "../plugins/provider-live-catalog-cache.js";
import {
  captureProfileDefaultBindings,
  captureProfileDefaultSources,
  restoreProfileDefaultBindings,
} from "../plugins/provider-manifest-defaults.js";
import { captureProviderSyntheticAuthFacts } from "../plugins/provider-runtime.js";
import type { PreparedSyntheticAuthFacts } from "../plugins/provider-synthetic-auth.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { listManifestSyntheticAuthProviderRefs } from "../plugins/synthetic-auth.runtime.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getOrCreateWeakOwnerMap } from "../shared/weak-owner-map.js";
import { getActiveSkillEnvKeysCore } from "../skills/runtime/env-overrides.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { beginAuthProfileCredentialBatch } from "../state/user-model-account-authority.js";
/** Runs complete model-catalog discovery outside the Gateway event loop. */
import { captureTemplateInstallSchemaVersionFacts } from "../templates/provenance-runtime-read.js";
import { cloneAuthProfileStore } from "./auth-profiles/clone.js";
import { getPreparedSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.js";
import { PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS } from "./model-catalog-timeouts.js";
import { preparePluginModelCatalogSave } from "./plugin-model-catalog-save.js";
import { prepareModelCatalogWorkerContext } from "./prepared-model-catalog-fingerprints.js";
import {
  CatalogWorkerTaskPool,
  GATEWAY_CATALOG_WORKERS,
} from "./prepared-model-catalog-worker.pool.js";
import type {
  PreparedModelCatalogHostRequest,
  PreparedModelCatalogWorkerInput,
  PreparedModelCatalogWorkerTask,
  PreparedModelWorkerCommand,
  PreparedModelWorkerResult,
} from "./prepared-model-catalog-worker.types.js";
import { PreparedModelCatalogAdmissionStalledError } from "./prepared-model-catalog.errors.js";
import {
  setPreparedModelFullCatalogAuth,
  type PreparedModelRuntimeAuth,
  type PreparedModelRuntimeAuthScope,
} from "./prepared-model-runtime-auth.js";
import type {
  PreparedModelRuntimeAgentFacts,
  PreparedModelRuntimeCatalogFacts,
} from "./prepared-model-runtime.catalog-contract.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import { fingerprintPreparedRuntimeFacts } from "./prepared-model-runtime.fingerprint.js";
import { markPreparedModelCatalogFull } from "./prepared-model-runtime.full-catalog.js";
import { registerPreparedModelRuntimeClose } from "./prepared-model-runtime.lifecycle.js";
import {
  listRegistrySyntheticAuthProviderRefs,
  scopeSyntheticAuthProviderRefs,
} from "./prepared-model-runtime.synthetic-auth.js";
import type { AuthStorageData } from "./sessions/auth-storage.js";

const log = createSubsystemLogger("agents/prepared-model-runtime");
const WATCHDOG_TICK_MS = 1_000;
const EMPTY_CATALOG_FACTS = {
  configuredModelRefs: [],
  configuredRuntimeModels: [],
} as const satisfies PreparedModelCatalogWorkerInput["catalogFacts"];

/**
 * Calls `expire` once the catalog budget of running time passes without `refresh`. A tick that
 * arrives long after it was due means the host slept or the process was stopped. Nothing could
 * progress while frozen, so that time does not count toward the budget.
 */
function startCatalogWatchdog(expire: () => void) {
  let idleMs = 0;
  let lastTickAt = performance.now();
  const tick = () => {
    const now = performance.now();
    idleMs += Math.min(now - lastTickAt, 2 * WATCHDOG_TICK_MS);
    lastTickAt = now;
    if (idleMs >= PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS) {
      expire();
    } else {
      timer = setTimeout(tick, WATCHDOG_TICK_MS);
    }
  };
  let timer = setTimeout(tick, WATCHDOG_TICK_MS);
  return {
    refresh: () => {
      idleMs = 0;
      lastTickAt = performance.now();
    },
    stop: () => clearTimeout(timer),
  };
}
type CatalogPool = CatalogWorkerTaskPool;
// Acknowledgements contain no payloads and expire with the physical singleton pool.
const acknowledgedContexts = new WeakMap<CatalogPool, Map<string | undefined, string>>();
type CatalogPoolBorrower = {
  agentDir: string;
  isCurrent: () => boolean;
  notifyRecovery: (error: Error) => void;
  stop: (error: Error) => Promise<void>;
};
type GatewayCatalogPool = {
  cache: ReturnType<typeof getPluginMetadataSnapshotCache>;
  pool: CatalogPool;
  envFingerprint: string;
  /** Set before the owner closes the pool; a close without it means the worker failed. */
  closing?: true;
  close: (error?: Error, mode?: "retire" | "terminate") => Promise<void>;
  borrowers: Set<CatalogPoolBorrower>;
  recovery?: Promise<void>;
  recover: (error: Error) => Promise<void>;
  validate?: (result: PreparedModelWorkerResult) => void;
};
const gatewayCatalog = resolveGlobalSingleton<{
  current?: GatewayCatalogPool;
  rotating?: Promise<void>;
  // Process lifetime: a failed pool is replaced, so the replacement's own counters restart at zero.
  workerFailures?: number;
}>(Symbol.for("openclaw.gatewayModelCatalogPool"), () => ({}));

export function getPreparedModelCatalogWorkerPoolSnapshot() {
  return {
    ...(gatewayCatalog.current?.pool.getSnapshot() ?? {
      maxWorkers: GATEWAY_CATALOG_WORKERS,
      workers: 0,
      workersCreated: 0,
      activeTasks: 0,
      pendingTasks: 0,
    }),
    workerFailures: gatewayCatalog.workerFailures ?? 0,
  };
}

async function getGatewayCatalogPool(
  input: PreparedModelCatalogWorkerInput,
  metadata: PluginMetadataSnapshot,
  environmentFingerprint: string,
): Promise<GatewayCatalogPool> {
  const cache = getPluginMetadataSnapshotCache(metadata);
  getPluginCacheRetirementSignal(cache).throwIfAborted();
  const pending = gatewayCatalog.rotating ?? gatewayCatalog.current?.recovery;
  if (pending) {
    await pending;
    return getGatewayCatalogPool(input, metadata, environmentFingerprint);
  }
  if (gatewayCatalog.current?.cache === cache) {
    if (gatewayCatalog.current.envFingerprint === environmentFingerprint) {
      return gatewayCatalog.current;
    }
    if ([...gatewayCatalog.current.borrowers].some((borrower) => borrower.isCurrent())) {
      throw new Error("Gateway catalog environment changed without retiring its plugin generation");
    }
  }
  if (
    gatewayCatalog.current &&
    [...gatewayCatalog.current.borrowers].some((borrower) => borrower.isCurrent())
  ) {
    throw new Error("Gateway catalog source generation changed before its previous owners retired");
  }
  gatewayCatalog.rotating = (async () => {
    await gatewayCatalog.current?.close(undefined, "retire");
    const signal = getPluginCacheRetirementSignal(cache);
    signal.throwIfAborted();
    let admissionStalled = false;
    const current: GatewayCatalogPool = {
      cache,
      envFingerprint: environmentFingerprint,
      borrowers: new Set(),
      recover: (error) =>
        admissionStalled
          ? Promise.resolve()
          : (current.recovery ??= (async () => {
              const borrowers = [...current.borrowers];
              if (!signal.aborted) {
                for (const borrower of borrowers) {
                  borrower.notifyRecovery(error);
                }
              }
              // Fence every old catalog before releasing the native slot. Recovery publishes new
              // prepared owners; it never replays a failed request under its former source generation.
              const stopping = borrowers.map((borrower) => borrower.stop(error));
              await current.close(error);
              await Promise.all(stopping);
              if (gatewayCatalog.current === current) {
                gatewayCatalog.current = undefined;
              }
              if (signal.aborted || !borrowers.some((borrower) => borrower.isCurrent())) {
                return;
              }
              const { recoverPreparedModelRuntimeCatalogWorker } =
                await import("./prepared-model-runtime.js");
              await recoverPreparedModelRuntimeCatalogWorker(borrowers);
            })()),
      close: async (error, mode) => {
        current.closing = true;
        signal.removeEventListener("abort", retire);
        if (mode === "retire") {
          const reason =
            error ??
            new PreparedModelRuntimePublicationSupersededError(
              "Gateway catalog worker was superseded",
            );
          const stopping = [...current.borrowers].map((borrower) => borrower.stop(reason));
          await Promise.all([current.pool.retire(reason), ...stopping]);
        } else {
          await current.pool.close(error);
        }
        current.validate = undefined;
        releaseCache();
        release();
      },
      validate: undefined,
      pool: new CatalogWorkerTaskPool(
        input.input.env,
        (result) => {
          const validate = current.validate;
          current.validate = undefined;
          validate?.(result);
        },
        () => signal.throwIfAborted(),
        (error) => {
          // Only the pool itself closes without its owner: its worker failed, exited or timed out.
          // Record it now, once per pool; an idle worker's exit has no request to report it.
          if (!current.closing && !signal.aborted) {
            admissionStalled = error instanceof PreparedModelCatalogAdmissionStalledError;
            gatewayCatalog.workerFailures = (gatewayCatalog.workerFailures ?? 0) + 1;
            log.warn(
              `model catalog worker failed; ${admissionStalled ? "native admission will not be retried automatically" : `${[...current.borrowers].filter((borrower) => borrower.isCurrent()).length} agent catalog(s) will be republished on a new worker`} (failure ${gatewayCatalog.workerFailures} since start): ${formatErrorMessage(error)}`,
            );
          }
        },
      ),
    };
    const retire = () => {
      void current.close(signal.reason, "retire").catch((error: unknown) => {
        process.emitWarning(`Gateway catalog worker failed to retire: ${String(error)}`);
      });
    };
    // Shutdown can refuse registration; do not expose retirement until release exists.
    const release = registerPreparedModelRuntimeClose(async (error) => {
      await current.close(error, "retire");
      if (gatewayCatalog.current === current) {
        gatewayCatalog.current = undefined;
      }
    });
    // Cache retirement signals the pool before waiting for its native worker to finish.
    const releaseCache = retainPluginCache(cache);
    signal.addEventListener("abort", retire, { once: true });
    gatewayCatalog.current = current;
  })();
  try {
    await gatewayCatalog.rotating;
  } finally {
    gatewayCatalog.rotating = undefined;
  }
  return getGatewayCatalogPool(input, metadata, environmentFingerprint);
}

export function createPreparedModelCatalogWorkerInput(params: {
  agentFacts: PreparedModelRuntimeAgentFacts;
  pluginMetadataSnapshot: PluginMetadataSnapshot;
  preferBuiltPluginArtifacts?: boolean;
}): PreparedModelCatalogWorkerInput {
  const source = params.agentFacts.input;
  const env = { ...params.agentFacts.env };
  if (source.allowGatewaySubagentBinding === true && source.env === undefined) {
    // Skill overrides belong to a turn, not the Gateway's pinned catalog environment.
    for (const key of getActiveSkillEnvKeysCore()) {
      delete env[key];
    }
  }
  // Registries and closures stay process-local. The worker reconstructs them from this exact
  // lifecycle plan and receives only already-materialized auth facts.
  const input: PreparedModelCatalogWorkerInput["input"] = {
    ...(source.agentId ? { agentId: source.agentId } : {}),
    agentDir: source.agentDir,
    ...(source.inheritedAuthDir ? { inheritedAuthDir: source.inheritedAuthDir } : {}),
    ...(source.workspaceDir ? { workspaceDir: source.workspaceDir } : {}),
    ...(source.readOnly ? { readOnly: true } : {}),
    env,
    ...(source.allowGatewaySubagentBinding ? { allowGatewaySubagentBinding: true } : {}),
    config: source.config,
  };
  // Capture the authored pair now; structured cloning cannot carry process-local Ref provenance.
  const sourceConfigForSecrets = projectConfigOntoRuntimeSourceSnapshot(source.config);
  const configResolutionFacts = serializeConfigResolutionFacts(source.config);
  const sourceConfigResolutionFacts =
    getConfigResolutionFacts(source.config) === getConfigResolutionFacts(sourceConfigForSecrets)
      ? configResolutionFacts
      : serializeConfigResolutionFacts(sourceConfigForSecrets);
  const { normalizePluginId: _normalizePluginId, ...pluginMetadataSnapshot } =
    params.pluginMetadataSnapshot;
  const cache = getPluginMetadataSnapshotCache(params.pluginMetadataSnapshot);
  const index = overlayPluginNativeAdmissions(pluginMetadataSnapshot.index, cache);
  const sharedAuthStoreOwnership = getPreparedSharedAuthStoreOwnership(params.agentFacts.env);
  const metadataCompat = pluginMetadataSnapshot.plugins.flatMap((plugin) =>
    Object.entries(plugin.manifestModelDefaults ?? {}).flatMap(([provider, defaults]) =>
      [...defaults.models, ...(plugin.modelCatalog?.providers?.[provider]?.models ?? [])].map(
        (model) => model.compat,
      ),
    ),
  );
  const configuredCompat = params.agentFacts.configuredRuntimeModels.map(
    ({ model }) => model.compat,
  );
  const profileDefaultSources = captureProfileDefaultSources([
    ...metadataCompat,
    ...configuredCompat,
  ]);
  return {
    remoteCatalog: captureRemoteModelCatalogSnapshot(),
    profileDefaultSources,
    metadataProfileDefaultBindings: captureProfileDefaultBindings(
      metadataCompat,
      profileDefaultSources,
    ),
    configuredProfileDefaultBindings: captureProfileDefaultBindings(
      configuredCompat,
      profileDefaultSources,
    ),
    input,
    sourceConfigForSecrets,
    configResolutionFacts,
    sourceConfigResolutionFacts,
    authStore: cloneAuthProfileStore(params.agentFacts.authStore),
    ...(sharedAuthStoreOwnership
      ? { sharedAuthStoreOwnership: { ...sharedAuthStoreOwnership } }
      : {}),
    providerIds: [...params.agentFacts.providerIds],
    catalogFacts: {
      configuredModelRefs: params.agentFacts.configuredModelRefs,
      configuredRuntimeModels: params.agentFacts.configuredRuntimeModels,
    },
    preferBuiltPluginArtifacts: params.preferBuiltPluginArtifacts === true,
    // Receipt overlays do not change inventory identity; reuse the immutable owner's fact.
    installedIndexFingerprint: resolveInstalledManifestRegistryIndexFingerprint(
      pluginMetadataSnapshot.index,
    ),
    pluginMetadataSnapshot: {
      ...pluginMetadataSnapshot,
      index,
      registryIndex:
        pluginMetadataSnapshot.registryIndex === pluginMetadataSnapshot.index
          ? index
          : overlayPluginNativeAdmissions(pluginMetadataSnapshot.registryIndex, cache),
    },
  };
}

type PreparedModelCatalogWorker = Readonly<{
  loadAuth: (
    scope: PreparedModelRuntimeAuthScope,
  ) => Promise<PreparedModelRuntimeAuth & { credentials: Readonly<AuthStorageData> }>;
  loadCatalog: (
    providerIds?: readonly string[],
    onRecovery?: (error: Error) => void,
    refresh?: boolean,
  ) => Promise<
    Pick<PreparedModelRuntimeCatalogFacts, "modelCatalog" | "configuredRuntimeModels"> & {
      runtimeModels: Map<string, Model[]>;
      providerExpiries: Map<string, number>;
    }
  >;
}>;

export function createPreparedModelCatalogWorker(
  params: Parameters<typeof createPreparedModelCatalogWorkerInput>[0] & {
    isCurrent: () => boolean;
    retirementSignal: AbortSignal;
    pluginRegistry?: PluginRegistry;
  },
): PreparedModelCatalogWorker {
  const workerInput = createPreparedModelCatalogWorkerInput(params);
  const context = prepareModelCatalogWorkerContext(workerInput);
  const {
    remoteCatalog: _remoteCatalog,
    pluginMetadataSnapshot: _metadata,
    profileDefaultSources: _profileDefaultSources,
    metadataProfileDefaultBindings: _metadataProfileDefaultBindings,
    ...requestInput
  } = workerInput;
  // Parent probes retain the canonical generation; only the worker restores a cloned payload.
  const metadataSnapshot = params.pluginMetadataSnapshot;
  const superseded = () =>
    new PreparedModelRuntimePublicationSupersededError(
      `prepared model runtime catalog generation was superseded for ${workerInput.input.agentDir}`,
    );
  let observingRetirement = false;
  let stoppedError: Error | undefined;
  let releaseProcessLifetime: (() => void) | undefined;
  let pendingAuth:
    | { key: string; promise: ReturnType<PreparedModelCatalogWorker["loadAuth"]> }
    | undefined;
  const captures = new Map<AbortController, Promise<unknown>>();
  const tasks = new Map<
    Promise<PreparedModelWorkerResult>,
    { onRecovery?: (error: Error) => void }
  >();
  const assertCurrent = () => {
    if (stoppedError) {
      throw stoppedError;
    }
    if (!params.isCurrent()) {
      throw superseded();
    }
  };
  // Direct hosts can supply independent process environments; configured Gateway agents share
  // its pinned environment and plugin-inventory lifetime.
  const gatewayOwned =
    params.agentFacts.input.allowGatewaySubagentBinding === true &&
    params.agentFacts.input.env === undefined;
  const environmentFingerprint = fingerprintPreparedRuntimeFacts(workerInput.input.env);
  let pool: CatalogPool | undefined;
  let sharedOwner: GatewayCatalogPool | undefined;
  const validate: (message: PreparedModelWorkerResult) => void = () => {
    if (!gatewayOwned) {
      assertCurrent();
    }
  };
  let receiveResult = validate;
  const stop = async (error: Error) => {
    materializeErrorStack(error);
    stoppedError ??= error;
    params.retirementSignal.removeEventListener("abort", retire);
    for (const controller of captures.keys()) {
      controller.abort(stoppedError);
    }
    // Native probes live in the parent; drain them before retiring the compute worker.
    await Promise.allSettled(captures.values());
    if (gatewayOwned) {
      await Promise.allSettled(tasks.keys());
    } else {
      await pool?.close(stoppedError);
    }
    sharedOwner?.borrowers.delete(borrower);
    releaseProcessLifetime?.();
    releaseProcessLifetime = undefined;
  };
  const retire = () => {
    // Finish synchronous owner fencing and capture registration before aborting probes.
    queueMicrotask(() => {
      void stop(superseded()).catch((error: unknown) => {
        process.emitWarning(`Prepared model catalog worker failed to retire: ${String(error)}`);
      });
    });
  };
  const borrower: CatalogPoolBorrower = {
    agentDir: workerInput.input.agentDir,
    isCurrent: params.isCurrent,
    notifyRecovery: (error) => {
      if (stoppedError || !params.isCurrent()) {
        return;
      }
      for (const task of tasks.values()) {
        task.onRecovery?.(error);
      }
    },
    stop,
  };
  const request = async (
    command: PreparedModelWorkerCommand,
    onRecovery?: (error: Error) => void,
  ): Promise<Extract<PreparedModelWorkerResult, { status: "ok" }>> => {
    let message: PreparedModelWorkerResult;
    let requestPool: typeof pool;
    let requestOwner: GatewayCatalogPool | undefined;
    let acceptResult: typeof validate | undefined;
    let pending: Promise<PreparedModelWorkerResult> | undefined;
    let credentials: ReturnType<typeof beginAuthProfileCredentialBatch> | undefined;
    const task: { onRecovery?: (error: Error) => void } = {};
    const controller = new AbortController();
    let progress: NativeReferenceProgress | undefined;
    let expire = () => controller.abort(new WorkerTaskError("worker task timed out", "timeout"));
    const watchdog = startCatalogWatchdog(() => expire());
    try {
      assertCurrent();
      releaseProcessLifetime ??= registerPreparedModelRuntimeClose(stop);
      if (!observingRetirement) {
        observingRetirement = true;
        params.retirementSignal.addEventListener("abort", retire, { once: true });
        if (params.retirementSignal.aborted) {
          retire();
        }
      }
      const { input } = workerInput;
      // Worker reconstruction consumes startup auth facts even for a scoped catalog request.
      const providerScope = [...workerInput.providerIds, ...(command.providerIds ?? [])];
      const manifestRefs = listManifestSyntheticAuthProviderRefs(metadataSnapshot.index);
      const capture = withPluginRuntimeGenerationScope(
        { metadataSnapshot, pluginRegistry: params.pluginRegistry },
        () =>
          captureProviderSyntheticAuthFacts({
            config: input.config,
            env: input.env,
            workspaceDir: input.workspaceDir,
            providerRefs:
              command.kind === "catalog" && !command.providerIds
                ? [
                    ...manifestRefs,
                    // Full discovery also runs credential-only providers, whose runtime hooks can
                    // answer for refs no manifest declares (such as the provider's own id). The
                    // closed worker cannot probe those refs, so capture them here.
                    ...listRegistrySyntheticAuthProviderRefs(params.pluginRegistry),
                    ...workerInput.providerIds,
                  ]
                : [
                    ...providerScope,
                    ...scopeSyntheticAuthProviderRefs(manifestRefs, providerScope),
                  ],
            signal: controller.signal,
          }),
      );
      captures.set(controller, capture);
      let syntheticAuth: PreparedSyntheticAuthFacts;
      try {
        syntheticAuth = await capture;
      } finally {
        captures.delete(controller);
      }
      controller.signal.throwIfAborted();
      const value = { ...command, syntheticAuth };
      const shared = gatewayOwned
        ? await getGatewayCatalogPool(workerInput, metadataSnapshot, environmentFingerprint)
        : undefined;
      if (shared) {
        sharedOwner = requestOwner = shared;
        shared.borrowers.add(borrower);
      }
      requestPool = pool =
        shared?.pool ??
        pool ??
        new CatalogWorkerTaskPool(workerInput.input.env, (result) => receiveResult(result));
      const contexts = getOrCreateWeakOwnerMap(acknowledgedContexts, requestPool);
      const publishSourceAdmission = requestPool.publishSourceAdmission;
      pending = requestPool.run(
        () => {
          assertCurrent();
          const reuse = contexts.get(context.workspaceDir) === context.fingerprint;
          // Consume before dispatch: cancellation or a thrown worker failure cannot leave
          // a stale acknowledgement for the next queued request. Success republishes it.
          contexts.delete(context.workspaceDir);
          // The existing budget now bounds idle admission, renewed only by verified members.
          expire = () => {
            const failure = new PreparedModelCatalogAdmissionStalledError(
              progress?.pluginId,
              PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS,
            );
            borrower.notifyRecovery(failure);
            void requestPool!
              .close(failure)
              .catch((error: unknown) => process.emitWarning(String(error)));
          };
          watchdog.refresh();
          task.onRecovery = onRecovery;
          const workerRequest = {
            ...value,
            templateInstallSchemaVersions: captureTemplateInstallSchemaVersionFacts({
              env: input.env,
            }),
          };
          const publication = beginAuthProfileCredentialBatch(
            captureOpenClawStateWorkerContext({ env: input.env }),
          );
          credentials = publication;
          acceptResult = receiveResult = (result) => {
            // Even a failed or retired catalog may have committed a credential refresh.
            publication.committed(result.authCredentials);
            publication.finish(true);
            credentials = undefined;
            receiveResult = validate;
            validate(result);
            if (result.status === "ok") {
              contexts.set(context.workspaceDir, context.fingerprint);
            }
          };
          if (shared) {
            shared.validate = receiveResult;
          }
          let taskInput: PreparedModelCatalogWorkerTask["value"] = reuse
            ? requestInput
            : workerInput;
          if (!reuse && workerInput.remoteCatalog) {
            // A queued generation may have retired; share only the publication current at dispatch.
            const transfer = captureRemoteModelCatalogWorkerTransfer(workerInput.remoteCatalog);
            if (transfer !== workerInput.remoteCatalog) {
              taskInput = { ...workerInput, remoteCatalog: transfer };
            }
          }
          // Auth refresh returns before catalog discovery. Keep configured rows in the parent
          // for the next catalog task, including when both commands reuse one worker.
          return {
            context,
            value:
              command.kind === "auth-refresh"
                ? {
                    ...taskInput,
                    catalogFacts: EMPTY_CATALOG_FACTS,
                    configuredProfileDefaultBindings: [],
                  }
                : taskInput,
            request: workerRequest,
          };
        },
        {
          signal: controller.signal,
          onNotification: (notification) => {
            // SAFETY: The native verifier is the sole producer on this task's private channel.
            const next = notification as NativeReferenceProgress;
            if (!progress || next.completed > progress.completed) {
              watchdog.refresh();
            }
            progress = next;
          },
          onRequest: async (payload, { signal }) => {
            // SAFETY: The catalog worker is the sole producer on this private task channel.
            const hostRequest = payload as PreparedModelCatalogHostRequest;
            if (hostRequest?.kind === "source-admission") {
              signal.throwIfAborted();
              assertCurrent();
              let accepted = false;
              try {
                accepted = (await publishSourceAdmission?.(hostRequest.publication)) ?? false;
              } catch (error) {
                // Receipt persistence is advisory; a write failure must not terminate discovery.
                process.emitWarning(`Plugin source receipt was not recorded: ${String(error)}`);
              }
              return { input: accepted };
            }
            watchdog.stop();
            return {
              input: !stoppedError && params.isCurrent(),
              timeoutMs: PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS,
            };
          },
        },
      );
      tasks.set(pending, task);
      message = await pending;
      assertCurrent();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (failure instanceof PreparedModelCatalogAdmissionStalledError) {
        throw failure;
      }
      if (failure instanceof WorkerTaskError && failure.code === "overloaded") {
        // Admission pressure rejects this request without retiring the prepared generation.
        throw failure;
      }
      if (gatewayOwned && requestPool && !requestPool.isClosed && params.isCurrent()) {
        controller.abort(error);
        throw error;
      }
      if (
        gatewayOwned &&
        sharedOwner &&
        sharedOwner.pool.isClosed &&
        !(failure instanceof PreparedModelRuntimePublicationSupersededError)
      ) {
        // Recovery can abort parent capture before this request receives a pool. A known
        // borrower still joins that recovery before exposing the failed old publication.
        await sharedOwner.recover(failure).catch((recoveryError: unknown) => {
          process.emitWarning(`Gateway catalog recovery failed: ${String(recoveryError)}`);
        });
      }
      controller.abort(error);
      await stop(failure);
      throw error;
    } finally {
      // Failed transport replies skip validation and can dispatch the next task immediately.
      // Release only this request's callback, never the successor's publication.
      if (receiveResult === acceptResult) {
        receiveResult = validate;
      }
      if (requestOwner && requestOwner.validate === acceptResult) {
        requestOwner.validate = undefined;
      }
      credentials?.finish(false);
      task.onRecovery = undefined;
      if (pending) {
        tasks.delete(pending);
      }
      watchdog.stop();
    }
    if (message.status === "failed") {
      throw new Error(message.error);
    }
    return message;
  };

  return {
    loadCatalog: async (providerIds, onRecovery, refresh) => {
      const { input, env } = params.agentFacts;
      const saveCatalogs = input.readOnly
        ? undefined
        : await preparePluginModelCatalogSave(input.agentDir, env);
      const message = await request({ kind: "catalog", providerIds, refresh }, onRecovery);
      if (message.kind !== "catalog") {
        throw new Error("prepared model catalog worker returned an auth refresh result");
      }
      if (saveCatalogs) {
        await saveCatalogs(message.pluginCatalogs);
        assertCurrent();
      }
      // The request has passed its current-generation fence; restore only its captured sources.
      if (message.refreshedResponseKeys?.size) {
        invalidateLiveCatalogResponses(message.refreshedResponseKeys);
      }
      restoreProfileDefaultBindings(
        workerInput.profileDefaultSources ?? [],
        message.profileDefaultBindings ?? [],
      );
      const modelCatalog = markPreparedModelCatalogFull(message.snapshot);
      setPreparedModelFullCatalogAuth(modelCatalog, {
        authStore: message.authStore,
        authModes: message.authModes,
        credentials: message.credentials,
        providerAuthLabels: message.providerAuthLabels,
        oauthRefreshProviders: message.oauthRefreshProviders,
      });
      return {
        modelCatalog,
        configuredRuntimeModels: message.configuredRuntimeModels,
        runtimeModels: message.runtimeModels,
        providerExpiries: message.providerExpiries,
      };
    },
    loadAuth: async ({ providerIds, profileIds }) => {
      const normalizedProviderIds = [...new Set(providerIds)].toSorted((left, right) =>
        left.localeCompare(right),
      );
      const normalizedProfileIds =
        profileIds && [...new Set(profileIds)].toSorted((left, right) => left.localeCompare(right));
      const key = JSON.stringify([normalizedProviderIds, normalizedProfileIds]);
      if (pendingAuth?.key === key) {
        return pendingAuth.promise;
      }
      const promise = request({
        kind: "auth-refresh",
        providerIds: normalizedProviderIds,
        ...(normalizedProfileIds ? { profileIds: normalizedProfileIds } : {}),
      })
        .then((message) => {
          if (message.kind !== "auth-refresh") {
            throw new Error("prepared model auth refresh worker returned a catalog result");
          }
          return {
            authStore: message.authStore,
            authModes: message.authModes,
            credentials: message.credentials,
          };
        })
        .finally(() => {
          if (pendingAuth?.promise === promise) {
            pendingAuth = undefined;
          }
        });
      pendingAuth = { key, promise };
      return promise;
    },
  };
}
