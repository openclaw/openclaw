import { isDeepStrictEqual } from "node:util";
import { resetContextWindowCache } from "../agents/context.js";
import { advancePreparedModelRuntimeConfig } from "../agents/prepared-model-runtime.js";
import {
  getRuntimeConfig,
  getRuntimeConfigSnapshotMetadata,
  getRuntimeConfigSourceSnapshot,
} from "../config/config.js";
import type { RuntimeConfigWriteInput } from "../config/runtime-write-application.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { PluginRuntimeApplicationError } from "../plugins/lifecycle.js";
import { runAfterPluginLifecycleCommit } from "../plugins/plugin-lifecycle-lease.js";
import { hasSameSecretReloadContract } from "../secrets/runtime-source-contract.js";
import { runtimeSshMachineSecretOwnerId } from "../secrets/runtime-ssh-machine-secret-owner.js";
import {
  getVerifiedSshWrite,
  getActiveSecretsRuntimeSnapshotState,
  getActiveSecretsRuntimeSnapshotRevisionState,
  getActiveSecretsRuntimeSnapshotLineageRevisionState,
  restoreSecretsRuntimeSourceSnapshotIfLineageCurrent,
  setSecretsRuntimeSourceSnapshotIfCurrent,
} from "../secrets/runtime-state.js";
import { diffConfigPaths } from "./config-diff.js";
import {
  buildGatewayReloadPlan,
  isNoopGatewayReloadPlan,
  type ChannelKind,
} from "./config-reload-plan.js";
import {
  doesReloadAffectProviderAuth,
  shouldRefreshContextWindowCache,
} from "./config-reload-recovery.js";
import type {
  GatewayConfigReloadTransactionOwnership,
  startGatewayConfigReloader,
} from "./config-reload.js";
import {
  assertReloadPublicationCurrent,
  GatewayConfigReloadSupersededError,
  GatewayHotReloadRecoveryError,
  GatewayHotReloadStaleSecretsError,
  type CurrentRuntimeSecretsPreparation,
  type GatewayHotReloadPublication,
  type ManagedGatewayConfigReloaderParams,
  type RuntimeSecretsPreflightParams,
} from "./server-reload-contracts.js";
import type { createGatewayReloadHandlers } from "./server-reload-hot.js";
import {
  disconnectStaleSharedGatewayAuthClients,
  type SharedGatewaySessionGenerationOwnership,
} from "./server-shared-auth-generation.js";

export function isRuntimeSecretsPreparationCurrent(
  preparation: CurrentRuntimeSecretsPreparation,
): boolean {
  return getActiveSecretsRuntimeSnapshotRevisionState() === preparation.expectedRevision;
}

type PrepareRuntimeCandidate = (
  runtimeConfig: OpenClawConfig,
  sourceConfig: OpenClawConfig,
  ownership?: GatewayConfigReloadTransactionOwnership,
) => OpenClawConfig;

type TryPrepareRuntimeSecrets = (
  config: OpenClawConfig,
  transactionOwnership: GatewayConfigReloadTransactionOwnership,
  activationParams: RuntimeSecretsPreflightParams,
) => Promise<CurrentRuntimeSecretsPreparation | null>;

type ManagedReloadOptions = Parameters<typeof startGatewayConfigReloader>[0];
type EffectiveConfigUnchangedHandler = NonNullable<
  ManagedReloadOptions["onEffectiveConfigUnchanged"]
>;
type HotReloadHandler = NonNullable<ManagedReloadOptions["onHotReload"]>;

export function createManagedReloadSecretHandlers(options: {
  params: Pick<
    ManagedGatewayConfigReloaderParams,
    | "activateRuntimeSecrets"
    | "assertRuntimeSecurityConfig"
    | "clients"
    | "commitRuntimePolicy"
    | "reconcileRuntimePolicy"
    | "resolveSharedGatewaySessionGenerationForConfig"
    | "sharedGatewaySessionGenerationState"
  >;
  prepareRuntimeCandidate: PrepareRuntimeCandidate;
  tryPrepareRuntimeSecrets: TryPrepareRuntimeSecrets;
  applyHotReload: ReturnType<typeof createGatewayReloadHandlers>["applyHotReload"];
  hasPendingModelRuntimeReload: () => boolean;
}) {
  const { params, prepareRuntimeCandidate, tryPrepareRuntimeSecrets, applyHotReload } = options;
  const prepareRestartRuntimeConfig = (
    runtimeConfig: OpenClawConfig,
    sourceConfig: OpenClawConfig,
    transactionOwnership: GatewayConfigReloadTransactionOwnership,
  ): Promise<OpenClawConfig> =>
    transactionOwnership.withRestartPreparation(async (ownership) => {
      for (;;) {
        const prepared = await tryPrepareRuntimeSecrets(
          prepareRuntimeCandidate(runtimeConfig, sourceConfig, ownership),
          ownership,
          {
            reason: "restart-check",
            publishFailureAsDegraded: true,
            ...(ownership.runtimeEnv ? { env: ownership.runtimeEnv.env } : {}),
          },
        );
        await ownership.checkpoint();
        assertReloadPublicationCurrent(ownership.isCurrent(), false);
        if (prepared && isRuntimeSecretsPreparationCurrent(prepared)) {
          return prepared.snapshot.config;
        }
      }
    });
  const onEffectiveConfigUnchanged: EffectiveConfigUnchangedHandler = async (
    nextConfig,
    transactionOwnership,
    sourceConfig,
  ) => {
    if (
      options.hasPendingModelRuntimeReload() ||
      transactionOwnership.runtimeRefresh?.verifiedSshDestinations?.size ||
      transactionOwnership.carriedSshWrites?.length
    ) {
      await onHotReload(buildGatewayReloadPlan([]), nextConfig, transactionOwnership, sourceConfig);
      return { rollback: async () => {} };
    }
    for (;;) {
      await transactionOwnership.checkpoint();
      assertReloadPublicationCurrent(transactionOwnership.isCurrent(), false);
      const previousRuntimeSourceConfig = getRuntimeConfigSourceSnapshot();
      const previousSecretsSnapshot = getActiveSecretsRuntimeSnapshotState();
      const previousSecretsRevision = getActiveSecretsRuntimeSnapshotRevisionState();
      const previousSecretsLineage = getActiveSecretsRuntimeSnapshotLineageRevisionState();
      const previousRuntimeMetadata = getRuntimeConfigSnapshotMetadata();
      const nextSecretsSourceConfig = prepareRuntimeCandidate(
        nextConfig,
        sourceConfig,
        transactionOwnership,
      );
      const runsCandidate = (resolved: OpenClawConfig) =>
        isDeepStrictEqual(resolved, nextConfig) ||
        (previousSecretsSnapshot !== null &&
          isDeepStrictEqual(previousSecretsSnapshot.sourceConfig, nextSecretsSourceConfig) &&
          isDeepStrictEqual(resolved, previousSecretsSnapshot.config));
      if (
        previousRuntimeMetadata &&
        previousRuntimeSourceConfig &&
        previousSecretsSnapshot &&
        hasSameSecretReloadContract(previousSecretsSnapshot.sourceConfig, nextSecretsSourceConfig)
      ) {
        const sourceOnlySnapshot = {
          ...previousSecretsSnapshot,
          sourceConfig: nextSecretsSourceConfig,
        };
        if (!runsCandidate(previousSecretsSnapshot.config)) {
          throw new GatewayConfigReloadSupersededError();
        }
        await transactionOwnership.checkpoint();
        assertReloadPublicationCurrent(transactionOwnership.isCurrent(), false);
        if (
          !setSecretsRuntimeSourceSnapshotIfCurrent({
            expectedSecretsRevision: previousSecretsRevision,
            expectedRuntimeConfigRevision: previousRuntimeMetadata.revision,
            runtimeSourceConfig: sourceConfig,
            secretsSourceConfig: nextSecretsSourceConfig,
          })
        ) {
          continue;
        }
        const committedSecretsRevision = getActiveSecretsRuntimeSnapshotRevisionState();
        const rollbackPublishedSource = async () => {
          if (
            !restoreSecretsRuntimeSourceSnapshotIfLineageCurrent({
              expectedLineageRevision: committedSecretsRevision,
              runtimeSourceConfig: previousRuntimeSourceConfig,
              secretsSourceConfig: previousSecretsSnapshot.sourceConfig,
            })
          ) {
            throw new GatewayConfigReloadSupersededError();
          }
        };
        if (!transactionOwnership.isCurrent()) {
          await rollbackPublishedSource();
          throw new GatewayConfigReloadSupersededError();
        }
        return {
          sourceConfig: sourceOnlySnapshot.sourceConfig,
          rollback: rollbackPublishedSource,
          commit: () =>
            params.activateRuntimeSecrets.publishStateTransition(sourceOnlySnapshot, {
              sourceOnly: true,
              expectedRevision: committedSecretsRevision,
            }),
        };
      }
      const preparation = await tryPrepareRuntimeSecrets(
        nextSecretsSourceConfig,
        transactionOwnership,
        {
          reason: "reload",
          publishFailureAsDegraded: true,
          ...(transactionOwnership.runtimeEnv ? { env: transactionOwnership.runtimeEnv.env } : {}),
          includeAuthStoreRefs: true,
        },
      );
      if (!previousRuntimeMetadata || !transactionOwnership.isCurrent()) {
        throw new GatewayConfigReloadSupersededError();
      }
      if (getActiveSecretsRuntimeSnapshotLineageRevisionState() !== previousSecretsLineage) {
        throw new GatewayConfigReloadSupersededError();
      }
      if (getRuntimeConfigSnapshotMetadata()?.revision !== previousRuntimeMetadata.revision) {
        continue;
      }
      if (
        !preparation ||
        preparation.expectedRevision !== previousSecretsRevision ||
        !isRuntimeSecretsPreparationCurrent(preparation)
      ) {
        continue;
      }
      const preparedSecrets = preparation.snapshot;
      await transactionOwnership.checkpoint();
      assertReloadPublicationCurrent(transactionOwnership.isCurrent(), false);
      if (!runsCandidate(preparedSecrets.config)) {
        throw new GatewayConfigReloadSupersededError();
      }
      if (!previousRuntimeSourceConfig || !previousSecretsSnapshot) {
        throw new GatewayConfigReloadSupersededError();
      }
      const activated = await params.activateRuntimeSecrets.activatePreparedSnapshotIfCurrent(
        preparedSecrets,
        previousSecretsRevision,
        {
          reason: "reload",
          activate: true,
          deferStatePublication: true,
          runtimeSourceConfig: sourceConfig,
        },
        undefined,
        transactionOwnership.isCurrent,
        transactionOwnership.checkpoint,
      );
      if (!activated) {
        continue;
      }
      const committedSecretsRevision = getActiveSecretsRuntimeSnapshotRevisionState();
      const rollbackPublishedSource = async () => {
        if (
          !(await params.activateRuntimeSecrets.restoreSnapshotIfCurrent(
            previousSecretsSnapshot,
            committedSecretsRevision,
            activated,
            { runtimeSourceConfig: previousRuntimeSourceConfig },
          ))
        ) {
          throw new GatewayConfigReloadSupersededError();
        }
      };
      if (!transactionOwnership.isCurrent()) {
        await rollbackPublishedSource();
        throw new GatewayConfigReloadSupersededError();
      }
      return {
        sourceConfig: activated.sourceConfig,
        rollback: rollbackPublishedSource,
        commit: () => params.activateRuntimeSecrets.publishStateTransition(activated),
      };
    }
  };
  const onHotReload: HotReloadHandler = async (
    plan,
    nextConfig,
    transactionOwnership,
    sourceConfig,
  ) => {
    const destinations = transactionOwnership.runtimeRefresh?.verifiedSshDestinations;
    const writes = [...(transactionOwnership.carriedSshWrites ?? [])];
    if (destinations) {
      writes.unshift(destinations);
    }
    let reusable = getVerifiedSshWrite(destinations);
    const authoredChannels = new Set(plan.restartChannels);
    const authoredAccountTargets = new Map<ChannelKind, Set<string>>(
      [...(plan.restartChannelAccounts ?? [])].map(([channel, ids]) => [channel, new Set(ids)]),
    );
    for (;;) {
      transactionOwnership.assertInvokerOwned?.();
      await transactionOwnership.checkpoint();
      assertReloadPublicationCurrent(transactionOwnership.isCurrent(), false);
      const previousSnapshot = getActiveSecretsRuntimeSnapshotState();
      const previousRuntimeConfig = previousSnapshot?.config ?? getRuntimeConfig();
      const previousRuntimeSourceConfig = getRuntimeConfigSourceSnapshot() ?? undefined;
      const previousSnapshotRevision = getActiveSecretsRuntimeSnapshotRevisionState();
      const previousGenerationOwnership = params.sharedGatewaySessionGenerationState.capture();
      const previousSharedGatewaySessionGeneration = previousGenerationOwnership.generation;
      const input = prepareRuntimeCandidate(nextConfig, sourceConfig, transactionOwnership);
      const preparation =
        reusable &&
        reusable.expectedRevision === previousSnapshotRevision &&
        isDeepStrictEqual(reusable.snapshot.sourceConfig, input)
          ? reusable
          : await tryPrepareRuntimeSecrets(input, transactionOwnership, {
              reason: "reload",
              publishFailureAsDegraded: true,
              ...(transactionOwnership.runtimeEnv
                ? { env: transactionOwnership.runtimeEnv.env }
                : {}),
              includeAuthStoreRefs: transactionOwnership.runtimeRefresh?.includeAuthStoreRefs,
            });
      reusable = undefined;
      if (
        !preparation ||
        preparation.expectedRevision !== previousSnapshotRevision ||
        !isRuntimeSecretsPreparationCurrent(preparation)
      ) {
        continue;
      }
      const prepared = preparation.snapshot;
      const confirmed = new Set<string>();
      for (const write of writes) {
        const verified = getVerifiedSshWrite(write);
        if (!verified) {
          continue;
        }
        let superseded = false;
        for (const name of write.keys()) {
          if (
            !isDeepStrictEqual(
              verified.snapshot.config.gateway?.nodes?.ssh?.[name],
              prepared.config.gateway?.nodes?.ssh?.[name],
            ) ||
            prepared.degradedOwners?.some(
              (owner) =>
                owner.ownerKind === "capability" &&
                owner.ownerId === runtimeSshMachineSecretOwnerId(name),
            )
          ) {
            if (confirmed.has(name)) {
              superseded = true;
              continue;
            }
            throw new Error(
              `SSH machine "${name}" changed during activation. Verify and save it again.`,
            );
          }
          confirmed.add(name);
        }
        if (superseded) {
          transactionOwnership.supersedeSshWrite?.(write);
        }
      }
      params.assertRuntimeSecurityConfig?.(prepared.config, transactionOwnership.runtimeEnv?.env);
      const resolvedChannelPlan = buildGatewayReloadPlan(
        previousSnapshot
          ? diffConfigPaths(previousSnapshot.config, prepared.config).filter(
              (path) => path === "channels" || path.startsWith("channels."),
            )
          : [],
        { previousConfig: previousRuntimeConfig, candidateConfig: prepared.config },
      );
      plan.restartChannels = new Set([...authoredChannels, ...resolvedChannelPlan.restartChannels]);
      plan.restartChannelAccounts = new Map(
        [...authoredAccountTargets].map(([channel, ids]) => [channel, new Set(ids)]),
      );
      for (const [channel, ids] of resolvedChannelPlan.restartChannelAccounts ?? []) {
        const targets = plan.restartChannelAccounts.get(channel) ?? new Set<string>();
        for (const id of ids) {
          targets.add(id);
        }
        plan.restartChannelAccounts.set(channel, targets);
      }
      for (const channel of plan.restartChannels) {
        plan.restartChannelAccounts.delete(channel);
      }
      await transactionOwnership.checkpoint();
      assertReloadPublicationCurrent(transactionOwnership.isCurrent(), false);
      if (getActiveSecretsRuntimeSnapshotRevisionState() !== previousSnapshotRevision) {
        continue;
      }
      const inputEvidence: RuntimeConfigWriteInput = { sourceConfig: prepared.sourceConfig };
      const nextSharedGatewaySessionGeneration =
        params.resolveSharedGatewaySessionGenerationForConfig(prepared.config, (key, startup) => {
          inputEvidence.auth = { key, startup };
        });
      const sharedGatewaySessionGenerationChanged =
        previousSharedGatewaySessionGeneration !== nextSharedGatewaySessionGeneration;
      let runtimeSecretsPublished = false;
      let runtimeCommitted = false;
      let publishedSnapshotRevision: number | null = null;
      let publishedSharedGatewaySessionGeneration: SharedGatewaySessionGenerationOwnership | null =
        null;
      let runtimePolicyReconciled = false;
      let applicationStatus: Awaited<ReturnType<typeof applyHotReload>>;
      const rollbackPublication = async (
        restore: typeof params.activateRuntimeSecrets.restoreSnapshotIfCurrent,
      ) => {
        const generationOwnership = publishedSharedGatewaySessionGeneration;
        if (
          !runtimeSecretsPublished ||
          publishedSnapshotRevision === null ||
          !generationOwnership
        ) {
          return;
        }
        let generationRestored = false;
        const restoreGeneration = () => {
          generationRestored = params.sharedGatewaySessionGenerationState.restoreCurrent(
            generationOwnership,
            previousSharedGatewaySessionGeneration,
          );
        };
        const snapshotRestored = await restore(
          previousSnapshot,
          publishedSnapshotRevision,
          prepared,
          { runtimeSourceConfig: previousRuntimeSourceConfig, onActivated: restoreGeneration },
        );
        if (snapshotRestored) {
          if (previousSnapshot && shouldRefreshContextWindowCache(plan)) {
            resetContextWindowCache(previousSnapshot.config);
          }
          runtimeSecretsPublished = false;
        }
        if (generationRestored && sharedGatewaySessionGenerationChanged) {
          disconnectStaleSharedGatewayAuthClients({
            state: params.sharedGatewaySessionGenerationState,
            clients: params.clients,
            expectedGeneration: previousSharedGatewaySessionGeneration,
            transition: { previous: prepared.config, next: previousRuntimeConfig },
          });
        }
      };
      try {
        const publication: GatewayHotReloadPublication = {
          isCurrent: transactionOwnership.isCurrent,
          hasNewerSourceObservation: transactionOwnership.hasNewerSourceObservation,
          checkpoint: transactionOwnership.checkpoint,
          assertInvokerOwned: transactionOwnership.assertInvokerOwned,
          ...(transactionOwnership.runtimeEnv
            ? { runtimeEnv: transactionOwnership.runtimeEnv.env }
            : {}),
          sourceConfig,
          prepareRestartRuntimeConfig: () =>
            prepareRestartRuntimeConfig(prepared.config, sourceConfig, transactionOwnership),
          publish: async (commit, isCommitted) => {
            const claimGenerationOwnership = () => {
              publishedSharedGatewaySessionGeneration ??=
                params.sharedGatewaySessionGenerationState.claim(
                  previousGenerationOwnership,
                  nextSharedGatewaySessionGeneration,
                );
              if (!publishedSharedGatewaySessionGeneration) {
                throw new GatewayHotReloadStaleSecretsError();
              }
            };
            const publishRuntime = async (
              restore: typeof params.activateRuntimeSecrets.restoreSnapshotIfCurrent,
            ) => {
              const publishedConfig = getRuntimeConfig();
              runtimeSecretsPublished = true;
              publishedSnapshotRevision = getActiveSecretsRuntimeSnapshotRevisionState();
              claimGenerationOwnership();
              try {
                transactionOwnership.publishRuntimeEnv();
                try {
                  await commit();
                } finally {
                  if (isCommitted()) {
                    runtimeCommitted = true;
                    transactionOwnership.markRuntimeCommitted(publishedConfig, plan, inputEvidence);
                    if (!runtimePolicyReconciled) {
                      await runAfterPluginLifecycleCommit(async () => {
                        params.commitRuntimePolicy(publishedConfig);
                        await params.reconcileRuntimePolicy(publishedConfig, "committed");
                      });
                      runtimePolicyReconciled = true;
                    }
                    if (sharedGatewaySessionGenerationChanged) {
                      disconnectStaleSharedGatewayAuthClients({
                        state: params.sharedGatewaySessionGenerationState,
                        clients: params.clients,
                        expectedGeneration: nextSharedGatewaySessionGeneration,
                        transition: { previous: previousRuntimeConfig, next: prepared.config },
                      });
                    }
                  }
                }
              } catch (err) {
                if (!isCommitted()) {
                  await rollbackPublication(restore);
                }
                throw err;
              }
            };
            const canActivate = () => {
              transactionOwnership.assertInvokerOwned?.();
              return (
                transactionOwnership.isCurrent() &&
                params.sharedGatewaySessionGenerationState.owns(previousGenerationOwnership)
              );
            };
            const activated = await params.activateRuntimeSecrets.activatePreparedSnapshotIfCurrent(
              prepared,
              previousSnapshotRevision,
              {
                reason: "reload",
                activate: true,
                runtimeSourceConfig: sourceConfig,
              },
              publishRuntime,
              canActivate,
              transactionOwnership.checkpoint,
            );
            if (!activated) {
              throw new GatewayHotReloadStaleSecretsError();
            }
          },
        };
        if (
          isNoopGatewayReloadPlan(plan) &&
          !options.hasPendingModelRuntimeReload() &&
          !doesReloadAffectProviderAuth(plan, previousRuntimeConfig, prepared.config)
        ) {
          let committed = false;
          await publication.publish(
            async () => {
              advancePreparedModelRuntimeConfig(getRuntimeConfig());
              committed = true;
            },
            () => committed,
          );
          applicationStatus = "applied";
        } else {
          applicationStatus = await applyHotReload(plan, prepared.config, publication);
        }
      } catch (err) {
        const cause =
          err instanceof PluginRuntimeApplicationError && !err.details.committed ? err.cause : err;
        if (cause instanceof GatewayHotReloadStaleSecretsError) {
          await transactionOwnership.checkpoint();
          assertReloadPublicationCurrent(transactionOwnership.isCurrent(), false);
          continue;
        }
        if (err instanceof GatewayHotReloadRecoveryError) {
          throw err;
        }
        if (runtimeCommitted) {
          throw err;
        }
        await rollbackPublication(params.activateRuntimeSecrets.restoreSnapshotIfCurrent);
        throw err;
      }
      if (publishedSharedGatewaySessionGeneration) {
        params.sharedGatewaySessionGenerationState.finalize(
          publishedSharedGatewaySessionGeneration,
          { previous: previousRuntimeConfig, next: prepared.config },
        );
      }
      return applicationStatus;
    }
  };

  return {
    onEffectiveConfigUnchanged,
    onHotReload,
    prepareRestartRuntimeConfig,
  };
}
