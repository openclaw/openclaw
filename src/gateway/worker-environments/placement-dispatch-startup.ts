import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { getRuntimeConfig } from "../../config/config.js";
import { createAbortError, isAbortError } from "../../infra/abort-signal.js";
import { workerWorkspaceDurabilitySchema } from "../../plugins/worker-retention.js";
import { DEVICE_FOLDER_MANIFEST_REF } from "../../worker/device-folder.js";
import {
  sameWorkerBuild,
  supportsCurrentWorkerLaunch,
} from "../../worker/worker-build-identity.js";
import type { NodeWorkerSupervisorNodeProof } from "../node-registry-private.js";
import { sessionLog } from "../session-log.js";
import {
  DevicePlacementUnavailableError,
  resolveDevicePlacementEligibility,
  type WorkerNodePlacementAuthority,
} from "./device-placement-eligibility.js";
import { deviceUnavailableText, resolveDeviceWorkerAvailability } from "./device-provider.js";
import { composePlacementAuthorization } from "./placement-authorization.js";
import type {
  WorkerActivationBarrier,
  WorkerActiveDispatchPlacement,
  WorkerDispatchEnvironmentService,
  WorkerDispatchPlacement,
  WorkerDispatchPlacementStore,
} from "./placement-dispatch-failure.js";
import { requireProvisionedEnvironment } from "./placement-dispatch-provisioning.js";
import { reportPlacementTransition } from "./placement-record.js";
import type { WorkerProviderPreparedIntent } from "./preparation-identity.js";
import { readWorkerProjectPreparation } from "./preparation-identity.schema.js";
import { readWorkerProjectSnapshot } from "./project-preparation.js";
import { runWorkerProjectLifecycle } from "./project-setup-script.js";
import { syncSessionRepositoryWorkspace } from "./repository-workspace-startup.js";
import type {
  WorkerDevicePlacementRequirement,
  WorkerPlacementAuthorization,
  WorkerPlacementDispatchRequest,
} from "./service-contract.js";
import { requireWorkerProfile } from "./service-validation.js";
import type { WorkerEnvironmentService } from "./service.js";
import type { WorkerSessionWorkspace } from "./session-workspace.js";
import {
  WorkerTunnelOwnerDisconnectedError,
  type WorkerWorkspaceSyncRequest,
} from "./tunnel-contract.js";
import { boundedWorkerError } from "./worker-error.js";
import { AcceptedWorkspacePublicationIndeterminateError } from "./workspace-accepted-publication.js";

export type WorkerDevicePlacementRequirementResolver = (
  identity: Pick<
    WorkerPlacementDispatchRequest,
    "sessionId" | "sessionKey" | "agentId" | "executionMode"
  >,
) => Promise<WorkerDevicePlacementRequirement>;

export type WorkerDeviceReconnectWait = (
  deviceId: string,
  options: { sessionId: string; signal?: AbortSignal; assertCurrent: () => void },
) => Promise<void>;

type WorkerNodePlacementAdmission = {
  node: NodeWorkerSupervisorNodeProof;
  requirement: WorkerDevicePlacementRequirement;
};

export function createWorkerPlacementDispatchStartup(options: {
  placements: WorkerDispatchPlacementStore;
  environments: WorkerDispatchEnvironmentService;
  runActivationBarrier: WorkerActivationBarrier;
  onActivated?: (
    request: WorkerPlacementDispatchRequest,
    placement: WorkerActiveDispatchPlacement,
  ) => void;
  resolveGitAuthor?: (agentId: string) => { name?: string; email?: string } | undefined;
  resolveDevicePlacementRequirement?: WorkerDevicePlacementRequirementResolver;
  isCurrentNodePlacement?: WorkerNodePlacementAuthority;
  waitForDevice?: WorkerDeviceReconnectWait;
}) {
  const { environments, placements } = options;

  const resolvePlacementRequirement = (request: WorkerPlacementDispatchRequest) =>
    request.devicePlacement ??
    options.resolveDevicePlacementRequirement?.({
      sessionId: request.sessionId,
      sessionKey: request.sessionKey,
      agentId: request.agentId,
      executionMode: request.executionMode,
    });

  const validateDevicePlacement = async (request: WorkerPlacementDispatchRequest) => {
    if (!request.deviceId) {
      return;
    }
    const eligibility = await resolveDevicePlacementEligibility({
      environmentService: environments,
      deviceId: request.deviceId,
      requirement: await resolvePlacementRequirement(request),
      config: getRuntimeConfig(),
    });
    if (!eligibility.ok) {
      throw new DevicePlacementUnavailableError(
        request.deviceId,
        eligibility.error,
        eligibility.offline,
      );
    }
  };
  const readNodePlacement = async (request: WorkerPlacementDispatchRequest, deviceId: string) => {
    const requirement = await resolvePlacementRequirement(request);
    if (!requirement) {
      throw new Error("Node-backed cloud placement has no authoritative runtime requirement");
    }
    const eligibility = await resolveDevicePlacementEligibility({
      environmentService: environments,
      deviceId,
      requirement,
      config: getRuntimeConfig(),
    });
    return { eligibility, requirement: { ...requirement, consumesWorkerSlot: false } };
  };
  const requireNodePlacementEligibility = async (
    request: WorkerPlacementDispatchRequest,
    environment: Awaited<ReturnType<WorkerEnvironmentService["createWithRequest"]>>,
  ): Promise<WorkerNodePlacementAdmission | undefined> => {
    const deviceId = environment.nodeDeviceId;
    if (!deviceId) {
      return undefined;
    }
    const { eligibility, requirement } = await readNodePlacement(request, deviceId);
    if (!eligibility.ok) {
      throw new DevicePlacementUnavailableError(deviceId, eligibility.error);
    }
    return { node: eligibility.node, requirement };
  };
  const readmitReconnectedDevice = async (params: {
    request: WorkerPlacementDispatchRequest;
    lost: WorkerNodePlacementAdmission;
    signal?: AbortSignal;
    assertCurrent: () => void;
    error: unknown;
  }): Promise<WorkerNodePlacementAdmission> => {
    const { request, lost, error } = params;
    const deviceId = lost.node.nodeId;
    if (
      !options.waitForDevice ||
      request.deviceId !== deviceId ||
      options.isCurrentNodePlacement?.(lost.node, lost.requirement)
    ) {
      throw error;
    }
    params.assertCurrent();
    sessionLog.info(
      `Workspace copy interrupted; waiting for the device to reconnect sessionId=${request.sessionId}`,
    );
    for (;;) {
      const availability = await resolveDeviceWorkerAvailability(environments, deviceId);
      if (availability.unavailableReason === "unpaired") {
        throw new DevicePlacementUnavailableError(
          deviceId,
          deviceUnavailableText(deviceId, availability),
        );
      }
      try {
        await options.waitForDevice(deviceId, {
          sessionId: request.sessionId,
          signal: params.signal,
          assertCurrent: params.assertCurrent,
        });
      } catch (waitError) {
        if (isAbortError(params.signal?.reason)) {
          throw createAbortError("Setup was stopped while waiting for the device to reconnect.");
        }
        params.signal?.throwIfAborted();
        throw waitError;
      }
      const { eligibility, requirement } = await readNodePlacement(request, deviceId);
      params.assertCurrent();
      if (!eligibility.ok) {
        if (eligibility.offline) {
          continue;
        }
        throw new DevicePlacementUnavailableError(deviceId, eligibility.error);
      }
      const { node } = eligibility;
      if (
        node.connId === lost.node.connId ||
        node.pairingGeneration !== lost.node.pairingGeneration
      ) {
        throw error;
      }
      sessionLog.info(`Device reconnected; copying again sessionId=${request.sessionId}`);
      return { node, requirement };
    }
  };

  const bindPreparedPlacement = async (params: {
    request: WorkerPlacementDispatchRequest;
    placement: WorkerDispatchPlacement;
    intent: WorkerProviderPreparedIntent;
    assertCurrent: WorkerPlacementAuthorization;
    signal?: AbortSignal;
    markPhase?: (phase: string) => void;
    retainCredentialCleanup?: (revoke: () => Promise<void>) => void;
    onFallback: (placement: WorkerDispatchPlacement) => void;
  }) => {
    const preparation =
      params.intent.profileSnapshot.runtimePreparation ??
      params.intent.profileSnapshot.project?.preparation;
    if (!preparation) {
      return undefined;
    }
    const assertCurrent = composePlacementAuthorization(params.assertCurrent, () => {
      environments.assertPreparedIntentCurrent(params.request.profileId, params.intent);
    });
    assertCurrent();
    const expectedBuild = {
      bundleHash: preparation.artifacts.workerBundleHash,
      openclawVersion: preparation.artifacts.openclawVersion,
      protocolFeatures: preparation.artifacts.protocolFeatures,
    };
    let skippedDiagnostics = 0;
    const reportSkipped = (environmentId: string, reason: unknown) => {
      if (skippedDiagnostics++ < 16) {
        sessionLog.debug("Prepared worker skipped", {
          environmentId,
          reason: formatErrorMessage(reason).slice(0, 256),
        });
      }
    };
    for (const environment of environments.getPreparedCandidates(params.intent)) {
      if (
        params.request.reusePreparedSetup &&
        readWorkerProjectSnapshot(environment.profileSnapshot.project)?.baseCommit !==
          params.intent.profileSnapshot.project?.baseCommit
      ) {
        reportSkipped(environment.environmentId, "prepared setup commit differs");
        continue;
      }
      if (
        !environment.nodeDeviceId ||
        !environment.leaseId ||
        !environment.bootstrapReceipt ||
        !supportsCurrentWorkerLaunch(environment.bootstrapReceipt) ||
        !sameWorkerBuild(environment.bootstrapReceipt, expectedBuild)
      ) {
        reportSkipped(environment.environmentId, "worker launch identity or build is incompatible");
        continue;
      }
      let admittedNode: Awaited<ReturnType<typeof requireNodePlacementEligibility>>;
      try {
        admittedNode = await requireNodePlacementEligibility(params.request, environment);
      } catch (error) {
        assertCurrent();
        reportSkipped(environment.environmentId, error);
        continue;
      }
      assertCurrent();
      if (
        !admittedNode ||
        !options.isCurrentNodePlacement?.(admittedNode.node, admittedNode.requirement)
      ) {
        reportSkipped(environment.environmentId, "current node placement authority is unavailable");
        continue;
      }
      const { node, requirement } = admittedNode;
      const placement = await placements.bindPreparedEnvironment({
        sessionId: params.request.sessionId,
        sessionKey: params.request.sessionKey,
        agentId: params.request.agentId,
        executionMode: params.request.executionMode,
        expectedGeneration: params.placement.generation,
        environmentId: environment.environmentId,
        ownerEpoch: environment.ownerEpoch,
        providerId: params.intent.providerId,
        profileId: params.request.profileId,
        preparationKey: preparation.key,
        nodeDeviceId: environment.nodeDeviceId,
        leaseId: environment.leaseId,
        bundleHash: expectedBuild.bundleHash,
        assertCurrent: composePlacementAuthorization(assertCurrent, () => {
          if (!options.isCurrentNodePlacement?.(node, requirement)) {
            throw new Error("Prepared worker lost its current node authority before binding");
          }
        }),
      });
      if (placement) {
        try {
          environments.schedulePreparedRefill(environment.environmentId, params.intent);
        } catch {}
        const startedAt = performance.now();
        const refreshed =
          readWorkerProjectSnapshot(environment.profileSnapshot.project)?.baseCommit !==
          params.intent.profileSnapshot.project?.baseCommit;
        params.markPhase?.(refreshed ? "reserveRefresh" : "reserveExact");
        try {
          const assertClaimCurrent = () => {
            assertCurrent();
            const current = placements.get(params.request.sessionId);
            if (
              current?.state !== "provisioning" ||
              current.environmentId !== environment.environmentId ||
              current.generation !== placement.generation ||
              !options.isCurrentNodePlacement?.(node, requirement)
            ) {
              throw new Error("Prepared worker lost its claimed placement before refresh");
            }
          };
          const ready = await environments.refreshPreparedEnvironment({
            environmentId: environment.environmentId,
            ownerEpoch: environment.ownerEpoch,
            sessionId: params.request.sessionId,
            expectedGeneration: placement.generation,
            intent: params.intent,
            signal: params.signal,
            assertCurrent: assertClaimCurrent,
            readNativeCredential: params.request.readNativeCredential,
            retainCredentialCleanup: params.retainCredentialCleanup,
          });
          assertClaimCurrent();
          sessionLog.info("Prepared worker adopted", {
            mode: refreshed ? "refreshed" : "exact",
            elapsedMs: Math.round(performance.now() - startedAt),
          });
          return { placement, environment: ready, admittedNode };
        } catch (error) {
          params.assertCurrent();
          sessionLog.warn(
            `Prepared worker adoption failed; provisioning normally: ${boundedWorkerError(error)}`,
          );
          await placements.fail(
            {
              sessionId: params.request.sessionId,
              expectedGeneration: placement.generation,
              recoveryError: boundedWorkerError(error),
            },
            params.assertCurrent,
          );
          try {
            await environments.destroy(environment.environmentId);
          } catch (cleanupError) {
            sessionLog.warn(
              `Prepared worker cleanup deferred: ${boundedWorkerError(cleanupError)}`,
            );
          }
          params.assertCurrent();
          params.onFallback(
            await placements.startDispatch(
              {
                sessionId: params.request.sessionId,
                sessionKey: params.request.sessionKey,
                agentId: params.request.agentId,
                executionMode: params.request.executionMode,
              },
              { assertCurrent: params.assertCurrent },
            ),
          );
          return undefined;
        }
      } else {
        reportSkipped(environment.environmentId, "reserve binding was declined");
      }
    }
    return undefined;
  };

  const continueProvisionedDispatch = async (params: {
    request: WorkerPlacementDispatchRequest;
    placement: WorkerDispatchPlacement;
    environment: Awaited<ReturnType<WorkerEnvironmentService["createWithRequest"]>>;
    expectedEnvironmentId: string;
    workspace: WorkerSessionWorkspace;
    onTransition?: (placement: WorkerDispatchPlacement) => void;
    authorize?: WorkerPlacementAuthorization;
    signal?: AbortSignal;
    admittedNode?: WorkerNodePlacementAdmission;
    admittedIntent?: WorkerProviderPreparedIntent;
    markPhase?: (phase: string) => void;
    retainCredentialCleanup?: (revoke: () => Promise<void>) => void;
    waitForLostDevice?: boolean;
  }): Promise<WorkerActiveDispatchPlacement> => {
    if (params.placement.state !== "provisioning") {
      throw new Error("Worker dispatch continuation requires a provisioning placement");
    }
    const { request } = params;
    params.markPhase?.("attach");
    if (
      params.workspace.kind === "device-folder" &&
      (params.environment.nodeDeviceId !== params.workspace.deviceId ||
        request.deviceId !== params.workspace.deviceId)
    ) {
      throw new Error("Device folders require an OpenClaw worker on their original paired device");
    }
    params.signal?.throwIfAborted();
    const provisioned = requireProvisionedEnvironment(
      params.environment,
      params.expectedEnvironmentId,
      request.executionMode,
      environments,
    );
    let admittedNode =
      params.admittedNode ?? (await requireNodePlacementEligibility(request, params.environment));
    params.signal?.throwIfAborted();
    params.authorize?.();
    const assertRequestCurrent = () => {
      params.signal?.throwIfAborted();
      params.authorize?.();
    };
    let placement = await placements.transition(
      {
        sessionId: request.sessionId,
        from: "provisioning",
        to: "syncing",
        expectedGeneration: params.placement.generation,
        patch: {
          environmentId: provisioned.environmentId,
          workerBundleHash: provisioned.bundleHash,
        },
      },
      assertRequestCurrent,
    );
    reportPlacementTransition(params.onTransition, placement);
    params.signal?.throwIfAborted();
    const syncingPlacement = placement;
    const assertSyncingPlacement = () => {
      assertRequestCurrent();
      const current = placements.get(request.sessionId);
      if (
        current?.state !== "syncing" ||
        current.generation !== syncingPlacement.generation ||
        current.environmentId !== provisioned.environmentId ||
        current.turnClaim !== null
      ) {
        throw new Error("Worker workspace preparation lost its exact placement owner");
      }
    };
    const assertAttachmentCurrent = () => {
      assertSyncingPlacement();
      if (
        admittedNode &&
        !options.isCurrentNodePlacement?.(admittedNode.node, admittedNode.requirement)
      ) {
        throw new Error("Worker dispatch lost its current node authority before attachment");
      }
    };
    assertAttachmentCurrent();
    const credential = await environments.attachSession({
      environmentId: provisioned.environmentId,
      ownerEpoch: provisioned.ownerEpoch,
      sessionId: request.sessionId,
      assertCurrent: assertAttachmentCurrent,
      ...(params.environment.preparation
        ? {
            placementBinding: {
              sessionId: request.sessionId,
              sessionKey: request.sessionKey,
              agentId: request.agentId,
              executionMode: request.executionMode,
              generation: placement.generation,
              preparationKey: params.environment.preparation.key,
              assertCurrent: assertAttachmentCurrent,
            },
          }
        : {}),
    });
    params.signal?.throwIfAborted();
    params.authorize?.();
    const ownerEpoch = credential.ownerEpoch;
    let activated = false;
    let activationIndeterminate = false;
    let stoppingTunnel: Promise<void> | undefined;
    const stopAttemptTunnel = () => {
      stoppingTunnel ??= environments.stopTunnel(provisioned.environmentId, ownerEpoch);
      void stoppingTunnel.catch(() => undefined);
    };
    const settleAttemptTunnel = async (inactive: boolean) => {
      try {
        if (inactive && params.signal?.aborted) {
          await environments.stopTunnel(provisioned.environmentId, ownerEpoch);
        }
        await stoppingTunnel;
      } catch (error) {
        if (!(error instanceof WorkerTunnelOwnerDisconnectedError)) {
          throw error;
        }
      }
    };
    params.signal?.addEventListener("abort", stopAttemptTunnel, { once: true });
    try {
      params.markPhase?.("tunnel");
      const startTunnel = () =>
        environments.startTunnel({
          environmentId: provisioned.environmentId,
          ownerEpoch,
          authorize: assertAttachmentCurrent,
        });
      let tunnel = await startTunnel();
      params.signal?.throwIfAborted();
      params.authorize?.();
      const gitAuthor = options.resolveGitAuthor?.(request.agentId);
      const project = readWorkerProjectSnapshot(params.environment.profileSnapshot.project);
      const requireAttachedEnvironment = () => {
        params.signal?.throwIfAborted();
        const attachedEnvironment = environments.get(provisioned.environmentId);
        if (
          !attachedEnvironment ||
          attachedEnvironment.state !== "attached" ||
          attachedEnvironment.destroyRequestedAtMs !== null ||
          attachedEnvironment.ownerEpoch !== ownerEpoch ||
          attachedEnvironment.attachedSessionIds.length !== 1 ||
          attachedEnvironment.attachedSessionIds[0] !== request.sessionId ||
          attachedEnvironment.nodeDeviceId !== params.environment.nodeDeviceId
        ) {
          throw new Error("Worker dispatch lost its exact environment owner before activation");
        }
        return attachedEnvironment;
      };
      const assertSyncOwner = () => {
        assertAttachmentCurrent();
        requireAttachedEnvironment();
      };
      const profileAllowsSetup =
        requireWorkerProfile(params.environment.profileSnapshot.settings).runSetupScript !== false;
      const preparation = readWorkerProjectPreparation(params.environment.profileSnapshot.project);
      let lifecycleHomeDir: string | undefined;
      let assertPreparedBindingCurrent: (() => void) | undefined;
      let preparedRepository: Parameters<
        typeof syncSessionRepositoryWorkspace
      >[0]["preparedRepository"];
      if (preparation) {
        params.markPhase?.("bind");
        const prepared = await environments.bindPreparedWorkspace({
          environmentId: provisioned.environmentId,
          ownerEpoch,
          sessionId: request.sessionId,
          sessionKey: request.sessionKey,
          preparationKey: preparation.key,
          cacheKey: preparation.cacheKey,
          admittedIntent: params.admittedIntent,
          readNativeCredential: request.readNativeCredential,
          retainCredentialCleanup: params.retainCredentialCleanup,
          signal: params.signal,
          assertCurrent: assertSyncOwner,
        });
        assertSyncOwner();
        lifecycleHomeDir = prepared.homeDir;
        assertPreparedBindingCurrent = prepared.assertCurrent;
        if (project && "source" in project) {
          if (
            params.workspace.kind !== "repository" ||
            project.source.url !== params.workspace.repository.url
          ) {
            throw new Error("Prepared repository does not match this session's source");
          }
          preparedRepository = {
            baseCommit: project.baseCommit,
            workspaceDir: prepared.workspaceDir,
            sourceManifestRef: prepared.sourceManifestRef,
            preparedManifestRef: prepared.preparedManifestRef,
            ...(prepared.verifiedInitialState
              ? {
                  initialCheckpoint: {
                    environmentId: provisioned.environmentId,
                    ...(prepared.checkpointSnapshot
                      ? { snapshot: prepared.checkpointSnapshot }
                      : {}),
                  },
                }
              : {}),
          };
        }
      }
      const assertWorkspaceCurrent = () => {
        assertSyncOwner();
        assertPreparedBindingCurrent?.();
      };
      const syncWorkspace = async (
        source: WorkerWorkspaceSyncRequest["source"],
        author?: typeof gitAuthor,
      ) => {
        let reconnected = false;
        for (;;) {
          try {
            if (reconnected) {
              tunnel = await startTunnel();
            }
            const result = await tunnel.syncWorkspace({
              source,
              sessionId: request.sessionId,
              sessionKey: request.sessionKey,
              generation: syncingPlacement.generation,
              ...(author ? { gitAuthor: author } : {}),
              authorize: assertWorkspaceCurrent,
            });
            assertWorkspaceCurrent();
            return result;
          } catch (error) {
            if (!admittedNode || params.waitForLostDevice === false) {
              throw error;
            }
            admittedNode = await readmitReconnectedDevice({
              request,
              lost: admittedNode,
              signal: params.signal,
              assertCurrent: assertSyncingPlacement,
              error,
            });
            reconnected = true;
          }
        }
      };
      params.markPhase?.("repositoryStartup");
      const synced =
        params.workspace.kind === "device-folder"
          ? await syncWorkspace(params.workspace)
          : params.workspace.kind === "repository"
            ? await syncSessionRepositoryWorkspace({
                markPhase: params.markPhase,
                repository: params.workspace.repository,
                preparedRepository,
                readNativeCredential: request.readNativeCredential,
                retainCredentialCleanup: params.retainCredentialCleanup,
                tunnel,
                sessionId: request.sessionId,
                sessionKey: request.sessionKey,
                agentId: request.agentId,
                generation: placement.generation,
                gitAuthor,
                runSetupScript: request.runSetupScript,
                setupDisabled: !profileAllowsSetup,
                assertCurrent: assertWorkspaceCurrent,
              })
            : await syncWorkspace(
                {
                  kind: "local",
                  path: params.workspace.path,
                  ...(project ? { projectKey: project.key } : {}),
                },
                gitAuthor,
              );
      if (
        (params.workspace.kind === "device-folder") !==
        (synced.manifestRef === DEVICE_FOLDER_MANIFEST_REF)
      ) {
        throw new Error(
          "Workspace preparation returned a mismatched device-folder manifest marker",
        );
      }
      assertWorkspaceCurrent();
      const runProjectLifecycleCommand = environments.runProjectLifecycleCommand;
      if (preparation?.recipe && preparation.runSetupScript !== false && profileAllowsSetup) {
        params.markPhase?.("lifecycleCommands");
        await runWorkerProjectLifecycle({
          recipe: preparation.recipe,
          tunnel,
          workspaceDir: synced.remoteWorkspaceDir,
          homeDir: lifecycleHomeDir,
          runSetupCommand: runProjectLifecycleCommand
            ? (command) =>
                runProjectLifecycleCommand(provisioned.environmentId, ownerEpoch, command)
            : undefined,
          postCreate: params.environment.lastActivatedAtMs === null,
          assertCurrent: assertWorkspaceCurrent,
          signal: params.signal,
        });
      }
      params.markPhase?.("activation");
      const assertActivationCurrent = () => {
        assertRequestCurrent();
        requireAttachedEnvironment();
        if (
          admittedNode &&
          !options.isCurrentNodePlacement?.(admittedNode.node, admittedNode.requirement)
        ) {
          throw new Error(
            "Worker dispatch lost its current node connection, pairing generation, or command authorization before activation",
          );
        }
      };
      placement = await placements.transition(
        {
          sessionId: request.sessionId,
          from: "syncing",
          to: "starting",
          expectedGeneration: placement.generation,
          patch: {
            workspaceBaseManifestRef: synced.manifestRef,
            remoteWorkspaceDir: synced.remoteWorkspaceDir,
          },
        },
        assertActivationCurrent,
      );
      reportPlacementTransition(params.onTransition, placement);
      const startingPlacement = placement;
      const activate = async (
        assertLifecycleCurrent?: () => void,
      ): Promise<WorkerActiveDispatchPlacement> => {
        const active = await placements.transition(
          {
            sessionId: request.sessionId,
            from: "starting",
            to: "active",
            expectedGeneration: startingPlacement.generation,
            patch: { activeOwnerEpoch: ownerEpoch },
            ...(workerWorkspaceDurabilitySchema
              .optional()
              .parse(params.environment.profileSnapshot.workspaceDurability)?.mode ===
              "retained-disk" && params.workspace.kind === "repository"
              ? { repositoryDiskWorkspaceId: params.workspace.repository.workspaceId }
              : {}),
          },
          () => {
            assertActivationCurrent();
            assertLifecycleCurrent?.();
          },
        );
        if (active.state !== "active") {
          throw new Error("Worker dispatch activation did not produce an active placement");
        }
        activated = true;
        params.signal?.removeEventListener("abort", stopAttemptTunnel);
        reportPlacementTransition(params.onTransition, active);
        return active;
      };
      const activePlacement = await options.runActivationBarrier({
        sessionId: request.sessionId,
        sessionKey: request.sessionKey,
        agentId: request.agentId,
        executionMode: request.executionMode,
        authorize: params.authorize,
        signal: params.signal,
        activate,
      });
      try {
        options.onActivated?.(request, activePlacement);
      } catch {}
      try {
        if (!params.environment.retention) {
          environments.schedulePreparedRefill(provisioned.environmentId);
        }
      } catch {}
      return activePlacement;
    } catch (error) {
      activationIndeterminate = error instanceof AcceptedWorkspacePublicationIndeterminateError;
      throw error;
    } finally {
      params.markPhase?.("cleanup");
      params.signal?.removeEventListener("abort", stopAttemptTunnel);
      await settleAttemptTunnel(!activated && !activationIndeterminate);
    }
  };

  return {
    bindPreparedPlacement,
    validateDevicePlacement,
    continueProvisionedDispatch,
  };
}
