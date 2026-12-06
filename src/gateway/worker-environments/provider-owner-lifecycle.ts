import fs from "node:fs/promises";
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
import { preparedRepositoryArtifactPath } from "./prepared-repository-checkpoint.js";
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
    // Pairing publishes the first node while this operation still owns provisioning.
    // The caller retains this admitted binding so a later replacement is not progress.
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
        // A caller-visible timeout closes authority, not the underlying provider queue owner.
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
      // Runtime refresh hands off eligible results before capturing placement authority.
      // Other revocations transfer custody before making the old process unreachable.
      await options.placementStore?.prepareWorkspaceResultOwnerRevocation(
        { sessionId, environmentId: record.environmentId, ownerEpoch: record.ownerEpoch },
        new Error(record.lastError ?? "Cloud worker owner revoked before workspace recovery"),
      );
    }
    // Fence admission without erasing the attachment needed to stop a retained node worker.
    // A crash or failed stop leaves the exact scope available for teardown replay.
    // The fence flag aborts in-flight workspace transfers immediately, before the tunnel
    // stop completes; revocations that are followed by a re-mint (rotation) never fence.
    await store.revokeEnvironmentCredential(record.environmentId, {
      fenceWorkspaceTransfers: true,
      expectedOwnerEpoch: record.ownerEpoch,
      assertCurrent: () => {
        requireCurrentOwner(record);
        runtimeRefresh?.assertCurrent();
      },
    });
    // Only a dedicated node lease makes provider teardown proof of worker termination.
    // Shared or unknown host isolation still requires the exact worker's stop acknowledgement.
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
        // An earlier timed-out operation can keep this call queued across owner changes.
        if (requireCurrentOwner(record).state !== record.state) {
          throw serviceError("invalid_state", "Worker environment owner changed during teardown");
        }
        // Turn cancellation must still finish compensating cleanup. Only the Gateway
        // lifecycle and provider deadline interrupt teardown, retaining its durable intent.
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
          // Drain can cancel new effects, not discard an already confirmed deletion.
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
    await fs.rm(preparedRepositoryArtifactPath(destroying.environmentId), {
      recursive: true,
      force: true,
    });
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
      // An indeterminate destroy must remain retryable; never hide a possibly-live paid lease
      // behind terminal failed state.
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
    // Split the durable diagnostic budget so neither the allocation failure nor its cleanup
    // failure can erase the other before restart reconciliation.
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
      // Preserve local fencing even when provider lookup fails.
      providerError = error;
    }
    let acceptCleanup = owningProvider?.supportsCleanupAcceptance ? onCleanupAccepted : undefined;
    // Fence local authority even when the provider is unavailable. stopOwner preserves
    // shared/unknown-host stop acknowledgements before releasing their attachments.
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
      // An offline dedicated worker needs confirmed machine destruction to prove
      // session shutdown. Keep that reclaim blocking under the existing stop owner.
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
      // Publish only the cleanup identity, never a fabricated transport or admission receipt.
      r = await move(r, "draining", { ...allocation, lastError: r.lastError });
      leaseId = allocation.leaseId;
    }
    // A dedicated provider's destroy result proves physical teardown even if its node is
    // offline. Shared hosts retain the machine, so they still require the exact worker stop.
    const providerOwnsMachine = r.nodeDeviceId !== null && r.sharedHost === false;
    // Early reclaim requires the session's stop acknowledgement before detaching it.
    // The destroying record retains the lease for confirmation and restart recovery.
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
      // Accepted cleanup keeps its custody. Forced discard is a separate decision
      // that needs current authority until its own intent is recorded.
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
        // Only internal maintenance can clean dangling placements without an environment
        // in which to accept a requester's forced-discard decision.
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
      // Environment reconciliation owns retries of accepted cleanup. A background
      // placement projection must not replay its failed provider call or claim success.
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
      // Persist the operator's discard decision before placement draining can survive a crash.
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
        // Local cleanup has joined. Keep the exact old attachment for a physical stop on
        // reconnect; explicit abandonment releases only the session's local owner.
        return saveError(current, error);
      }
    });
  };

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
    // destroy retains the tracked environment lock through confirmation.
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
    reclaim,
    retireMismatchedLease,
  };
}
