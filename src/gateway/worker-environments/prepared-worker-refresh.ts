import type { GitHubCredentialReader } from "../../agents/github-credential-reader.js";
import type { WorkerProviderPreparedIntent } from "./preparation-identity.js";
import { readWorkerProjectPreparation } from "./preparation-identity.schema.js";
import { removePreparedRepositoryArtifacts } from "./prepared-repository-checkpoint.js";
import { readWorkerProjectSnapshot } from "./project-preparation.js";
import type { WorkerProviderLifecycleInputOptions } from "./provider-lifecycle.types.js";
import { prepareWorkerProviderProject } from "./provider-project-preparation.js";
import { prepareRepositoryWorkerProjectSource } from "./repository-project-admission.js";
import { requireWorkerProfile } from "./service-validation.js";
import type { WorkerEnvironmentRecord } from "./store.js";

export function createPreparedWorkerRefresh(
  options: Pick<
    WorkerProviderLifecycleInputOptions,
    "store" | "getConfig" | "projectNamespace" | "resolveProvider" | "registerPreparedWorkspace"
  > & {
    signal: AbortSignal;
    confirmLease: (record: WorkerEnvironmentRecord, signal: AbortSignal) => Promise<void>;
    yieldInspection: (environmentId: string, providerId: string) => void;
    withLock: <T>(id: string, run: () => Promise<T>) => Promise<T>;
  },
) {
  return async (
    request: {
      environmentId: string;
      ownerEpoch: number;
      intent: WorkerProviderPreparedIntent;
      assertCurrent: () => void;
      signal?: AbortSignal;
      readNativeCredential?: GitHubCredentialReader;
      retainCredentialCleanup?: (revoke: () => Promise<void>) => void;
    } & (
      | { idle: true; sessionId?: never; expectedGeneration?: never }
      | { idle?: never; sessionId: string; expectedGeneration: number }
    ),
  ) => {
    if (!request.idle) {
      // The durable claim owns this reserve now. Release a repeat observation's
      // queue slot before joining the environment owner, retaining its last fact.
      options.yieldInspection(request.environmentId, request.intent.providerId);
    }
    return options.withLock(request.environmentId, async () => {
      const signal = request.signal
        ? AbortSignal.any([options.signal, request.signal])
        : options.signal;
      const provider = options.resolveProvider(request.intent.providerId);
      let idleRefreshing = false;
      const assertCurrent = () => {
        signal.throwIfAborted();
        request.assertCurrent();
        const current = options.store.get(request.environmentId);
        if (
          !current ||
          current.state !== (idleRefreshing ? "idle" : "ready") ||
          current.ownerEpoch !== request.ownerEpoch ||
          !current.leaseId ||
          !current.nodeDeviceId ||
          current.sharedHost !== false ||
          current.attachedSessionIds.length ||
          current.destroyRequestedAtMs !== null ||
          (request.idle
            ? current.preparation?.consumedAtMs !== null
            : current.preparation?.consumedAtMs == null) ||
          options.resolveProvider(current.providerId) !== provider
        ) {
          throw new Error("Prepared worker lost its claimed refresh owner");
        }
        return current;
      };
      let record: WorkerEnvironmentRecord = assertCurrent();
      // A restored reserve may never have been observed by this provider instance.
      // Take custody even for an exact match that needs no workspace refresh.
      await options.confirmLease(record, signal);
      const project = request.intent.profileSnapshot.project;
      const previous = readWorkerProjectSnapshot(record.profileSnapshot.project);
      const preparation = project?.preparation;
      if (!project || !previous || previous.baseCommit === project.baseCommit) {
        return record;
      }
      if (
        !provider?.refreshPreparedProject ||
        !options.projectNamespace ||
        !options.registerPreparedWorkspace ||
        !preparation ||
        readWorkerProjectPreparation(record.profileSnapshot.project)?.key !== preparation.key ||
        previous.key !== project.key
      ) {
        throw new Error("Provider cannot refresh this prepared workspace");
      }
      const repositorySource =
        "source" in project
          ? await prepareRepositoryWorkerProjectSource({
              expected: project,
              namespace: options.projectNamespace,
              getConfig: options.getConfig,
              assertCurrent,
              signal,
              readNativeCredential: request.readNativeCredential,
              retainCredentialCleanup: request.retainCredentialCleanup,
              knownRecipe: () => ({
                setupRecipe: preparation.setupRecipe,
                recipe: preparation.recipe,
              }),
            })
          : undefined;
      const operation = await prepareWorkerProviderProject({
        project,
        preparation,
        record,
        namespace: options.projectNamespace,
        getConfig: options.getConfig,
        requireCurrent: assertCurrent,
        signal,
        repositorySource,
      });
      try {
        const profileSnapshot = {
          ...record.profileSnapshot,
          project: { ...previous, preparation, baseCommit: project.baseCommit },
        };
        if (request.idle) {
          const refreshing = await options.store.refreshIdlePreparedProject({
            environmentId: record.environmentId,
            ownerEpoch: record.ownerEpoch,
            preparationKey: preparation.key,
            profileSnapshot,
            phase: "begin",
            assertCurrent,
          });
          // A dispatch may have consumed the reserve while source admission waited.
          if (!refreshing) {
            return record;
          }
          record = refreshing;
          idleRefreshing = true;
          // Only the unclaimed baseline is retired; accepted sessions own independent copies.
          await removePreparedRepositoryArtifacts(record.environmentId);
        }
        await provider.refreshPreparedProject(
          {
            leaseId: record.leaseId!,
            profile: requireWorkerProfile(record.profileSnapshot.settings),
          },
          operation.project,
        );
        assertCurrent();
        const workspace = operation.getPreparedWorkspace();
        if (!workspace) {
          throw new Error("Prepared refresh returned no completed workspace");
        }
        const snapshotId = await provider.resolvePreparedRepositorySnapshot?.(
          record.leaseId!,
          project.baseCommit,
        );
        assertCurrent();
        await options.registerPreparedWorkspace({
          ...(snapshotId
            ? { checkpointSnapshot: { providerId: record.providerId, snapshotId } }
            : {}),
          record,
          deviceId: record.nodeDeviceId!,
          workspace,
          signal,
          assertCurrent,
        });
        await repositorySource?.revalidate(signal);
        assertCurrent();
        // Keep the transport location recorded by the reserve; only its committed content changes.
        if (request.idle) {
          const ready = await options.store.refreshIdlePreparedProject({
            environmentId: record.environmentId,
            ownerEpoch: record.ownerEpoch,
            preparationKey: preparation.key,
            profileSnapshot,
            phase: "complete",
            assertCurrent,
          });
          if (!ready) {
            throw new Error(
              "Prepared refresh could not restore readiness; rebuild the cloud device",
            );
          }
          return ready;
        }
        return await options.store.refreshPreparedProject({
          environmentId: record.environmentId,
          ownerEpoch: record.ownerEpoch,
          preparationKey: preparation.key,
          sessionId: request.sessionId,
          expectedGeneration: request.expectedGeneration,
          profileSnapshot,
          assertCurrent,
        });
      } catch (error) {
        if (idleRefreshing) {
          await options.store
            .requestPreparedDestroy({
              environmentId: record.environmentId,
              ownerEpoch: record.ownerEpoch,
              preparationKey: preparation.key,
              reason: "invalidated",
              assertCurrent: () => {},
            })
            .catch(() => undefined);
        }
        throw error;
      } finally {
        operation.close();
      }
    });
  };
}
