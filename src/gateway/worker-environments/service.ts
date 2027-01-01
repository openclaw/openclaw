import { onSessionIdentityMutation } from "../../config/sessions/session-accessor.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { throwCollectedErrors } from "../../infra/error-graph-internal.js";
import { withTimeout } from "../../infra/fs-safe.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import type { WorkerExecutionMode, WorkerProvider } from "../../plugins/types.js";
import { isGatewayWorkAdmissionClosed } from "../../process/gateway-work-admission.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createPendingPromiseTracker } from "../../shared/pending-promises.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { measureGatewayCloseStep, measureGatewayRestartTrace } from "../restart-trace.js";
import { workerBootstrapOperationTimeoutMs } from "./bootstrap-timeouts.js";
import { createWorkerEnvironmentBuildPreparation } from "./build-preparation.js";
import type { WorkerInstallationArtifact } from "./bundle.js";
import { createWorkerCredentialBroker } from "./credential-broker.js";
import {
  createWorkerEnvironmentAccess,
  createWorkerEnvironmentProcessObservation,
  createWorkerEnvironmentTransportLifecycle,
  type WorkerEnvironmentNodeTunnel,
} from "./environment-access.js";
import {
  createWorkerEnvironmentErrorRecorder,
  workerEnvironmentServiceError as serviceError,
} from "./environment-errors.js";
import {
  createWorkerEnvironmentReconciler,
  createWorkerProviderCaller,
  createWorkerReconcileTrace,
} from "./environment-operation.js";
import { createGuestWorkerQueue } from "./guest-queue.js";
import {
  joinInferenceOperations,
  registerWorkerInferenceSessionControl,
} from "./inference-control-internal.js";
import { createWorkerInferenceManager, executeWorkerInference } from "./inference.js";
import type { WorkerEnvironmentPlacementFacts } from "./placement-read-projection.types.js";
import type { WorkerSessionTurnClaim } from "./placement-record.js";
import type { WorkerProviderPreparedIntent } from "./preparation-identity.js";
import { createPreparedWorkerPool } from "./prepared-pool.js";
import { createWorkerProviderLifecycle } from "./provider-lifecycle.js";
import type { WorkerEnvironmentAbandonment } from "./provider-lifecycle.types.js";
import { isWorkerRetainedWindowOpen } from "./retained-work-window.js";
import type { WorkerEnvironmentServiceContract } from "./service-contract.js";
import { requireWorkerProfile } from "./service-validation.js";
import type {
  WorkerEnvironmentCreateRequest,
  WorkerEnvironmentServiceOptions,
} from "./service.types.js";
import { createWorkerEnvironmentSessionAttachments } from "./session-attachment-service.js";
import { isTerminalWorkerEnvironmentState, type WorkerEnvironmentState } from "./state.js";
import { WorkerEnvironmentInventoryClosedError } from "./store-errors.js";
import type {
  WorkerEnvironmentRecord,
  WorkerEnvironmentTransitionPatch as TransitionPatch,
} from "./store.js";
import { joinWorkerTunnelStops, WorkerTunnelOwnerDisconnectedError } from "./tunnel-contract.js";
import { createWorkerTurnRpc } from "./worker-turn-rpc.js";

export function createWorkerEnvironmentService(options: WorkerEnvironmentServiceOptions) {
  const { store, scheduler } = options;
  const scope = scheduler.scope();
  const warn = (message: string) => options.logger?.warn(message);
  const operations = new KeyedAsyncQueue();
  const turnReceipts = new KeyedAsyncQueue();
  const activeOperations = new Set<Promise<unknown>>();
  const inferenceCancellations = new Set<Promise<unknown>>();
  const retainInferenceCancellation = (operation: Promise<unknown>) => {
    inferenceCancellations.add(operation);
    void operation.then(
      () => inferenceCancellations.delete(operation),
      () =>
        warn("Worker inference cancellation persistence failed; shutdown will report the failure"),
    );
  };
  const now = options.now ?? Date.now;
  const tunnelLifecycle = createWorkerEnvironmentTransportLifecycle(options);
  const inference = createWorkerInferenceManager({
    execute: executeWorkerInference,
    ...(options.inferenceStore ? { store: options.inferenceStore } : {}),
  });
  let reconcileInFlight: Promise<void> | undefined;
  let serviceStarted = false;
  let unsubscribeSessionIdentityMutation: (() => void) | undefined;
  const unsubscribeTurnClaimClosed = options.placementStore?.registerTurnClaimClosedHandler(
    (claim) => {
      retainInferenceCancellation(inference.cancelClaim(claim));
    },
  );
  let stopping = false;
  const isReconciliationPaused = () => stopping || isGatewayWorkAdmissionClosed();
  let maintenanceInFlight: Promise<void> | undefined;

  const trackOperation = createPendingPromiseTracker(activeOperations);
  const guestQueue: ReturnType<typeof createGuestWorkerQueue> | undefined =
    options.guestWorkers &&
    createGuestWorkerQueue({
      route: options.guestWorkers,
      providerCallTimeoutMs: options.providerCallTimeoutMs,
      store,
      now,
      signal: scope.signal,
      isPaused: isReconciliationPaused,
      wake: () => {
        if (serviceStarted) {
          runOutsideAsyncWorkScope(reconcileGuests);
        }
      },
      scheduleLeaseWake: (delayMs, run) => {
        if (serviceStarted && !scope.signal.aborted && !isReconciliationPaused()) {
          scope.schedule({ id: "worker-environments:guest-lease", mode: "earliest", delayMs, run });
        }
      },
    });

  const withLock = <T>(environmentId: string, task: () => Promise<T>) =>
    trackOperation(operations.enqueue(environmentId, task));

  const prepareInstallation = (
    install: WorkerInstallationArtifact["install"],
    signal?: AbortSignal,
  ) => {
    signal?.throwIfAborted();
    const preparation = Promise.resolve().then(() => options.prepareInstallation(install));
    return racePromiseWithAbortSignal(trackOperation(preparation), signal);
  };

  const callProvider = createWorkerProviderCaller({
    store,
    trackOperation,
    providerCallTimeoutMs: options.providerCallTimeoutMs,
  });

  const callBootstrap = async <T>(
    installation: WorkerInstallationArtifact,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const controller = new AbortController();
    const signal = AbortSignal.any([scope.signal, controller.signal]);
    const operation = reconcileStep("bootstrap", () => run(signal));
    try {
      return await withTimeout(
        operation,
        options.bootstrapCallTimeoutMs ?? workerBootstrapOperationTimeoutMs(installation),
        "Worker bootstrap operation",
      );
    } catch (error) {
      controller.abort();
      await operation.catch(() => undefined);
      throw error;
    }
  };

  const move = async (
    record: WorkerEnvironmentRecord,
    to: WorkerEnvironmentState,
    patch?: TransitionPatch,
    assertCurrent?: () => void,
  ) => {
    const next = await store.transition({
      environmentId: record.environmentId,
      from: record.state,
      expectedOwnerEpoch: record.ownerEpoch,
      to,
      patch,
      assertCurrent,
    });
    if (to !== "ready" && to !== "idle" && to !== "attached") {
      credentialBroker.clearEnvironment(record.environmentId);
    }
    if (to !== "attached") {
      const cancellation = inference.cancelEnvironment(record.environmentId);
      options.liveEvents?.clearEnvironment(record.environmentId);
      await cancellation;
    }
    return next;
  };

  const saveError = createWorkerEnvironmentErrorRecorder(store);

  const credentialBroker = createWorkerCredentialBroker({
    ...options,
    store,
    prepareInstallation,
    tunnelManager: tunnelLifecycle,
    now,
    isStopping: () => stopping,
    cancelInferenceEnvironment: (environmentId) => inference.cancelEnvironment(environmentId),
    onSessionAttached: (previous, attached) =>
      providerLifecycle.noteLeaseAttachment(previous, attached),
    move,
    withLock,
  });

  const providerLifecycle = createWorkerProviderLifecycle({
    ...options,
    ownerSignal: scope.signal,
    now,
    store,
    prepareInstallation,
    tunnelManager: tunnelLifecycle,
    credentialBroker,
    warn,
    callBootstrap,
    callProvider,
    isStopping: () => stopping,
    move,
    saveError,
    withLock,
  });

  const environmentAccess = createWorkerEnvironmentAccess({
    ...options,
    store,
    readStartStatus: providerLifecycle.readStartStatus,
    prepareCurrentBundle: async () => await prepareInstallation("bundle"),
    now,
    identityResolverFor: providerLifecycle.identityResolverFor,
    getPreparedRepositorySource: providerLifecycle.getPreparedRepositorySource,
    isStopping: () => stopping,
    providerFor: providerLifecycle.providerFor,
    withLock,
  });
  const sessionAttachments = createWorkerEnvironmentSessionAttachments({
    ...options,
    providerLifecycle,
    environmentAccess,
    isStopping: () => stopping,
    now,
    warn,
    withLock,
    trackOperation,
  });

  const preparedPool = createPreparedWorkerPool({
    store,
    getConfig: options.getConfig,
    resolveProvider: options.resolveProvider,
    prepareIntent: providerLifecycle.prepareIntent,
    prepareRetention: providerLifecycle.prepareRetention,
    assertIntentCurrent: providerLifecycle.assertPreparedIntentCurrent,
    refreshIdle: async (record, intent, assertCurrent) => {
      if (!options.resolveProvider(record.providerId)?.refreshPreparedProject) {
        return;
      }
      await providerLifecycle.refreshPreparedEnvironment({
        environmentId: record.environmentId,
        ownerEpoch: record.ownerEpoch,
        idle: true,
        intent,
        assertCurrent,
        signal: scope.signal,
      });
    },
    reconcile: async (record, signal, beforeReconcile) => {
      await providerLifecycle.resumePrepared(record, signal, beforeReconcile);
    },
    now,
    signal: scope.signal,
    info: (message) => options.logger?.info?.(message),
    warn,
    resolveHumanPresenceDemand: options.resolveHumanPresenceDemand,
    presenceDemandStore: options.presenceDemandStore,
  });
  const schedulePreparedRefill = (environmentId?: string, intent?: WorkerProviderPreparedIntent) =>
    void trackOperation(preparedPool.maintain(environmentId, intent));

  const { clear: clearTurnRpc, ...turnRpc } = createWorkerTurnRpc({
    ...options,
    store,
    prepareInstallation,
    inference,
    isStopping: () => stopping,
    now,
    withTurnLock: (environmentId, task) =>
      trackOperation(turnReceipts.enqueue(environmentId, task)),
  });

  const reconcileEnvironmentCore = async (
    environmentId: string,
    signal?: AbortSignal,
    retainProviderSettlement?: (settled: Promise<void>) => void,
  ) => {
    if (isReconciliationPaused()) {
      return;
    }
    const entered = createDeferredCore();
    const traceContext: { environmentId: string; providerId?: string } = { environmentId };
    const step = createWorkerReconcileTrace(traceContext);
    const operation = step("owner", () =>
      withLock(environmentId, async () => {
        entered.resolve();
        if (isReconciliationPaused()) {
          return;
        }
        await step("inventory", () => racePromiseWithAbortSignal(store.ready(), signal));
        signal?.throwIfAborted();
        const current = store.get(environmentId);
        traceContext.providerId = current?.providerId;
        if (!current || ["destroyed", "failed", "orphaned"].includes(current.state)) {
          return;
        }
        if (
          current.destroyRequestedAtMs !== null &&
          (await racePromiseWithAbortSignal(store.hasSessionAttachment(environmentId), signal))
        ) {
          return;
        }
        await providerLifecycle.reconcileRecord(current, signal, retainProviderSettlement);
      }),
    );
    await racePromiseWithAbortSignal(Promise.race([entered.promise, operation]), signal);
    await operation;
  };

  const environmentReconciler = createWorkerEnvironmentReconciler({
    store,
    ownerSignal: scope.signal,
    isPaused: isReconciliationPaused,
    now,
    warn,
    reconcileCore: reconcileEnvironmentCore,
  });
  const { reconcileEnvironment, installReconcileEnvironmentGuard, closeReconcileEnvironmentGuard } =
    environmentReconciler;

  const reconcileStep = <T>(name: string, run: () => Promise<T>) =>
    measureGatewayRestartTrace(`worker-environments.reconcile.${name}`, run, undefined, true);
  const reconcilePass = async (environmentId?: string) => {
    try {
      await store.ready();
    } catch (error) {
      if (stopping && error instanceof WorkerEnvironmentInventoryClosedError) {
        return;
      }
      throw error;
    }
    if (isReconciliationPaused()) {
      return;
    }
    if (environmentId === undefined) {
      await reconcileStep("attachments", () => sessionAttachments.reconcileSessionAttachments());
    }
    const candidates =
      environmentId === undefined
        ? store
            .listForReconcile()
            .filter(
              (record) =>
                record.preparation?.consumedAtMs !== null ||
                (record.state === "idle" && record.preparation.purpose === "reserve"),
            )
        : [store.get(environmentId)].filter((candidate) => candidate !== undefined);
    const eligible =
      environmentId === undefined
        ? environmentReconciler.backgroundCandidates(candidates)
        : candidates;
    const tasks = eligible.map((record) => () => environmentReconciler.reconcileCandidate(record));
    await runTasksWithConcurrency({ tasks, limit: 8 });
    if (isReconciliationPaused() || environmentId !== undefined) {
      return;
    }
    if (store.list().length > 0) {
      await reconcileStep("retention", () =>
        store.pruneTerminalEnvironments({ canPruneDemand: preparedPool.canPruneDemand }),
      );
    }
  };

  function reconcileGuests() {
    if (!guestQueue || scope.signal.aborted || isReconciliationPaused()) {
      return;
    }
    trackOperation(guestQueue.reconcile()).catch(() => {
      if (!scope.signal.aborted) {
        warn("Guest worker reconciliation failed; outstanding holds remain reserved");
      }
    });
  }

  const reconcileOnce = (environmentId?: string) => {
    if (isReconciliationPaused()) {
      return Promise.resolve();
    }
    if (environmentId !== undefined) {
      return trackOperation(reconcilePass(environmentId));
    }
    reconcileGuests();
    schedulePreparedRefill();
    if (options.maintainProviders && !maintenanceInFlight) {
      maintenanceInFlight = trackOperation(
        Promise.resolve()
          .then(() => {
            scope.signal.throwIfAborted();
            return options.maintainProviders!(scope.signal);
          })
          .catch(() => {
            if (!scope.signal.aborted) {
              warn("Worker provider maintenance sweep failed; cleanup will retry");
            }
          })
          .finally(() => {
            maintenanceInFlight = undefined;
          }),
      );
    }
    const pass = (reconcileInFlight ??= reconcilePass().finally(() => {
      reconcileInFlight = undefined;
    }));
    return racePromiseWithAbortSignal(pass, scope.signal).catch((error: unknown) => {
      if (!scope.signal.aborted) {
        throw error;
      }
    });
  };

  const start = () => {
    if (serviceStarted || stopping) {
      return;
    }
    unsubscribeSessionIdentityMutation = onSessionIdentityMutation((mutation) => {
      const currentSessionId = "current" in mutation ? mutation.current.sessionId : undefined;
      if (mutation.previous.sessionId && mutation.previous.sessionId !== currentSessionId) {
        retainInferenceCancellation(inference.cancelSession(mutation.previous.sessionId));
      }
      sessionAttachments.retireSessionIdentityMutation(mutation);
    });
    for (const profileId of new Set(
      store
        .listForDisplay()
        .environments.filter((record) => !isTerminalWorkerEnvironmentState(record.state))
        .map((record) => record.profileId),
    )) {
      providerLifecycle.warmMachineShape(profileId);
    }
    const everyMs = options.reconcileIntervalMs ?? 60_000;
    scope.schedule({
      id: "worker-environments:reconcile",
      atMs: scope.now() + everyMs,
      everyMs,
      run: () => {
        runOutsideAsyncWorkScope(() => {
          void reconcileOnce().catch(() => warn("Worker environment reconcile sweep failed"));
        });
      },
    });
    serviceStarted = true;
    void reconcileOnce().catch(() => warn("Worker environment startup reconcile failed"));
  };

  const beginClose = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    options.nodeTunnelManager?.beginClose();
    providerLifecycle.clearDedicatedNodeLeases();
    sessionAttachments.cancelSessionAttachmentCreations();
    providerLifecycle.machineShapeNotifications.onChanged = () => {};
    scope.beginClose();
    options.stopNodeEnrollmentWaits?.();
    unsubscribeSessionIdentityMutation?.();
    unsubscribeTurnClaimClosed?.();
  };

  const stop = async () => {
    const failures: unknown[] = [];
    const step = <T>(name: string, run: () => Promise<T> | T) =>
      measureGatewayCloseStep(`shutdown.worker-environments.${name}`, run);
    beginClose();
    await step("scope", () => scope.stop());
    await step("reconcile-guard", closeReconcileEnvironmentGuard);
    await step("computers", () =>
      options
        .closeComputers?.()
        .catch(() => warn("Session computer cleanup failed during Gateway shutdown")),
    );
    try {
      await step("inference", () => inference.stop());
    } catch (error) {
      failures.push(error);
    }
    credentialBroker.clear();
    options.liveEvents?.clear();
    await step("bundle-transfers", () => options.stopNodeWorkerBundleTransfers?.());
    const drainAcceptedOperations = () =>
      step("accepted-operations", async () => {
        while (activeOperations.size > 0) {
          await Promise.allSettled(activeOperations);
        }
      });
    const operationsSettled = (async () => {
      await step("reconciliation", () => reconcileInFlight?.catch(() => {}));
      await drainAcceptedOperations();
    })();
    try {
      await step("tunnels", () =>
        joinWorkerTunnelStops([
          environmentAccess.stopAllTunnels(operationsSettled),
          options.nodePortalCarrier?.stopAll(),
        ]),
      );
    } catch (error) {
      if (error instanceof WorkerTunnelOwnerDisconnectedError) {
        warn(`Worker environment stop deferred during Gateway shutdown: ${error.message}`);
      } else {
        failures.push(error);
      }
    } finally {
      await operationsSettled;
      await drainAcceptedOperations();
      const cancellations = await step("inference-cancellations", () =>
        Promise.allSettled(inferenceCancellations),
      );
      for (const outcome of cancellations) {
        if (outcome.status === "rejected" && !failures.includes(outcome.reason)) {
          failures.push(outcome.reason);
        }
      }
      inferenceCancellations.clear();
      environmentReconciler.clearFailures();
      credentialBroker.clear();
      clearTurnRpc();
      options.liveEvents?.clear();
      try {
        await step("bootstrap-artifacts", () => options.closeNodeBootstrapArtifacts?.());
      } catch (error) {
        failures.push(error);
      }
    }
    throwCollectedErrors(failures, "Worker environment shutdown failed");
  };

  const resolveNodeRuntimeTarget = (profileId: string, machineClass?: string, os?: string) => {
    const profile = options.getConfig().cloudWorkers?.profiles?.[profileId];
    return profile
      ? options
          .resolveProvider(profile.provider)
          ?.resolveNodeRuntimeTarget?.(
            requireWorkerProfile(profile.settings ?? {}),
            machineClass,
            os,
          )
      : undefined;
  };
  const providerSupportsExecutionMode = (providerId: string, mode: WorkerExecutionMode) =>
    options.resolveProvider(providerId)?.supportedExecutionModes?.includes(mode) === true;
  const requireProviderExecutionMode = (providerId: string, mode?: WorkerExecutionMode) => {
    if (!mode) {
      return;
    }
    const provider = options.resolveProvider(providerId);
    if (!provider) {
      throw serviceError("provider_not_found", `Unknown worker provider: ${providerId}`);
    }
    if (!provider.supportedExecutionModes?.includes(mode)) {
      throw serviceError(
        "invalid_profile",
        `Worker provider ${providerId} does not support ${mode} placement`,
      );
    }
  };
  const configuredProfileProviderId = (profileId: string) => {
    const profiles = options.getConfig().cloudWorkers?.profiles;
    const profile =
      profiles && Object.hasOwn(profiles, profileId) ? profiles[profileId] : undefined;
    if (!profile) {
      throw serviceError("profile_not_found", `Unknown worker profile: ${profileId}`);
    }
    return profile.provider;
  };

  const prepareBuild = createWorkerEnvironmentBuildPreparation({
    store,
    getConfig: options.getConfig,
    resolveProvider: options.resolveProvider,
    projectNamespace: options.projectNamespace,
    providerLifecycle,
    signal: scope.signal,
    now,
    configuredProfileProviderId,
    requireProviderExecutionMode,
    schedulePreparedRefill,
  });

  const createEnvironment = async ({
    profileId,
    idempotencyKey,
    inheritedProfile,
    admittedIntent,
    ...selection
  }: WorkerEnvironmentCreateRequest) => {
    providerLifecycle.warmMachineShape(profileId);
    if (selection.executionMode) {
      requireProviderExecutionMode(
        inheritedProfile ? inheritedProfile.providerId : configuredProfileProviderId(profileId),
        selection.executionMode,
      );
    }
    return environmentAccess.project(
      await providerLifecycle.createWithProfile(
        profileId,
        idempotencyKey,
        {
          ...selection,
          ...(inheritedProfile ? { inherited: { ...inheritedProfile } } : {}),
        },
        admittedIntent,
      ),
    );
  };

  const service = {
    ...sessionAttachments,
    guestQueue,
    prepare: (request: { profileId: string; projectPath: string }, authorize?: () => void) =>
      trackOperation(prepareBuild(request, authorize)),
    isStopping: () => stopping,
    recordError: saveError,
    list: environmentAccess.list,
    listForNode: (nodeId: string) =>
      store.list().filter((environment) => environment.nodeDeviceId === nodeId),
    listSessionAttachmentRecords: store.listSessionAttachmentRecords,
    listForDisplay: environmentAccess.listForDisplay,
    readPreparedPoolSummary: preparedPool.summary,
    readReadyWorkerTarget: preparedPool.target,
    readRuntimeRefresh: providerLifecycle.readRuntimeRefresh,
    resumeNode: providerLifecycle.resumeNode,
    ensureRetainedRunning: providerLifecycle.ensureRetainedRunning,
    suspendRetained: providerLifecycle.suspendRetained,
    inspectTurnLease: (params: Parameters<typeof providerLifecycle.inspectTurnLease>[0]) => {
      const signal = params.signal ? AbortSignal.any([scope.signal, params.signal]) : scope.signal;
      const operation = trackOperation(
        (async () => {
          signal.throwIfAborted();
          await store.ready();
          await providerLifecycle.inspectTurnLease({ ...params, signal });
        })(),
      );
      return racePromiseWithAbortSignal(operation, signal);
    },
    supportsProviderExecutionMode: providerSupportsExecutionMode,
    supportsExecutionMode: (profileId: string, mode: WorkerExecutionMode) => {
      const profile = options.getConfig().cloudWorkers?.profiles?.[profileId];
      return profile ? providerSupportsExecutionMode(profile.provider, mode) : false;
    },
    resolveNodeRuntimeTarget,
    sandboxExecTargetError: (profileId: string, machineClass?: string, os?: string) => {
      const target = resolveNodeRuntimeTarget(profileId, machineClass, os);
      return target?.platform === "win32"
        ? `Worker profile ${profileId} targets native Windows, which can't host OpenClaw sessions yet. Choose a Linux or macOS target, or run the session on the Gateway.`
        : undefined;
    },
    requiresNodeEnrollment: (profileId: string, providerId?: string) => {
      const id = providerId ?? options.getConfig().cloudWorkers?.profiles?.[profileId]?.provider;
      return id ? options.resolveProvider(id)?.requiresNodeEnrollment === true : false;
    },
    get: environmentAccess.get,
    resolveExecMemoryBoundary: environmentAccess.resolveExecMemoryBoundary,
    getDedicatedNodeLeaseSignal: providerLifecycle.getDedicatedNodeLeaseSignal,
    prepareProjectIntent: (...args: Parameters<typeof providerLifecycle.prepareIntent>) => {
      providerLifecycle.warmMachineShape(args[0]);
      return providerLifecycle.prepareIntent(...args);
    },
    assertPreparedIntentCurrent: providerLifecycle.assertPreparedIntentCurrent,
    getPreparedCandidates: (intent: WorkerProviderPreparedIntent) =>
      preparedPool.candidates(intent).map(environmentAccess.project),
    schedulePreparedRefill,
    setHumanPresence: (present: boolean) => trackOperation(preparedPool.setHumanPresence(present)),
    inventoryVersion: store.inventoryVersion,
    machineShapeVersion: providerLifecycle.machineShapeVersion,
    machineShapeNotifications: providerLifecycle.machineShapeNotifications,
    readMachineShape: (environmentId: string, prepared?: WorkerEnvironmentPlacementFacts) =>
      providerLifecycle.readMachineShape(prepared ?? store.get(environmentId)),
    readStartStatus: providerLifecycle.readStartStatus,
    supportsNodePortal: async (environmentId: string, ownerEpoch: number) =>
      (await options.nodePortalCarrier?.supports(environmentId, ownerEpoch)) === true,
    hasPendingNodeEnrollmentSetup: store.hasPendingNodeEnrollmentSetup.bind(store),
    admitsNodeSetupCompletion: options.admitsNodeSetupCompletion,
    readProviderDisplayId: providerLifecycle.readProviderDisplayId,
    listMachineOptions: providerLifecycle.listMachineOptions,
    listOperatingSystems: providerLifecycle.listOperatingSystems,
    bindPreparedWorkspace: environmentAccess.bindPreparedWorkspace,
    refreshPreparedEnvironment: async (
      request: Parameters<typeof providerLifecycle.refreshPreparedEnvironment>[0],
    ) => environmentAccess.project(await providerLifecycle.refreshPreparedEnvironment(request)),
    runProjectLifecycleCommand: async (
      environmentId: string,
      ownerEpoch: number,
      command: Parameters<NonNullable<WorkerProvider["runSetupCommand"]>>[1],
    ) => {
      const signal = command.signal
        ? AbortSignal.any([scope.signal, command.signal])
        : scope.signal;
      const assertCurrent = () => {
        signal.throwIfAborted();
        command.assertCurrent();
        const record = store.get(environmentId);
        if (
          !record ||
          record.ownerEpoch !== ownerEpoch ||
          record.state !== "attached" ||
          !isWorkerRetainedWindowOpen(record, now()) ||
          record.destroyRequestedAtMs !== null ||
          !record.leaseId
        ) {
          throw new Error("Cloud lifecycle command lost its attached lease owner");
        }
        return { record, leaseId: record.leaseId };
      };
      const { record, leaseId } = assertCurrent();
      const provider = options.resolveProvider(record.providerId);
      if (!provider?.runSetupCommand) {
        return undefined;
      }
      const result = await trackOperation(
        provider.runSetupCommand(
          {
            leaseId,
            profile: requireWorkerProfile(record.profileSnapshot.settings),
            ...(record.resourceReceipt ? { resourceReceipt: record.resourceReceipt } : {}),
            ...(record.retention ? { retention: record.retention.policy } : {}),
          },
          { ...command, signal, assertCurrent },
        ),
      );
      assertCurrent();
      return result;
    },
    createWithRequest: createEnvironment,
    create: (...args: Parameters<WorkerEnvironmentServiceContract["create"]>) =>
      createEnvironment({
        profileId: args[0],
        idempotencyKey: args[1],
        machineClass: args[2],
        executionMode: args[3],
        projectPath: args[4],
        signal: args[5],
        os: args[6],
        runSetupScript: args[7],
      }),
    destroy: async (
      environmentId: string,
      abandonment?: WorkerEnvironmentAbandonment,
      forceAbandon?: () => Promise<void>,
      authorize?: () => void,
    ) => {
      const cancellation = preparedPool.cancelActivePreparation(environmentId, authorize);
      if (cancellation) {
        await cancellation;
      }
      return environmentAccess.project(
        await providerLifecycle.destroy(environmentId, { abandonment, forceAbandon, authorize }),
      );
    },
    reclaim: async (environmentId: string) =>
      environmentAccess.project(await providerLifecycle.reclaim(environmentId)),
    recoverDisconnectedNode: (environmentId: string, ownerEpoch: number) =>
      trackOperation(
        providerLifecycle.recoverDisconnectedNode(environmentId, ownerEpoch).then((outcome) => {
          if (outcome === "retired") {
            schedulePreparedRefill();
          }
          return outcome;
        }),
      ),
    requestDestroy: async (environmentId: string) =>
      environmentAccess.project(
        await providerLifecycle.destroy(environmentId, { retryRequested: false }),
      ),
    destroyUnattached: async (environmentId: string, authorize?: () => void) => {
      await preparedPool.cancelPreparation(environmentId, authorize);
      return environmentAccess.project(
        await providerLifecycle.destroy(environmentId, { requireUnattached: true, authorize }),
      );
    },
    observeDesktop: environmentAccess.observeDesktop,
    launchDesktopApp: environmentAccess.launchDesktopApp,
    reconcileDesktopPolicy: environmentAccess.reconcileDesktopPolicy,
    ...turnRpc,
    fenceWorkerTurnForRecovery: (claim: WorkerSessionTurnClaim) => {
      if (!options.placementStore) {
        throw serviceError("invalid_state", "Worker result cleanup requires its placement gate");
      }
      options.placementStore.fenceWorkerTurnForRecovery(claim);
    },
    createGatewayTools: options.createGatewayTools,
    prepareComputer: options.prepareComputer,
    resolveSshIdentity: environmentAccess.resolveSshIdentity,
    openNodeSandboxProcess: async (
      ...args: Parameters<NonNullable<WorkerEnvironmentNodeTunnel["openSandboxProcess"]>>
    ) => {
      const open = options.nodeTunnelManager?.openSandboxProcess;
      if (!open) {
        throw new Error("Device worker node sandbox transport is unavailable");
      }
      return await open(...args);
    },
    attachSession: credentialBroker.attachSession,
    takeMintedCredential: credentialBroker.takeMintedCredential,
    acquireTurnCredential: credentialBroker.acquireTurnCredential,
    acknowledgeCredentialDelivery: credentialBroker.acknowledgeCredentialDelivery,
    observeProcesses: createWorkerEnvironmentProcessObservation({
      store,
      prepareCurrentBundle: () => prepareInstallation("bundle"),
      isStopping: () => stopping,
      getNodeTunnel: () => options.nodeTunnelManager,
      trackOperation,
    }),
    startTunnel: environmentAccess.startTunnel,
    stopTunnel: async (environmentId: string, ownerEpoch?: number) => {
      await Promise.all([
        environmentAccess.stopTunnel(environmentId, ownerEpoch),
        options.nodePortalCarrier?.stop(environmentId, ownerEpoch),
        options.closeWorkerPortals?.(environmentId, ownerEpoch),
      ]);
    },
    beginClose,
    installReconcileEnvironmentGuard,
    reconcileEnvironment,
    reconcileOnce,
    ready: async () =>
      await joinInferenceOperations(
        [store.ready(), inference.ready()],
        [],
        "Worker environment readiness failed",
      ),
    start,
    stop,
  };
  registerWorkerInferenceSessionControl(service, inference);
  return service;
}

export type WorkerEnvironmentService = ReturnType<typeof createWorkerEnvironmentService>;
