import { ScheduledTaskAutoStartRecoveryError } from "../../daemon/schtasks-update-recovery.js";
import type { PackageUpdateTransaction } from "../../infra/package-update-swap-contract.js";
import type { UpdateStateSchemaVersion } from "../../infra/update-candidate-state.js";
import { assertUpdateDatabaseEngineContexts } from "../../infra/update-database-engine-admission.js";
import { canResolveRegistryVersionForPackageTarget } from "../../infra/update-global.js";
import { reportUpdateStepCompletion } from "../../infra/update-runner-command.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import type { OpenClawSchemaVersions } from "../../state/openclaw-schema-versions.js";
import {
  admitNodeOnlyTrialRetirement,
  retireNodeOnlyPendingTrial,
} from "../../update/installation-identity.js";
import type { Trial } from "../../update/store.js";
import { assertReadableGitMetadata } from "./schema-preflight.js";
import { normalizeTag, readPackageVersion, UpdatePreMutationError } from "./shared.js";
import { assertWindowsPackageActivationBudget } from "./update-command-activation.js";
import {
  admitUpdateCandidateDatabaseMetadata,
  assertUpdateCandidateExecutor,
  assertUpdateCandidateSteps,
  createUpdateDatabaseFamilyAdmission,
  preflightUpdateCandidatePlugins,
  validateUpdateCandidateWithProgress,
} from "./update-command-candidate-validation.js";
import { createUpdateCommandRollbackCapture } from "./update-command-cohort.js";
import { assertUpdatePostgresCaptureOwnership } from "./update-command-database-backup.js";
import {
  inspectUpdateDatabaseContexts,
  revalidateUpdateDatabaseContexts,
} from "./update-command-database-context.js";
import { settleMutableUpdateResult } from "./update-command-execution-settlement.js";
import type { MutableUpdateExecutionParams } from "./update-command-execution.types.js";
import { updateGitInstall } from "./update-command-git.js";
import {
  formatUpdateAncestryBlockMessage,
  handoffUpdateFromGateway,
  parkForegroundUpdateForActivation,
} from "./update-command-handoff.js";
import {
  captureOwnedManagedUpdateContext,
  readUpdateCandidateSource,
  type OwnedManagedUpdateContext,
} from "./update-command-managed-context.js";
import { withMutableUpdateForwardScope } from "./update-command-mutable-signals.js";
import { observeOriginalManagedServiceRuntime } from "./update-command-original-service.js";
import { createPackageUpdateActivationOptions } from "./update-command-package-activation.js";
import {
  runPackageInstallUpdate,
  type PackageInstallUpdateParams,
} from "./update-command-package.js";
import { readOriginalUpdateRecovery } from "./update-command-recovery.js";
import {
  resolveMutableUpdateFailure,
  type MutableUpdateExecutionResult,
} from "./update-command-result.js";
import {
  assertPendingMigrationsAdmitted,
  assertNodeServiceReleasesUpdateState,
  captureUpdateActivationSchemas,
} from "./update-command-schema.js";
import {
  collectServiceInspectionFailureFacts,
  GatewayServiceUpdateOwnershipError,
} from "./update-command-service-plan.js";
import { assertManagedGatewayArtifactPublication } from "./update-command-service-revalidation.js";
import { createManagedServiceStopError } from "./update-command-service-stop-error.js";
import {
  maybeRestartServiceAfterFailedMutableUpdate,
  maybeStopManagedServiceBeforeMutableUpdate,
  mutableUpdateGatewayServiceBlock,
  UpdateCommandAbort,
  type PreManagedServiceStop,
} from "./update-command-service.js";
import { verifyPreviousManagedGatewayForUpdate } from "./update-command-verification.js";

export async function executeMutableUpdate(
  params: MutableUpdateExecutionParams,
): Promise<MutableUpdateExecutionResult | null> {
  return params.updateInstallKind === "package"
    ? executeNodePackageUpdate(params)
    : executeGitUpdate(params);
}

type GitUpdateParams = Extract<MutableUpdateExecutionParams, { updateInstallKind: "git" }>;

export async function executeGitSwitchUpdate(params: GitUpdateParams) {
  if (params.installKind !== "package" || !params.switchToGit || params.channel !== "dev") {
    throw new UpdatePreMutationError(
      "installation-mismatch",
      "Only a package-to-dev switch can continue here. Retry from the serving installation with openclaw update.",
    );
  }
  return executeGitUpdate(params);
}

async function executeGitUpdate(params: GitUpdateParams) {
  const activation = await createUpdateActivation(params);
  const {
    waitForCurrent,
    recordPhase,
    assertCurrent: assertExecutionCurrent,
  } = params.executionGuards;
  return activation.run(async (admission) => {
    const gitUpdate: Parameters<typeof updateGitInstall>[0] = {
      root: params.root,
      installKind: params.installKind,
      startedAt: params.startedAt,
      progress: params.progress,
      nodeRunner: params.packageUpdateNodeRunner,
      assertCurrent: assertExecutionCurrent,
      switchToGit: params.switchToGit,
      deferReleaseActivation: !params.shouldRestart,
      timeoutMs: params.timeoutMs,
      channel: params.channel,
      devTarget: params.devTarget,
      inspectGitTarget: async (target, installTarget) => {
        await waitForCurrent();
        await assertUpdateDatabaseEngineContexts(
          admission.contexts,
          target.databaseEngines,
          target.postgresFamilies,
        );
        activation.retainInstallTarget(installTarget);
        await waitForCurrent();
        await recordPhase("staging", {
          target: { kind: "git", sha: target.sha, version: target.version },
        });
        await waitForCurrent();
        assertReadableGitMetadata(target.metadataUnreadable);
        assertExecutionCurrent();
        activation.admitSchemas(target.schemaVersions);
        await activation.prepareGitContext();
      },
      validateCandidate: async (candidateRoot) => {
        const steps = await activation.validateCandidate(candidateRoot);
        assertUpdateCandidateSteps(steps);
        return steps;
      },
      beforeGitMutation: async (target) => {
        await waitForCurrent();
        assertReadableGitMetadata(target.metadataUnreadable);
        await assertUpdateDatabaseEngineContexts(
          admission.contexts,
          target.databaseEngines,
          target.postgresFamilies,
        );
        activation.admitSchemas(target.schemaVersions);
        await activation.beforeActivate();
      },
    };
    return await withMutableUpdateForwardScope(params.opts, () => updateGitInstall(gitUpdate));
  });
}

type NodePackageUpdateParams = Extract<
  MutableUpdateExecutionParams,
  { updateInstallKind: "package" }
>;

export async function executeNodePackageUpdate(params: NodePackageUpdateParams) {
  const activation = await createUpdateActivation(params);
  return activation.run(async () => {
    const { opts, updateStepTimeoutMs } = params;
    const { recordPhase, assertCurrent: assertExecutionCurrent } = params.executionGuards;
    const {
      stagedPluginAdmission,
      deferredFamilyPreparation,
      preflightPlugins,
      installOptions,
      validateCandidate,
    } = activation;
    let nodeOnlyTrial: Trial | undefined;
    if (!stagedPluginAdmission && !deferredFamilyPreparation) {
      await preflightPlugins(params.packageTargetVersion ?? null);
    }
    if (!deferredFamilyPreparation) {
      await activation.inspectService();
    }
    if (!stagedPluginAdmission && !deferredFamilyPreparation) {
      await activation.prepare();
    }
    const packageUpdate: PackageInstallUpdateParams = {
      ...installOptions,
      requirePackageReplacement: params.managedServiceRoot !== undefined,
      reapplyLocalOverrides: opts.reapplyLocalOverrides,
      tag: params.tag,
      installSpec: params.packageInstallSpec ?? undefined,
      timeoutMs: updateStepTimeoutMs,
      workTimeoutMs: params.timeoutMs ?? null,
      installEnv: params.packageInstallEnv,
      installTarget: params.packageInstallTarget,
      validateCandidate,
      beforeActivate: () =>
        activation.beforeActivate((env) => {
          nodeOnlyTrial = admitNodeOnlyTrialRetirement(opts.run?.nodeOnlyTrial, env);
        }),
      ...createPackageUpdateActivationOptions({
        run: opts.run,
        runtime: params.packageActivationRuntime,
        assertCurrent: assertExecutionCurrent,
      }),
      managedServiceEnv: activation.serviceEnv,
      async onTransaction(transaction) {
        await activation.onTransaction(transaction);
        const trial = nodeOnlyTrial;
        if (trial) {
          const env = activation.env;
          transaction.afterVerifiedCommit = () => retireNodeOnlyPendingTrial(trial, env);
        }
      },
      onPackageRelease: (r) => recordPhase("activating", { origin: { packageRelease: r } }),
    };
    return await withMutableUpdateForwardScope(opts, () =>
      params.stagedPackage
        ? params.stagedPackage.run(packageUpdate)
        : runPackageInstallUpdate(packageUpdate),
    );
  });
}

async function createUpdateActivation(params: MutableUpdateExecutionParams) {
  const { opts, updateStepTimeoutMs } = params;
  const candidateAdmissionChecks =
    params.updateInstallKind === "package" ? opts.run?.candidateAdmissionChecks : undefined;
  const configValidation = candidateAdmissionChecks?.includes("config")
    ? ("candidate" as const)
    : undefined;
  const databaseContextOptions = {
    ...params,
    jsonMode: Boolean(opts.json),
    timeoutMs: updateStepTimeoutMs,
    candidateAdmissionChecks,
  } satisfies Omit<Parameters<typeof inspectUpdateDatabaseContexts>[0], "roots">;
  const originalRun = opts.run;
  const requesterAuthority = originalRun?.requesterAuthority;
  const {
    assertCurrent: assertExecutionCurrent,
    waitForCurrent,
    assertBoundChildCurrent,
    onStateHandoff,
    admitExecutor,
    recordPhase,
  } = params.executionGuards;
  let retentionInstallTarget = params.packageInstallTarget;
  const prepareMutableUpdate = async (env?: NodeJS.ProcessEnv, activationTimeoutMs?: number) => {
    assertExecutionCurrent();
    await params.prepareMutableUpdate(
      env,
      activationTimeoutMs,
      admitExecutor,
      retentionInstallTarget,
    );
    assertExecutionCurrent();
  };
  const mode: UpdateRunResult["mode"] =
    params.updateInstallKind === "git" ? "git" : params.packageInstallTarget.manager;
  if (opts.recovery) {
    throw new UpdatePreMutationError(
      "update-recovery-pending",
      "Full-state checkpoint recovery is deferred.",
    );
  }
  await waitForCurrent();
  const rollbackCapture = await createUpdateCommandRollbackCapture(
    params,
    originalRun,
    assertExecutionCurrent,
  );
  const stagedPluginAdmission =
    params.updateInstallKind === "package" &&
    !canResolveRegistryVersionForPackageTarget(params.packageInstallSpec ?? params.tag);
  let preManagedServiceStop: PreManagedServiceStop | undefined;
  let ownedManagedUpdateContext: OwnedManagedUpdateContext | undefined;
  let admission: Awaited<ReturnType<typeof inspectUpdateDatabaseContexts>> | undefined;
  let gitContextPrepared = false;
  const familyAdmission = createUpdateDatabaseFamilyAdmission(params);
  let deferredFamilyPreparation = false;
  let admittedTargetSchemaVersions = params.packageTargetSchemaVersions;
  const recheckSchemas = async (versions: OpenClawSchemaVersions | undefined) => {
    admission = await revalidateUpdateDatabaseContexts(
      {
        ...databaseContextOptions,
        assertCurrent: preManagedServiceStop?.stopped ? assertExecutionCurrent : undefined,
      },
      admission,
      versions,
    );
    admittedTargetSchemaVersions = versions;
    return admission;
  };
  const preflightPlugins = (targetVersion: string | null) =>
    preflightUpdateCandidatePlugins(params, {
      targetVersion,
      candidateAdmissionChecks,
      readAdmission: async () => admission!,
    });
  let recoveryEnv: NodeJS.ProcessEnv | undefined;
  let packageTransaction: PackageUpdateTransaction | undefined;
  let databaseCapture: Awaited<ReturnType<typeof rollbackCapture.capture>>;
  const onTransaction = async (transaction: PackageUpdateTransaction) => {
    packageTransaction = transaction;
    databaseCapture = await rollbackCapture.capture(transaction, ownedManagedUpdateContext);
  };
  let schemaVersions: UpdateStateSchemaVersion[] | undefined;
  let candidateSchemaVersions: OpenClawSchemaVersions | undefined;
  let gatewayRestartCompletion = false;
  let previousSchemaVersions: OpenClawSchemaVersions | undefined;
  let previousVerified = false;
  let originalManagedServiceRuntime: MutableUpdateExecutionResult["originalManagedServiceRuntime"];
  let activationConfig: MutableUpdateExecutionResult["activationConfig"];
  const onConfigSnapshot: PackageInstallUpdateParams["onConfigSnapshot"] = (snapshot) => {
    activationConfig = snapshot;
  };
  let candidateFailureReason: string | undefined;
  let doctorConfigWrites = false;
  let doctorEntered = false;
  let validatedConfigSnapshot: Awaited<ReturnType<typeof readUpdateCandidateSource>> | undefined;
  const readCandidateConfig = (env: NodeJS.ProcessEnv) =>
    readUpdateCandidateSource(env, params.legacyConfigPlan, { configValidation });
  const getDoctorContext: PackageInstallUpdateParams["getDoctorContext"] = () => {
    doctorEntered = true;
    const runId = originalRun?.runId;
    const executorFence = originalRun?.executorFence;
    const requester = requesterAuthority?.requester;
    const inputHash = validatedConfigSnapshot?.hash;
    const context = {
      requester,
      databaseBackup: databaseCapture?.backup,
      originalRecoveryCapture: originalRun?.originalRecoveryCapture,
      assertCurrent: assertExecutionCurrent,
      assertBoundChildCurrent,
      onStateHandoff,
    };
    assertExecutionCurrent();
    if (!doctorConfigWrites) {
      return undefined;
    }
    if (!runId || !executorFence || inputHash === undefined) {
      throw new Error(
        "Validated Doctor requires its live update executor and captured config hash.",
      );
    }
    return { ...context, runId, executorFence, inputHash };
  };
  const originalRecovery = () => readOriginalUpdateRecovery(params, updateStepTimeoutMs);
  const stopManagedServiceBeforeMutableUpdate = async (
    mutationRoots: readonly string[] = [params.root],
    phase: "inspect" | "prepare" = "prepare",
  ) => {
    if (admission?.foreground) {
      return;
    }
    try {
      for (const mutationRoot of new Set(
        params.managedServiceRoot ? [params.managedServiceRoot] : mutationRoots,
      )) {
        const serviceIdentity = preManagedServiceStop?.serviceIdentity;
        preManagedServiceStop = await maybeStopManagedServiceBeforeMutableUpdate({
          updateInstallKind: params.updateInstallKind,
          root: mutationRoot,
          handoffRoot: params.managedServiceRoot ? params.root : undefined,
          shouldRestart: params.shouldRestart,
          jsonMode: Boolean(opts.json),
          timeoutMs: updateStepTimeoutMs,
          phase,
          expectedService: admission?.services.get(mutationRoot),
          updateRun: originalRun,
          recordPhase,
          assertCurrent: assertExecutionCurrent,
          waitForCurrent,
          recovery: opts.recovery,
          onStopped: (state) => {
            preManagedServiceStop = { ...state, ...(serviceIdentity ? { serviceIdentity } : {}) };
          },
          handoffFromGateway: (state) =>
            handoffUpdateFromGateway({
              state,
              root: params.managedServiceRoot ? params.root : mutationRoot,
              opts,
              tag:
                params.updateInstallKind === "package" && params.channel !== "extended-stable"
                  ? (normalizeTag(params.packageInstallSpec) ?? undefined)
                  : undefined,
              mode,
              timeoutMs: updateStepTimeoutMs,
              devTarget: params.devTarget,
              nodeRunner: params.packageUpdateNodeRunner,
              invocationCwd: params.invocationCwd,
              stopProgress: params.stop,
            }),
        });
        if (serviceIdentity) {
          preManagedServiceStop.serviceIdentity = serviceIdentity;
        }
        if (preManagedServiceStop.windowsTaskAutoStartRecovery) {
          params.recoveryState.windowsTaskAutoStartRecovery =
            preManagedServiceStop.windowsTaskAutoStartRecovery;
        }
        if (
          preManagedServiceStop.stopped ||
          preManagedServiceStop.serviceUpdateVerdict?.kind === "owned" ||
          preManagedServiceStop.blockMessage ||
          (await mutableUpdateGatewayServiceBlock({
            preManagedServiceStop,
            root: params.managedServiceRoot ? params.root : mutationRoot,
            runId: opts.run?.runId,
          })) ||
          !preManagedServiceStop.inspected ||
          !preManagedServiceStop.running ||
          !params.shouldRestart
        ) {
          break;
        }
      }
    } catch (err) {
      if (err instanceof ScheduledTaskAutoStartRecoveryError) {
        recoveryEnv = err.serviceEnv;
        params.recoveryState.triageTarget.env = err.serviceEnv;
        throw err;
      }
      if (err instanceof UpdateCommandAbort || err instanceof UpdatePreMutationError) {
        throw err;
      }
      if (err instanceof GatewayServiceUpdateOwnershipError) {
        throw new UpdatePreMutationError("managed-service-preflight", err.message, {
          failureFacts: err.failureFacts,
        });
      }
      params.stop();
      throw createManagedServiceStopError(err, originalRun?.env);
    }

    if (phase === "inspect" && preManagedServiceStop?.serviceUpdateVerdict?.kind === "foreign") {
      preManagedServiceStop = undefined;
    }

    try {
      ownedManagedUpdateContext = await captureOwnedManagedUpdateContext({
        stopState: preManagedServiceStop,
        processEnv: process.env,
        invocationCwd: params.invocationCwd,
      });
      if (ownedManagedUpdateContext) {
        params.recoveryState.triageTarget.env = ownedManagedUpdateContext.env;
      }
    } catch (err) {
      params.stop();
      await maybeRestartServiceAfterFailedMutableUpdate({
        recovery: await originalRecovery(),
        originalManagedServiceRuntime,
        updateRun: opts.run,
        preManagedServiceStop,
        jsonMode: Boolean(opts.json),
        nodeRunner: params.packageUpdateNodeRunner,
        timeoutMs: updateStepTimeoutMs,
        invocationCwd: params.invocationCwd,
      });
      throw new Error(`Failed to capture managed gateway update state: ${String(err)}`, {
        cause: err,
      });
    }

    const serviceEnvBlock = await mutableUpdateGatewayServiceBlock({
      preManagedServiceStop,
      root: params.root,
      runId: opts.run?.runId,
    });
    const blockMessage = serviceEnvBlock?.message ?? preManagedServiceStop?.blockMessage ?? "";
    if (serviceEnvBlock || blockMessage) {
      params.stop();
      throw new UpdatePreMutationError(
        "managed-service-preflight",
        formatUpdateAncestryBlockMessage(blockMessage),
        serviceEnvBlock ?? {
          failureFacts:
            preManagedServiceStop?.blockFailureFacts ??
            collectServiceInspectionFailureFacts(preManagedServiceStop?.serviceUpdateVerdict),
        },
      );
    }
  };

  let result: UpdateRunResult;
  let failure: MutableUpdateExecutionResult["failure"];
  let mutationStarted = false;
  const validateCandidate = async (root: string) => {
    await waitForCurrent();
    const env = ownedManagedUpdateContext?.env ?? opts.run?.env ?? process.env;
    await recordPhase("validating");
    assertExecutionCurrent();
    try {
      admittedTargetSchemaVersions = await admitUpdateCandidateDatabaseMetadata(
        root,
        params.updateInstallKind,
        admission!.contexts,
        admittedTargetSchemaVersions,
      );
      await familyAdmission.validate(root);
      assertExecutionCurrent();
      if (stagedPluginAdmission || deferredFamilyPreparation) {
        await preflightPlugins(await readPackageVersion(root));
        if (deferredFamilyPreparation) {
          await stopManagedServiceBeforeMutableUpdate(undefined, "inspect");
        }
        await prepareMutableUpdate(ownedManagedUpdateContext?.env ?? admission?.managedEnv);
        if (params.updateInstallKind === "git") {
          gitContextPrepared = true;
        }
        deferredFamilyPreparation = false;
      }
      await assertUpdateCandidateExecutor({
        root,
        env,
        run: originalRun,
        shouldRestart: params.shouldRestart,
        serviceOwned: preManagedServiceStop?.serviceUpdateVerdict?.kind === "owned",
        invocationCwd: params.invocationCwd,
        timeoutMs: updateStepTimeoutMs,
        nodeRunner: params.packageUpdateNodeRunner,
        assertCurrent: assertExecutionCurrent,
      });
      const snapshot = await readCandidateConfig(env);
      const validation = await validateUpdateCandidateWithProgress(
        {
          root,
          config: snapshot.config,
          env,
          assertCurrent: assertExecutionCurrent,
          ownerService: params.shouldRestart ? preManagedServiceStop : undefined,
        },
        params,
        originalRun,
      );
      assertExecutionCurrent();
      if (validation.status === "ok") {
        await rollbackCapture.observeCandidate(root);
        validatedConfigSnapshot = snapshot;
        candidateSchemaVersions = validation.candidateSchemaVersions;
        gatewayRestartCompletion = validation.gatewayRestartCompletion === true;
        doctorConfigWrites = validation.doctorConfigWrites === true;
      }
      candidateFailureReason =
        validation.status === "error" ? "runtime-verification-failed" : undefined;
      return validation.steps;
    } catch (error) {
      if (error instanceof UpdatePreMutationError) {
        candidateFailureReason = error.reason;
      }
      throw error;
    }
  };
  let servicePrepared = false;
  const activationSteps: UpdateStepResult[] = [];
  const beforeActivate = async (admit?: (env: NodeJS.ProcessEnv) => void) => {
    const roots = [params.root];
    await waitForCurrent();
    familyAdmission.assertAdmitted();
    const gitServiceVerdict = preManagedServiceStop?.serviceUpdateVerdict;
    servicePrepared ||=
      params.updateInstallKind === "git" &&
      !(gitServiceVerdict?.kind === "owned" && gitServiceVerdict.refreshDefinition);
    const env = ownedManagedUpdateContext?.env ?? opts.run?.env ?? process.env;
    const snapshot = validatedConfigSnapshot ?? (await readCandidateConfig(env));
    const config = snapshot.config;
    await recheckSchemas(admittedTargetSchemaVersions);
    const originalServiceVerdict = preManagedServiceStop?.serviceUpdateVerdict;
    const previousRoot =
      originalServiceVerdict?.kind === "owned" && originalServiceVerdict.requiresInstallRootRefresh
        ? originalServiceVerdict.root
        : params.root;
    const activationSchemas = await captureUpdateActivationSchemas({
      root: previousRoot,
      env,
      config,
      run: opts.run,
      candidateSchemaVersions,
      gatewayRestartCompletion,
      timeoutMs: params.updateStepTimeoutMs,
    });
    ({ previousSchemaVersions, schemaVersions } = activationSchemas);
    await assertNodeServiceReleasesUpdateState({ env, timeoutMs: params.updateStepTimeoutMs });
    if (
      preManagedServiceStop?.running &&
      !servicePrepared &&
      preManagedServiceStop.serviceUpdateVerdict?.kind === "owned"
    ) {
      await verifyPreviousManagedGatewayForUpdate({
        root: previousRoot,
        config,
        env,
        opts,
        timeoutMs: params.timeoutMs,
        assertCurrent: assertExecutionCurrent,
        service: preManagedServiceStop,
        onVerification: (verified) => {
          previousVerified = verified;
        },
      });
    }
    if (params.shouldRestart && !servicePrepared) {
      originalManagedServiceRuntime = await observeOriginalManagedServiceRuntime(
        params,
        preManagedServiceStop,
      );
    }
    assertExecutionCurrent();
    const publication = {
      roots: params.updateInstallKind === "git" ? [] : roots,
      env,
      timeoutMs: updateStepTimeoutMs,
      assertCurrent: assertExecutionCurrent,
      updateInstallKind: params.updateInstallKind,
      shouldRestart: params.shouldRestart,
    };
    await assertManagedGatewayArtifactPublication({
      ...publication,
      selected: preManagedServiceStop,
      phase: "before-stop",
    });
    if (
      process.platform === "win32" &&
      params.updateInstallKind === "package" &&
      preManagedServiceStop?.running &&
      !servicePrepared
    ) {
      assertWindowsPackageActivationBudget(
        originalRun?.deadline?.remainingMs() ?? params.timeoutMs,
        params.retainedRuntimeDurationMs,
      );
    }
    admit?.(env);
    await originalRun?.captureOriginal?.();
    assertExecutionCurrent();
    const activationTimeoutMs = params.opts.run?.deadline?.remainingMs() ?? params.timeoutMs;
    await parkForegroundUpdateForActivation(params, assertExecutionCurrent);
    await prepareMutableUpdate(env, activationTimeoutMs);
    assertExecutionCurrent();
    await recordPhase("activating");
    assertExecutionCurrent();
    if (!servicePrepared) {
      await waitForCurrent();
      await stopManagedServiceBeforeMutableUpdate(roots);
      servicePrepared = true;
    }
    if (
      params.updateInstallKind === "package" &&
      !(
        preManagedServiceStop?.serviceUpdateVerdict?.kind === "owned" &&
        preManagedServiceStop.running
      )
    ) {
      await assertPendingMigrationsAdmitted({
        pendingMigrations: activationSchemas.pendingMigrations,
        env,
        timeoutMs: activationTimeoutMs,
      });
    }
    const postStopStartedAt = Date.now();
    await waitForCurrent();
    const publicationWarning = await assertManagedGatewayArtifactPublication({
      ...publication,
      selected: preManagedServiceStop,
    });
    if (originalRun) {
      await assertUpdatePostgresCaptureOwnership({ config, env });
      assertExecutionCurrent();
    }
    const postStopStep: UpdateStepResult = {
      name: "post-stop-checks",
      command: "recheck schemas, published artifacts and candidate configuration",
      cwd: params.root,
      durationMs: Date.now() - postStopStartedAt,
      exitCode: 0,
      ...(publicationWarning
        ? { advisory: { kind: "recoverable-maintenance" as const, message: publicationWarning } }
        : {}),
    };
    activationSteps.push(postStopStep);
    await reportUpdateStepCompletion(params.progress, { ...postStopStep, index: 0, total: 0 });
    if (!mutationStarted) {
      preManagedServiceStop?.windowsTaskAutoStartRecovery?.beginMutation();
      mutationStarted = true;
      params.onActivation?.();
    }
  };
  const installOptions = {
    root: params.root,
    fullIntegrityCheck: opts.fullIntegrityCheck,
    restart: opts.restart,
    installKind: params.installKind,
    startedAt: params.startedAt,
    progress: params.progress,
    invocationCwd: params.invocationCwd,
    nodeRunner: params.packageUpdateNodeRunner,
    assertCurrent: assertExecutionCurrent,
    onConfigSnapshot,
    getDoctorContext,
  };
  const run = async (
    install: (inspected: NonNullable<typeof admission>) => Promise<UpdateRunResult>,
  ): Promise<MutableUpdateExecutionResult | null> => {
    try {
      admission = await inspectUpdateDatabaseContexts({
        ...databaseContextOptions,
        roots: [params.root],
        expectedForeground: opts.run?.completionOwner === "gateway-restart" || undefined,
      });
      deferredFamilyPreparation = familyAdmission.selectContexts(
        admission.contexts,
        candidateAdmissionChecks,
      );
      result = await install(admission);
    } catch (err) {
      params.stop();
      if (err instanceof UpdateCommandAbort && !hasCommandProcessCleanupError(err)) {
        return null;
      }
      ({ result, failure } = await resolveMutableUpdateFailure({
        cause: err,
        durationMs: Date.now() - params.startedAt,
        mode,
        root: params.root,
        originalRecovery,
        run: mutationStarted ? undefined : params.opts.run,
      }));
    }

    result = await settleMutableUpdateResult(params, {
      result,
      failure,
      candidateFailureReason,
      databaseBackup: databaseCapture?.backup,
      databaseCaptureStep: databaseCapture?.step,
      activationSteps,
      doctorEntered,
      doctorDelegated: doctorConfigWrites,
      packageTransaction,
      originalRun,
      env: ownedManagedUpdateContext?.env,
      assertCurrent: () => assertExecutionCurrent("restore"),
    });
    return {
      result,
      failure,
      mutationStarted,
      candidateOpenedState:
        params.updateInstallKind === "package" && (doctorEntered || !params.shouldRestart),
      preManagedServiceStop,
      ownedManagedUpdateContext,
      recoveryEnv,
      packageTransaction,
      databaseBackup: databaseCapture?.backup,
      schemaVersions,
      candidateSchemaVersions,
      previousSchemaVersions,
      previousVerified,
      originalManagedServiceRuntime,
      activationConfig,
    };
  };
  return {
    run,
    installOptions,
    onTransaction,
    beforeActivate,
    validateCandidate,
    stagedPluginAdmission,
    preflightPlugins,
    inspectService: () => stopManagedServiceBeforeMutableUpdate(undefined, "inspect"),
    prepare: () => prepareMutableUpdate(admission?.managedEnv),
    get deferredFamilyPreparation() {
      return deferredFamilyPreparation;
    },
    get serviceEnv() {
      return preManagedServiceStop?.serviceEnv;
    },
    get env() {
      return ownedManagedUpdateContext?.env ?? opts.run?.env ?? process.env;
    },
    retainInstallTarget(target: typeof retentionInstallTarget) {
      retentionInstallTarget = target;
    },
    admitSchemas(versions: typeof admittedTargetSchemaVersions) {
      admittedTargetSchemaVersions = versions;
    },
    async prepareGitContext() {
      if (!gitContextPrepared && !deferredFamilyPreparation) {
        await stopManagedServiceBeforeMutableUpdate(undefined, "inspect");
        await prepareMutableUpdate(admission?.managedEnv);
        gitContextPrepared = true;
      }
    },
  };
}
