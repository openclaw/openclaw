import { formatCliCommand } from "../cli/command-format.js";
import type { PreManagedServiceStop } from "../cli/update-cli/update-command-service-maintenance.js";
import { isDefaultInstallIdentity } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  findServiceOwnershipRefusal,
  hasGatewayServiceStopUnsafeError,
} from "../daemon/service-inspection-error.js";
import { GatewayServiceAuthorityError } from "../daemon/service-update-authority.js";
import { resolveDoctorMode } from "../flows/doctor-health-contribution-utils.js";
import { acquireWithWait } from "../infra/acquire-with-wait.js";
import { formatErrorMessage } from "../infra/errors.js";
import { formatGatewayLockFailure } from "../infra/gateway-lock-diagnostics.js";
import { assertLegacyGatewayStoppedForMaintenance } from "../infra/gateway-lock-legacy.js";
import { GatewayLockNamespaceError } from "../infra/gateway-lock-payload.js";
import { GatewayLockError, readActiveGatewayLockIdentity } from "../infra/gateway-lock.js";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { StateDatabaseOfflineMaintenanceError } from "../infra/gateway-state-owner-errors.js";
import { GatewayStateOwnerContentionError } from "../infra/gateway-state-owner.js";
import { findStartupMaintenanceRequiredError } from "../infra/startup-maintenance-required.js";
import type { AgentDatabaseMigrationTarget } from "../infra/state-migrations.media-persistence-targets.js";
import { DoctorUnreadableStateDatabaseError } from "../infra/state-repair-message.js";
import { UPDATE_RUN_ID_ENV } from "../infra/update-control-plane-sentinel.js";
import { createDoctorServiceInspectionBudget } from "../infra/update-doctor-deadline.js";
import { DoctorMaintenanceRefusalError, UpdateDoctorError } from "../infra/update-doctor-result.js";
import type { UpdateFailureFact } from "../infra/update-failure-facts.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { resolveCommandProcessSignal, withCommandProcessScope } from "../process/exec-spawn.js";
import {
  admitDoctorAgentLeases,
  preflightExternalDoctorAgentLease,
} from "./doctor-agent-lease-refusal.js";
import { resolveDoctorUpdateAdmission } from "./doctor-maintenance-admission.js";
import { formatDoctorRecoveryHint, holdDoctorMaintenanceExit } from "./doctor-maintenance-exit.js";
import {
  assertDoctorMaintenanceInspection,
  classifyDoctorMaintenanceRefusal,
  readDoctorGatewayOwnerLease,
  readOfflineAppOwnedDoctorInspection,
} from "./doctor-maintenance-inspection.js";
import {
  assertStaleDoctorGatewayStopped,
  doctorGatewayMaintenanceError,
  inspectStaleDoctorGateway,
  type DoctorStaleGateway,
} from "./doctor-maintenance-stale-service.js";
import { createDoctorMaintenanceState } from "./doctor-maintenance-state.js";
import type { DoctorConfigWriter, DoctorMaintenanceParams } from "./doctor-maintenance-types.js";
import { isDoctorUpdateRepairMode, resolveDoctorRepairMode } from "./doctor-repair-mode.js";
import {
  assertDoctorServiceSelection,
  isServiceRepairExternallyManaged,
  resolveServiceRepairPolicy,
  resolveUpdateParentGatewayActivation,
  shouldManageGatewayService,
} from "./doctor-service-repair-policy.js";
import {
  formatUpdateDoctorServiceStopRefusal,
  recordUpdateDoctorRefusal,
  resolveUpdateDoctorGitRecovery,
} from "./doctor-update-refusal.js";

export async function beginDoctorMaintenance(params: DoctorMaintenanceParams) {
  if (
    !(params.options.repair === true || params.options.yes === true || params.interactiveRepair)
  ) {
    return undefined;
  }
  const remainingServiceInspectionMs = createDoctorServiceInspectionBudget(
    params.serviceInspectionDeadlineAtMs,
  );
  const assertDeadline =
    params.serviceInspectionDeadlineAtMs === undefined ? undefined : remainingServiceInspectionMs;
  assertDeadline?.();
  const sourceEnv = params.env ?? process.env;
  const env = { ...sourceEnv, ...(params.runId ? { [UPDATE_RUN_ID_ENV]: params.runId } : {}) };
  // Ordinary activation remains with the parent. Stale-instance recovery below
  // retains custody through offline repair and verified restoration.
  const repairMode = resolveDoctorRepairMode(params.options, env);
  const updateRepair = isDoctorUpdateRepairMode(repairMode);
  const waitForMaintenance = updateRepair || params.waitForMaintenance === true;
  const parentActivation = updateRepair ? resolveUpdateParentGatewayActivation(env) : undefined;
  // Repair discovery can execute plugins and open writable state. Establish
  // ownership for every admitted repair before running those inspections.
  let stopped: PreManagedServiceStop | undefined;
  let serviceVerdict: PreManagedServiceStop["serviceUpdateVerdict"];
  let stopDeadline: number | undefined;
  let stoppedAtMs: number | undefined;
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    params.runtime.log(message);
  };
  const reportGatewayRecoveryFailure = (error: unknown) => {
    if (stopped?.serviceEnv) {
      const message = `Warning: Doctor could not complete Gateway recovery: ${formatErrorMessage(error)}. ${formatDoctorRecoveryHint(stopped.serviceEnv)}`;
      warnings.push(message);
      params.runtime.error(message);
    }
  };
  const failureFacts: UpdateFailureFact[] = [];
  let repairStoresMayBeOpen = false;
  // Service safety outlives database handles released for an update child.
  let retainStoppedInstallation = false;
  let inspectingActivation = false;
  let staleReplacement: DoctorStaleGateway | undefined;
  let assertUpdateAdmissionReadCurrent: (() => void) | undefined;
  let assertUpdateAdmissionCurrent: (() => void) | undefined;
  let authorityRefused = false;
  const assertAuthority = (assertion: () => void) => {
    try {
      assertion();
    } catch (error) {
      authorityRefused = true;
      throw error;
    }
  };
  const callerAssertCurrent = params.assertCurrent;
  const assertCallerCurrent = callerAssertCurrent
    ? () => assertAuthority(callerAssertCurrent)
    : undefined;
  let cleanupFailure: { error: unknown } | undefined;
  const settle = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (cleanupFailure) {
      throw cleanupFailure.error;
    }
    try {
      return await withCommandProcessScope(operation);
    } catch (error) {
      if (hasCommandProcessCleanupError(error)) {
        // Later caller cleanup cannot resume autostart after an uncertain native effect.
        cleanupFailure ??= { error };
      }
      throw error;
    }
  };
  const acquireStoppedMaintenanceResources = (assertAdmission?: () => void) =>
    acquireWithWait({
      acquire: () => state.acquire(assertAdmission),
      shouldRetry: (error) =>
        stopped?.stopped === true && error instanceof GatewayStateOwnerContentionError,
      deadlineMs: stopDeadline ?? performance.now(),
      pollIntervalMs: 250,
      maxPollIntervalMs: 2_000,
    });
  const throwSettledFailure = (failure: Error | undefined) => {
    if (failure !== undefined) {
      throw failure;
    }
  };
  // A settled state cleanup failure is reported only after Doctor restores what it stopped.
  const releaseAndRestoreAutoStart = (assertCustody?: () => void) =>
    settle(async () => {
      const settledFailure = await state.release();
      const recovery = stopped?.windowsTaskAutoStartRecovery;
      try {
        assertCustody?.();
        if (!retainStoppedInstallation) {
          await settle(async () => recovery?.restore(true));
        }
      } finally {
        if (!cleanupFailure) {
          await settle(async () => recovery?.complete(!retainStoppedInstallation));
        }
      }
      return settledFailure;
    });
  const release = async (assertCustody?: () => void) =>
    throwSettledFailure(await releaseAndRestoreAutoStart(assertCustody));
  const restoreGateway = async (
    cfg: OpenClawConfig,
    assertCustody?: () => void,
    writeConfig?: DoctorConfigWriter,
    assertRestoreAdmission = assertUpdateAdmissionCurrent,
  ) => {
    assertCustody?.();
    const before = stopped;
    const root = params.root;
    if (!before?.serviceEnv || !root) {
      return;
    }
    if (!before.stopped) {
      const { resolveUnstoppedGatewayRestoration } =
        await import("./doctor-maintenance-restoration.js");
      const decision = await resolveUnstoppedGatewayRestoration({
        before,
        serviceEnv: before.serviceEnv,
        root,
        // Custody consent restores our own stop; it does not authorize starting
        // a service the operator had already stopped. Explicit repair retains recovery.
        leaveStopped:
          resolveDoctorMode(cfg) === "remote" ||
          (params.interactiveRepair &&
            params.options.repair !== true &&
            params.options.yes !== true) ||
          resolveDoctorRepairMode(params.options, env).updateInProgress,
        reportStopped: params.reportStoppedService === true,
      });
      if (decision.warning) {
        warn(decision.warning);
      }
      if (!decision.restore) {
        return;
      }
    }
    try {
      const serviceEnv = before.serviceEnv;
      const [
        { restoreDoctorGatewayService },
        { resolveUpdatedGatewayRestartPort },
        { renderRestartDiagnostics, waitForGatewayHealthyRestart },
      ] = await Promise.all([
        import("./doctor-maintenance-restoration.js"),
        import("../cli/update-cli/update-command-service-plan.js"),
        import("../cli/daemon-cli/restart-health.js"),
      ]);
      const restored = await restoreDoctorGatewayService({
        before,
        serviceEnv,
        root,
        env,
        cfg,
        writeConfig,
        options: params.options,
        runtime: params.runtime,
        signal: exit.signal,
        warnings,
        settle,
        assertCustody,
        assertRestoreAdmission,
        assertInstallationAdmission: assertUpdateAdmissionCurrent,
      });
      if (!restored.state) {
        return;
      }
      const { state, service, assertAdmission } = restored;
      const port = await resolveUpdatedGatewayRestartPort({
        config: restored.cfg,
        serviceEnv: state.env,
        serviceCommand: state.command,
      });
      const health = await settle(() =>
        waitForGatewayHealthyRestart({
          service,
          port,
          env: state.env,
          requireRunningService: true,
          ...(staleReplacement
            ? {
                expectedVersion: staleReplacement.version,
                expectedBuildId: staleReplacement.buildId,
              }
            : {}),
        }),
      );
      assertAdmission?.();
      if (
        health.outcome === "starting" ||
        (health.outcome !== "ready" && health.runtime.status === "running")
      ) {
        warn(
          `Warning: Gateway started after Doctor maintenance, but readiness was not verified. ${renderRestartDiagnostics(health).join(" ")} Run \`${formatCliCommand("openclaw gateway status --deep", state.env)}\` or \`${formatCliCommand("openclaw gateway diagnostics export", state.env)}\`.`,
        );
        return;
      }
      if (health.outcome !== "ready") {
        throw doctorGatewayMaintenanceError({
          env,
          phase: "gateway-restoration",
          code: "doctor-gateway-rpc-verification-failed",
          detail: `The managed Gateway did not become ready after Doctor maintenance: ${renderRestartDiagnostics(health).join(" ")}.`,
        });
      }
    } catch (error) {
      if (hasCommandProcessCleanupError(error)) {
        cleanupFailure ??= { error };
        throw error;
      }
      if (error instanceof GatewayServiceAuthorityError) {
        const { recordDoctorGatewayRestorationRefusal } =
          await import("./doctor-maintenance-restoration.js");
        await recordDoctorGatewayRestorationRefusal({
          serviceEnv: before.serviceEnv,
          error,
          before,
          warnings,
          failureFacts,
          runtime: params.runtime,
        });
        return;
      }
      if (error instanceof UpdateDoctorError) {
        throw error;
      }
      throw doctorGatewayMaintenanceError({
        env,
        phase: "gateway-restoration",
        code: findServiceOwnershipRefusal(error)?.reason ?? "doctor-gateway-restoration-failed",
        detail: `The managed Gateway could not be restored after Doctor maintenance: ${String(error)}`,
        cause: error,
      });
    }
    params.runtime.log("Gateway restarted and verified after Doctor maintenance.");
    if (before.stopped && stoppedAtMs !== undefined) {
      const seconds = (Date.now() - stoppedAtMs) / 1000;
      params.runtime.log(`The Gateway was stopped for ${seconds.toFixed(1)} s.`);
    }
    if (staleReplacement) {
      const warning = `Warning: Replaced stale Gateway PID ${staleReplacement.pid ?? "unknown"} through its service manager; verified ${staleReplacement.version} build ${staleReplacement.buildId} after Doctor maintenance.`;
      warn(warning);
    }
  };
  const finish = async (
    initialConfig: OpenClawConfig | undefined,
    assertCustody?: () => void,
    writeConfig?: DoctorConfigWriter,
    assertRestoreAdmission?: () => void,
  ) => {
    const { finishDoctorGatewayMaintenance } = await import("./doctor-maintenance-restoration.js");
    await finishDoctorGatewayMaintenance({
      state,
      stopped: stopped?.stopped === true,
      config: initialConfig,
      assertCustody,
      release: releaseAndRestoreAutoStart,
      restore: (cfg, assertCurrent) =>
        restoreGateway(cfg, assertCurrent, writeConfig, assertRestoreAdmission),
      isCleanupUncertain: () => cleanupFailure !== undefined,
    });
  };
  const admitRepair = async () => {
    inspectingActivation = false;
    await assertLegacyGatewayStoppedForMaintenance(state.env);
    // Retain one process owner across every migration and its resource drainage.
    await admitDoctorAgentLeases({
      state,
      wait: waitForMaintenance,
      acquire: () =>
        acquireStoppedMaintenanceResources(assertDeadline).then(() =>
          assertUpdateAdmissionCurrent?.(),
        ),
      assertCurrent: () => {
        assertCallerCurrent?.();
        assertDeadline?.();
      },
      signal: exit.signal,
      log: params.runtime.log,
    });
    // Lease admission can wait longer than the parent Doctor phase allows.
    assertDeadline?.();
    repairStoresMayBeOpen = true;
  };
  let admissionFailureHandled = false;
  const failAdmission = async (error: unknown, assertStopCustody?: () => void): Promise<never> => {
    admissionFailureHandled = true;
    if (hasCommandProcessCleanupError(error)) {
      reportGatewayRecoveryFailure(error);
      throw error;
    }
    try {
      // Discovery has not run yet; restore a service parked before admission failed.
      if (stopped?.stopped) {
        // A native stop can fail after bootout too. Use the same remaining stop
        // budget before restoration, even when admission was never reached.
        try {
          await acquireStoppedMaintenanceResources();
        } catch (ownershipError) {
          const warning =
            ownershipError instanceof GatewayStateOwnerContentionError
              ? `Warning: The stopped Gateway still holds state ownership after the service stop deadline. Shared-state repair is unsafe while that writer remains active. Restoring its service; run ${formatCliCommand("openclaw gateway status --deep", env)}, then retry ${formatCliCommand("openclaw doctor --fix", env)} after shutdown completes.`
              : `Warning: Doctor could not reacquire maintenance ownership: ${String(ownershipError)} Restoring its service without repairing shared state.`;
          warn(warning);
        }
        await finish(
          undefined,
          assertStopCustody,
          undefined,
          assertStopCustody ?? assertUpdateAdmissionCurrent,
        );
      } else {
        await release();
      }
    } catch (restoreError) {
      reportGatewayRecoveryFailure(restoreError);
      throw new AggregateError([error, restoreError], `${String(error)} ${String(restoreError)}`, {
        cause: restoreError,
      });
    }
    resolveCommandProcessSignal(exit.signal)?.throwIfAborted();
    if (authorityRefused || error instanceof DoctorUnreadableStateDatabaseError) {
      throw error;
    }
    const { GatewayServiceUpdateOwnershipError } =
      await import("../cli/update-cli/update-command-service-plan.js");
    const taskSuspensionDenied =
      error instanceof GatewayServiceUpdateOwnershipError &&
      error.failureFacts.some(
        (fact) =>
          fact.check === "managed-service" && fact.code === "windows-task-elevation-required",
      );
    const newerSchema = findStartupMaintenanceRequiredError(error)?.kind === "newer-schema";
    const legacyLock =
      error instanceof GatewayLockError &&
      error.cause instanceof GatewayLockNamespaceError &&
      error.cause.legacyLock;
    const updateHint =
      legacyLock && updateRepair
        ? `The update didn't finish. Keep the Gateway stopped and retry the same update. When it succeeds, start the Gateway with ${formatCliCommand("openclaw gateway", env)}.\n`
        : "";
    // Released Git drivers consume the original refusal prefix and recovery tail.
    const refusal =
      error instanceof DoctorMaintenanceRefusalError
        ? error
        : new DoctorMaintenanceRefusalError(
            taskSuspensionDenied
              ? `Doctor could not enter maintenance. Windows Task Scheduler denied access while suspending Gateway task autostart. Config migration has not started. Rerun ${formatCliCommand("openclaw doctor --fix", env)} from an elevated terminal (Run as administrator), keeping the same account, installation, profile, and state/config paths.`
              : `Doctor could not enter maintenance. ${updateHint}${error instanceof GatewayLockError ? formatGatewayLockFailure(error) : String(error)}${newerSchema || legacyLock || hasGatewayServiceStopUnsafeError(error) ? "" : ` Stop the Gateway service and other OpenClaw processes using this state, then run ${formatCliCommand("openclaw doctor --fix", env)} from an independent shell.`}`,
            classifyDoctorMaintenanceRefusal(error),
            {
              cause: error,
              ...(error instanceof UpdateDoctorError ? { failureFacts: error.failureFacts } : {}),
            },
          );
    if (newerSchema && process.platform === "darwin") {
      // Lazy: launchd readers load only for this macOS refusal.
      const { describeCompatibleGatewayCli } = await import("./doctor-maintenance-gateway-cli.js");
      const gatewayCli = await describeCompatibleGatewayCli(env, process.argv).catch(
        () => undefined,
      );
      if (gatewayCli) {
        refusal.message += `\n${gatewayCli}`;
      }
    }
    const recovery =
      inspectingActivation && !newerSchema
        ? await resolveUpdateDoctorGitRecovery({ root: params.root })
        : undefined;
    if (recovery) {
      refusal.message += `\n${recovery.message}`;
      recordUpdateDoctorRefusal(refusal.message);
    }
    throw refusal;
  };
  // Admission can stop the service before returning a maintenance handle.
  const exit = holdDoctorMaintenanceExit((message) => {
    warnings.push(message);
    params.runtime.error(message);
  });
  const state = await createDoctorMaintenanceState({
    params,
    env,
    signal: exit.signal,
    deadline: () => stopDeadline,
    assertCurrent: assertCallerCurrent,
    assertReadCurrent: () => assertUpdateAdmissionReadCurrent?.(),
    settle,
    warn,
  });
  try {
    await settle(async () => {
      const externallyManaged = isServiceRepairExternallyManaged(undefined, env);
      if (externallyManaged) {
        await preflightExternalDoctorAgentLease(env, waitForMaintenance, exit.signal);
      }
      if (
        params.root &&
        isDefaultInstallIdentity(env) &&
        !externallyManaged &&
        (await shouldManageGatewayService(env))
      ) {
        const { maybeStopManagedServiceBeforeMutableUpdate } =
          await import("../cli/update-cli/update-command-service-maintenance.js");
        inspectingActivation = true;
        let inspection: PreManagedServiceStop;
        try {
          inspection = await maybeStopManagedServiceBeforeMutableUpdate({
            updateInstallKind: "package",
            root: params.root,
            shouldRestart: true,
            jsonMode: true,
            phase: "inspect",
            timeoutMs: remainingServiceInspectionMs(),
          });
        } catch (error) {
          const offlineApp = await readOfflineAppOwnedDoctorInspection(error, env);
          if (!offlineApp) {
            throw error;
          }
          inspection = offlineApp;
        }
        assertDoctorMaintenanceInspection(inspection, env);
        serviceVerdict = inspection.serviceUpdateVerdict;
        if (
          inspection.running &&
          serviceVerdict?.kind === "owned" &&
          serviceVerdict.requiresInstallRootRefresh &&
          resolveServiceRepairPolicy(env) === "update"
        ) {
          throw new DoctorMaintenanceRefusalError(
            `Doctor could not enter maintenance. The running Gateway uses ${serviceVerdict.root}. Run Doctor from that installation; this update cannot change its launcher. The Gateway was left running.`,
            { kind: "data-at-risk", reason: "gateway-state-unverified" },
          );
        }
        if (serviceVerdict?.kind === "unavailable") {
          // State admission may refuse a live owner before a maintenance handle exists.
          warn(serviceVerdict.message);
        }
        // An offline service is not proof that no update owns it: the package updater
        // replaces the live tree after its stop, outside the service operation lock.
        const observationSignal = resolveCommandProcessSignal(exit.signal) ?? exit.signal;
        const readDuringStartup = async <T>(read: () => T | Promise<T>): Promise<T> => {
          if (!repairMode.updateInProgress) {
            return await read();
          }
          const { readServiceStartupState } =
            await import("../cli/daemon-cli/service-start-maintenance.js");
          return await readServiceStartupState(read, "repair", undefined, {
            signal: observationSignal,
            remainingMs: remainingServiceInspectionMs,
          });
        };
        const readAdmission = async <T>(read: () => T): Promise<T> => {
          try {
            return await readDuringStartup(read);
          } catch (error) {
            authorityRefused = true;
            throw error;
          }
        };
        const admitted =
          inspection.serviceUpdateVerdict?.kind === "absent"
            ? undefined
            : await readAdmission(() =>
                resolveDoctorUpdateAdmission(env, undefined, params.legacyPostCore),
              );
        if (admitted) {
          // Storage guards can run inside a transaction; receipts belong to service admission.
          assertUpdateAdmissionReadCurrent = () => assertAuthority(admitted.assertCurrent);
          const checkAndRecord = () => assertAuthority(admitted.recordContinuation);
          assertUpdateAdmissionCurrent = () =>
            state.resources ? state.run(checkAndRecord) : checkAndRecord();
        }
        if (inspection.serviceUpdateVerdict?.kind === "owned" && inspection.serviceEnv) {
          assertDoctorServiceSelection(env, inspection.serviceEnv);
        }
        staleReplacement = await inspectStaleDoctorGateway({
          root: params.root,
          env,
          before: inspection,
          assertCurrent: admitted && (() => readAdmission(admitted.recordContinuation)),
        });
        if (
          parentActivation !== undefined &&
          !staleReplacement &&
          inspection.serviceUpdateVerdict?.kind === "owned" &&
          inspection.offline !== true
        ) {
          throw new DoctorMaintenanceRefusalError(
            `Doctor could not enter maintenance. Error: ${await formatUpdateDoctorServiceStopRefusal(inspection.serviceEnv ?? env)}`,
            { kind: "data-at-risk", reason: "gateway-state-unverified" },
          );
        }
        const refusal = await readDuringStartup(async () => {
          try {
            await state.acquire(assertDeadline);
          } catch (error) {
            if (state.owner || hasCommandProcessCleanupError(error)) {
              return { error };
            }
            // A running managed Gateway legitimately owns this state until its
            // service is stopped. Any other holder is knowable before that mutation.
            const servingOwner = await readDoctorGatewayOwnerLease(state.env, observationSignal);
            const legacyGatewayLock = servingOwner
              ? undefined
              : await readActiveGatewayLockIdentity({
                  env: inspection.serviceEnv ?? env,
                  requireInspection: true,
                });
            observationSignal.throwIfAborted();
            assertCallerCurrent?.();
            try {
              admitted?.assertCurrent();
            } catch (admissionError) {
              if (
                !repairMode.updateInProgress ||
                !(admissionError instanceof StateDatabaseOfflineMaintenanceError)
              ) {
                authorityRefused = true;
              }
              throw admissionError;
            }
            if (
              !inspection.running ||
              !(
                (servingOwner?.state === "live" && servingOwner.mode === "supervised") ||
                (inspection.servicePid !== undefined &&
                  legacyGatewayLock?.pid === inspection.servicePid)
              )
            ) {
              return { error };
            }
          }
          return undefined;
        });
        if (refusal) {
          throw refusal.error;
        }
        if (inspection.serviceUpdateVerdict?.kind === "owned") {
          inspectingActivation = false;
          if (inspection.serviceEnv) {
            assertDoctorServiceSelection(env, inspection.serviceEnv);
          }
          // Even an owning continuation leaves native activation with its parent.
          if (parentActivation === undefined || staleReplacement) {
            inspection.serviceUpdateVerdict.refreshDefinition =
              inspection.serviceUpdateVerdict.requiresInstallRootRefresh === true;
            const root = params.root;
            const { withGatewayServiceOperationLock } =
              await import("../daemon/service-operation-lock.js");
            await withGatewayServiceOperationLock(
              inspection.serviceEnv ?? env,
              async (assertStopCustody) => {
                let assertServiceCurrent = assertUpdateAdmissionCurrent;
                try {
                  await settle(async () => {
                    try {
                      stopDeadline = performance.now() + GATEWAY_SERVICE_STOP_TIMEOUT_MS;
                      const stopService = () =>
                        maybeStopManagedServiceBeforeMutableUpdate({
                          updateInstallKind: "package",
                          root,
                          shouldRestart: true,
                          jsonMode: true,
                          expectedService: inspection,
                          retainNativeIdentity: true,
                          timeoutMs: remainingServiceInspectionMs(),
                          assertCurrent: () => {
                            assertCallerCurrent?.();
                            assertServiceCurrent?.();
                          },
                          assertDeadline,
                          warn,
                          onStopped: (before) => {
                            stopped = before;
                            assertServiceCurrent = assertStopCustody;
                            // Reported when the native stop completes; preparation kept serving.
                            stoppedAtMs ??= Date.now();
                          },
                        });
                      // The drain's auth probe borrows state custody acquired before stopping.
                      stopped = await (state.resources
                        ? state.resources.run(stopService)
                        : stopService());
                      assertServiceCurrent = assertUpdateAdmissionCurrent;
                      assertDoctorMaintenanceInspection(stopped, env);
                      if (stopped.serviceUpdateVerdict?.kind === "unavailable") {
                        warn(stopped.serviceUpdateVerdict.message);
                      }
                      if (staleReplacement && stopped.serviceEnv) {
                        await assertStaleDoctorGatewayStopped({
                          stale: staleReplacement,
                          env: stopped.serviceEnv,
                          stopped,
                          stopDeadline,
                          remainingServiceInspectionMs,
                          signal: exit.signal,
                          assertCurrent: assertUpdateAdmissionCurrent,
                        });
                      }
                    } catch (error) {
                      if (!staleReplacement || hasCommandProcessCleanupError(error)) {
                        throw error;
                      }
                      throw doctorGatewayMaintenanceError({
                        env,
                        phase: "gateway-stop",
                        code: "stale-gateway-stop-failed",
                        detail: String(error),
                        cause: error,
                      });
                    }
                    if (stopped?.stopped) {
                      stoppedAtMs ??= Date.now();
                      params.runtime.log("Stopped the managed Gateway for Doctor repair.");
                      // Forced termination cannot run our restoration finalizer.
                      params.runtime.log(
                        `Doctor stopped it because its repairs write state that the running Gateway also writes, and restores it after repairs settle. If forcibly terminated: ${formatDoctorRecoveryHint(stopped.serviceEnv ?? env)}`,
                      );
                    }
                    await admitRepair();
                    assertStopCustody();
                  });
                } catch (error) {
                  // Recovery handles can retain the stop assertion (Windows autostart).
                  assertServiceCurrent = assertStopCustody;
                  // No repair ran. Reverse only our own stop under its retained
                  // native grant; normal finish still requires update admission.
                  await failAdmission(error, assertStopCustody);
                }
              },
            );
          }
        } else if (serviceVerdict?.kind !== "unavailable" && serviceVerdict?.kind !== "absent") {
          params.runtime.log(
            "The stopped Gateway service was left unchanged; repairing Doctor's selected state only.",
          );
        }
      }
      if (!repairStoresMayBeOpen) {
        await admitRepair();
      }
      stopped?.windowsTaskAutoStartRecovery?.beginMutation();
      retainStoppedInstallation =
        stopped?.serviceUpdateVerdict?.kind === "owned" &&
        stopped.serviceUpdateVerdict.requiresInstallRootRefresh === true;
      await state.prepareRepair(assertDeadline);
    });
  } catch (error) {
    try {
      if (admissionFailureHandled) {
        throw error;
      }
      await failAdmission(error);
    } finally {
      exit.release(true);
    }
  }
  let custody: "held" | "restoring" | "released" = "held";
  const assertHeld = (receiver: unknown, operation: string) => {
    if (receiver !== maintenance || custody !== "held") {
      throw new Error(`${operation} requires its original live maintenance owner.`);
    }
  };
  const maintenance = {
    signal: exit.signal,
    serviceUpdateVerdict: serviceVerdict,
    warnings,
    failureFacts,
    get databaseWrites() {
      return state.receipt;
    },
    run: <T>(operation: () => T) => state.run(operation),
    releaseState: async () => throwSettledFailure(await settle(() => state.release())),
    async repairSqliteNoCow(paths: readonly string[]) {
      assertHeld(this, "SQLite NOCOW repair");
      const result = await settle(() => state.repairSqliteNoCow(paths));
      for (const message of result.changes) {
        params.runtime.log(message);
      }
      for (const message of result.warnings) {
        warn(message);
      }
    },
    async enableSqliteReclamation(agents: readonly AgentDatabaseMigrationTarget[]) {
      assertHeld(this, "SQLite reclamation");
      const result = await settle(() => state.enableSqliteReclamation(agents));
      for (const message of result.warnings) {
        warn(message);
      }
    },
    async release() {
      if (this !== maintenance) {
        throw new Error("Gateway restoration requires its original live maintenance owner.");
      }
      custody = "released";
      try {
        await release();
      } catch (error) {
        exit.release(true);
        throw error;
      } finally {
        exit.release();
      }
    },
    async finish(
      initialConfig: OpenClawConfig | undefined,
      writeConfig?: DoctorConfigWriter,
      failure?: unknown,
    ) {
      if (cleanupFailure) {
        reportGatewayRecoveryFailure(cleanupFailure.error);
        throw cleanupFailure.error;
      }
      const assertCustody = (expected: typeof custody = "restoring") => {
        if (this !== maintenance || custody !== expected) {
          throw new Error("Gateway restoration requires its original live maintenance owner.");
        }
      };
      assertCustody("held");
      custody = "restoring";
      let failed = failure !== undefined;
      try {
        await finish(initialConfig, assertCustody, writeConfig);
      } catch (restoreError) {
        reportGatewayRecoveryFailure(restoreError);
        failed = true;
        if (failure !== undefined) {
          throw new AggregateError(
            [failure, restoreError],
            `${formatErrorMessage(failure)} ${formatErrorMessage(restoreError)}`,
            { cause: restoreError },
          );
        }
        throw restoreError;
      } finally {
        custody = "released";
        exit.release(failed);
      }
    },
  };
  return maintenance;
}
