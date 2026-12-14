import { confirm, isCancel } from "@clack/prompts";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { stylePromptMessage } from "../../../packages/terminal-core/src/prompt-style.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import {
  checkShellCompletionStatus,
  ensureCompletionCacheExists,
} from "../../commands/doctor-completion.js";
import { resolveGatewayStartupTiming } from "../../commands/gateway-startup-timing.js";
import {
  ServiceStartRefusalError,
  type SystemdServiceStartRefusal,
} from "../../daemon/service-inspection-error.js";
import { resolveGatewayService } from "../../daemon/service.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { readGatewayOwnerLease } from "../../infra/gateway-owner-lease.js";
import { waitForGitReleaseSuccessor } from "../../infra/git-release.js";
import { readPackageReleaseSlotSync } from "../../infra/package-release-slot-path.js";
import { recordUpdateRunPhaseAsync } from "../../infra/update-run-write.async.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import {
  CommandProcessCleanupError,
  hasCommandProcessCleanupError,
} from "../../process/exec-result.js";
import { defaultRuntime } from "../../runtime.js";
import { CLI_NAME } from "../cli-name.js";
import { formatCliCommand } from "../command-format.js";
import { installCompletion } from "../completion-runtime.js";
import { createGatewayRestartDeadline } from "../daemon-cli/restart-health-deadline.js";
import {
  terminateStaleGatewayPids,
  type GatewayRestartSnapshot,
} from "../daemon-cli/restart-health.js";
import { tryWriteCompletionCache } from "./shared.js";
import { createUpdateConfigSnapshot } from "./update-command-config-snapshot.js";
import { recoverStaleGitListener } from "./update-command-git-stale-listener.js";
import {
  recordMutableUpdateSignalPhase,
  retainMutableUpdateSignalWrite,
} from "./update-command-mutable-signals.js";
import { oweServiceDefinitionRefresh, recordOwedUpdateStep } from "./update-command-owed.js";
import {
  hasRunningGatewayService,
  observeUpdateGatewayReadiness,
} from "./update-command-readiness.js";
import { UpdateCommandRecoveryPendingError } from "./update-command-recovery-error.js";
import {
  recordServiceReconciliationWarning,
  recordServiceReconciliationWarnings,
  recordServiceTimedStep,
} from "./update-command-result.js";
import {
  DEFINITION_DENIAL,
  GatewayRestartHealthError,
  isPackageManagerUpdateMode,
  runUpdatedInstallGatewayCommand,
  stageUpdatedInstallGatewayService,
} from "./update-command-service-command.js";
import type { UpdateServiceRestartParams } from "./update-command-service-context-types.js";
import { resolveServiceRefreshEnv } from "./update-command-service-env.js";
import { revalidateManagedGatewayServiceAfterUpdate } from "./update-command-service-maintenance.js";
import {
  gatewayServiceCommandUsesRoot,
  readGatewayServiceStateForUpdate,
  resolveGatewayServiceManagementBlockMessageForUpdate,
  resolveUpdatedGatewayRestartPort,
} from "./update-command-service-plan.js";
import { recoverLaunchAgentAndRecheckGatewayHealth } from "./update-command-service-recovery.js";
import {
  recordFailedUpdateGatewayState,
  verifyUpdatedGateway,
} from "./update-command-verification.js";

export {
  maybeStopManagedServiceBeforeMutableUpdate,
  mutableUpdateGatewayServiceBlock,
  UpdateCommandAbort,
  type PreManagedServiceStop,
  type UpdateCommandRecoveryState,
} from "./update-command-service-maintenance.js";
export { resolveUpdatedGatewayRestartPort } from "./update-command-service-plan.js";
export { maybeRestartServiceAfterFailedMutableUpdate } from "./update-command-service-recovery.js";

/** Returns why the refresh is still owed, or nothing once completion is current. */
export async function tryInstallShellCompletion(opts: {
  root: string;
  jsonMode: boolean;
  skipPrompt: boolean;
}): Promise<string | undefined> {
  let failure: string | undefined;
  const cacheFailed = (reason: string) => {
    failure = reason;
  };
  try {
    await tryWriteCompletionCache(opts.root, opts.jsonMode, undefined, undefined, cacheFailed);
  } catch (err) {
    cacheFailed(`Completion cache update failed: ${formatErrorMessage(err)}`);
    if (!opts.jsonMode) {
      const completionCacheRefreshCommand = formatCliCommand("openclaw completion --write-state");
      defaultRuntime.log(
        theme.warn(
          `Completion cache update failed: ${formatErrorMessage(err)}. Update will continue; retry with: ${completionCacheRefreshCommand}`,
        ),
      );
    }
  }
  if (opts.jsonMode || !process.stdin.isTTY) {
    return failure;
  }

  try {
    const status = await checkShellCompletionStatus(CLI_NAME);
    if (status.usesSlowPattern) {
      defaultRuntime.log(theme.muted("Upgrading shell completion to cached version..."));
    } else if (status.profileInstalled) {
      if (status.cacheExists) {
        return failure;
      }
      defaultRuntime.log(theme.muted("Regenerating shell completion cache..."));
    } else {
      if (opts.skipPrompt) {
        return failure;
      }
      defaultRuntime.log("");
      defaultRuntime.log(theme.heading("Shell completion"));

      const shouldInstall = await confirm({
        message: stylePromptMessage(`Enable ${status.shell} shell completion for ${CLI_NAME}?`),
        initialValue: true,
      });

      if (isCancel(shouldInstall) || !shouldInstall) {
        defaultRuntime.log(
          theme.muted(
            `Skipped. Run \`${formatCliCommand("openclaw completion --install")}\` later to enable.`,
          ),
        );
        return failure;
      }
    }
    if (!(await ensureCompletionCacheExists(CLI_NAME, { generationMode: "core-only" }))) {
      throw new Error("completion cache generation failed");
    }
    if (status.usesSlowPattern || !status.profileInstalled) {
      await installCompletion(status.shell, status.usesSlowPattern, CLI_NAME);
    }
    // A missing cache was just generated; an existing one is still the copy that failed to refresh.
    return status.cacheExists ? failure : undefined;
  } catch (err) {
    const message = formatErrorMessage(err);
    defaultRuntime.log(
      theme.warn(
        `Shell completion refresh failed: ${message}. Update will continue. Resolve the reported error before retrying: ${formatCliCommand("openclaw completion --write-state --install")}`,
      ),
    );
    return message;
  }
}

export async function maybeRestartService(
  params: UpdateServiceRestartParams,
): Promise<
  "ok" | "readiness-pending" | "reconciliation-pending" | "failed" | "restart-health-failed"
> {
  const run = params.opts.run;
  const executor = run?.executorFence;
  const assertCurrent = () => {
    if (params.opts.run !== run || run?.executorFence !== executor) {
      throw new Error("Native restart lost its original update executor.");
    }
    run?.deadline?.signal.throwIfAborted();
    executor?.assertCurrent();
  };
  assertCurrent();
  const invocationEnv = resolveServiceRefreshEnv(process.env, params.invocationCwd);
  const serviceEnv = resolveServiceRefreshEnv(
    params.serviceEnv ?? invocationEnv,
    params.invocationCwd,
  );
  const recordPhase = async (phase: "restarting" | "verifying") => {
    assertCurrent();
    if (run) {
      await recordUpdateRunPhaseAsync(run.runId, phase, undefined, {
        ...run,
        serviceEnv,
        signal: run.deadline?.signal,
        assertCurrent,
        retainSettlement: (completion) => retainMutableUpdateSignalWrite(run, completion),
      });
      assertCurrent();
      recordMutableUpdateSignalPhase(run, phase);
    }
  };
  let lastVerification: Awaited<ReturnType<typeof verifyUpdatedGateway>> | undefined;
  let lastProgressAt = -Infinity;
  const onProgress = (stage: string, reason: string) => {
    if (performance.now() - lastProgressAt < 30_000) {
      return;
    }
    lastProgressAt = performance.now();
    defaultRuntime[params.opts.json ? "error" : "log"](`Gateway readiness (${stage}): ${reason}`);
  };
  const failed = async (outcome: "failed" | "restart-health-failed" = "failed") => {
    // A restart can fail before health verification starts; recovery owns that phase.
    await recordPhase("verifying");
    if (!lastVerification) {
      await recordFailedUpdateGatewayState(run, serviceEnv, assertCurrent, params.timeoutMs);
    }
    assertCurrent();
    return outcome;
  };
  if (params.shouldRestart) {
    const message =
      resolveGatewayServiceManagementBlockMessageForUpdate(invocationEnv) ??
      resolveGatewayServiceManagementBlockMessageForUpdate(serviceEnv);
    if (message) {
      defaultRuntime.error(message);
      return await failed();
    }
  }
  let activation = {
    ...params,
    requireRunningServiceAfterRestart:
      params.requireRunningServiceAfterRestart || params.gitReleaseRestartMode === "native",
    allowGitReleaseRestartSignal: params.gitReleaseRestartMode === "signal",
    signal: run?.deadline?.signal,
    // A default update step must not truncate a Windows service's cold-start budget.
    timeoutMs:
      process.platform === "win32" && params.opts.timeout === undefined
        ? Math.max(params.timeoutMs, resolveGatewayStartupTiming().deadlineMs)
        : params.timeoutMs,
    invocationEnv,
    serviceEnv,
    assertCurrent,
    onWarnings: (warnings: string[]) =>
      recordServiceReconciliationWarnings(params.result, warnings, run, assertCurrent),
    onTimedStep: (step: UpdateStepResult) => recordServiceTimedStep(params.result, step, run),
  };
  const verdict = activation.serviceUpdateVerdict;
  let preserveDefinition =
    verdict?.kind === "unresolved" || (verdict?.kind === "owned" && !verdict.refreshDefinition);
  if (params.definitionRecovery?.backup || params.definitionRecovery?.preserved) {
    activation.refreshServiceEnv = false;
    activation.serviceRuntimeRefreshRequired = false;
    preserveDefinition = true;
  }
  const requiresInstallRootRefresh =
    verdict?.kind === "owned" && verdict.requiresInstallRootRefresh;
  const isPackageUpdate = isPackageManagerUpdateMode(activation.result.mode);
  const canRestartUpdatedInstall = () =>
    preserveDefinition ||
    (isPackageUpdate &&
      (activation.refreshServiceEnv ||
        activation.serviceInstallEnv === null ||
        activation.requireRunningServiceAfterRestart));
  const serviceUsesUpdatedRoot = () =>
    gatewayServiceCommandUsesRoot({ root: activation.result.root, env: activation.serviceEnv });
  if (preserveDefinition && !params.definitionRecovery?.backup) {
    defaultRuntime.error(
      "Gateway service definition left unchanged; ask its deployment owner to repair stale metadata if needed.",
    );
  }
  if (activation.serviceMutationSkipMessage) {
    recordServiceReconciliationWarning(
      activation.result,
      activation.serviceEnv,
      activation.serviceMutationSkipMessage,
    );
    return "ok";
  }
  const reconciliationPending = async () => {
    if (activation.requireRunningServiceAfterRestart) {
      recordServiceReconciliationWarning(
        activation.result,
        activation.serviceEnv,
        `The previous service installation was not restarted automatically because update state may have changed. Inspect \`${formatCliCommand("openclaw gateway status --deep", activation.serviceEnv)}\` before choosing a recovery installation.`,
      );
    }
    await recordFailedUpdateGatewayState(params.opts.run, activation.serviceEnv, assertCurrent);
    assertCurrent();
    return "reconciliation-pending" as const;
  };
  const serviceDefinitionRefused = async (refusal: SystemdServiceStartRefusal) => {
    await recordPhase("verifying");
    recordServiceReconciliationWarning(
      activation.result,
      activation.serviceEnv,
      `SERVICE-DEFINITION: ${refusal.message} The updated installation is kept; after resolving the service hold, run \`${formatCliCommand("openclaw gateway start", activation.serviceEnv)}\`. Gateway readiness remains unverified.`,
    );
    if (!lastVerification) {
      await recordFailedUpdateGatewayState(params.opts.run, activation.serviceEnv, assertCurrent);
      assertCurrent();
    }
    return "reconciliation-pending" as const;
  };
  const assertRestartFailureCurrent = (failure: unknown) => {
    if (hasCommandProcessCleanupError(failure)) {
      throw failure;
    }
    assertCurrent();
    if (failure instanceof UpdateCommandRecoveryPendingError) {
      throw failure;
    }
  };
  const readServiceStartRefusal = async (failure: unknown) => {
    if (failure instanceof ServiceStartRefusalError) {
      return failure.refusal;
    }
    const deadline =
      run?.deadline ?? createGatewayRestartDeadline({ timeoutMs: activation.timeoutMs });
    try {
      const runtime = await deadline.run(() =>
        deadline.read("service startup refusal", () =>
          resolveGatewayService().readRuntime(activation.serviceEnv, {
            timeoutMs: deadline.remainingMs(),
          }),
        ),
      );
      assertCurrent();
      return runtime?.systemd?.startRefusal;
    } catch (error) {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      if ((await deadline.cleanup) === "unknown") {
        throw new CommandProcessCleanupError({ cause: error });
      }
      assertCurrent();
      return error instanceof ServiceStartRefusalError ? error.refusal : undefined;
    } finally {
      if (!run?.deadline) {
        deadline.dispose();
      }
    }
  };
  let activationAccepted = false;
  let skipFurtherHealthRecovery = false;
  let needsServiceRootProof = false;
  const verifyRestartedGateway = async (
    opts: Pick<
      Parameters<typeof verifyUpdatedGateway>[0],
      "requireRunningService" | "health" | "unverifiedGitHandoff"
    > & { recoverHealth?: false | "stopped-stale" } = {},
    expectedGatewayVersion = expectedVersion,
  ) => {
    await recordPhase("verifying");
    const context = { ...activation, ...opts };
    const verification = await verifyUpdatedGateway({
      ...context,
      onProgress,
      expectedVersion: expectedGatewayVersion,
      expectedBuildId: expectedGatewayBuildId,
      recoverHealth: async (initial, reinspect, assertReady) => {
        assertReady();
        if (
          skipFurtherHealthRecovery ||
          opts.recoverHealth === false ||
          initial.runtime?.systemd?.startRefusal
        ) {
          return { health: initial, launchAgentRecovery: null };
        }
        if (opts.recoverHealth === "stopped-stale") {
          const health = await recoverStaleGitListener(context, initial, reinspect, assertReady);
          skipFurtherHealthRecovery = initial.waitOutcome === "stale-pids";
          return { health, launchAgentRecovery: null };
        }
        let health = initial;
        if (!health.healthy && health.staleGatewayPids.length > 0) {
          if (!activation.opts.json) {
            defaultRuntime.log(
              theme.warn(
                `Found stale gateway process(es) after restart: ${health.staleGatewayPids.join(", ")}. Cleaning up...`,
              ),
            );
          }
          const terminated = await terminateStaleGatewayPids(health.staleGatewayPids, {
            env: activation.serviceEnv,
            assertCurrent: assertReady,
          });
          assertReady();
          const currentOwner = readGatewayOwnerLease({ env: activation.serviceEnv });
          if (
            terminated.length > 0 &&
            (!currentOwner || currentOwner.state === "dead") &&
            (canRestartUpdatedInstall() || !isPackageUpdate)
          ) {
            activationAccepted =
              (await runUpdatedInstallGatewayCommand(
                { ...activation, assertCurrent: assertReady },
                "restart",
              )) === "accepted";
          }
          health = await reinspect();
        }
        const recovery = await recoverLaunchAgentAndRecheckGatewayHealth({
          ...activation,
          updateRun: run,
          assertCurrent: assertReady,
          preserveDefinition,
          health,
          service: resolveGatewayService(),
          port: activation.gatewayPort,
          onProgress,
          expectedVersion: expectedGatewayVersion,
          expectedBuildId: expectedGatewayBuildId,
          env: activation.serviceEnv,
        });
        assertReady();
        const nativeRecovery = recovery.launchAgentRecovery;
        if (nativeRecovery?.status === "recovered" || nativeRecovery?.status === "failed") {
          activationAccepted = nativeRecovery.status === "recovered";
        }
        return recovery;
      },
    });
    lastVerification = verification;
    assertCurrent();
    if (verification.serviceDefinitionRefusal) {
      return await serviceDefinitionRefused(verification.serviceDefinitionRefusal);
    }
    if (verification.stopReason === "still-starting" && activation.result.status !== "error") {
      activation.result.reason = "still-starting";
    }
    if (
      verification.stopReason === "gateway-readiness-pending" ||
      verification.stopReason === "still-starting"
    ) {
      return "readiness-pending" as const;
    }
    if (!verification.ok) {
      params.onVerificationFailure?.(verification.summary);
    } else if (verification.pluginWarnings?.length) {
      params.onPluginWarnings?.(verification.pluginWarnings);
    }
    return verification.ok ? ("ok" as const) : undefined;
  };

  const expectedIdentity = activation.expectedGatewayIdentity ?? activation.result.after;
  const expectedVersion = normalizeOptionalString(expectedIdentity?.version);
  const expectedGatewayBuildId = normalizeOptionalString(expectedIdentity?.buildId);
  if (!activation.shouldRestart) {
    if (!activation.opts.json) {
      defaultRuntime.log(theme.muted("Gateway: updater restart skipped (--no-restart)."));
    }
    if (isPackageUpdate && activation.observePackageReplacement) {
      try {
        await verifyUpdatedGateway({
          ...activation,
          purpose: "package-replacement",
          expectedVersion,
          expectedBuildId: expectedGatewayBuildId,
          waitForStartup: false,
        });
      } catch (error) {
        assertRestartFailureCurrent(error);
        recordServiceReconciliationWarning(
          activation.result,
          activation.serviceEnv,
          `Package update installed; Gateway observation unavailable with --no-restart: ${formatErrorMessage(error)}. Run openclaw gateway status --deep after startup completes.`,
        );
      }
    }
    // Rebind the next start to the launcher without activating it. Staging skips a service
    // that already names the launcher; the link can name the npm package a switch keeps.
    if (activation.result.mode === "git" && (await serviceUsesUpdatedRoot()) !== null) {
      await stageUpdatedInstallGatewayService(activation, preserveDefinition);
    }
    return "ok";
  }
  if (
    (requiresInstallRootRefresh || activation.serviceRuntimeRefreshRequired) &&
    (!activation.refreshServiceEnv || activation.serviceInstallEnv === null)
  ) {
    defaultRuntime.error(
      "The updated installation requires a writable gateway service definition.",
    );
    return await failed();
  }
  if (!activation.opts.json) {
    defaultRuntime.log("");
    defaultRuntime.log(theme.heading("Restarting service..."));
  }
  // Give the serving Gateway time to complete its cooperative restart before verifying.
  // A native restart from inside its service job (update.run) would end this updater.
  if (
    preserveDefinition &&
    activation.gitReleaseRestartMode !== "native" &&
    activation.result.mode === "git" &&
    readPackageReleaseSlotSync(activation.result.root ?? "")
  ) {
    await recordPhase("restarting");
    const waitStartedAtMs = Date.now();
    const handoff = await waitForGitReleaseSuccessor(activation);
    assertCurrent();
    const outcome = await verifyRestartedGateway({
      requireRunningService: true,
      // A missing owner row proves neither turnover nor that the service stopped.
      recoverHealth: handoff.status === "no-incumbent" ? "stopped-stale" : false,
      unverifiedGitHandoff:
        handoff.status === "changed" ? undefined : { ...handoff, waitStartedAtMs },
    });
    if (outcome) {
      return outcome;
    }
    if (
      !lastVerification?.serviceStoppedFree ||
      (readGatewayOwnerLease({ env: serviceEnv, current: true })?.state ?? "dead") !== "dead"
    ) {
      return await failed("restart-health-failed");
    }
  }

  try {
    let expectedGatewayVersion = expectedVersion;
    const canVerifyUpdatedGatewayByVersion =
      expectedGatewayVersion !== undefined &&
      expectedGatewayVersion !== normalizeOptionalString(activation.result.before?.version);
    let restarted = false;
    let refreshedGatewayHealth: GatewayRestartSnapshot | undefined;
    if (activation.refreshServiceEnv && activation.serviceInstallEnv !== null) {
      try {
        await recordPhase("restarting");
        await runUpdatedInstallGatewayCommand(activation, "install");
        // Windows /Run can retain A even after the task script points at B.
        // Reconcile its process with an explicit restart before accepting health.
        if (
          expectedGatewayVersion &&
          (isPackageUpdate || expectedGatewayBuildId) &&
          !(process.platform === "win32" && requiresInstallRootRefresh)
        ) {
          await recordPhase("verifying");
          const { health } = await observeUpdateGatewayReadiness({
            ...activation,
            healthOnly: true,
            deadline: run?.deadline,
            onProgress,
            expectedVersion: expectedGatewayVersion,
            expectedBuildId: expectedGatewayBuildId,
            requireRunningService: true,
          });
          assertCurrent();
          refreshedGatewayHealth =
            health.healthy ||
            health.waitOutcome === "timeout" ||
            health.waitOutcome === "still-starting" ||
            health.runtime.systemd?.startRefusal
              ? health
              : undefined;
        }
      } catch (err) {
        assertRestartFailureCurrent(err);
        if (!activation.definitionRecovery?.unverified) {
          const refusal = await readServiceStartRefusal(err);
          if (refusal) {
            return await serviceDefinitionRefused(refusal);
          }
        }
        const warning =
          `Failed to reconcile gateway service with ${activation.result.root ?? "the updated install"}: ${run?.interrupted ? "the update was interrupted before the service restart finished" : String(err)}. ` +
          `Run \`${formatCliCommand("openclaw gateway install --force", activation.serviceEnv)}\`, then \`${formatCliCommand("openclaw gateway restart", activation.serviceEnv)}\`.`;
        recordServiceReconciliationWarning(activation.result, activation.serviceEnv, warning);
        if (activation.serviceRuntimeRefreshRequired) {
          params.onVerificationFailure?.("service-runtime-refresh-failed");
          throw err;
        }
        if (activation.definitionRecovery?.unverified) {
          params.onVerificationFailure?.("service-definition-rollback-unverified");
          throw err;
        }
        // The update continues on the previous definition, so its refresh is owed.
        recordOwedUpdateStep(run, { id: "service-definition", reason: warning });
        // An install the previous definition does not start (a Git release) is not served.
        if (requiresInstallRootRefresh || (await serviceUsesUpdatedRoot()) === false) {
          return await reconciliationPending();
        }
        if (DEFINITION_DENIAL.test(String(err))) {
          // A writer denial is not a lifecycle grant: revalidate the retained
          // command and manager before using native activation without repair.
          preserveDefinition = true;
          if (verdict?.kind !== "owned") {
            throw err;
          }
          const state = await readGatewayServiceStateForUpdate(
            resolveGatewayService(),
            activation.serviceEnv,
            activation.timeoutMs,
            { managerUid: activation.serviceManagerUid, assertCurrent },
          );
          assertCurrent();
          await revalidateManagedGatewayServiceAfterUpdate({
            state,
            root: activation.result.root ?? verdict.root,
            preManagedServiceStop: {
              serviceManagerUid: activation.serviceManagerUid,
              serviceEnv: activation.serviceEnv,
              serviceUpdateVerdict: { ...verdict, refreshDefinition: false },
            },
          });
          assertCurrent();
          const deadline =
            run?.deadline ?? createGatewayRestartDeadline({ timeoutMs: activation.timeoutMs });
          try {
            activation = {
              ...activation,
              serviceEnv: state.env,
              gatewayPort: await deadline.run(() =>
                deadline.read("retained service port", () =>
                  resolveUpdatedGatewayRestartPort({
                    serviceEnv: state.env,
                    serviceCommand: state.command,
                  }),
                ),
              ),
            };
          } catch (error) {
            if ((await deadline.cleanup) === "unknown") {
              throw new CommandProcessCleanupError({ cause: error });
            }
            throw error;
          } finally {
            if (!run?.deadline) {
              deadline.dispose();
            }
          }
          assertCurrent();
          expectedGatewayVersion = normalizeOptionalString(activation.result.after?.version);
        }
        if (isPackageUpdate) {
          needsServiceRootProof = !canVerifyUpdatedGatewayByVersion;
        }
      }
      if (requiresInstallRootRefresh && (await serviceUsesUpdatedRoot()) !== true) {
        oweServiceDefinitionRefresh(run, activation.result, activation.serviceEnv, assertCurrent);
        return await reconciliationPending();
      }
    }
    // Keep the install's observation, including a pending startup, without restarting it again.
    if (refreshedGatewayHealth) {
      const healthy = await verifyRestartedGateway(
        { requireRunningService: true, health: refreshedGatewayHealth },
        expectedGatewayVersion,
      );
      return healthy ?? (await failed("restart-health-failed"));
    }
    const requireRunning = needsServiceRootProof || activation.requireRunningServiceAfterRestart;
    let restartHealth: GatewayRestartSnapshot | undefined;
    if (canRestartUpdatedInstall() || (!isPackageUpdate && !activation.skipLegacyServiceRestart)) {
      if (!preserveDefinition) {
        await createUpdateConfigSnapshot();
      }
      await recordPhase("restarting");
      const restart = await runUpdatedInstallGatewayCommand(
        {
          ...activation,
          onReadiness: (health) => {
            if (
              health?.healthy &&
              (!requireRunning || hasRunningGatewayService(health)) &&
              health.portUsage?.port === activation.gatewayPort &&
              expectedGatewayVersion &&
              health.gatewayVersion === expectedGatewayVersion &&
              expectedGatewayBuildId &&
              health.gatewayBuildId === expectedGatewayBuildId
            ) {
              health.expectedVersion = expectedGatewayVersion;
              restartHealth = health;
            }
          },
        },
        "restart",
      ).catch((error: unknown) => {
        if (!(error instanceof GatewayRestartHealthError)) {
          throw error;
        }
        // Activation succeeded; the update verifier owns the longer readiness budget.
        skipFurtherHealthRecovery = true;
        defaultRuntime.error("Gateway is not ready yet; continuing update readiness verification.");
        return "accepted" as const;
      });
      restarted = true;
      activationAccepted = restart === "accepted";
      if (needsServiceRootProof && (await serviceUsesUpdatedRoot()) !== true) {
        if (!activation.opts.json) {
          defaultRuntime.log(
            theme.warn("Gateway service did not point at the updated install after restart."),
          );
        }
        return await failed();
      }
    } else if (!activation.opts.json) {
      defaultRuntime.log(theme.muted("Gateway: restart skipped (no installed service found)."));
    }

    if (restarted || activation.requireRunningServiceAfterRestart) {
      const restartHealthy = await verifyRestartedGateway(
        { requireRunningService: requireRunning, health: restartHealth },
        expectedGatewayVersion,
      );
      if (!restartHealthy) {
        if (!activation.opts.json) {
          defaultRuntime.log("");
        }
        return await failed(activationAccepted ? "restart-health-failed" : "failed");
      }
      if (restartHealthy === "readiness-pending" || restartHealthy === "reconciliation-pending") {
        return restartHealthy;
      }
    }

    if (!activation.opts.json && restarted && !preserveDefinition) {
      defaultRuntime.log(theme.success("Daemon restarted successfully."));
      defaultRuntime.log("");
    }
  } catch (err) {
    assertRestartFailureCurrent(err);
    if (!activation.definitionRecovery?.unverified) {
      const refusal = await readServiceStartRefusal(err);
      if (refusal) {
        return await serviceDefinitionRefused(refusal);
      }
    }
    if (err instanceof GatewayRestartHealthError && !needsServiceRootProof) {
      // The installed CLI owns restart retries; observe its final health result
      // without another native mutation.
      const healthy = await verifyRestartedGateway({
        requireRunningService: true,
        recoverHealth: false,
      });
      return healthy ?? (await failed("restart-health-failed"));
    }
    defaultRuntime.error(
      `Gateway: restart failed: ${String(err)}. Code update remains installed; a service stopped for update may still be stopped. ` +
        `Run \`${formatCliCommand("openclaw gateway status --deep", activation.serviceEnv)}\` and ask its service owner to restart it manually.`,
    );
    return await failed();
  }
  return "ok";
}
