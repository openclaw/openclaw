import type { WorkerAdmissionHandshake } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import type {
  WorkerLease,
  WorkerLeaseStatus,
  WorkerNodeEnrollment,
  WorkerNodeRuntimeIdentity,
  WorkerNodeRuntimePreparation,
  WorkerProvider,
} from "../../plugins/types.js";
import type { WorkerInstallationArtifact } from "./bundle.js";
import type { WorkerCredentialBroker } from "./credential-broker.js";
import { workerEnvironmentServiceError as serviceError } from "./environment-errors.js";
import {
  readWorkerPreparation,
  readWorkerProjectPreparation,
} from "./preparation-identity.schema.js";
import {
  readWorkerProjectSnapshot,
  type createWorkerProjectPreparation,
} from "./project-preparation.js";
import { ORPHANED_LEASE_ERROR } from "./provider-lease-inspection.js";
import type { WorkerProviderLifecycleOptions } from "./provider-lifecycle.types.js";
import type { createWorkerProviderOwnerLifecycle } from "./provider-owner-lifecycle.js";
import type { createWorkerProvisionCancellation } from "./provider-provisioning-cancellation.js";
import type { WorkerEnvironmentRecord, WorkerEnvironmentStore } from "./store.js";
import { boundedWorkerError as boundedError } from "./worker-error.js";

type NodeLease = Extract<WorkerLease, { node: { deviceId: string } }>;

type WorkerNodeProvisioningOptions = Pick<
  WorkerProviderLifecycleOptions,
  | "now"
  | "isStopping"
  | "checkNodeRuntimeTarget"
  | "prepareNodeBootstrap"
  | "prepareInstallation"
  | "prepareNodeRuntime"
  | "closeNodeRuntime"
  | "prepareNodeEnrollment"
  | "closeNodeEnrollment"
  | "ensureNodeWorkerBundle"
  | "registerPreparedWorkspace"
  | "move"
  | "saveError"
> &
  Pick<ReturnType<typeof createWorkerProviderOwnerLifecycle>, "failBootstrap"> & {
    store: Pick<WorkerEnvironmentStore, "get" | "hasSessionAttachment">;
    ownerSignal: AbortSignal;
    commitReady: WorkerCredentialBroker["commitReady"];
    inspectLease: (
      record: WorkerEnvironmentRecord,
      provider: WorkerProvider,
      leaseId: string,
      signal: AbortSignal,
    ) => Promise<WorkerLeaseStatus | undefined>;
  };

export function createWorkerNodeProvisioning(options: WorkerNodeProvisioningOptions) {
  const prepareBundle = async (
    preparedInstallation?: WorkerInstallationArtifact,
    signal?: AbortSignal,
  ) => {
    // Packaging belongs to the service; runtime grants and node installation consume
    // the same prepared artifact without retaining a cancelled packaging wait.
    const artifact =
      preparedInstallation?.install === "bundle"
        ? preparedInstallation
        : await options.prepareInstallation("bundle", signal);
    signal?.throwIfAborted();
    if (artifact.install !== "bundle") {
      throw new Error("Worker bundle preparation returned the wrong install channel");
    }
    return artifact;
  };

  const prepare = async (
    record: WorkerEnvironmentRecord,
    provider: WorkerProvider,
    signal?: AbortSignal,
    beforeProvision?: () => void,
  ) => {
    const prepareNodeBootstrap = options.prepareNodeBootstrap;
    if (!provider.requiresNodeEnrollment || !prepareNodeBootstrap) {
      return undefined;
    }
    let identity: WorkerNodeRuntimeIdentity;
    let installation: Awaited<ReturnType<typeof prepareBundle>>;
    // Replay also identifies the requested bytes; it must not relabel a previously enrolled node.
    try {
      await options.checkNodeRuntimeTarget?.(record, signal);
      const [bootstrapResult, installationResult] = await racePromiseWithAbortSignal(
        Promise.allSettled([
          Promise.resolve().then(() => prepareNodeBootstrap(record, signal)),
          prepareBundle(undefined, signal),
        ]),
        signal,
      );
      signal?.throwIfAborted();
      if (bootstrapResult.status === "rejected") {
        throw bootstrapResult.reason;
      }
      if (installationResult.status === "rejected") {
        throw installationResult.reason;
      }
      const nodeBootstrapSha256 = bootstrapResult.value;
      installation = installationResult.value;
      const preparation = readWorkerPreparation(record.profileSnapshot);
      if (
        preparation &&
        (preparation.artifacts.nodeBootstrapSha256 !== nodeBootstrapSha256 ||
          preparation.artifacts.workerArchiveSha256 !== installation.tarballSha256)
      ) {
        throw new Error("Prepared worker runtime artifacts changed after admission");
      }
      identity = {
        nodeBootstrapSha256,
        executionMode:
          record.profileSnapshot.executionMode === "remote-exec" ? "remote-exec" : "worker-turn",
        workerBundleSha256: installation.tarballSha256,
      };
    } catch (error) {
      signal?.throwIfAborted();
      const current = options.store.get(record.environmentId);
      if (
        current?.provisionOperationId === record.provisionOperationId &&
        current.ownerEpoch === record.ownerEpoch &&
        current.destroyRequestedAtMs === null
      ) {
        if (current.state === "requested") {
          await options.move(current, "failed", { lastError: boundedError(error) });
        } else if (current.state === "provisioning") {
          await options.saveError(current, error);
        }
      }
      throw serviceError(
        "bootstrap_failure",
        `Worker node bootstrap preparation failed: ${boundedError(error)}`,
      );
    }
    beforeProvision?.();
    const current = options.store.get(record.environmentId);
    if (
      options.isStopping() ||
      !current ||
      current.state !== record.state ||
      current.provisionOperationId !== record.provisionOperationId ||
      current.ownerEpoch !== record.ownerEpoch ||
      current.destroyRequestedAtMs !== null
    ) {
      throw serviceError(
        "invalid_state",
        "Worker provisioning changed during bootstrap preparation",
      );
    }
    return { identity, installation };
  };

  const createEnrollmentOperation = (
    record: WorkerEnvironmentRecord,
    provider: WorkerProvider,
    signal?: AbortSignal,
    preparedInstallation?: WorkerInstallationArtifact,
    identity?: WorkerNodeRuntimeIdentity,
    beforeProvision?: () => void,
  ) => {
    if (provider.requiresNodeEnrollment !== true) {
      return undefined;
    }
    const prepareNodeEnrollment = options.prepareNodeEnrollment;
    const prepareNodeRuntime = options.prepareNodeRuntime;
    if (!prepareNodeEnrollment) {
      throw new Error("Worker node enrollment runtime is unavailable");
    }
    let open = true;
    const controller = new AbortController();
    let runtime: WorkerNodeRuntimePreparation | undefined;
    let pendingRuntime: Promise<WorkerNodeRuntimePreparation> | undefined;
    let pendingInstallation: ReturnType<typeof prepareBundle> | undefined;
    const prepareInstallation = () =>
      (pendingInstallation ??= prepareBundle(preparedInstallation, signal));
    let enrollment: WorkerNodeEnrollment | undefined;
    let pending: Promise<WorkerNodeEnrollment> | undefined;
    const close = () => {
      if (!open) {
        return;
      }
      open = false;
      signal?.removeEventListener("abort", close);
      controller.abort();
      if (runtime) {
        options.closeNodeRuntime?.(runtime);
        runtime = undefined;
      }
      if (enrollment) {
        options.closeNodeEnrollment?.(enrollment);
        enrollment = undefined;
      }
    };
    signal?.addEventListener("abort", close, { once: true });
    if (signal?.aborted) {
      close();
    }
    const assertCurrent = () => {
      beforeProvision?.();
      const current = options.store.get(record.environmentId);
      if (
        !open ||
        options.isStopping() ||
        current?.state !== "provisioning" ||
        current.destroyRequestedAtMs !== null ||
        current.provisionOperationId !== record.provisionOperationId ||
        current.ownerEpoch !== record.ownerEpoch
      ) {
        controller.abort();
        throw new DOMException("Worker provisioning operation is closed", "AbortError");
      }
    };
    const assertRuntimeIdentity = (
      prepared: WorkerNodeRuntimePreparation | WorkerNodeEnrollment,
    ) => {
      if (
        identity &&
        (prepared.nodeBootstrap.sha256 !== identity.nodeBootstrapSha256 ||
          ("workerBundle" in prepared &&
            identity.workerBundleSha256 !== undefined &&
            prepared.workerBundle.sha256 !== identity.workerBundleSha256))
      ) {
        throw new Error("Worker node runtime changed after provisioning preparation");
      }
    };
    return {
      get installation() {
        return pendingInstallation ?? preparedInstallation;
      },
      get setupId() {
        return enrollment?.mode === "connect" ? enrollment.setupId : undefined;
      },
      prepareRuntime: prepareNodeRuntime
        ? async () => {
            assertCurrent();
            if (enrollment) {
              options.closeNodeEnrollment?.(enrollment);
              enrollment = undefined;
              pending = undefined;
            }
            pendingRuntime ??= (async () => {
              const artifact = await racePromiseWithAbortSignal(
                prepareInstallation(),
                controller.signal,
              );
              assertCurrent();
              const prepared = await prepareNodeRuntime(record, artifact, controller.signal);
              try {
                assertCurrent();
                assertRuntimeIdentity(prepared);
              } catch (error) {
                options.closeNodeRuntime?.(prepared);
                throw error;
              }
              runtime = prepared;
              return prepared;
            })();
            return await pendingRuntime;
          }
        : undefined,
      begin: async () => {
        assertCurrent();
        if (runtime) {
          options.closeNodeRuntime?.(runtime);
          runtime = undefined;
          pendingRuntime = undefined;
        }
        pending ??= prepareNodeEnrollment(record, controller.signal).then((prepared) => {
          // A provider timeout can close this operation during artifact preparation.
          try {
            assertCurrent();
            assertRuntimeIdentity(prepared);
          } catch (error) {
            options.closeNodeEnrollment?.(prepared);
            throw error;
          }
          enrollment = prepared;
          return prepared;
        });
        const prepared = await pending;
        assertCurrent();
        return prepared;
      },
      close,
    };
  };

  const finish = async (
    record: WorkerEnvironmentRecord,
    lease: NodeLease,
    provider: WorkerProvider,
    workSignal: AbortSignal,
    patch: { leaseId: string; sharedHost: boolean; desktop: WorkerLease["desktop"] | null },
    preparedInstallation?: WorkerInstallationArtifact | Promise<WorkerInstallationArtifact>,
    cancellation?: ReturnType<typeof createWorkerProvisionCancellation>,
    preparedWorkspace?: ReturnType<
      ReturnType<typeof createWorkerProjectPreparation>["getPreparedWorkspace"]
    >,
    beforeProvision?: () => void,
  ): Promise<WorkerEnvironmentRecord> => {
    const nodePatch = {
      ...patch,
      nodeDeviceId: lease.node.deviceId,
      sshEndpoint: null,
    };
    const preparation = readWorkerPreparation(record.profileSnapshot);
    const projectPreparation = readWorkerProjectPreparation(record.profileSnapshot.project);
    const enrollmentOwner = options.store.get(record.environmentId);
    const assertCurrent = () => {
      cancellation?.assertActive();
      beforeProvision?.();
      const current = options.store.get(record.environmentId);
      if (
        options.isStopping() ||
        !current ||
        current.state !== record.state ||
        current.provisionOperationId !== record.provisionOperationId ||
        current.ownerEpoch !== record.ownerEpoch ||
        (preparation !== undefined &&
          (!enrollmentOwner?.nodeSetupId ||
            current.nodeSetupId !== enrollmentOwner.nodeSetupId ||
            current.nodeDeviceId !== lease.node.deviceId)) ||
        current.destroyRequestedAtMs !== null
      ) {
        throw new Error("Prepared worker provisioning owner is no longer current");
      }
    };
    const inspectionLifetime = new AbortController();
    const inspectionSignal = AbortSignal.any([workSignal, inspectionLifetime.signal]);
    let reconnectInspection: Promise<void> | undefined;
    const onDisconnect = () =>
      (reconnectInspection ??= options
        .inspectLease(enrollmentOwner ?? record, provider, lease.leaseId, inspectionSignal)
        .then((inspection) => {
          if (inspection?.status === "destroyed" || inspection?.status === "unknown") {
            throw new Error(ORPHANED_LEASE_ERROR);
          }
        }));
    let nodeBuild: WorkerAdmissionHandshake;
    try {
      assertCurrent();
      if (!options.ensureNodeWorkerBundle) {
        throw new Error("Device worker bundle installer is unavailable");
      }
      const artifact = await prepareBundle(await preparedInstallation, workSignal);
      assertCurrent();
      if (preparation && artifact.tarballSha256 !== preparation.artifacts.workerArchiveSha256) {
        throw new Error("Worker bundle differs from its admitted preparation");
      }
      // Conversation attachments do not run the agent; only worker turns need its prewarm.
      const prewarm =
        record.profileSnapshot.executionMode !== "remote-exec" &&
        !(await options.store.hasSessionAttachment(record.environmentId));
      assertCurrent();
      if (preparation && lease.sharedHost !== false) {
        throw new Error("Prepared worker requires a dedicated environment");
      }
      // The enrolled node owns workspace capture independently of the agent bundle.
      // Join both before READY or teardown so neither loses its transfer/lease owner.
      const [installed, registered] = await Promise.allSettled([
        options.ensureNodeWorkerBundle({
          reason: "provision",
          environmentId: record.environmentId,
          deviceId: lease.node.deviceId,
          artifact,
          prewarm,
          signal: workSignal,
          onDisconnect,
          assertCurrent,
        }),
        (async () => {
          if (!projectPreparation) {
            return;
          }
          if (
            !preparedWorkspace ||
            preparedWorkspace.preparationKey !== projectPreparation.key ||
            preparedWorkspace.cacheKey !== projectPreparation.cacheKey ||
            !options.registerPreparedWorkspace
          ) {
            throw new Error("Prepared worker requires its dedicated registered workspace");
          }
          const project = readWorkerProjectSnapshot(record.profileSnapshot.project);
          const snapshotId = project
            ? await provider.resolvePreparedRepositorySnapshot?.(lease.leaseId, project.baseCommit)
            : undefined;
          assertCurrent();
          await options.registerPreparedWorkspace({
            ...(snapshotId
              ? { checkpointSnapshot: { providerId: record.providerId, snapshotId } }
              : {}),
            record: options.store.get(record.environmentId)!,
            deviceId: lease.node.deviceId,
            workspace: preparedWorkspace,
            assertCurrent,
            signal: workSignal,
            onDisconnect,
          });
        })(),
      ]);
      if (installed.status === "rejected") {
        throw installed.reason;
      }
      if (registered.status === "rejected") {
        throw registered.reason;
      }
      nodeBuild = installed.value;
      assertCurrent();
    } catch (error) {
      await cancellation?.settleStopIntent();
      if (options.ownerSignal.aborted) {
        // Owner shutdown leaves this allocation for restart recovery.
        throw error;
      }
      return await options.failBootstrap(record, lease.leaseId, provider, error, nodePatch);
    } finally {
      inspectionLifetime.abort();
    }
    return options.commitReady(
      record,
      { ...nodeBuild, installKind: "bundle" },
      nodePatch,
      assertCurrent,
    );
  };

  return { prepare, createEnrollmentOperation, finish };
}
