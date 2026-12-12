import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getRuntimeConfig } from "../../config/config.js";
import {
  assertRequiredWorkerDispatch,
  RequiredWorkerProfileError,
} from "../../config/required-worker-profile.js";
import { normalizeCapabilityProviderId } from "../../plugins/provider-registry-shared.js";
import { getRepositoryIntegration } from "../../plugins/repository-integration-runtime.js";
import { workerWorkspaceDurabilitySchema } from "../../plugins/worker-retention.js";
import { resolveNodeCommandAllowlist } from "../node-command-policy.js";
import { sessionLog } from "../session-log.js";
import { startSlowRequestDiagnostics } from "../slow-request-diagnostics.js";
import type { WorkerNodePlacementAuthority } from "./device-placement-eligibility.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import { composePlacementAuthorization } from "./placement-authorization.js";
import {
  createPlacementFailureActions,
  type WorkerActivationBarrier,
  type WorkerActiveDispatchPlacement,
  type WorkerDispatchEnvironmentService,
  type WorkerDispatchPlacement,
} from "./placement-dispatch-failure.js";
import { createPlacementRecoveryActions } from "./placement-dispatch-recovery.js";
import {
  createWorkerPlacementDispatchStartup,
  type WorkerDevicePlacementRequirementResolver,
} from "./placement-dispatch-startup.js";
import { createWorkerPlacementMoveAbandonment } from "./placement-move-abandon.js";
import {
  createWorkerPlacementMoveService,
  type WorkerPlacementMoveBarrier,
} from "./placement-move-service.js";
import type { WorkerPlacementRunnerAvailabilityReader } from "./placement-projector.js";
import type {
  WorkerPlacementReclaimBarriers,
  WorkerPlacementPendingOperations,
  WorkerReclaimPlacement,
} from "./placement-reclaim-contract.js";
import {
  createWorkerPlacementReclaim,
  type WorkerPlacementReclaimOptions,
} from "./placement-reclaim.js";
import { reportPlacementTransition } from "./placement-record.js";
import type { PlacementRecoveryDeps } from "./placement-recovery-contract.js";
import {
  isFailedWorkerPlacementEnvironmentGone,
  matchesWorkerPlacementTarget,
  type WorkerPlacementCancellationTarget,
} from "./placement-target.js";
import type {
  WorkerPlacementDispatchRequest,
  WorkerPlacementAuthorization,
  WorkerPlacementMoveDestination,
  WorkerPlacementMoveRequest,
  WorkerPlacementReclaimRequest,
  WorkerPlacementReclaimSourceCheck,
} from "./service-contract.js";
import { deriveEnvironmentIntent } from "./service-contract.js";
import {
  requireInheritedWorkerProfileAuthorization,
  snapshotWorkerAllocationProfile,
} from "./service-validation.js";
import type { WorkerEnvironmentService } from "./service.js";
import { AcceptedWorkspacePublicationIndeterminateError } from "./workspace-accepted-publication.js";

type WorkerLocalDispatchBarrier = (params: {
  sessionId: string;
  sessionKey: string;
  agentId: string;
  executionMode: WorkerPlacementDispatchRequest["executionMode"];
  authorize?: WorkerPlacementAuthorization;
  requiredProfile?: string;
  signal?: AbortSignal;
  startDispatch: () => Promise<WorkerDispatchPlacement>;
}) => Promise<WorkerDispatchPlacement>;

function resolvePairedDeviceDispatch(request: WorkerPlacementDispatchRequest) {
  if (request.deviceId) {
    return request;
  }
  const profiles = getRuntimeConfig().cloudWorkers?.profiles;
  const configured =
    profiles && Object.hasOwn(profiles, request.profileId)
      ? profiles[request.profileId]
      : undefined;
  const inheritedProfile =
    request.inheritedProfile ??
    (configured && normalizeCapabilityProviderId(configured.provider) === DEVICE_WORKER_PROVIDER_ID
      ? {
          providerId: DEVICE_WORKER_PROVIDER_ID,
          profileSnapshot: structuredClone(snapshotWorkerAllocationProfile(configured)),
        }
      : undefined);
  const settings = inheritedProfile?.profileSnapshot.settings;
  if (
    inheritedProfile?.providerId !== DEVICE_WORKER_PROVIDER_ID ||
    !isRecord(settings) ||
    typeof settings.device !== "string" ||
    !settings.device.trim()
  ) {
    return request;
  }
  // Internal callers also select named profiles. Keep their configured identity and
  // inference settings while admitting the same paired-device route as explicit selection.
  return { ...request, deviceId: settings.device.trim(), inheritedProfile };
}

type WorkerPlacementDispatchOptions = WorkerPlacementReclaimBarriers &
  WorkerPlacementReclaimOptions &
  Pick<
    PlacementRecoveryDeps,
    "resolveWorkspace" | "prepareAcceptedWorkspacePublication" | "publishAcceptedWorkspace"
  > & {
    environments: WorkerDispatchEnvironmentService &
      Pick<WorkerEnvironmentService, "recordError" | "requestDestroy"> &
      Partial<Pick<WorkerEnvironmentService, "requiresNodeEnrollment">>;
    initialPlacements: readonly WorkerDispatchPlacement[];
    isShuttingDown?: () => boolean;
    runnerAvailability: WorkerPlacementRunnerAvailabilityReader;
    runLocalBarrier: WorkerLocalDispatchBarrier;
    runActivationBarrier: WorkerActivationBarrier;
    runMoveBarrier: WorkerPlacementMoveBarrier;
    resolveMoveDestination: (
      identity: Pick<WorkerPlacementMoveRequest, "sessionId" | "sessionKey" | "agentId">,
      target: WorkerPlacementMoveRequest["target"],
    ) => Promise<WorkerPlacementMoveDestination | undefined>;
    onActivated?: (
      request: WorkerPlacementDispatchRequest,
      placement: WorkerActiveDispatchPlacement,
    ) => void;
    resolveGitAuthor?: (agentId: string) => { name?: string; email?: string } | undefined;
    resolveDevicePlacementRequirement?: WorkerDevicePlacementRequirementResolver;
    isCurrentNodePlacement?: WorkerNodePlacementAuthority;
  };

export function createWorkerPlacementDispatchService(options: WorkerPlacementDispatchOptions) {
  const { environments, placements } = options;
  const failure = createPlacementFailureActions({ environments, placements });

  const startup = createWorkerPlacementDispatchStartup(options);

  // Background recovery observes previously requested cleanup; explicit Stop and
  // Move retain their retry contract. Pending-result recovery must inherit this too.
  const recoveryEnvironments = { ...environments, destroy: environments.requestDestroy };
  const recovery = createPlacementRecoveryActions(
    {
      ...options,
      environments: recoveryEnvironments,
      failure: createPlacementFailureActions({ environments: recoveryEnvironments, placements }),
      recoverPlacementMoves: (projection, environmentId) =>
        moveService.recoverSession(projection, environmentId),
    },
    options.initialPlacements,
  );

  const dispatch = async (
    selection: WorkerPlacementDispatchRequest,
    onTransition?: (placement: WorkerDispatchPlacement) => void,
    authorize?: WorkerPlacementAuthorization,
    signal?: AbortSignal,
    awaitRequestedHandoff?: (signal?: AbortSignal) => Promise<void>,
  ): Promise<WorkerActiveDispatchPlacement> => {
    const request = resolvePairedDeviceDispatch(selection);
    using diagnostics = startSlowRequestDiagnostics<string>(
      sessionLog,
      "slow placement dispatch",
      "sessions.dispatch",
      "admission",
      undefined,
      ["workspaceResolution", "projectIntentPreparation"],
    );
    let dispatchActive = true;
    const assertCurrent = composePlacementAuthorization(authorize, () => {
      if (!dispatchActive) {
        throw new Error("Repository dispatch was released");
      }
      signal?.throwIfAborted();
      const config = getRuntimeConfig();
      assertRequiredWorkerDispatch(config, request);
      if (request.inheritedProfile?.providerId === DEVICE_WORKER_PROVIDER_ID) {
        requireInheritedWorkerProfileAuthorization(
          request.profileId,
          request.inheritedProfile.providerId,
          request.inheritedProfile.profileSnapshot.settings,
          config.cloudWorkers?.profiles?.[request.profileId]?.provider,
        );
      }
    });
    assertCurrent();
    let placement: WorkerDispatchPlacement | undefined;
    const credentialCleanups = new Set<() => Promise<void>>();
    const retainCredentialCleanup = (revoke: () => Promise<void>) => {
      credentialCleanups.add(revoke);
    };
    // Source owners compose dispatch liveness with the original reader's admission and policy guard.
    const readNativeCredential = request.readNativeCredential;
    try {
      signal?.throwIfAborted();
      placement = await options.runLocalBarrier({
        sessionId: request.sessionId,
        sessionKey: request.sessionKey,
        agentId: request.agentId,
        executionMode: request.executionMode,
        authorize: assertCurrent,
        requiredProfile: request.requiredProfile,
        signal,
        startDispatch: async () => {
          placement = await placements.startDispatch(
            {
              sessionId: request.sessionId,
              sessionKey: request.sessionKey,
              agentId: request.agentId,
              executionMode: request.executionMode,
              ...(request.expectedPlacement
                ? { expectedPlacement: request.expectedPlacement }
                : {}),
            },
            { assertCurrent },
          );
          reportPlacementTransition(onTransition, placement);
          return placement;
        },
      });
      await awaitRequestedHandoff?.(signal);
      // The requested transition can acknowledge a detached caller while setup continues.
      // Revalidate that retained caller before any node or provider-side preparation.
      assertCurrent();
      if (
        !request.deviceId &&
        request.devicePlacement?.requiredNodeCommands.length &&
        environments.requiresNodeEnrollment?.(
          request.profileId,
          request.inheritedProfile?.providerId,
        )
      ) {
        const allowlist = resolveNodeCommandAllowlist(getRuntimeConfig());
        const deniedCommand = request.devicePlacement.requiredNodeCommands.find(
          (command) => !allowlist.has(command),
        );
        if (deniedCommand) {
          throw new Error(
            `cloud worker node command ${deniedCommand} is not enabled; add it to gateway.nodes.commands.allow and approve the command on the node`,
          );
        }
      }
      diagnostics?.mark("workspacePreparation");
      const resolvedWorkspace = diagnostics?.observeSpan("workspaceResolution");
      const workspace = await options.resolveWorkspace(request);
      resolvedWorkspace?.();
      if (workspace.kind === "repository" && workspace.repository.diskAuthority) {
        throw new Error(
          "Repository disk is already authoritative; resume the original resource instead of allocating a replacement",
        );
      }
      if (
        workspace.kind === "device-folder" &&
        (request.deviceId !== workspace.deviceId || request.executionMode !== "worker-turn")
      ) {
        throw new Error(
          "Device folders require an explicit dispatch to their original paired device using the OpenClaw harness.",
        );
      }
      if (
        workspace.kind === "repository" &&
        !request.deviceId &&
        environments.requiresNodeEnrollment?.(
          request.profileId,
          request.inheritedProfile?.providerId,
        ) !== true
      ) {
        throw new Error(
          "Repository cloud sessions require a managed-node cloud provider or paired node. Choose one and retry dispatch.",
        );
      }
      const repositoryIntegration =
        workspace.kind === "repository" && !request.deviceId
          ? getRepositoryIntegration()
          : undefined;
      if (repositoryIntegration && !readNativeCredential) {
        throw new Error("Repository worker startup requires current GitHub dispatch admission");
      }
      const durability = workerWorkspaceDurabilitySchema
        .optional()
        .parse(
          request.inheritedProfile
            ? request.inheritedProfile.profileSnapshot.workspaceDurability
            : getRuntimeConfig().cloudWorkers?.profiles?.[request.profileId]?.workspaceDurability,
        );
      if (
        durability?.mode === "retained-disk" &&
        (workspace.kind !== "repository" || request.deviceId)
      ) {
        throw new Error("Retained disk durability requires a managed cloud repository workspace");
      }
      const imageReserve =
        durability?.mode !== "retained-disk" && repositoryIntegration?.preparedCapacity === "image";
      const projectPath = workspace.kind === "local" ? workspace.path : undefined;
      // Workspace preparation yields; fence the current paired node again before durable provision.
      await startup.validateDevicePlacement(request);
      assertCurrent();
      const preparedProjectIntent = diagnostics?.observeSpan("projectIntentPreparation");
      const prepareProjectIntent = async (reusePreparedSetup?: true) =>
        !request.deviceId
          ? await environments.prepareProjectIntent(request.profileId, {
              machineClass: request.machineClass,
              executionMode: request.executionMode,
              assertCurrent,
              inherited: request.inheritedProfile,
              signal,
              os: request.os,
              ...(imageReserve
                ? { imageReserve: true }
                : {
                    projectPath,
                    readNativeCredential,
                    retainCredentialCleanup,
                    ...(workspace.kind === "repository"
                      ? {
                          repository: {
                            agentId: request.agentId,
                            workspaceId: workspace.repository.workspaceId,
                            url: workspace.repository.url,
                            ref: workspace.repository.requestedRef ?? undefined,
                            baseCommit: workspace.repository.baseCommit ?? undefined,
                          },
                        }
                      : {}),
                    runSetupScript:
                      workspace.kind === "repository"
                        ? workspace.repository.runSetupScript && request.runSetupScript !== false
                        : request.runSetupScript,
                    setupAuthorized: request.runSetupScript !== undefined,
                    reusePreparedSetup,
                  }),
            })
          : undefined;
      let preparedIntent = await prepareProjectIntent(request.reusePreparedSetup);
      preparedProjectIntent?.();
      assertCurrent();
      diagnostics?.mark("reserveClaim");
      const prepared =
        preparedIntent && !preparedIntent.retainedPolicy
          ? await startup.bindPreparedPlacement({
              request,
              placement,
              intent: preparedIntent,
              assertCurrent,
              signal,
              markPhase: diagnostics?.mark,
              retainCredentialCleanup,
              onFallback: (replacement) => {
                placement = replacement;
              },
            })
          : undefined;
      assertCurrent();
      if (
        !prepared &&
        request.reusePreparedSetup &&
        preparedIntent?.profileSnapshot.project?.preparation?.setupRecipe
      ) {
        preparedIntent = await prepareProjectIntent();
        assertCurrent();
      }
      const idempotencyKey =
        request.idempotencyKey ?? `session-dispatch:${request.sessionId}:${placement.generation}`;
      // Select the reserve before assigning a cold environment identity.
      const expectedEnvironmentId =
        prepared?.environment.environmentId ??
        deriveEnvironmentIntent(idempotencyKey).environmentId;
      placement =
        prepared?.placement ??
        (await placements.transition(
          {
            sessionId: request.sessionId,
            from: "requested",
            to: "provisioning",
            expectedGeneration: placement.generation,
            patch: { environmentId: expectedEnvironmentId },
          },
          assertCurrent,
        ));
      reportPlacementTransition(onTransition, placement);
      assertCurrent();
      if (!prepared) {
        diagnostics?.mark("provision");
      }
      const environment = prepared
        ? prepared.environment
        : await environments.createWithRequest({
            profileId: request.profileId,
            idempotencyKey,
            machineClass: request.machineClass,
            executionMode: request.executionMode,
            projectPath,
            signal,
            os: request.os,
            runSetupScript: request.runSetupScript,
            admittedIntent: preparedIntent,
            retainedPolicy: preparedIntent?.retainedPolicy,
            inheritedProfile: request.inheritedProfile,
            beforeProvision: assertCurrent,
          });
      return await startup.continueProvisionedDispatch({
        markPhase: diagnostics?.mark,
        request: { ...request, readNativeCredential },
        retainCredentialCleanup,
        placement,
        environment,
        expectedEnvironmentId,
        admittedIntent: preparedIntent,
        workspace,
        onTransition,
        authorize: assertCurrent,
        signal,
        ...(prepared ? { admittedNode: prepared.admittedNode } : {}),
      });
    } catch (error) {
      diagnostics?.mark("cleanup");
      if (error instanceof AcceptedWorkspacePublicationIndeterminateError) {
        throw error;
      }
      try {
        const current = placement ? await placements.getAsync(request.sessionId) : undefined;
        if (current && current.state !== "local" && current.state !== "reclaimed") {
          if (current.state === "active") {
            await failure.failActive(current, error);
          } else {
            const currentEnvironment = current.environmentId
              ? environments.get(current.environmentId)
              : undefined;
            const ownedEnvironment =
              currentEnvironment?.environmentId === current.environmentId
                ? currentEnvironment
                : undefined;
            await failure.teardownEnvironment({
              placement: current,
              environmentId: ownedEnvironment?.environmentId ?? null,
              primaryError: error,
            });
          }
        }
      } finally {
        const finalPlacement = await placements.getAsync(request.sessionId);
        if (finalPlacement) {
          reportPlacementTransition(onTransition, finalPlacement);
        }
      }
      throw error;
    } finally {
      dispatchActive = false;
      const cleanup = await Promise.allSettled([...credentialCleanups].map((revoke) => revoke()));
      if (cleanup.some((result) => result.status === "rejected")) {
        sessionLog.warn(
          "Repository dispatch credential cleanup failed; retry GitHub credential cleanup before reusing the worker.",
        );
      }
    }
  };

  const reclaimOnce = createWorkerPlacementReclaim(options);

  const reclaimCurrent = async (
    request: WorkerPlacementReclaimRequest,
    authorize?: WorkerPlacementAuthorization,
    beforeDrain?: WorkerPlacementReclaimSourceCheck,
    initial?: WorkerDispatchPlacement,
    completedOperation?: WorkerPlacementCancellationTarget,
    onTransition?: (placement: WorkerDispatchPlacement) => void,
  ): Promise<WorkerReclaimPlacement> => {
    const { placement: current, move } = await placements.getWithMoveAsync(request.sessionId);
    authorize?.();
    beforeDrain?.();
    if (current?.state === "draining" && move?.abandonSource) {
      if (
        move.target.kind !== "gateway" ||
        move.sessionId !== current.sessionId ||
        current.sessionKey !== request.sessionKey ||
        current.agentId !== request.agentId ||
        current.generation !== move.source.generation + 1 ||
        current.environmentId !== move.source.environmentId ||
        current.activeOwnerEpoch !== move.source.ownerEpoch
      ) {
        throw new Error("Abandoned cloud worker move changed before Stop cleanup");
      }
      // Stop owns live authority after the canceled Move settles; its committed disposition stays.
      return await options.runFailedReclaimBarrier({
        ...request,
        authorize,
        reclaim: async (reauthorize) => {
          const local = await abandonment.abandonSource(request, move, reauthorize, current);
          reportPlacementTransition(onTransition, local);
          return local;
        },
      });
    }
    if (current?.state === "reclaimed") {
      return current;
    }
    // Only a captured operation's successful result makes local an idempotent Stop.
    // Its real cleanup has settled, and the lifecycle and exact tuple still match.
    if (current?.state === "local" && matchesWorkerPlacementTarget(current, completedOperation)) {
      return current;
    }
    // The preparation/placement wait can span another completed failed cleanup.
    // Its old generation classifies an idempotent result, never authorizes new teardown.
    const owned = current?.state === "local" && initial?.state === "failed" ? initial : current;
    if (owned?.state === "failed" || owned?.state === "provisioning") {
      return await options.runFailedReclaimBarrier({
        ...request,
        authorize,
        reclaim: async (reauthorize) => {
          let failedPlacement = await placements.getAsync(request.sessionId);
          reauthorize?.();
          if (request.recoverToGateway) {
            beforeDrain?.();
          }
          if (owned.state === "provisioning") {
            failedPlacement = await failure.cancelProvisioning(
              failedPlacement,
              initial,
              reauthorize,
            );
            reportPlacementTransition(onTransition, failedPlacement);
          }
          // A preceding cleanup can finish while this request waits for the lifecycle fence.
          if (
            failedPlacement?.state === "local" &&
            owned.state === "failed" &&
            failedPlacement.generation === owned.generation + 1 &&
            failedPlacement.sessionKey === request.sessionKey &&
            failedPlacement.agentId === request.agentId
          ) {
            return failedPlacement;
          }
          if (failedPlacement?.state !== "failed") {
            throw new Error("Failed cloud worker placement changed during reclaim");
          }
          const cleanupError = await failure.retryFailedTeardown(failedPlacement, reauthorize);
          const failed = await placements.getAsync(request.sessionId);
          if (failed?.state !== "failed") {
            throw new Error("Failed cloud worker placement changed during reclaim");
          }
          if (
            !isFailedWorkerPlacementEnvironmentGone({
              environmentService: environments,
              placement: failed,
            })
          ) {
            throw new Error(
              cleanupError ?? "Failed cloud worker environment cleanup is still pending",
            );
          }
          const assertCurrent = request.recoverToGateway
            ? composePlacementAuthorization(reauthorize, () => beforeDrain?.())
            : undefined;
          if (assertCurrent) {
            assertCurrent();
            if (options.prepareGatewayMove) {
              await options.prepareGatewayMove({ ...request, assertCurrent });
            } else if ((await options.resolveWorkspace(request)).kind === "repository") {
              throw new Error("Repository workspace Gateway materialization is unavailable");
            }
            // Keep local admission closed until the accepted checkpoint is bound locally.
            assertCurrent();
          }
          const local = await placements.transition(
            {
              sessionId: request.sessionId,
              from: "failed",
              to: "local",
              expectedGeneration: failed.generation,
            },
            assertCurrent,
          );
          if (local.state !== "local") {
            throw new Error("Failed cloud worker reclaim did not produce a local placement");
          }
          reportPlacementTransition(onTransition, local);
          return local;
        },
      });
    }
    return await reclaimOnce(request, undefined, authorize, beforeDrain, onTransition);
  };

  const reclaim = async (
    request: WorkerPlacementReclaimRequest,
    authorize?: WorkerPlacementAuthorization,
    beforeDrain?: WorkerPlacementReclaimSourceCheck,
    serialize: (
      run: () => Promise<WorkerReclaimPlacement>,
    ) => Promise<WorkerReclaimPlacement> = async (run) => await run(),
    pendingOperations?: WorkerPlacementPendingOperations,
    onTransition?: (placement: WorkerDispatchPlacement) => void,
  ): Promise<WorkerReclaimPlacement> => {
    authorize?.();
    if (request.recoverToGateway && getRuntimeConfig().cloudWorkers?.requiredProfile) {
      throw new RequiredWorkerProfileError(
        "Gateway recovery is disabled by the required worker profile policy; Stop retains the workspace for remote recovery.",
      );
    }
    const assertGatewayRecoverySource = (captured?: WorkerDispatchPlacement) => {
      if (!request.recoverToGateway) {
        return;
      }
      const source = captured ?? placements.get(request.sessionId);
      if (
        source?.state !== "failed" ||
        source.generation !== request.recoverToGateway.expectedGeneration ||
        source.sessionKey !== request.sessionKey ||
        source.agentId !== request.agentId
      ) {
        throw new Error(`Session ${request.sessionKey} changed before Gateway recovery. Retry.`);
      }
      if (
        !isFailedWorkerPlacementEnvironmentGone({
          environmentService: environments,
          placement: source,
        })
      ) {
        throw new Error(
          "Failed cloud worker environment cleanup is still pending; use Stop cloud worker",
        );
      }
    };
    let initial = await placements.getAsync(request.sessionId);
    beforeDrain?.();
    assertGatewayRecoverySource(initial);
    if (
      (initial?.state === "active" || initial?.state === "draining") &&
      initial.sessionKey === request.sessionKey &&
      initial.agentId === request.agentId &&
      initial.turnClaim
    ) {
      const facts = await placements.readProjection([request.sessionId], { current: true });
      const pending = facts.pendingResults.get(request.sessionId);
      if (
        pending?.claimId === initial.turnClaim.claimId &&
        pending.recoveryRequestedAtMs !== null
      ) {
        await recovery.reconcileActive(initial.environmentId, async (sessionIds, run) => {
          if (!sessionIds.includes(request.sessionId)) {
            return false;
          }
          await run("results-only");
          return true;
        });
        initial = await placements.getAsync(request.sessionId);
        if (initial?.turnClaim?.claimId === pending.claimId) {
          throw new Error(
            "Workspace recovery is still blocked. Resolve the recovery error in the conversation, then retry Stop.",
          );
        }
      }
    }
    if (initial) {
      reportPlacementTransition(onTransition, initial);
    }
    const checkSource = Object.assign(
      () => {
        beforeDrain?.(pendingOperations?.currentPlacement());
        assertGatewayRecoverySource();
      },
      { assertCurrent: beforeDrain?.assertCurrent },
    );
    return await options.runReclaimPreparation({
      ...request,
      authorize: authorize?.assertWorkerLifetime ?? authorize,
      beforeDrain: checkSource,
      pendingOperations,
      run: (reauthorize) =>
        serialize(() =>
          reclaimCurrent(
            request,
            reauthorize,
            checkSource,
            initial,
            pendingOperations?.completedPlacement(),
            onTransition,
          ),
        ),
    });
  };

  const abandonment = createWorkerPlacementMoveAbandonment(options);

  const moveService = createWorkerPlacementMoveService({
    placements,
    environments,
    runMoveBarrier: options.runMoveBarrier,
    dispatch,
    reclaimSource: (request, intent, authorize, onTransition) =>
      reclaimOnce(
        request,
        intent,
        authorize?.assertWorkerLifetime ?? authorize,
        undefined,
        onTransition,
      ),
    validateAbandonSource: abandonment.validateAbandonSource,
    abandonSource: abandonment.abandonSource,
    resolveDestination: options.resolveMoveDestination,
    prepareGatewayMove: options.prepareGatewayMove,
  });

  return {
    dispatch,
    forceDestroyEnvironment: abandonment.forceDestroyEnvironment,
    getEnvironmentAttachedSessionIds: (environmentId: string): readonly string[] =>
      environments.get(environmentId)?.attachedSessionIds ?? [],
    async readEnvironmentSessionIds(environmentId: string): Promise<string[]> {
      const sessionIds = (await placements.readChangeSnapshot()).map(({ sessionId }) => sessionId);
      const facts = await placements.readProjection(sessionIds, { current: true });
      return [
        ...new Set([
          ...(environments.get(environmentId)?.attachedSessionIds ?? []),
          ...[...facts.placements.values()]
            .filter((placement) => placement.environmentId === environmentId)
            .map(({ sessionId }) => sessionId),
          ...[...facts.moves.values()]
            .filter((move) => move.source.environmentId === environmentId)
            .map(({ sessionId }) => sessionId),
        ]),
      ];
    },
    move: moveService.move,
    reclaim,
    subscribeOrphanWorkspaceChanges: recovery.subscribeOrphanWorkspaceChanges,
    reconcile: recovery.reconcile,
    reconcileActive: recovery.reconcileActive,
  };
}

export type WorkerPlacementDispatchService = ReturnType<
  typeof createWorkerPlacementDispatchService
>;
