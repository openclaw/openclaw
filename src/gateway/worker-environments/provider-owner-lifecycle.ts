import type { SecretRef } from "../../config/types.secrets.js";
import { WorkerProviderError, type WorkerProvider } from "../../plugins/types.js";
import { assertWorkerResourceReceiptMatch } from "../../plugins/worker-resource-receipt.js";
import { measureGatewayRestartTrace } from "../restart-trace.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import {
  CONVERSATION_CLEANUP_PARKED,
  hasForcedWorkerEnvironmentAbandonment,
  workerEnvironmentServiceError as serviceError,
} from "./environment-errors.js";
import { FORCED_WORKER_ABANDONMENT_ERROR } from "./placement-record.js";
import { isWorkerEnvironmentAttachedTo } from "./placement-target.js";
import { removePreparedRepositoryArtifacts } from "./prepared-repository-checkpoint.js";
import type {
  WorkerEnvironmentAbandonment,
  WorkerProviderLifecycleOptions,
} from "./provider-lifecycle.types.js";
import { createWorkerReconcileCancellation } from "./provider-provisioning-cancellation.js";
import {
  requireProviderOperationTimeoutMs,
  requireWorkerAllocation,
  requireWorkerProfile,
  resolveWorkerLeaseTransportError,
} from "./service-validation.js";
import type {
  WorkerEnvironmentRecord,
  WorkerEnvironmentTransitionPatch as TransitionPatch,
} from "./store.js";
import {
  WorkerTunnelOwnerDisconnectedError,
  type WorkerTunnelStopReason,
} from "./tunnel-contract.js";
import {
  describeKeptUnsavedWorkspace,
  isPairedDeviceEnvironment,
} from "./unsaved-workspace-retention.js";
import { boundedWorkerError } from "./worker-error.js";

export function createWorkerProviderOwnerLifecycle(
  options: Pick<
    WorkerProviderLifecycleOptions,
    | "store"
    | "tunnelManager"
    | "callProvider"
    | "providerCallTimeoutMs"
    | "resolveSshIdentity"
    | "placementStore"
    | "move"
    | "retireNodeEnrollment"
    | "saveError"
    | "withLock"
    | "isStopping"
    | "warn"
  > & {
    ownerSignal: AbortSignal;
    providerFor: (providerId: string) => WorkerProvider;
    onOwnerStopped?: (environmentId: string) => void;
  },
) {
  const { store, move, callProvider, saveError, withLock, providerFor } = options;
  const tunnels = options.tunnelManager;

  const lifecycleLease = (record: WorkerEnvironmentRecord, leaseId: string) => ({
    leaseId,
    profile: requireWorkerProfile(record.profileSnapshot.settings),
    ...(record.resourceReceipt ? { resourceReceipt: record.resourceReceipt } : {}),
    ...(record.retention ? { retention: record.retention.policy } : {}),
  });

  const requireCurrentOwner = (record: WorkerEnvironmentRecord): WorkerEnvironmentRecord => {
    const current = store.get(record.environmentId);
    if (
      !current ||
      current.ownerEpoch !== record.ownerEpoch ||
      current.leaseId !== record.leaseId ||
      current.nodeDeviceId !== record.nodeDeviceId
    ) {
      throw serviceError("invalid_state", "Worker environment owner changed during teardown");
    }
    return current;
  };

  const requireCurrentProvisionOwner = (
    record: WorkerEnvironmentRecord,
    enrollmentSetupId?: string,
  ): WorkerEnvironmentRecord => {
    const current = store.get(record.environmentId);
    const setupId = enrollmentSetupId ?? record.nodeSetupId;
    if (
      !current ||
      current.ownerEpoch !== record.ownerEpoch ||
      current.provisionOperationId !== record.provisionOperationId ||
      (current.state !== "requested" && current.state !== "provisioning") ||
      current.leaseId !== record.leaseId ||
      (setupId !== null && current.nodeSetupId !== setupId) ||
      (current.nodeDeviceId !== record.nodeDeviceId &&
        (record.nodeDeviceId !== null || !setupId)) ||
      current.destroyRequestedAtMs !== null
    ) {
      throw new Error("Worker provisioning operation is closed");
    }
    if (record.resourceReceipt) {
      assertWorkerResourceReceiptMatch(
        record.resourceReceipt,
        current.resourceReceipt ?? undefined,
      );
    }
    return current;
  };

  const identityResolverFor = (
    record: WorkerEnvironmentRecord,
    provider: WorkerProvider,
    leaseId: string,
  ) => {
    const profile = requireWorkerProfile(record.profileSnapshot.settings);
    return async (keyRef: SecretRef, context: { assertCurrent: () => void }) => {
      const resolveSshIdentity = options.resolveSshIdentity;
      if (!resolveSshIdentity) {
        throw new Error("Worker SSH identity resolution is unavailable");
      }
      let open = true;
      const assertAuthorized = () => {
        if (!open) {
          throw new Error("Worker SSH identity invocation is closed");
        }
        context.assertCurrent();
        const current = requireCurrentOwner(record);
        if (options.isStopping() || current.destroyRequestedAtMs !== null) {
          throw new Error("Worker identity owner is closed");
        }
      };
      try {
        return await callProvider(record.environmentId, "ssh-identity", async () => {
          assertAuthorized();
          const identity = await resolveSshIdentity({
            provider,
            leaseId,
            profile,
            keyRef,
            assertAuthorized,
          });
          assertAuthorized();
          return identity;
        });
      } finally {
        open = false;
      }
    };
  };

  const stopOwner = async (
    record: WorkerEnvironmentRecord,
    reason?: WorkerTunnelStopReason,
    runtimeRefresh?: { assertCurrent: () => void },
  ): Promise<WorkerEnvironmentRecord> => {
    options.onOwnerStopped?.(record.environmentId);
    const sessionId = record.attachedSessionIds.length === 1 ? record.attachedSessionIds[0] : null;
    if (sessionId && !runtimeRefresh) {
      await options.placementStore?.prepareWorkspaceResultOwnerRevocation(
        { sessionId, environmentId: record.environmentId, ownerEpoch: record.ownerEpoch },
        new Error(record.lastError ?? "Cloud worker owner revoked before workspace recovery"),
      );
    }
    await store.revokeEnvironmentCredential(record.environmentId, {
      fenceWorkspaceTransfers: true,
      expectedOwnerEpoch: record.ownerEpoch,
      assertCurrent: () => {
        requireCurrentOwner(record);
        runtimeRefresh?.assertCurrent();
      },
    });
    await measureGatewayRestartTrace(
      "worker-environments.stop-transports",
      () =>
        tunnels?.stop(
          record.environmentId,
          record.ownerEpoch,
          record.nodeDeviceId !== null && record.sharedHost === false ? reason : undefined,
        ),
      undefined,
      true,
    );
    return requireCurrentOwner(record);
  };

  const destroyLease = async (
    record: WorkerEnvironmentRecord,
    provider: WorkerProvider,
    lease: Parameters<WorkerProvider["destroy"]>[0],
  ) => {
    if (record.resourceReceipt && !provider.supportsResourceReceipts) {
      throw serviceError(
        "provider_failure",
        "Worker provider cannot honor the recorded resource receipt",
      );
    }
    if (record.resourceReceipt && record.resourceReceipt.leaseId !== lease.leaseId) {
      throw serviceError(
        "invalid_state",
        "Worker cleanup allocation differs from its resource receipt",
      );
    }
    const timeoutMs =
      options.providerCallTimeoutMs ??
      requireProviderOperationTimeoutMs(
        "destroy",
        provider.resolveDestroyTimeoutMs?.(lease.profile),
      ) ??
      300_000;
    await options.callProvider(
      record.environmentId,
      "destroy",
      async () => {
        if (requireCurrentOwner(record).state !== record.state) {
          throw serviceError("invalid_state", "Worker environment owner changed during teardown");
        }
        using cancellation = createWorkerReconcileCancellation(options.ownerSignal);
        const deadline = new AbortController();
        const signal = AbortSignal.any([cancellation.signal, deadline.signal]);
        signal.throwIfAborted();
        const timer = setTimeout(
          () => deadline.abort(new Error("Worker provider destroy timed out")),
          timeoutMs,
        );
        timer.unref();
        try {
          const assertCurrent = () => {
            signal.throwIfAborted();
            if (requireCurrentOwner(record).state !== record.state) {
              throw serviceError("invalid_state", "Worker teardown owner changed");
            }
          };
          assertCurrent();
          await provider.destroy({ ...lease, signal, assertCurrent });
          if (requireCurrentOwner(record).state !== record.state) {
            throw serviceError("invalid_state", "Worker teardown owner changed");
          }
        } finally {
          clearTimeout(timer);
        }
      },
      timeoutMs,
    );
  };

  const beginDrain = async (record: WorkerEnvironmentRecord) => {
    const failurePatch =
      record.teardownTerminalState === "failed" ? { lastError: record.lastError } : undefined;
    return ["bootstrapping", "ready", "attached", "idle"].includes(record.state)
      ? move(record, "draining", failurePatch)
      : record;
  };

  const beginDestroy = async (record: WorkerEnvironmentRecord) => {
    const failurePatch =
      record.teardownTerminalState === "failed" ? { lastError: record.lastError } : undefined;
    const draining = await beginDrain(record);
    if (draining.state === "draining") {
      return move(draining, "destroying", failurePatch);
    }
    if (draining.state === "destroying") {
      return draining;
    }
    throw serviceError("invalid_state", `Cannot destroy worker in state: ${record.state}`);
  };

  const finishProvenDestroy = async (record: WorkerEnvironmentRecord) => {
    const destroying = await beginDestroy(record);
    if (destroying.nodeSetupId) {
      await options.retireNodeEnrollment?.(destroying);
    }
    await removePreparedRepositoryArtifacts(destroying.environmentId);
    if (destroying.teardownTerminalState !== "failed") {
      return move(destroying, "destroyed");
    }
    return move(destroying, "failed", {
      leaseId: null,
      nodeDeviceId: null,
      sshEndpoint: null,
      sharedHost: false,
      lastError:
        (destroying.lastError?.startsWith(CONVERSATION_CLEANUP_PARKED)
          ? destroying.lastError.split("\n")[1]
          : destroying.lastError) ?? "Worker bootstrap failed after provider teardown",
    });
  };

  const failBootstrap = async (
    record: WorkerEnvironmentRecord,
    leaseId: string,
    provider: WorkerProvider,
    error: unknown,
    leasePatch?: TransitionPatch,
    failureCode: "bootstrap_failure" | "invalid_profile" = "bootstrap_failure",
  ): Promise<never> => {
    const detail = boundedWorkerError(error);
    const failureLabel =
      failureCode === "invalid_profile"
        ? "Worker provider returned an incompatible lease"
        : leasePatch?.nodeDeviceId
          ? "Worker node bootstrap failed"
          : "Worker bootstrap failed";
    const requested = await store.requestDestroy({
      environmentId: record.environmentId,
      state: record.state,
      terminalState: "failed",
      lastError: detail,
    });
    const stopped = await stopOwner(requested);
    const draining = await move(stopped, "draining", { ...leasePatch, lastError: detail });
    const destroying = await beginDestroy(draining);
    try {
      await destroyLease(destroying, provider, lifecycleLease(destroying, leaseId));
    } catch (cleanupError: unknown) {
      await saveError(
        destroying,
        new Error(`${detail}; provider teardown pending: ${boundedWorkerError(cleanupError)}`),
      );
      throw serviceError(failureCode, `${failureLabel}; teardown is pending: ${detail}`);
    }
    await finishProvenDestroy(destroying);
    throw serviceError(failureCode, `${failureLabel}: ${detail}`);
  };

  const finishConfirmedProvisionCleanup = async (
    record: WorkerEnvironmentRecord,
    error: ReturnType<typeof WorkerProviderError.cleanupComplete>,
  ): Promise<never> => {
    const detail = boundedWorkerError(error.provisionError);
    const destroying = await store.adoptProvisionCleanupFailure({
      environmentId: record.environmentId,
      leaseId: error.leaseId,
      lastError: detail,
    });
    await finishProvenDestroy(await stopOwner(destroying, "provider-destroyed"));
    throw serviceError("provider_failure", `Worker provider operation failed: ${detail}`);
  };

  const preserveIndeterminateProvisionCleanup = async (
    record: WorkerEnvironmentRecord,
    error: ReturnType<typeof WorkerProviderError.cleanupIndeterminate>,
  ): Promise<never> => {
    const provisionDetail = boundedWorkerError(error.provisionError, 480);
    const cleanupDetail = boundedWorkerError(error.cleanupError, 480);
    const detail = `${provisionDetail}; provider teardown pending: ${cleanupDetail}`;
    await store.adoptProvisionCleanupFailure({
      environmentId: record.environmentId,
      leaseId: error.leaseId,
      lastError: detail,
    });
    throw serviceError(
      "provider_failure",
      `Worker provider operation failed; teardown is pending: ${detail}`,
    );
  };

  const finishDestroy = async (
    record: WorkerEnvironmentRecord,
    provider?: WorkerProvider,
    signal?: AbortSignal,
    onCleanupAccepted?: (record: WorkerEnvironmentRecord) => void,
  ) => {
    let r = record;
    if (r.state === "requested") {
      return move(r, "failed", {
        lastError: "Provisioning canceled before provider allocation",
      });
    }
    let owningProvider = provider;
    let providerError: unknown;
    try {
      owningProvider ??= providerFor(r.providerId);
    } catch (error) {
      providerError = error;
    }
    let acceptCleanup = owningProvider?.supportsCleanupAcceptance ? onCleanupAccepted : undefined;
    try {
      r = await stopOwner(r, acceptCleanup ? undefined : "provider-destroying");
    } catch (error) {
      if (
        !acceptCleanup ||
        !(error instanceof WorkerTunnelOwnerDisconnectedError) ||
        r.nodeDeviceId === null ||
        r.sharedHost !== false
      ) {
        throw error;
      }
      acceptCleanup = undefined;
      r = await stopOwner(r, "provider-destroying");
    }
    r = r.nodeDeviceId !== null && r.sharedHost === false ? r : await beginDrain(r);
    if (!owningProvider) {
      throw providerError;
    }
    let leaseId = r.leaseId;
    if (!leaseId) {
      let allocation: Awaited<ReturnType<WorkerProvider["resolveAllocation"]>>;
      try {
        allocation = requireWorkerAllocation(
          await callProvider(
            r.environmentId,
            "resolve-allocation",
            () => {
              requireCurrentOwner(r);
              return owningProvider.resolveAllocation(
                requireWorkerProfile(r.profileSnapshot.settings),
                r.provisionOperationId,
              );
            },
            undefined,
            signal,
          ),
        );
      } catch (error) {
        signal?.throwIfAborted();
        await saveError(r, error);
        throw serviceError("provider_failure", boundedWorkerError(error));
      }
      signal?.throwIfAborted();
      r = await move(r, "draining", { ...allocation, lastError: r.lastError });
      leaseId = allocation.leaseId;
    }
    const providerOwnsMachine = r.nodeDeviceId !== null && r.sharedHost === false;
    const destroying = providerOwnsMachine && !acceptCleanup ? r : await beginDestroy(r);
    try {
      await destroyLease(destroying, owningProvider, {
        ...lifecycleLease(destroying, leaseId),
        ...(acceptCleanup
          ? {
              onCleanupAccepted: () => {
                requireCurrentOwner(destroying);
                acceptCleanup?.(destroying);
              },
            }
          : {}),
      });
    } catch (error) {
      await saveError(destroying, error);
      throw serviceError("provider_failure", boundedWorkerError(error));
    }
    return await finishProvenDestroy(
      providerOwnsMachine ? await stopOwner(destroying, "provider-destroyed") : destroying,
    );
  };

  const destroy = async (
    environmentId: string,
    destroyOptions: {
      authorize?: () => void;
      requireUnattached?: boolean;
      abandonment?: WorkerEnvironmentAbandonment;
      forceAbandon?: () => Promise<void>;
      retryRequested?: boolean;
      onCleanupAccepted?: (record: WorkerEnvironmentRecord) => void;
    } = {},
  ) => {
    if (options.isStopping()) {
      throw serviceError("invalid_state", "Worker environment service is stopping");
    }
    return withLock(environmentId, async () => {
      await store.ready();
      const abandonment = destroyOptions.abandonment;
      abandonment?.authorize?.();
      let record = store.get(environmentId);
      const assertRequestCurrent = (current: WorkerEnvironmentRecord | undefined) => {
        if (
          !current ||
          current.destroyRequestedAtMs === null ||
          (destroyOptions.forceAbandon && !hasForcedWorkerEnvironmentAbandonment(current))
        ) {
          destroyOptions.authorize?.();
        }
      };
      assertRequestCurrent(record);
      if (!record) {
        if (!destroyOptions.authorize) {
          await destroyOptions.forceAbandon?.();
        }
        throw serviceError("environment_not_found", `Unknown worker environment: ${environmentId}`);
      }
      const terminal =
        ["destroyed", "failed", "orphaned"].includes(record.state) &&
        (!abandonment ||
          record.state === "destroyed" ||
          (record.state === "failed" && !record.leaseId));
      if (terminal && !destroyOptions.forceAbandon) {
        return record;
      }
      if (
        !terminal &&
        abandonment &&
        (record.providerId !== DEVICE_WORKER_PROVIDER_ID ||
          record.ownerEpoch !== abandonment.ownerEpoch ||
          !record.nodeDeviceId ||
          record.sharedHost === false ||
          record.attachedSessionIds.length !== 1 ||
          record.attachedSessionIds[0] !== abandonment.sessionId)
      ) {
        throw serviceError(
          "invalid_state",
          "Abandoned device worker owner changed before retirement",
        );
      }
      if (!terminal && destroyOptions.requireUnattached && record.attachedSessionIds.length > 0) {
        throw serviceError(
          "invalid_state",
          "Attached cloud workers must be stopped through sessions.reclaim",
        );
      }
      if (
        !terminal &&
        destroyOptions.retryRequested === false &&
        record.destroyRequestedAtMs !== null
      ) {
        throw serviceError(
          "invalid_state",
          `Worker environment cleanup is still pending: ${record.lastError ?? record.state}`,
        );
      }
      const destroyOwner = record;
      const assertDestroyOwner = () => {
        abandonment?.authorize?.();
        const current = requireCurrentOwner(destroyOwner);
        assertRequestCurrent(current);
        if (
          !terminal &&
          destroyOptions.requireUnattached &&
          current.attachedSessionIds.length > 0
        ) {
          throw serviceError(
            "invalid_state",
            "Attached cloud workers must be stopped through sessions.reclaim",
          );
        }
      };
      record = await store.requestDestroy({
        environmentId,
        state: record.state,
        assertCurrent: assertDestroyOwner,
        ...(abandonment ? { terminalState: "failed" } : {}),
        ...(abandonment || destroyOptions.forceAbandon
          ? { lastError: FORCED_WORKER_ABANDONMENT_ERROR }
          : {}),
      });
      if (destroyOptions.forceAbandon && !hasForcedWorkerEnvironmentAbandonment(record)) {
        record = await store.recordError({
          environmentId,
          state: record.state,
          error: FORCED_WORKER_ABANDONMENT_ERROR,
          assertCurrent: assertDestroyOwner,
        });
      }
      await destroyOptions.forceAbandon?.();
      if (terminal) {
        return record;
      }
      try {
        const destroyed = await finishDestroy(
          record,
          undefined,
          undefined,
          destroyOptions.onCleanupAccepted,
        );
        abandonment?.authorize?.();
        return destroyed;
      } catch (error) {
        if (!abandonment || !(error instanceof WorkerTunnelOwnerDisconnectedError)) {
          throw error;
        }
        abandonment.authorize?.();
        const current = requireCurrentOwner(record);
        if (current.destroyRequestedAtMs === null || store.getCredential(environmentId)) {
          throw serviceError("invalid_state", "Abandoned device worker authority is not fenced");
        }
        return saveError(current, error);
      }
    });
  };

  const stoppedUnsavedOwners = new Map<string, boolean>();
  const stopUnsavedOwner = async (record: WorkerEnvironmentRecord): Promise<void> => {
    if (stoppedUnsavedOwners.get(record.environmentId)) {
      return;
    }
    try {
      await stopOwner(record);
      stoppedUnsavedOwners.set(record.environmentId, true);
    } catch (error) {
      if (!stoppedUnsavedOwners.has(record.environmentId)) {
        options.warn(
          `Stopped device worker cleanup will retry (${record.environmentId}): ${boundedWorkerError(error)}`,
        );
      }
      stoppedUnsavedOwners.set(record.environmentId, false);
    }
  };
  const forgetUnsavedOwner = (environmentId: string): void => {
    stoppedUnsavedOwners.delete(environmentId);
  };

  const keepUnsavedWorkspace = async (
    environmentId: string,
    owner: { sessionId: string; ownerEpoch: number; directory: string; authorize: () => void },
    release: () => Promise<void>,
  ): Promise<void> =>
    withLock(environmentId, async () => {
      const record = store.get(environmentId);
      if (
        !isPairedDeviceEnvironment(record) ||
        record.destroyRequestedAtMs !== null ||
        !isWorkerEnvironmentAttachedTo(record, {
          sessionId: owner.sessionId,
          activeOwnerEpoch: owner.ownerEpoch,
        })
      ) {
        throw serviceError(
          "invalid_state",
          "Device worker is not attached, so its files cannot be kept",
        );
      }
      const kept = await store.requestDestroy({
        environmentId,
        state: record.state,
        lastError: describeKeptUnsavedWorkspace(owner.directory),
        assertCurrent: () => {
          owner.authorize();
          requireCurrentOwner(record);
        },
      });
      await release();
      await stopUnsavedOwner(kept);
    });

  const retireMismatchedLease = async (
    record: WorkerEnvironmentRecord,
    provider: WorkerProvider,
  ): Promise<boolean> => {
    const transport = record.nodeDeviceId ? "node" : record.sshEndpoint ? "ssh" : undefined;
    const modeError = transport
      ? resolveWorkerLeaseTransportError(provider, transport, record.profileSnapshot.executionMode)
      : undefined;
    if (!modeError || record.destroyRequestedAtMs !== null) {
      return false;
    }
    const requested = await store.requestDestroy({
      environmentId: record.environmentId,
      state: record.state,
      terminalState: "failed",
      lastError: modeError.message,
    });
    await finishDestroy(requested, provider).catch(() => undefined);
    return true;
  };

  const reclaim = async (environmentId: string) => {
    const accepted = Promise.withResolvers<WorkerEnvironmentRecord>();
    let cleanupAccepted = false;
    const destruction = destroy(environmentId, {
      onCleanupAccepted: (record) => {
        cleanupAccepted = true;
        accepted.resolve(record);
      },
    });
    void destruction.catch((error: unknown) => {
      if (cleanupAccepted) {
        options.warn(
          `Worker environment cleanup will retry (${environmentId}): ${boundedWorkerError(error)}`,
        );
      }
    });
    return Promise.race([destruction, accepted.promise]);
  };

  return {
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
    keepUnsavedWorkspace,
    stopUnsavedOwner,
    forgetUnsavedOwner,
    reclaim,
    retireMismatchedLease,
  };
}
