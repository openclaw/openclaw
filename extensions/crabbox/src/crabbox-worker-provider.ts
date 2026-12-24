import { isDeepStrictEqual } from "node:util";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  WorkerProviderError,
  type WorkerProfile,
  type WorkerProvider,
  type WorkerResourceReceipt,
} from "openclaw/plugin-sdk/plugin-entry";
import type { LeaseCommandContext } from "./crabbox-worker-command.js";
import { createCrabboxHeartbeatManager } from "./crabbox-worker-heartbeat.js";
import type { ParsedInspect } from "./crabbox-worker-inspect.js";
import { createCrabboxWorkerLeaseLifecycle } from "./crabbox-worker-lease-lifecycle.js";
import { prepareCrabboxCaptureLifetime } from "./crabbox-worker-lifetime.js";
import { createCrabboxMachineOptionsResolver } from "./crabbox-worker-machine-options.js";
import { collectCrabboxNodeEnrollmentEvidence } from "./crabbox-worker-node-enrollment-diagnostics.js";
import {
  createCrabboxInspectedEnrollmentSetup,
  createCrabboxNodeEnrollmentSetup,
  type CrabboxWorkerNodeEnrollment,
} from "./crabbox-worker-node-enrollment.js";
import { createCrabboxNodeResumer } from "./crabbox-worker-node-resume.js";
import {
  assertAwsWorkerHasNoInstanceProfile,
  assertHetznerDesktopHasManagedCoordinator,
} from "./crabbox-worker-preflight.js";
import {
  CRABBOX_WORKER_PROVIDER_ID,
  operationLeaseId,
  operationSlug,
  parseCrabboxProfile,
  parseCrabboxCleanupProfile,
  resolveCrabboxProvisionProfile,
  resolveCrabboxPreparationTarget,
  resolveCrabboxPreparedIdleTimeoutMs,
  supportsCrabboxProjectPreparation,
  supportsResolvedCrabboxProjectPreparation,
} from "./crabbox-worker-profile.js";
import {
  createCrabboxPreparedProjectRefresh,
  prepareCrabboxProjectFiles,
  prepareCrabboxWorkerRuntime,
} from "./crabbox-worker-project.js";
import { createCrabboxWorkerBinaryResolver } from "./crabbox-worker-provider-binary.js";
import {
  confirmedWarmupLifetime,
  createCrabboxProvisionAuthority,
  failProvisionAfterCleanup,
  inspectWithContext,
  isNonRunnableState,
  prepareProvisionDesktop,
  remainingProvisionTimeout,
  runProvisionSetup,
  waitForProvisionReady,
} from "./crabbox-worker-provision-commands.js";
import { assertCrabboxResourceReceipt } from "./crabbox-worker-resource-receipt.js";
import {
  assertCrabboxRetentionSupport,
  prepareCrabboxRetention,
} from "./crabbox-worker-retention.js";
import {
  assertCrabboxSetupEgressTarget,
  createCrabboxSetupCommandRunner,
} from "./crabbox-worker-setup-egress.js";
import {
  createCrabboxSnapshotActions,
  resolveCrabboxCheckpointBinaries,
  type CrabboxSnapshotActions,
} from "./crabbox-worker-snapshot-actions.js";
import { createCrabboxWorkerTeardown } from "./crabbox-worker-teardown.js";
import {
  countCrabboxProvisionSetupPhases,
  CRABBOX_DESKTOP_WARMUP_TIMEOUT_MS,
  CRABBOX_PROJECT_PREPARATION_TIMEOUT_MS,
  CRABBOX_SETUP_TIMEOUT_MS,
  CRABBOX_WARMUP_TIMEOUT_MS,
  resolveCrabboxDestroyTimeoutMs,
  resolveCrabboxLifecycleTimeoutMs,
  resolveCrabboxNodeEnrollmentTimeoutMs,
  resolveCrabboxProvisionBaseTimeoutMs,
  resolveCrabboxProvisionCallTimeoutMs,
  resolveCrabboxWarmImageCaptureTimeoutMs,
} from "./crabbox-worker-timeouts.js";
import { loadCrabboxWorkerWallpaperBase64 } from "./crabbox-worker-wallpaper.js";
import type { CrabboxWarmImagePolicy } from "./crabbox-worker-warm-image-policy.js";
import type { CrabboxState } from "./crabbox-worker-warm-image-store.js";
import { createCrabboxWarmImageManager } from "./crabbox-worker-warm-image.js";

type CrabboxWorkerProviderDependencies = {
  openclawRoot?: string;
  wallpaperPath: string;
  state: CrabboxState;
  warn?: (message: string) => void;
  info?: (message: string) => void;
  warmImagePolicy?: CrabboxWarmImagePolicy;
};

export function createCrabboxWorkerProvider(
  dependencies: CrabboxWorkerProviderDependencies,
): WorkerProvider & { dispose: () => Promise<void>; images: CrabboxSnapshotActions } {
  const wallpaperBase64 = loadCrabboxWorkerWallpaperBase64(dependencies.wallpaperPath);
  const warn = dependencies.warn ?? (() => {});
  const openclawRoot = dependencies.openclawRoot ?? process.cwd();
  const heartbeats = createCrabboxHeartbeatManager({
    warn,
  });
  const providerAbort = new AbortController();
  const binaryResolver = createCrabboxWorkerBinaryResolver({
    openclawRoot,
    signal: providerAbort.signal,
    warn,
  });
  const resolveBinary = binaryResolver.resolve;
  const machineOptions = createCrabboxMachineOptionsResolver({
    resolveBinary: async (...args) => (await resolveBinary(...args)).binary,
    warn,
  });
  const activeProvisions = new Set<{ leaseId: string }>();
  const warmImages = createCrabboxWarmImageManager({
    isLeaseActive: (leaseId) => {
      for (const owner of activeProvisions) {
        if (owner.leaseId === leaseId) {
          return true;
        }
      }
      return false;
    },
    state: dependencies.state,
    warn,
    info: dependencies.info,
    policy: dependencies.warmImagePolicy,
    prepareCapture: async (context) => {
      heartbeats.start({ ...context.profile, ...context });
      await prepareCrabboxCaptureLifetime(context, {
        observe: (inspected) =>
          heartbeats.start({
            ...context.profile,
            ...context,
            lifetime: inspected.lifetime,
          }),
      });
    },
  });
  let maintenanceInFlight: Promise<void> | undefined;
  const resolveMaintenanceBinaries = (
    profiles: readonly Parameters<typeof parseCrabboxProfile>[0][],
    signal: AbortSignal,
  ) =>
    resolveCrabboxCheckpointBinaries({
      profiles,
      signal,
      resolveBinary: async (...args) => (await resolveBinary(...args)).binary,
      warn,
    });
  const snapshots = createCrabboxSnapshotActions({
    manager: warmImages,
    signal: providerAbort.signal,
    resolveBinaries: resolveMaintenanceBinaries,
  });
  const leaseLifecycle = createCrabboxWorkerLeaseLifecycle({
    resolveBinary,
    heartbeats,
    signal: providerAbort.signal,
  });
  const { resolveLeaseContext } = leaseLifecycle;

  const { stopLease, destroy } = createCrabboxWorkerTeardown({
    heartbeats,
    warmImages,
    providerSignal: providerAbort.signal,
    warn,
    resolveLeaseContext,
  });

  const resolveAllocation: WorkerProvider["resolveAllocation"] = async (_profile, operationId) => ({
    leaseId: operationLeaseId(operationId),
    sharedHost: false,
  });

  const prepareProvision: NonNullable<WorkerProvider["prepareProvision"]> = async (
    profile: WorkerProfile,
    operationId: string,
    options: Parameters<WorkerProvider["provision"]>[2],
  ) => {
    const { signal, assertCurrent } = createCrabboxProvisionAuthority(options);
    const executionMode: unknown = options?.executionMode;
    if (
      executionMode !== undefined &&
      executionMode !== "worker-turn" &&
      executionMode !== "remote-exec"
    ) {
      throw new WorkerProviderError("Crabbox execution mode is unsupported");
    }
    const { profile: parsed } = resolveCrabboxProvisionProfile(
      profile,
      options?.machineClass,
      options?.os,
    );
    const retention = options?.retention && prepareCrabboxRetention(parsed, options.retention);
    const receiptRequired = parsed.provider === "azure-sandbox";
    const recordResourceReceipt = options?.recordResourceReceipt;
    if (receiptRequired && !recordResourceReceipt) {
      throw new WorkerProviderError(
        "Crabbox Azure Sandbox requires Gateway resource receipt persistence",
      );
    }
    if (
      options?.resourceReceipt &&
      (!receiptRequired || options.resourceReceipt.identity.provider !== parsed.provider)
    ) {
      throw new Error("Crabbox resource receipt does not match the selected provider");
    }
    let resourceReceipt: WorkerResourceReceipt | undefined = options?.resourceReceipt;
    const stopProvisionLease = (context: LeaseCommandContext) =>
      stopLease({ ...context, resourceReceipt, assertCurrent });
    const nodeRuntimeIdentity = options?.nodeRuntimeIdentity;
    if (parsed.warmImage && !nodeRuntimeIdentity) {
      throw new WorkerProviderError("Crabbox warm images require a prepared node runtime identity");
    }
    const warmupTimeoutMs = parsed.desktop
      ? CRABBOX_DESKTOP_WARMUP_TIMEOUT_MS
      : CRABBOX_WARMUP_TIMEOUT_MS;
    const protectedSetup = Object.keys(parsed.setupSecrets ?? {}).length > 0;
    const project = supportsResolvedCrabboxProjectPreparation(parsed)
      ? options?.project
      : undefined;
    if (options?.project?.preparation && !project) {
      throw new WorkerProviderError(
        "Crabbox prepared workers require warm images, protected setup, or a configured Linux Sandbox disk",
      );
    }
    const preparationSignal = AbortSignal.any([
      providerAbort.signal,
      ...(signal ? [signal] : []),
      ...(project?.signal ? [project.signal] : []),
    ]);
    const allocation = await resolveAllocation(profile, operationId);
    signal?.throwIfAborted();
    const { binary } = await resolveBinary(parsed.binary, preparationSignal);
    preparationSignal.throwIfAborted();
    if (retention) {
      await assertCrabboxRetentionSupport({ binary, signal: preparationSignal });
      assertCurrent();
    }
    if (protectedSetup) {
      assertCrabboxSetupEgressTarget({
        target: parsed.target,
        projectPrepared: project ? Boolean(project.preparation) : undefined,
      });
    }
    const deadline = performance.now() + resolveCrabboxProvisionBaseTimeoutMs(parsed);
    const nodeBootstrapTimeoutMs = resolveCrabboxNodeEnrollmentTimeoutMs(
      options?.nodeBootstrapTimeoutMs,
    );
    const setupDeadline =
      deadline +
      countCrabboxProvisionSetupPhases(parsed) * CRABBOX_SETUP_TIMEOUT_MS +
      2 * nodeBootstrapTimeoutMs +
      (project
        ? CRABBOX_PROJECT_PREPARATION_TIMEOUT_MS +
          resolveCrabboxWarmImageCaptureTimeoutMs(parsed.provider)
        : 0);
    const context = {
      ...warmImages.startContext(binary, parsed.provider, options, Boolean(project)),
      ...(retention ? { retention } : {}),
    };
    const leaseId = allocation.leaseId;
    if (parsed.desktop && parsed.provider === "hetzner") {
      await assertHetznerDesktopHasManagedCoordinator({ binary, signal });
    }
    if (parsed.provider === "aws") {
      await assertAwsWorkerHasNoInstanceProfile({ binary, signal });
    }

    const provision = async () => {
      assertCurrent();
      if (resourceReceipt) {
        const observed = await inspectWithContext({
          ...context,
          id: leaseId,
          resourceReceipt,
          signal: preparationSignal,
        });
        assertCurrent();
        assertCrabboxResourceReceipt(resourceReceipt, observed?.resourceReceipt);
        if (retention && observed) {
          await waitForProvisionReady({
            ...context,
            deadline,
            inspect: observed,
            resourceReceipt,
            profile: parsed,
            stopLease: stopProvisionLease,
            signal: preparationSignal,
            assertCurrent,
          });
          assertCurrent();
        }
      }
      const priorAllocation =
        project?.preparation || (!project && parsed.warmImage)
          ? await warmImages.lookupLease(leaseId)
          : undefined;
      const preparedReplay = priorAllocation && priorAllocation.phase !== "enrolled";
      const allocationChoice = await warmImages.allocate({
        ...context,
        id: leaseId,
        profile: parsed,
        profileId: options?.profileId,
        nodeRuntimeIdentity,
        ...(project
          ? { projectKey: project.key, projectLabel: project.label, projectRoot: project.root }
          : {}),
        ...(project?.preparation ? { preparation: project.preparation } : {}),
        assertCurrent,
        signal: preparationSignal,
        slug: operationSlug(operationId),
        timeoutMs: () => remainingProvisionTimeout(deadline, warmupTimeoutMs),
      });
      let provisioned = false;
      try {
        let inspected: ParsedInspect | undefined;
        try {
          inspected = await inspectWithContext({
            ...context,
            id: leaseId,
            timeoutMs: remainingProvisionTimeout(
              deadline,
              resolveCrabboxLifecycleTimeoutMs(parsed.provider),
            ),
            waitForReady: parsed.provider === "machine0",
            signal: preparationSignal,
          });
          signal?.throwIfAborted();
        } catch (error) {
          signal?.throwIfAborted();
          if (receiptRequired) {
            throw new Error(
              `Crabbox resource qualification failed; allocation preserved: ${coerceErrorMessage(error)}`,
              { cause: error },
            );
          }
          if (error instanceof WorkerProviderError) {
            return await failProvisionAfterCleanup(
              { ...context, id: leaseId, stopLease: stopProvisionLease },
              error,
            );
          }
          throw error;
        }
        if (!inspected) {
          throw new Error("Crabbox warmup lease was not found during inspection");
        }
        if (receiptRequired) {
          const observed = inspected.resourceReceipt;
          if (!observed || !recordResourceReceipt) {
            throw new Error("Crabbox allocation has no qualified resource receipt");
          }
          if (resourceReceipt) {
            assertCrabboxResourceReceipt(resourceReceipt, observed);
          }
          await recordResourceReceipt(observed);
          assertCurrent();
          resourceReceipt = observed;
        }
        if (!retention) {
          assertCurrent();
          heartbeats.start({
            binary,
            id: leaseId,
            provider: parsed.provider,
            heartbeatIntervalMs: parsed.heartbeatIntervalMs,
            heartbeatTimeoutMs: parsed.heartbeatTimeoutMs,
            idleTimeout: parsed.idleTimeout,
            lifetime: confirmedWarmupLifetime(
              inspected.lifetime,
              parsed,
              allocationChoice.warmupPolicyNotice,
            ),
          });
        }
        const inspectedParams = {
          ...context,
          deadline,
          inspect: inspected,
          resourceReceipt,
          profile: parsed,
          stopLease: stopProvisionLease,
          signal: preparationSignal,
          assertCurrent,
        };
        if (!retention && isNonRunnableState(inspected.state)) {
          return await failProvisionAfterCleanup(
            { ...inspectedParams, id: leaseId },
            new WorkerProviderError(
              `Crabbox warmup lease entered a terminal state${inspected.failureError ? `: ${inspected.failureError}` : ""}`,
            ),
          );
        }
        if (inspected.ready !== true) {
          context.reportStartupPhase("booting");
        }
        inspectedParams.inspect = await waitForProvisionReady(inspectedParams);
        inspectedParams.deadline = setupDeadline;
        if (parsed.setup && allocationChoice.kind !== "checkpoint") {
          await runProvisionSetup({
            ...inspectedParams,
            phase: "profile setup",
            setup: parsed.setup,
          });
          inspectedParams.inspect = await waitForProvisionReady({
            ...inspectedParams,
            refresh: true,
          });
        }
        const desktop = await prepareProvisionDesktop({
          ...inspectedParams,
          wallpaperBase64,
          prepareBeforeEnrollment: Boolean(project),
        });
        if (project?.preparation && (await warmImages.lookupLease(leaseId))?.phase === "enrolled") {
          try {
            await prepareCrabboxProjectFiles({
              ...context,
              id: leaseId,
              project,
              inspectPrepared: true,
              signal: preparationSignal,
              timeoutMs: () => remainingProvisionTimeout(setupDeadline, CRABBOX_SETUP_TIMEOUT_MS),
            });
          } catch (error) {
            preparationSignal.throwIfAborted();
            return await failProvisionAfterCleanup(
              { ...context, id: leaseId, stopLease: stopProvisionLease },
              error,
            );
          }
        }
        let completedWorkspace = false;
        const overlap = Boolean(
          project &&
          !preparedReplay &&
          (await warmImages.canRefreshDuringEnrollment(leaseId, project.baseCommit)),
        );
        const inspectBeforeEnrollment = Boolean(
          project?.inspectPreparedWorkspace &&
          !preparedReplay &&
          !overlap &&
          (await warmImages.canRefreshDuringEnrollment(leaseId, project.baseCommit, true)),
        );
        const preparationAbort = new AbortController();
        const workSignal = overlap
          ? AbortSignal.any([preparationSignal, preparationAbort.signal])
          : preparationSignal;
        let runtimePrepared = false;
        let runtimeSetupFailed = false;
        const prepareRuntime = async (retainedRuntimeDigests?: readonly string[]) => {
          const plan = await prepareCrabboxWorkerRuntime({
            context: { ...inspectedParams, signal: workSignal },
            deferCleanup: overlap,
            retainedRuntimeDigests,
            prepareNodeRuntime: options?.prepareNodeRuntime,
            leaseId,
            preparationSignal: workSignal,
            assertCurrent,
            onSetupFailure: () => {
              runtimeSetupFailed = true;
            },
          });
          return {
            timeoutMs: plan.timeoutMs,
            run: async (scrubScript?: string) => {
              await plan.run(scrubScript);
              runtimePrepared = true;
              assertCurrent();
            },
          };
        };
        const prepareProject = async (): Promise<void> => {
          if (project && (await warmImages.lookupLease(leaseId))?.phase !== "enrolled") {
            context.reportStartupPhase("preparing-repository");
            let captured: boolean | "source-running";
            try {
              const projectStarted = performance.now();
              const preparedProject = completedWorkspace
                ? undefined
                : await prepareCrabboxProjectFiles({
                    ...context,
                    id: leaseId,
                    project,
                    signal: workSignal,
                    timeoutMs: () =>
                      remainingProvisionTimeout(setupDeadline, CRABBOX_SETUP_TIMEOUT_MS),
                    recordRecipePreparation: (metadata) =>
                      warmImages.noteRecipePreparation(leaseId, metadata, () => {
                        workSignal.throwIfAborted();
                        assertCurrent();
                      }),
                    setupSecrets: parsed.setupSecrets,
                    assertCurrent,
                  });
              dependencies.info?.(
                `Crabbox project preparation ${leaseId} ${Math.round(performance.now() - projectStarted)}ms`,
              );
              assertCurrent();
              await warmImages.markPrepared(
                leaseId,
                project.baseCommit,
                () => {
                  workSignal.throwIfAborted();
                  assertCurrent();
                },
                preparedProject,
              );
              captured =
                overlap ||
                completedWorkspace ||
                !parsed.warmImage ||
                preparedProject?.captureSkipped
                  ? false
                  : await warmImages.capture(
                      {
                        ...context,
                        id: leaseId,
                        profile: parsed,
                        signal: workSignal,
                        assertCurrent,
                        projectCaptureRequired:
                          preparedProject?.captureRequired || preparedReplay ? true : undefined,
                        projectCaptureReplay: preparedReplay ? true : undefined,
                        ...(allocationChoice.kind === "checkpoint"
                          ? { forkedCheckpointId: allocationChoice.checkpointId }
                          : {}),
                      },
                      prepareRuntime,
                    );
            } catch (error) {
              signal?.throwIfAborted();
              assertCurrent();
              if (overlap || runtimeSetupFailed) {
                throw error;
              }
              return await failProvisionAfterCleanup(
                { ...context, id: leaseId, stopLease: stopProvisionLease },
                error,
              );
            }
            if (captured === true) {
              inspectedParams.inspect = await waitForProvisionReady({
                ...inspectedParams,
                refresh: true,
              });
            }
          }
        };
        const enrollNode = async (inspectWorkspace = false) => {
          signal?.throwIfAborted();
          const beginNodeEnrollment = options?.beginNodeEnrollment;
          if (!beginNodeEnrollment) {
            if (overlap) {
              throw new Error("Crabbox worker node enrollment is unavailable");
            }
            return await failProvisionAfterCleanup(
              { ...inspectedParams, id: leaseId },
              new Error("Crabbox worker node enrollment is unavailable"),
            );
          }
          let enrollment: CrabboxWorkerNodeEnrollment;
          try {
            const fork =
              allocationChoice.kind === "checkpoint"
                ? await warmImages.checkpointRuntimes(allocationChoice.checkpointId)
                : undefined;
            if (
              options?.prepareNodeRuntime &&
              !runtimePrepared &&
              !project &&
              !priorAllocation &&
              fork?.retained?.length &&
              !isDeepStrictEqual(fork.identity, nodeRuntimeIdentity)
            ) {
              await (await prepareRuntime(fork.retained)).run();
            }
            workSignal.throwIfAborted();
            context.reportStartupPhase(inspectWorkspace ? "preparing-repository" : "enrolling");
            enrollment = await beginNodeEnrollment();
            signal?.throwIfAborted();
          } catch (error) {
            signal?.throwIfAborted();
            if (overlap || runtimeSetupFailed) {
              throw error;
            }
            if (error instanceof Error && error.name === "AbortError") {
              throw error;
            }
            return await failProvisionAfterCleanup({ ...inspectedParams, id: leaseId }, error);
          }
          const nodeEnrollmentSetup = createCrabboxNodeEnrollmentSetup({
            enrollment,
            desktop: parsed.desktop,
            desktopSetup: project ? undefined : desktop?.setup,
            target: parsed.target,
            leaseId,
          });
          const enrollmentSignal = enrollment.signal
            ? AbortSignal.any([workSignal, enrollment.signal])
            : workSignal;
          const enrollmentStarted = performance.now();
          const runEnrollment = (setup: string, commandSignal = enrollmentSignal) =>
            runProvisionSetup({
              ...inspectedParams,
              phase: "node enrollment setup",
              deferCleanup: overlap || inspectWorkspace,
              signal: commandSignal,
              setup,
              timeoutMs:
                resolveCrabboxNodeEnrollmentTimeoutMs(enrollment.bootstrapTimeoutMs) +
                (desktop && !project ? CRABBOX_SETUP_TIMEOUT_MS : 0),
              forwardedEnv: nodeEnrollmentSetup.forwardedEnv,
            });
          if (inspectWorkspace && project?.inspectPreparedWorkspace) {
            try {
              completedWorkspace =
                (await project.inspectPreparedWorkspace({
                  runScript: (inspection, inspectionSignal) =>
                    runEnrollment(
                      createCrabboxInspectedEnrollmentSetup({
                        inspection,
                        baseCommit: project.baseCommit,
                        enrollment: nodeEnrollmentSetup,
                      }),
                      AbortSignal.any([enrollmentSignal, inspectionSignal]),
                    ),
                  recordRecipePreparation: (metadata) =>
                    warmImages.noteRecipePreparation(leaseId, metadata, () => {
                      preparationSignal.throwIfAborted();
                      assertCurrent();
                    }),
                })) !== false;
            } catch (error) {
              enrollmentSignal.throwIfAborted();
              return await failProvisionAfterCleanup({ ...inspectedParams, id: leaseId }, error);
            }
          } else {
            await runEnrollment(nodeEnrollmentSetup.command);
          }
          dependencies.info?.(
            `Crabbox node enrollment setup ${leaseId} ${Math.round(performance.now() - enrollmentStarted)}ms`,
          );
          return { enrollment, enrollmentSignal };
        };
        let enrolled: Awaited<ReturnType<typeof enrollNode>> | undefined;
        if (inspectBeforeEnrollment) {
          const inspectedEnrollment = await enrollNode(true);
          if (completedWorkspace) {
            enrolled = inspectedEnrollment;
          }
        }
        if (overlap) {
          const cancelSibling = (error: unknown): never => {
            preparationAbort.abort(error);
            throw error;
          };
          const [prepared, node] = await Promise.allSettled([
            prepareProject().catch(cancelSibling),
            enrollNode().catch(cancelSibling),
          ]);
          signal?.throwIfAborted();
          assertCurrent();
          if (prepared.status === "rejected") {
            return await failProvisionAfterCleanup(
              { ...inspectedParams, id: leaseId },
              prepared.reason,
            );
          }
          if (node.status === "rejected") {
            return await failProvisionAfterCleanup(
              { ...inspectedParams, id: leaseId },
              node.reason,
            );
          }
          enrolled = node.value;
        } else {
          await prepareProject();
          enrolled ??= await enrollNode();
        }
        const { enrollment, enrollmentSignal } = enrolled;
        context.reportStartupPhase("starting");
        let deviceId: string;
        try {
          deviceId = await enrollment.waitForDeviceId();
          signal?.throwIfAborted();
        } catch (error) {
          signal?.throwIfAborted();
          if (enrollment.signal?.aborted) {
            throw error;
          }
          const leaseContext = { ...inspectedParams, id: leaseId };
          const evidence = await collectCrabboxNodeEnrollmentEvidence({
            ...leaseContext,
            target: parsed.target,
            signal: enrollmentSignal,
          });
          signal?.throwIfAborted();
          enrollment.signal?.throwIfAborted();
          const message = error instanceof Error ? error.message : "Worker node enrollment failed";
          return await failProvisionAfterCleanup(
            leaseContext,
            new Error(`${message}; ${evidence}`, { cause: error }),
          );
        }
        if (parsed.warmImage) {
          await warmImages.markEnrolled(leaseId, () => {
            signal?.throwIfAborted();
            enrollment.signal?.throwIfAborted();
          });
          signal?.throwIfAborted();
          enrollment.signal?.throwIfAborted();
        }
        provisioned = true;
        return {
          ...allocation,
          ...(resourceReceipt ? { resourceReceipt } : {}),
          node: { deviceId },
          ...(desktop ? { desktop: desktop.endpoint } : {}),
        };
      } finally {
        if (!provisioned) {
          await heartbeats.stop(leaseId);
        }
      }
    };
    return async () => {
      const owner = { leaseId };
      activeProvisions.add(owner);
      try {
        return await provision();
      } finally {
        activeProvisions.delete(owner);
      }
    };
  };

  return {
    id: CRABBOX_WORKER_PROVIDER_ID,
    supportsResourceReceipts: true,
    resolveDisplayId: (profile) => parseCrabboxProfile(profile).provider,
    resolveExecMemoryBoundary: (profile) =>
      parseCrabboxProfile(profile).provider === "azure-sandbox" ? "sandbox" : undefined,
    allowsDesktopResize: true,
    async dispose() {
      providerAbort.abort();
      await Promise.all([
        heartbeats.dispose(),
        maintenanceInFlight?.catch(() => {}),
        snapshots.settle(),
        binaryResolver.settle(),
      ]);
    },
    images: snapshots.images,
    resolvePreparedRepositorySnapshot: (leaseId, baseCommit) => {
      providerAbort.signal.throwIfAborted();
      return warmImages.resolvePreparedRepositorySnapshot(leaseId, baseCommit);
    },
    listPreparedRepositorySnapshots: () => {
      providerAbort.signal.throwIfAborted();
      return warmImages.listPreparedRepositorySnapshots();
    },
    maintain(context) {
      context.assertCurrent();
      providerAbort.signal.throwIfAborted();
      return (maintenanceInFlight ??= Promise.resolve()
        .then(async () => {
          const signal = AbortSignal.any([context.signal, providerAbort.signal]);
          const assertCurrent = () => {
            signal.throwIfAborted();
            context.assertCurrent();
          };
          assertCurrent();
          const resolvedBinaries = await resolveMaintenanceBinaries(context.profiles, signal);
          assertCurrent();
          await warmImages.maintain({
            binaries: resolvedBinaries,
            signal,
            assertCurrent,
          });
        })
        .finally(() => {
          maintenanceInFlight = undefined;
        }));
    },
    ...machineOptions,
    supportedExecutionModes: ["worker-turn", "remote-exec"],
    supportsCleanupAcceptance: true,
    provisionBeforeInstallation: true,
    requiresNodeEnrollment: true,
    resolveNodeRuntimeTarget: (profile, machineClass, os) => {
      const { profile: parsed } = resolveCrabboxProvisionProfile(profile, machineClass, os);
      return {
        platform:
          parsed.target === "macos"
            ? "darwin"
            : parsed.target === "windows/normal"
              ? "win32"
              : "linux",
      };
    },
    resumeNode: createCrabboxNodeResumer({ resolveBinary, signal: providerAbort.signal }),
    supportsProjectPreparation: supportsCrabboxProjectPreparation,
    resolvePreparedIdleTimeoutMs: resolveCrabboxPreparedIdleTimeoutMs,
    resolvePreparationTarget: resolveCrabboxPreparationTarget,
    runSetupCommand: createCrabboxSetupCommandRunner({
      resolveBinary: async (...args) => (await resolveBinary(...args)).binary,
    }),
    refreshPreparedProject: createCrabboxPreparedProjectRefresh({
      signal: providerAbort.signal,
      resolveLeaseContext,
    }),
    notePreparedDemand: async (lease, preparation) =>
      await warmImages.notePreparedDemand(lease.leaseId, preparation),
    resolveAllocation,
    resolveProvisionTimeoutMs(profile, options) {
      return resolveCrabboxProvisionCallTimeoutMs(
        parseCrabboxProfile(profile),
        options?.nodeBootstrapTimeoutMs,
      );
    },
    resolveDestroyTimeoutMs(profile) {
      return resolveCrabboxDestroyTimeoutMs(parseCrabboxCleanupProfile(profile));
    },
    prepareProvision,
    async provision(...args) {
      return await (
        await prepareProvision(...args)
      )();
    },
    inspect: leaseLifecycle.inspect,
    setRetainedState: leaseLifecycle.setRetainedState,
    destroy,
  };
}
