import type { WorkerEnvironmentStartStatus } from "../../../packages/gateway-protocol/src/schema/environments.js";
import * as types from "../../plugins/types.js";
import * as receipts from "../../plugins/worker-resource-receipt.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { sameWorkerBuild } from "../../worker/worker-build-identity.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { MAX_NODE_BOOTSTRAP_TIMEOUT_MS } from "./bootstrap-timeouts.js";
import type { WorkerInstallationArtifact } from "./bundle.js";
import { createDedicatedNodeLeaseAttestations } from "./dedicated-node-lease-attestations.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import {
  WorkerEnvironmentServiceError,
  workerEnvironmentServiceError as serviceError,
} from "./environment-errors.js";
import { createWorkerReconcileTrace } from "./environment-operation.js";
import {
  NodeWorkerReconnectExpiredError,
  withNodeWorkerReconnectWindow,
} from "./node-worker-provisioning-reconnect.js";
import type { WorkerEnvironmentPlacementFacts } from "./placement-read-projection.types.js";
import { readWorkerPreparation } from "./preparation-identity.schema.js";
import { createPreparedWorkerRefresh } from "./prepared-worker-refresh.js";
import { readWorkerProjectSnapshot } from "./project-preparation.js";
import { createWorkerProviderIntent } from "./provider-intent.js";
import { createWorkerLeaseInspection, ORPHANED_LEASE_ERROR } from "./provider-lease-inspection.js";
import type { WorkerProviderLifecycleOptions } from "./provider-lifecycle.types.js";
import { createWorkerMachineCatalog } from "./provider-machine-catalog.js";
import { createWorkerNodeProvisioning } from "./provider-node-provisioning.js";
import { createWorkerProviderOwnerLifecycle } from "./provider-owner-lifecycle.js";
import { createPreparedWorkerRecovery } from "./provider-prepared-recovery.js";
import * as projects from "./provider-project-preparation.js";
import { createWorkerProvisionResumer } from "./provider-provision-resume.js";
import { createWorkerProvisionCancellation } from "./provider-provisioning-cancellation.js";
import { createWorkerRetainedLifecycle } from "./provider-retained-lifecycle.js";
import { createWorkerRuntimeRefresher } from "./provider-runtime-refresh.js";
import { createWorkerSshBootstrap } from "./provider-ssh-bootstrap.js";
import {
  restoreWorkerProvisionSource,
  WorkerProvisionSourceChangedError,
  WorkerProvisionSourceRecoveryPendingError,
} from "./provision-source-authority.js";
import * as check from "./service-validation.js";
import type { WorkerEnvironmentRecord } from "./store.js";
import { boundedWorkerError as boundedError } from "./worker-error.js";

export function createWorkerProviderLifecycle(
  options: WorkerProviderLifecycleOptions & { ownerSignal: AbortSignal },
) {
  const { store, callProvider, move, saveError, now = Date.now } = options;
  const startStatuses = new Map<
    string,
    { ownerEpoch: number; status: WorkerEnvironmentStartStatus }
  >();
  const { commitReady, ensurePendingCredential } = options.credentialBroker;
  const dedicatedLeases = createDedicatedNodeLeaseAttestations(options, (record) =>
    requireCurrentOwner(record),
  );

  const providerFor = (providerId: string): types.WorkerProvider => {
    const provider = options.resolveProvider(providerId);
    if (provider) {
      return provider;
    }
    throw serviceError("provider_not_found", `Worker provider is unavailable: ${providerId}`);
  };

  const {
    identityResolverFor,
    requireCurrentOwner,
    requireCurrentProvisionOwner,
    stopOwner,
    beginDrain,
    finishProvenDestroy,
    lifecycleLease,
    finishDestroy,
    failBootstrap,
    finishConfirmedProvisionCleanup,
    preserveIndeterminateProvisionCleanup,
    destroy,
    reclaim,
    retireMismatchedLease,
  } = createWorkerProviderOwnerLifecycle({
    ...options,
    providerFor,
    onOwnerStopped: dedicatedLeases.retire,
  });

  const leaseInspection = createWorkerLeaseInspection({
    ...options,
    providerFor,
    dedicatedLeases,
    lifecycleLease,
    stopOwner,
    beginDrain,
    finishProvenDestroy,
    finishDestroy,
  });
  const machineCatalog = createWorkerMachineCatalog(options);

  const recoverDisconnectedNode = (environmentId: string, ownerEpoch: number) =>
    options.withLock(environmentId, async () => {
      const record = store.get(environmentId);
      const wait = options.waitForRetainedNode;
      if (
        !record ||
        record.ownerEpoch !== ownerEpoch ||
        record.state !== "attached" ||
        record.destroyRequestedAtMs !== null ||
        !record.nodeDeviceId ||
        !record.leaseId ||
        record.providerId === DEVICE_WORKER_PROVIDER_ID ||
        record.sharedHost !== false ||
        record.retention ||
        !wait
      ) {
        return undefined;
      }
      const { nodeDeviceId, leaseId } = record;
      const provider = providerFor(record.providerId);
      const assertCurrent = () => {
        options.ownerSignal.throwIfAborted();
        requireCurrentOwner(record);
      };
      let lost = false;
      try {
        await withNodeWorkerReconnectWindow({
          signal: options.ownerSignal,
          wait: (signal) => wait(nodeDeviceId, { signal, assertCurrent }),
          onDisconnect: async (signal) => {
            const observation = await dedicatedLeases.inspect(
              record,
              provider,
              lifecycleLease(record, leaseId),
              signal,
            );
            if (observation?.status === "unknown" || observation?.status === "destroyed") {
              lost = true;
              throw new Error(ORPHANED_LEASE_ERROR);
            }
          },
        });
        return "reconnected" as const;
      } catch (error) {
        assertCurrent();
        if (!lost && !(error instanceof NodeWorkerReconnectExpiredError)) {
          throw serviceError(
            "provider_failure",
            "Cloud worker reconnection could not be checked. Retry Stop cloud worker.",
          );
        }
        await finishDestroy(
          await store.requestDestroy({
            environmentId,
            state: record.state,
            terminalState: "failed",
            lastError: "Cloud worker did not reconnect before lease retirement",
            assertCurrent,
          }),
          provider,
        );
        return "retired" as const;
      }
    });

  const expirePrepared = async (record: WorkerEnvironmentRecord) =>
    record.preparation?.consumedAtMs === null && record.preparation.expiresAtMs <= now()
      ? store.requestDestroy({
          environmentId: record.environmentId,
          state: record.state,
          lastError: "Unused prepared worker expired",
          assertCurrent: () => requireCurrentOwner(record),
        })
      : record;

  const nodeProvisioning = createWorkerNodeProvisioning({
    ...options,
    commitReady,
    failBootstrap,
    inspectLease: (record, provider, leaseId, signal) =>
      dedicatedLeases.inspect(record, provider, lifecycleLease(record, leaseId), signal),
  });

  const runtimeRefresher = createWorkerRuntimeRefresher({
    ...options,
    providerFor,
    requireCurrentOwner,
    stopOwner,
    identityResolverFor,
    lifecycleLease,
  });

  const retained = createWorkerRetainedLifecycle({
    ...options,
    providerFor,
    requireCurrentOwner,
    refreshRuntime: runtimeRefresher.refresh,
    resumeNode: runtimeRefresher.resumeNodeInOperation,
  });
  const finishBootstrap = createWorkerSshBootstrap({
    ...options,
    identityResolverFor,
    failBootstrap,
    requireCurrentOwner,
  });

  const retireRefusedProvisionSource = async (
    record: WorkerEnvironmentRecord,
    error: unknown,
    provider: types.WorkerProvider,
  ) => {
    const current = store.get(record.environmentId);
    if (
      error instanceof WorkerProvisionSourceChangedError &&
      current?.provisionOperationId === record.provisionOperationId &&
      current.ownerEpoch === record.ownerEpoch &&
      current.destroyRequestedAtMs === null &&
      (current.state === "provisioning" || current.state === "bootstrapping")
    ) {
      // The old allocation may exist. Resolve and destroy it without replaying provision.
      const requested = await store.requestDestroy({
        environmentId: current.environmentId,
        state: current.state,
        terminalState: "failed",
        lastError: error.message,
        assertCurrent: () => requireCurrentOwner(current),
      });
      await finishDestroy(requested, provider).catch(() => undefined);
    }
  };

  const finishProvision = async (
    initialRecord: WorkerEnvironmentRecord,
    provider: types.WorkerProvider,
    workSignal: AbortSignal,
    preparedInstallation?: WorkerInstallationArtifact,
    cancellation?: ReturnType<typeof createWorkerProvisionCancellation>,
    nodeRuntimeIdentity?: types.WorkerNodeRuntimeIdentity,
    beforeProvision?: () => void,
    repositorySource?: projects.WorkerProviderRepositorySource,
    wakeRetained?: () => void,
  ) => {
    let record = initialRecord;
    let lease: types.WorkerLease;
    let attemptOpen = true;
    const closedAttempt = new Error("Worker provisioning operation is closed");
    let preparationComplete = false;
    let provisioningTransition: Promise<WorkerEnvironmentRecord> | undefined;
    let executionMode: types.WorkerExecutionMode | undefined;
    let enrollmentOperation: ReturnType<typeof nodeProvisioning.createEnrollmentOperation>;
    let projectOperation:
      | Awaited<ReturnType<typeof projects.prepareWorkerProviderProject>>
      | undefined;
    try {
      const profile = check.requireWorkerProfile(record.profileSnapshot.settings);
      if (record.resourceReceipt && !provider.supportsResourceReceipts) {
        throw new Error("Worker provider cannot honor the recorded resource receipt");
      }
      if (
        record.retention &&
        (!provider.setRetainedState ||
          !provider.requiresNodeEnrollment ||
          !provider.supportsResourceReceipts)
      ) {
        throw new types.WorkerProviderError(
          "Retained workers require exact lifecycle and node enrollment support",
        );
      }
      const requestedExecutionMode = record.profileSnapshot.executionMode;
      if (
        requestedExecutionMode !== undefined &&
        requestedExecutionMode !== "worker-turn" &&
        requestedExecutionMode !== "remote-exec"
      ) {
        throw new types.WorkerProviderError(
          "Worker environment has an invalid placement execution mode",
        );
      }
      executionMode = requestedExecutionMode;
      if (executionMode && !provider.supportedExecutionModes?.includes(executionMode)) {
        // Current provider metadata cannot disprove allocation by an earlier attempt.
        throw new Error(
          `Worker provider ${provider.id} does not support ${executionMode} placement`,
        );
      }
      // Grants are issued after allocation. Reserve the core policy's maximum now,
      // including the connection wait that starts after the bootstrap command exits.
      const nodeBootstrapTimeoutMs = provider.requiresNodeEnrollment
        ? MAX_NODE_BOOTSTRAP_TIMEOUT_MS
        : undefined;
      const providerTimeoutMs =
        options.providerCallTimeoutMs === undefined
          ? check.requireProviderOperationTimeoutMs(
              "provision",
              provider.resolveProvisionTimeoutMs?.(profile, { nodeBootstrapTimeoutMs }),
            )
          : undefined;
      const preparation = readWorkerPreparation(record.profileSnapshot);
      const machineClass =
        preparation?.target.machineClass ??
        (typeof record.profileSnapshot.machineClass === "string"
          ? record.profileSnapshot.machineClass
          : undefined);
      const os =
        typeof record.profileSnapshot.os === "string" ? record.profileSnapshot.os : undefined;
      enrollmentOperation = nodeProvisioning.createEnrollmentOperation(
        record,
        provider,
        workSignal,
        preparedInstallation,
        nodeRuntimeIdentity,
        beforeProvision,
      );
      const assertCurrent = () => {
        cancellation?.assertActive();
        if (!attemptOpen || options.isStopping()) {
          throw closedAttempt;
        }
        beforeProvision?.();
        record = requireCurrentProvisionOwner(record, enrollmentOperation?.setupId);
        return record;
      };
      const project = readWorkerProjectSnapshot(record.profileSnapshot.project);
      if (project) {
        if (
          !provider.supportsProjectPreparation?.(profile, machineClass, os) ||
          !options.projectNamespace
        ) {
          throw new Error("Worker provider cannot resume its prepared project contract");
        }
        projectOperation = await projects.prepareWorkerProviderProject({
          project,
          preparation,
          record,
          namespace: options.projectNamespace,
          getConfig: options.getConfig,
          requireCurrent: assertCurrent,
          signal: workSignal,
          repositorySource,
        });
      }
      if (record.retention && record.resourceReceipt && wakeRetained) {
        // An explicit retry re-admits source and caller authority before reopening compute.
        // Background provisioning retains custody but never supplies wake authority.
        await retained.resumeProvision(
          record,
          () => {
            assertCurrent();
            projectOperation?.project.assertCurrent();
            wakeRetained();
          },
          workSignal,
        );
      }
      const provisionOptions = {
        nodeBootstrapTimeoutMs,
        profileId: record.profileId,
        assertCurrent,
        ...(record.resourceReceipt ? { resourceReceipt: record.resourceReceipt } : {}),
        ...(record.retention ? { retention: record.retention.policy } : {}),
        recordResourceReceipt: async (value) => {
          assertCurrent();
          if (!provider.supportsResourceReceipts) {
            throw new Error("Worker provider does not support resource receipts");
          }
          const receipt = receipts.requireWorkerResourceReceipt(value);
          record = await store.recordResourceReceipt({
            environmentId: record.environmentId,
            provisionOperationId: record.provisionOperationId,
            receipt,
            assertCurrent,
          });
          assertCurrent();
        },
        reportStartStatus: (status: WorkerEnvironmentStartStatus) => {
          const current = assertCurrent();
          startStatuses.set(current.environmentId, { ownerEpoch: current.ownerEpoch, status });
          sessionChanges.emit({ all: true, scope: "worker-environments" });
        },
        ...(machineClass ? { machineClass } : {}),
        ...(os ? { os } : {}),
        ...(executionMode ? { executionMode } : {}),
        ...(enrollmentOperation
          ? {
              beginNodeEnrollment: enrollmentOperation.begin,
              prepareNodeRuntime: enrollmentOperation.prepareRuntime,
              nodeRuntimeIdentity,
            }
          : {}),
        signal: workSignal,
        ...(projectOperation ? { project: projectOperation.project } : {}),
      } satisfies NonNullable<Parameters<types.WorkerProvider["provision"]>[2]>;
      cancellation?.assertActive();
      const provision = async () => {
        assertCurrent();
        const preparedProvision = await provider.prepareProvision?.(
          profile,
          record.provisionOperationId,
          provisionOptions,
        );
        const current = assertCurrent();
        if (provider.prepareProvision && typeof preparedProvision !== "function") {
          throw new Error("Worker provider preparation must return an allocation operation");
        }
        // Preparation and allocation share one timeout and settlement owner. Only a
        // fresh requested row proves there was no earlier allocation to clean up.
        record =
          current.state === "requested"
            ? await (provisioningTransition = move(
                current,
                "provisioning",
                undefined,
                assertCurrent,
              ))
            : current;
        assertCurrent();
        preparationComplete = true;
        return preparedProvision
          ? preparedProvision()
          : provider.provision(profile, record.provisionOperationId, provisionOptions);
      };
      const trackedProvision = cancellation ? cancellation.retainProvider(provision) : provision;
      lease = check.requireWorkerLease(
        await callProvider(record.environmentId, "provision", trackedProvision, providerTimeoutMs),
      );
      beforeProvision?.();
      if (record.retention && !record.resourceReceipt) {
        throw new Error("Retained worker allocation did not persist its exact resource receipt");
      }
      receipts.assertWorkerResourceReceiptMatch(record.resourceReceipt, lease.resourceReceipt);
    } catch (error) {
      attemptOpen = false;
      // A provider timeout can precede delivery of its committed provisioning transition.
      // Join that write, without joining provider work that may still be blocked.
      if (provisioningTransition) {
        try {
          const transitioned = await provisioningTransition;
          // A later receipt write belongs to this attempt; do not replace it with
          // the earlier transition snapshot when the provider eventually fails.
          record = record.resourceReceipt ? record : transitioned;
        } catch (transitionError) {
          if (transitionError !== closedAttempt) {
            throw transitionError;
          }
        }
      }
      await cancellation?.settleStopIntent();
      if (types.WorkerProviderError.isCleanupIndeterminate(error)) {
        return preserveIndeterminateProvisionCleanup(record, error);
      }
      // A cancelled attempt may already own a paid allocation, even when its late
      // provider error looks permanent. Keep it available for canonical teardown.
      cancellation?.assertActive();
      if (types.WorkerProviderError.isCleanupComplete(error)) {
        return await finishConfirmedProvisionCleanup(record, error);
      }
      options.ownerSignal.throwIfAborted();
      const detail = boundedError(error);
      const permanent =
        error instanceof types.WorkerProviderError ||
        (error instanceof WorkerEnvironmentServiceError && error.code === "invalid_profile");
      // A current refusal cannot disprove allocation by an earlier attempt.
      const terminalFailure =
        record.state === "requested" ||
        (provisioningTransition !== undefined &&
          (!preparationComplete || permanent) &&
          !record.resourceReceipt);
      await (terminalFailure
        ? move(record, "failed", { lastError: detail })
        : saveError(record, error));
      if (
        error instanceof SessionMutationAuthorizationChangedError ||
        error instanceof WorkerProvisionSourceChangedError
      ) {
        throw error;
      }
      throw serviceError(
        terminalFailure && permanent ? "invalid_profile" : "provider_failure",
        `Worker provider ${!terminalFailure ? "operation failed" : permanent ? "rejected profile" : "preparation failed"}: ${detail}`,
      );
    } finally {
      // A replay keeps its durable owner after timeout; this invocation must still close.
      attemptOpen = false;
      if (startStatuses.delete(record.environmentId)) {
        sessionChanges.emit({ all: true, scope: "worker-environments" });
      }
      projectOperation?.close();
      enrollmentOperation?.close();
    }
    // A timeout can happen after allocation; retain the same operation id for safe replay.
    const patch = {
      leaseId: lease.leaseId,
      sharedHost: lease.sharedHost === true,
      desktop: lease.desktop ?? null,
      ...(lease.node
        ? { nodeDeviceId: lease.node.deviceId, sshEndpoint: null }
        : { nodeDeviceId: null, sshEndpoint: lease.ssh }),
    };
    if (cancellation?.signal.aborted) {
      await cancellation.settleStopIntent();
      await move(requireCurrentOwner(record), "draining", patch);
      cancellation.assertActive();
    }
    const leaseModeError = check.resolveWorkerLeaseTransportError(
      provider,
      lease.node ? "node" : "ssh",
      executionMode,
    );
    if (leaseModeError) {
      return await failBootstrap(
        record,
        lease.leaseId,
        provider,
        leaseModeError,
        patch,
        "invalid_profile",
      );
    }
    if (lease.node) {
      const ready = await nodeProvisioning.finish(
        record,
        lease,
        provider,
        workSignal,
        patch,
        enrollmentOperation?.installation ?? preparedInstallation,
        cancellation,
        projectOperation?.getPreparedWorkspace(),
        beforeProvision,
      );
      dedicatedLeases.note(ready, lease.sharedHost === false, provider);
      return ready.retention ? await retained.admitProvision(ready, workSignal) : ready;
    }
    const bootstrapping = await move(record, "bootstrapping", patch);
    let installation = preparedInstallation;
    if (!installation) {
      try {
        // A persisted provisioning row can represent an allocation whose response was lost.
        // Replay the idempotent provider operation before packaging can terminalize that lease.
        installation = await options.prepareInstallation(
          check.requireInstall(bootstrapping),
          workSignal,
        );
        cancellation?.assertActive();
      } catch (error) {
        await cancellation?.settleStopIntent();
        options.ownerSignal.throwIfAborted();
        return await failBootstrap(bootstrapping, lease.leaseId, provider, error);
      }
    }
    return finishBootstrap(bootstrapping, provider, installation, cancellation, beforeProvision);
  };

  const resumeProvision = createWorkerProvisionResumer({
    ...options,
    providerFor,
    expirePrepared,
    finishDestroy,
    nodeProvisioning,
    finishProvision,
    retireRefusedProvisionSource,
  });

  const reconcileRecordOwned = async (
    initialRecord: WorkerEnvironmentRecord,
    signal?: AbortSignal,
    retainProviderSettlement?: (settled: Promise<void>) => void,
    beforeProvision?: () => void,
  ): Promise<void> => {
    const step = createWorkerReconcileTrace(initialRecord);
    const workSignal = signal
      ? AbortSignal.any([options.ownerSignal, signal])
      : options.ownerSignal;
    workSignal.throwIfAborted();
    let record = initialRecord;
    if (
      record.state === "idle" &&
      record.preparation?.purpose === "reserve" &&
      record.preparation.consumedAtMs === null
    ) {
      // Only the refresh owner can return this reserve to ready. Once its queue
      // has settled (or the Gateway restarted), uncertainty retires the lease.
      record =
        (await store.requestPreparedDestroy({
          environmentId: record.environmentId,
          ownerEpoch: record.ownerEpoch,
          preparationKey: record.preparation.key,
          reason: "invalidated",
          assertCurrent: () => requireCurrentOwner(record),
        })) ?? record;
    }
    if (record.state === "requested" && record.destroyRequestedAtMs !== null) {
      return void (await finishDestroy(record));
    }
    if (
      record.retention &&
      record.destroyRequestedAtMs === null &&
      ["ready", "idle", "attached"].includes(record.state)
    ) {
      await retained.reconcile(record, workSignal);
      return;
    }
    let currentBundle: WorkerInstallationArtifact | undefined;
    if (
      record.destroyRequestedAtMs === null &&
      ["ready", "idle", "attached"].includes(record.state)
    ) {
      try {
        currentBundle = await step("installation", () =>
          options.prepareInstallation("bundle", workSignal),
        );
        if (record.bootstrapReceipt && sameWorkerBuild(record.bootstrapReceipt, currentBundle)) {
          const sessionId = record.state === "attached" ? record.attachedSessionIds[0] : null;
          if (record.state !== "attached" || sessionId) {
            await step("credential", () => ensurePendingCredential(record, sessionId ?? null));
            record = store.get(record.environmentId) ?? record;
          }
        }
      } catch {
        workSignal.throwIfAborted();
        // Provider inspection and the state-specific path below retain their existing retry policy.
      }
    }
    let provider: types.WorkerProvider;
    try {
      provider = providerFor(record.providerId);
    } catch (error) {
      await saveError(record, error);
      return;
    }
    const leaseId = record.leaseId;
    if (!leaseId) {
      await (
        record.destroyRequestedAtMs !== null
          ? finishDestroy(record, provider, workSignal)
          : resumeProvision(record, provider, signal, retainProviderSettlement, beforeProvision)
      ).catch(() => undefined);
      return;
    }
    if (
      record.resourceReceipt &&
      (record.destroyRequestedAtMs !== null || record.state === "destroying")
    ) {
      // A completed delete may no longer expose live inspection labels. Retry the exact
      // recorded cleanup, whose provider result owns confirmation, not an inventory miss.
      await finishDestroy(record, provider, workSignal).catch(() => undefined);
      return;
    }
    if (await step("mismatched-lease", () => retireMismatchedLease(record, provider))) {
      return;
    }
    const lease = lifecycleLease(record, leaseId);
    const inspection = await dedicatedLeases.inspect(record, provider, lease, workSignal);
    if (!inspection) {
      return;
    }
    const { status } = inspection;
    const teardownExpected = record.destroyRequestedAtMs !== null || record.state === "destroying";
    if (status === "destroyed" || status === "unknown") {
      await leaseInspection.settleLostLease(record, provider, status);
      return;
    }
    if (status === "dormant") {
      if (teardownExpected) {
        await finishDestroy(record, provider).catch(() => undefined);
      }
      // A paired device may be offline without losing its lease. Keep that authoritative
      // holding state out of the unknown/orphan path until pairing itself is removed.
      return;
    }
    record = await dedicatedLeases.reconcileSharedHost(
      record,
      provider,
      leaseId,
      inspection,
      stopOwner,
    );
    if (record.destroyRequestedAtMs !== null) {
      await finishDestroy(record, provider).catch(() => undefined);
      return;
    }
    if (!record.sshEndpoint || record.state === "attached") {
      // Failed upgrades retain the old receipt and exact lease for recovery.
      await runtimeRefresher
        .refresh(record, provider, currentBundle, workSignal, beforeProvision)
        .catch(async (error: unknown) => {
          workSignal.throwIfAborted();
          await saveError(record, error);
        });
      return;
    }
    if (record.state === "draining") {
      // Draining without destroy intent is durable provider-loss cleanup.
      record = await stopOwner(record);
      await move(record, "orphaned", { lastError: record.lastError ?? ORPHANED_LEASE_ERROR });
      return;
    }
    if (["bootstrapping", "ready", "idle"].includes(record.state)) {
      let cancellation = signal
        ? createWorkerProvisionCancellation(store, record, signal)
        : undefined;
      if (cancellation) {
        retainProviderSettlement?.(cancellation.settled);
      }
      try {
        cancellation?.assertActive();
        let installation = currentBundle;
        try {
          // Bundle identity is local and canonical for both install channels. A matching admitted
          // receipt must not depend on npm registry availability during routine reconciliation.
          installation ??= await options.prepareInstallation("bundle", workSignal);
        } catch (error) {
          workSignal.throwIfAborted();
          if (record.bootstrapReceipt && ["ready", "idle"].includes(record.state)) {
            await saveError(record, error);
            return;
          }
          await failBootstrap(record, leaseId, provider, error).catch(() => undefined);
          return;
        }
        if (record.bootstrapReceipt && sameWorkerBuild(record.bootstrapReceipt, installation)) {
          await ensurePendingCredential(record, null);
          return;
        }
        if (check.requireInstall(record) === "npm") {
          try {
            installation = await options.prepareInstallation("npm", workSignal);
          } catch (error) {
            workSignal.throwIfAborted();
            await failBootstrap(record, leaseId, provider, error).catch(() => undefined);
            return;
          }
        }
        record = await stopOwner(record);
        cancellation?.assertActive();
        const bootstrapping =
          record.state === "bootstrapping" ? record : await move(record, "bootstrapping");
        if (cancellation && bootstrapping.ownerEpoch !== record.ownerEpoch) {
          // Rebootstrap retires the admitted owner. Transfer cancellation synchronously
          // to the committed epoch before a child can run under that new authority.
          await cancellation.close();
          cancellation = createWorkerProvisionCancellation(
            store,
            bootstrapping,
            cancellation.signal,
          );
          retainProviderSettlement?.(cancellation.settled);
          cancellation.assertActive();
        }
        await finishBootstrap(
          bootstrapping,
          provider,
          installation,
          cancellation,
          beforeProvision,
        ).catch((error: unknown) => {
          if (error instanceof WorkerProvisionSourceChangedError) {
            throw error;
          }
        });
        return;
      } finally {
        await cancellation?.close();
      }
    }
    if (["draining", "destroying"].includes(record.state)) {
      await finishDestroy(record, provider).catch(() => undefined);
    }
  };

  const reconcileRecord: typeof reconcileRecordOwned = async (record, signal, retain, before) => {
    // First readiness publishes a positive epoch; later maintenance has its own owner.
    if (
      record.state !== "bootstrapping" ||
      record.ownerEpoch !== 0 ||
      !record.provisionSource ||
      record.destroyRequestedAtMs !== null
    ) {
      return reconcileRecordOwned(record, signal, retain, before);
    }
    const workSignal = signal
      ? AbortSignal.any([options.ownerSignal, signal])
      : options.ownerSignal;
    let source: Awaited<ReturnType<typeof restoreWorkerProvisionSource>>;
    try {
      source = await restoreWorkerProvisionSource(options, record, workSignal);
      const assertCurrent = () => {
        source?.assertCurrent();
        before?.();
      };
      assertCurrent();
      await reconcileRecordOwned(record, signal, retain, assertCurrent);
    } catch (error) {
      await retireRefusedProvisionSource(record, error, providerFor(record.providerId));
      if (error instanceof WorkerProvisionSourceRecoveryPendingError) {
        await saveError(record, error);
      }
      throw error;
    } finally {
      source?.release();
    }
  };

  const {
    createWithProfile,
    prepareIntent,
    prepareRetention,
    assertPreparedIntentCurrent,
    getPreparedRepositorySource,
  } = createWorkerProviderIntent({
    ...options,
    providerFor,
    resumeProvision,
  });

  return {
    noteLeaseAttachment: dedicatedLeases.attach,
    inspectTurnLease: leaseInspection.inspectTurnLease,
    refreshPreparedEnvironment: createPreparedWorkerRefresh({
      ...options,
      signal: options.ownerSignal,
      yieldInspection: (environmentId, providerId) =>
        dedicatedLeases.yieldPreparedInspection(environmentId, providerFor(providerId)),
      confirmLease: async (record, signal) => {
        // Provisioning or maintenance already took custody of this exact node lease.
        // Restored reserves have no process-local observation and must inspect first.
        const provider = providerFor(record.providerId);
        if (dedicatedLeases.signal(record.environmentId, provider)) {
          return;
        }
        const inspection = await dedicatedLeases.inspect(
          record,
          provider,
          lifecycleLease(record, record.leaseId!),
          signal,
        );
        if (inspection?.status !== "active" || inspection.sharedHost) {
          throw new Error("Prepared worker lease is not confirmed active and dedicated");
        }
        dedicatedLeases.note(record, inspection.explicitlyDedicated, provider);
      },
    }),
    readStartStatus: (record: WorkerEnvironmentPlacementFacts) => {
      const entry = startStatuses.get(record.environmentId);
      return record.state === "provisioning" && entry?.ownerEpoch === record.ownerEpoch
        ? entry.status
        : undefined;
    },
    getDedicatedNodeLeaseSignal: dedicatedLeases.signal,
    clearDedicatedNodeLeases: () => dedicatedLeases.clear(),
    createWithProfile,
    prepareIntent,
    prepareRetention,
    assertPreparedIntentCurrent,
    getPreparedRepositorySource,
    resumePrepared: createPreparedWorkerRecovery({
      ...options,
      expirePrepared,
      finishDestroy,
      reconcileRecord,
    }),
    destroy,
    reclaim,
    recoverDisconnectedNode,
    identityResolverFor,
    ...machineCatalog,
    providerFor,
    reconcileRecord,
    readRuntimeRefresh: runtimeRefresher.read,
    resumeNode: runtimeRefresher.resumeNode,
    ensureRetainedRunning: retained.ensureRetainedRunning,
    suspendRetained: retained.suspendRetained,
  };
}
