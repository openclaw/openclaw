import path from "node:path";
import { detectCurrentSqliteCapabilities, nodeRuntimeFailure } from "../../../node-sqlite.mjs";
import {
  emitNodeSecurityWarning,
  formatNodeSecurityWarning,
  formatUnsupportedNodeVersionMessage,
  SUPPORTED_NODE_VERSION_RANGE,
} from "../../../node-version.mjs";
import { assertConfigWriteAllowedInCurrentMode } from "../../config/config.js";
import { resolveGatewayNativeServiceIdentityConflict } from "../../daemon/constants.js";
import { disableCurrentOpenClawUpdateLaunchdJob } from "../../daemon/launchd.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import { resolveManagedGatewayServiceCommand } from "../../daemon/service-types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  formatExternalSupervisorUpdateRequired,
  isGatewayExternallySupervised,
} from "../../infra/gateway-supervision.js";
import { executeGitCommand } from "../../infra/git-exec.js";
import { readInstallOwner } from "../../infra/install-owner.js";
import { resolveOpenClawPackageRootSync } from "../../infra/openclaw-root.js";
import { settlePendingPackageActivation } from "../../infra/package-update-activation.js";
import { resolveUpdateInstallKind } from "../../infra/update-check.js";
import {
  readControlPlaneUpdateSentinelMeta,
  UPDATE_RUN_ID_ENV,
} from "../../infra/update-control-plane-sentinel.js";
import { readDevUpdateTarget } from "../../infra/update-dev-target.js";
import { createUpdatePreflightDiagnostics } from "../../infra/update-failure-facts.js";
import { normalizeUpdateFailureResult } from "../../infra/update-failure-result.js";
import {
  assertCompleteGitMetadata,
  readGitObjectIdLength,
} from "../../infra/update-git-metadata.js";
import {
  resolveUpdateInstallRoot,
  updateInstallRootsMatch,
} from "../../infra/update-install-root.js";
import {
  POST_CORE_UPDATE_CHANNEL_ENV,
  POST_CORE_UPDATE_ENV,
} from "../../infra/update-post-core-context.js";
import {
  createManagedUpdateRequesterAuthority,
  resolveManagedUpdateRequester,
} from "../../infra/update-requester-authority.js";
import { normalizeControlPlaneUpdateResult } from "../../infra/update-restart-sentinel-payload.js";
import {
  readUpdateResultPolicy,
  sendUpdateResultTelemetry,
} from "../../infra/update-result-telemetry.js";
import { readUpdateRunDriver } from "../../infra/update-run-driver.js";
import {
  adoptUpdateRun,
  createUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  heartbeatUpdateRun,
  reconcileAbandonedUpdateRunsAsync,
  recordUpdateRunPhase,
  recordUpdateRunDiagnostics,
  recordUpdateRunStep,
} from "../../infra/update-run-ledger.js";
import { withUpdateRunRead } from "../../infra/update-run-read-admission.js";
import type { UpdateRunRecord, UpdateRunStep } from "../../infra/update-run-record.js";
import { assertUpdateRecoveryAdmission } from "../../infra/update-run-recovery-admission.js";
import { UPDATE_RECOVERY_KEY_PREFIX } from "../../infra/update-run-recovery-keys.js";
import { inspectUpdateRecovery } from "../../infra/update-run-recovery-schema.js";
import { loadPluginCohortRecovery } from "../../infra/update-run-recovery-store.js";
import {
  assertPluginCohortRecoveryContinuation,
  loadUpdateRecovery,
  type UpdateRecoveryFence,
} from "../../infra/update-run-recovery.js";
import { updateRunStepsFromResultStep } from "../../infra/update-run-step.js";
import {
  AUTO_UPDATE_STEP_TIMEOUT_MS,
  DEFAULT_UPDATE_STEP_TIMEOUT_MS,
  UPDATE_RUNNER_TIMEOUT_MS,
} from "../../infra/update-run-timeouts.js";
import type { UpdateRunResult, UpdateStepProgress } from "../../infra/update-runner-types.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import {
  createSystemPackageOwnershipInspection,
  type SystemPackageOwnershipInspection,
} from "../../infra/update-system-package-ownership.js";
import { loadInstalledPluginIndexInstallRecords } from "../../plugins/installed-plugin-index-records.js";
import { defaultRuntime } from "../../runtime.js";
import { readConfigMachineStateRowInDatabase } from "../../state/config-machine-state-row.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { assertOpenClawStateWriteAllowedAtPath } from "../../state/openclaw-state-ownership-preflight.js";
import { assertGitUpdateOptions } from "../../update/target.js";
import { VERSION } from "../../version.js";
import { exitCliAfterOutput } from "../one-shot-exit.js";
import { reportHostOwnedUpdate } from "./host-owned.js";
import type { UpdateDisplayProgress } from "./progress.js";
import {
  parseUpdateChannel,
  parseUpdateTimeoutMs,
  resolveUpdateRoot,
  type UpdateCommandOptions,
} from "./shared.js";
import { suppressDeprecations } from "./suppress-deprecations.js";
import { resolveForegroundUpdateAdmission } from "./update-command-handoff.js";
import type { UpdateInitializationAdmission } from "./update-command-initialization-types.js";
import {
  admitMutableUpdateSignalRun,
  retireMutableUpdateSignalLedgerRecording,
} from "./update-command-mutable-signals.js";
import { assertUpdatePackageActivationAdmission } from "./update-command-package-activation.js";
import { admitUpdatePreviewSignalRun } from "./update-command-preview-signals.js";
import { UpdateCommandPendingRecoveryFailure } from "./update-command-result.js";
import {
  resolveOwnedManagedUpdateEnv,
  withOwnedManagedUpdateEnv,
  resolveServiceRefreshEnv,
} from "./update-command-service-env.js";
import {
  assertGatewayServiceManagementAllowedForUpdate,
  isGatewayServiceManagementAllowedForUpdate,
  readManagedGatewayServiceForUpdate,
  resolveManagedServicePackageUpdatePlan,
} from "./update-command-service-plan.js";
import { preflightWindowsUpdateTask } from "./update-command-windows-preflight.js";
import { verifyRecordedDataAtRiskBeforeUpdate } from "./update-data-at-risk-guidance.js";

export {
  recordUpdateCommandTarget,
  withUpdatePreviewSignals,
} from "./update-command-preview-signals.js";
export { resolveUpdateCommandAdmissionRoot } from "./update-command-admission-root.js";

export async function resolveUpdateCommandAdmissionEnv(params: {
  opts: UpdateCommandOptions;
  root: string;
  invocationCwd?: string;
  pkgOwnership?: SystemPackageOwnershipInspection;
  expectedForeground?: true;
}): Promise<NodeJS.ProcessEnv> {
  const pkgOwnership =
    params.pkgOwnership ?? createSystemPackageOwnershipInspection(UPDATE_RUNNER_TIMEOUT_MS);
  await pkgOwnership.assertUnowned(params.root);
  let env = resolveServiceRefreshEnv(process.env, params.invocationCwd);
  if (
    await resolveForegroundUpdateAdmission({
      root: params.root,
      env,
      expectedForeground:
        params.expectedForeground ||
        params.opts.run?.completionOwner === "gateway-restart" ||
        undefined,
    })
  ) {
    return env;
  }
  // A preview belongs to its explicit state directory. Real updates follow the
  // same owned service selectors as finalization, then freeze them for all writers.
  if (
    !params.opts.dryRun &&
    !env[UPDATE_RUN_ID_ENV] &&
    isGatewayServiceManagementAllowedForUpdate(env)
  ) {
    const inspected = await readManagedGatewayServiceForUpdate(
      env,
      params.root,
      (await resolveUpdateInstallKind(params.root)) === "package",
    );
    if (inspected) {
      env = resolveOwnedManagedUpdateEnv({
        processEnv: env,
        serviceEnv: mergeGatewayServiceEnv(env, inspected.command),
        serviceDefinitionEnv: resolveManagedGatewayServiceCommand(inspected.command)?.environment,
        invocationCwd: params.invocationCwd,
      });
      // Contradictory native identity must refuse before database or target selection.
      if (resolveGatewayNativeServiceIdentityConflict(env)) {
        assertGatewayServiceManagementAllowedForUpdate(env);
      }
    }
  }
  return env;
}

export async function admitUpdateCommandRun(params: {
  opts: UpdateCommandOptions;
  root: string;
  env: NodeJS.ProcessEnv;
  installKind?: "git" | "package" | "unknown";
  serviceRoot?: string;
  expectedForeground?: true;
  initialization?: UpdateInitializationAdmission;
  assertCurrent?: () => void;
  onAdmitted?: (run: NonNullable<UpdateCommandOptions["run"]>) => void | Promise<void>;
}): Promise<NonNullable<UpdateCommandOptions["run"]>> {
  assertUpdatePackageActivationAdmission(params.root, {
    serviceRoot: params.serviceRoot,
    dryRun: params.opts.dryRun,
  });
  // Engine selection and original-state capture already use this selected service profile.
  const { env } = params;
  // A previous invocation may have died with a sealed restoration plan. Detect
  // it before any writable owner open or history row creation changes that state.
  // An inherited diagnostic run ID is not a durable continuation claim.
  await assertUpdateRecoveryAdmission({ env });
  assertUpdatePackageActivationAdmission(params.root, {
    serviceRoot: params.serviceRoot,
    dryRun: params.opts.dryRun,
  });
  await assertOpenClawStateWriteAllowedAtPath({
    databasePath: resolveOpenClawStateSqlitePath(env),
    env,
    recoverOrphanedSidecars: false,
  });
  const meta = await readControlPlaneUpdateSentinelMeta(env);
  await resolveForegroundUpdateAdmission({
    root: params.root,
    env,
    meta,
    expectedForeground:
      params.expectedForeground ||
      params.opts.run?.completionOwner === "gateway-restart" ||
      undefined,
  });
  // A recorded data-at-risk mark is checked, never ignored, even when already current.
  const settleMark =
    params.opts.dryRun === true || env[POST_CORE_UPDATE_ENV] === "1"
      ? undefined
      : await verifyRecordedDataAtRiskBeforeUpdate(env, parseUpdateTimeoutMs(params.opts.timeout));
  params.assertCurrent?.();
  // Read reporting policy first: nothing may yield between activation admission and creation.
  const reportResult = params.opts.dryRun !== true && (await readUpdateResultPolicy(env));
  assertUpdatePackageActivationAdmission(params.root, {
    serviceRoot: params.serviceRoot,
    dryRun: params.opts.dryRun,
  });
  const driver = readUpdateRunDriver();
  const ledgerOptions = {
    env,
    busyTimeoutMs: parseUpdateTimeoutMs(params.opts.timeout) ?? DEFAULT_UPDATE_STEP_TIMEOUT_MS,
  };
  params.assertCurrent?.();
  const created = createUpdateRun(
    {
      runId: env[UPDATE_RUN_ID_ENV]?.trim() || params.initialization?.runId,
      trigger: "cli",
      preview: params.opts.dryRun === true,
      reportResult,
      origin: { driver, admission: { owner: "installed" } },
      supersedeStaleIdentityless:
        !env[UPDATE_RUN_ID_ENV]?.trim() && env[POST_CORE_UPDATE_ENV] !== "1",
      target: {
        channel: params.opts.channel,
        tag: params.opts.tag,
        ...(params.installKind && params.installKind !== "unknown"
          ? { kind: params.installKind }
          : {}),
        ...(params.installKind === "git" ? { installationMethod: "git-checkout" } : {}),
      },
      before: { version: VERSION },
    },
    ledgerOptions,
  );
  const record = adoptUpdateRun(created.runId, ledgerOptions);
  const run: NonNullable<UpdateCommandOptions["run"]> = {
    runId: record.runId,
    originalRecoveryCapture:
      params.initialization?.originalRecoveryCapture ?? params.opts.run?.originalRecoveryCapture,
    defaultStepTimeoutMs: record.trigger === "campaign" ? AUTO_UPDATE_STEP_TIMEOUT_MS : undefined,
    ...ledgerOptions,
    ...(record.trigger !== "cli" &&
    meta?.runId === record.runId &&
    meta.completionOwner === "gateway-restart"
      ? { completionOwner: "gateway-restart" as const }
      : {}),
  };
  if (
    !env[UPDATE_RUN_ID_ENV] &&
    env.OPENCLAW_UPDATE_RUN_HANDOFF !== "1" &&
    env[POST_CORE_UPDATE_ENV] !== "1"
  ) {
    if (params.opts.dryRun === true) {
      admitUpdatePreviewSignalRun(run, record, env);
    } else {
      admitMutableUpdateSignalRun(run, record);
    }
  }
  // Adoption grants this invocation the run; register its terminal owner before
  // any fallible enrichment can strand the committed row without a result.
  await params.onAdmitted?.(run);
  settleMark?.(record.runId);
  params.assertCurrent?.();
  if (!params.opts.dryRun && !env[UPDATE_RUN_ID_ENV]?.trim()) {
    // Create the ledger before opening its reader; later update work may relocate it.
    await reconcileAbandonedUpdateRunsAsync(
      { excludeRunId: record.runId },
      { ...ledgerOptions, snapshot: true },
    );
    params.assertCurrent?.();
  }
  const requester = resolveManagedUpdateRequester(record.origin.requester);
  run.requesterAuthority = requester?.authorizationSource?.startsWith("profile:")
    ? Object.freeze({
        requester: Object.freeze({ ...requester }),
        isCurrent: () => {
          throw new Error("Profile update continuation has not acquired its native owner.");
        },
      })
    : requester
      ? await createManagedUpdateRequesterAuthority(requester, env)
      : undefined;
  return run;
}

export function createUpdateRunProgress(
  run: NonNullable<UpdateCommandOptions["run"]>,
  progress: UpdateDisplayProgress,
  recordStep: (step: UpdateRunStep) => Promise<UpdateRunRecord | undefined>,
): UpdateStepProgress & {
  deferLedgerWrites: () => void;
  flushLedgerWrites: () => Promise<void>;
  pendingSteps: UpdateRunStep[];
} {
  let deferred = false;
  const driver = readUpdateRunDriver();
  const pendingSteps: UpdateRunStep[] = [];
  let flushFailure: { cause: unknown } | undefined;
  const persist = async (step: UpdateRunStep) => {
    try {
      return await recordStep(step);
    } catch (cause) {
      throw new Error(
        `Could not record update step "${step.step}" (${step.status}): ${formatErrorMessage(cause)}`,
        { cause },
      );
    }
  };
  const record = async (step: UpdateRunStep) => {
    if (flushFailure) {
      throw flushFailure.cause;
    }
    if (deferred) {
      pendingSteps.push(step);
      return undefined;
    }
    return await persist(step);
  };
  return {
    pendingSteps,
    onHeartbeat() {
      if (!deferred) {
        heartbeatUpdateRun(run.runId, driver, run);
      }
    },
    deferLedgerWrites() {
      // Candidate Doctor can advance SQLite beyond this process's reader. Hold
      // activation receipts until the supported runtime owns ledger writes.
      deferred = true;
      retireMutableUpdateSignalLedgerRecording(run);
    },
    async flushLedgerWrites() {
      if (flushFailure) {
        throw flushFailure.cause;
      }
      while (pendingSteps[0]) {
        try {
          await persist(pendingSteps[0]);
        } catch (cause) {
          // A lost reply cannot authorize replay of this receipt or its remaining tail.
          flushFailure = { cause };
          throw cause;
        }
        pendingSteps.shift();
      }
      deferred = false;
    },
    async onStepStart(step) {
      const committed = await record({
        step: step.name,
        status: "in_progress",
        startedAtMs: Date.now(),
      });
      progress.onStepStart?.(step, committed);
    },
    async onStepComplete(step) {
      const endedAtMs = Date.now();
      // A completed step may persist warnings; display its final committed row.
      let committed: UpdateRunRecord | undefined;
      for (const entry of updateRunStepsFromResultStep(step)) {
        committed = await record({
          ...entry,
          startedAtMs: Math.max(0, endedAtMs - step.durationMs),
          endedAtMs,
        });
      }
      progress.onStepComplete?.(step, committed);
    },
  };
}

export function completeUpdateCommandRun(
  input: UpdateRunResult,
  run: UpdateCommandOptions["run"],
  completion: { rolledBack?: boolean; downtimeMs?: number } = {},
): UpdateRunResult {
  const result = normalizeUpdateFailureResult(normalizeControlPlaneUpdateResult(input));
  if (!run) {
    return result;
  }
  const gatewayRestartPending =
    run.completionOwner === "gateway-restart" &&
    run.gatewayRestartRequired === true &&
    result.status === "ok" &&
    !completion.rolledBack;
  // The live updater may hand an unverified foreground activation to the existing
  // post-ready Gateway owner. This is pending publication, never terminal success.
  let ownPluginCohortPending = false;
  if (gatewayRestartPending && run.executorFence) {
    run.deadline?.remainingMs();
    if (run.requesterAuthority?.isCurrent() === false) {
      throw new Error("Foreground update requester is no longer authorized.");
    }
    const pair = loadPluginCohortRecovery(run.runId, { env: run.env, allowNativeRead: true });
    if (pair) {
      assertPluginCohortRecoveryContinuation(
        pair,
        { runId: run.runId, fence: run.executorFence },
        { env: run.env },
      );
      if (
        result.after?.version !== pair.reservation.to.version ||
        (result.after?.buildId ?? null) !== pair.reservation.to.buildId
      ) {
        throw new Error("Foreground update result does not match its retained candidate.");
      }
      ownPluginCohortPending = true;
    }
  }
  // A process-local result cannot complete an operationally pending update or
  // authorize package retirement. Only the durable finalizer may close it.
  const inspected = withUpdateRunRead(
    ({ db }) => {
      const row = readConfigMachineStateRowInDatabase(db, UPDATE_RECOVERY_KEY_PREFIX + run.runId);
      return row ? inspectUpdateRecovery(row.value_json, run.runId) : undefined;
    },
    { env: run.env },
  );
  // A matching historical record only projects its saved outcome. Execution
  // remains strict, while unrelated completed history grants no authority.
  const recovery =
    inspected?.format === "legacy-serving"
      ? inspected.record
      : loadUpdateRecovery(run.runId, { env: run.env });
  if (recovery && !ownPluginCohortPending) {
    // Read the atomic durable outcome; diagnostics never authorize retention cleanup.
    const terminal =
      recovery.terminal &&
      getUpdateRun(run.runId, { env: run.env })?.status === recovery.terminal.status
        ? recovery.terminal
        : undefined;
    const succeeded = terminal?.status === "succeeded";
    return normalizeUpdateFailureResult({
      ...result,
      status: succeeded ? "ok" : "error",
      reason: succeeded
        ? undefined
        : terminal
          ? (recovery.primaryFailure?.code ?? "update-rolled-back")
          : (result.reason ?? "update-recovery-pending"),
      runId: run.runId,
    });
  }
  const recordOptions = { ...run, redactPaths: result.root ? [result.root] : [] };
  // Both finalization and outer CLI unwind come here. A verified restored generation
  // stays with its helper until native recovery finishes; neither caller may close it early.
  const helperRecoveryPending =
    process.env.OPENCLAW_UPDATE_RUN_HANDOFF === "1" &&
    result.recovery?.serviceRestartSafe === true &&
    result.recovery.packageRollbackVerified === true &&
    result.recovery.service === undefined;
  if (!gatewayRestartPending && !helperRecoveryPending) {
    const finished = finishUpdateRun(
      run.runId,
      {
        status: completion.rolledBack
          ? "rolled-back"
          : result.status === "ok"
            ? "succeeded"
            : result.status === "error"
              ? "failed"
              : "skipped",
        diagnostics: result,
        before: result.before,
        reason: result.reason,
        after: result.after,
        downtimeMs: completion.downtimeMs,
      },
      recordOptions,
      (payload) => void sendUpdateResultTelemetry(payload, { env: run.env }),
    );
    if (result.verification) {
      result.recovery = finished.verification.recovery ?? undefined;
    }
  } else {
    recordUpdateRunPhase(
      run.runId,
      gatewayRestartPending ? "restarting" : "requested",
      { before: result.before, after: result.after },
      recordOptions,
    );
    recordUpdateRunDiagnostics(run.runId, result, defaultRuntime.error, recordOptions);
    if (!result.verification) {
      for (const step of result.steps.flatMap(updateRunStepsFromResultStep)) {
        recordUpdateRunStep(run.runId, step, recordOptions);
      }
    }
  }
  return { ...result, runId: run.runId };
}

export async function prepareUpdateCommand(opts: UpdateCommandOptions) {
  // Refuse before preflight can inspect write ownership or admit a live run ledger.
  const runtimeFailure = process.versions.bun
    ? null
    : nodeRuntimeFailure(process.versions.node, await detectCurrentSqliteCapabilities());
  if (runtimeFailure) {
    const root = await resolveUpdateRoot();
    const diagnostics = createUpdatePreflightDiagnostics({
      check: "node-runtime",
      code: "node-runtime-preflight",
      required: `Node ${SUPPORTED_NODE_VERSION_RANGE}`,
      detected: `Node ${process.versions.node} at ${process.execPath}`,
      installRoot: root,
      binaryPath: path.join(root, "openclaw.mjs"),
      remedy: `${formatUnsupportedNodeVersionMessage(process.versions.node)}\n${runtimeFailure}`,
    });
    const error = diagnostics.message;
    if (opts.json) {
      defaultRuntime.writeJson({
        status: "error",
        mode: "unknown",
        reason: "node-runtime-preflight",
        error,
        steps: [],
        durationMs: 0,
      });
    } else {
      defaultRuntime.error(`node-runtime-preflight: ${error}`);
    }
    exitCliAfterOutput(defaultRuntime, 1);
  }
  const nodeSecurityWarning = process.versions.bun
    ? null
    : formatNodeSecurityWarning(process.versions.node);
  if (nodeSecurityWarning) {
    emitNodeSecurityWarning(process.versions.node, defaultRuntime.error);
  }
  const startedAt = Date.now();
  suppressDeprecations();
  const postCoreUpdateResume = process.env[POST_CORE_UPDATE_ENV] === "1";
  const postCoreUpdateChannel = process.env[POST_CORE_UPDATE_CHANNEL_ENV]?.trim();

  const timeoutMs = parseUpdateTimeoutMs(opts.timeout);
  const shouldRestart = opts.restart !== false;
  const requestedChannel = parseUpdateChannel(opts.channel);
  assertGitUpdateOptions({ sha: opts.sha, channel: requestedChannel });
  const devTarget = requestedChannel === "dev" ? readDevUpdateTarget() : undefined;

  // The shim can move during preparation; the loaded module owns the executing generation.
  const executingRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  const discoveredRoot = opts.sourceUpdate?.root ?? (await resolveUpdateRoot());
  const installKind = await resolveUpdateInstallKind(discoveredRoot, { timeoutMs });
  if (installKind === "host") {
    reportHostOwnedUpdate(await readInstallOwner(discoveredRoot), opts);
  }
  if (installKind === "immutable") {
    throw new Error(
      "Immutable installations require the native immutable openclaw update entry point.",
    );
  }
  if (opts.sha !== undefined && installKind !== "git") {
    throw new Error("--sha requires a Git checkout or an adopted immutable installation.");
  }
  if (opts.sha !== undefined) {
    const length = await readGitObjectIdLength(async (...args) => {
      const result = await executeGitCommand(discoveredRoot, args, {
        timeoutMs: timeoutMs ?? DEFAULT_UPDATE_STEP_TIMEOUT_MS,
        operation: "update.inspect",
        terminateOnOutputLimit: true,
      });
      assertCompleteGitMetadata(result);
      return result.code === 0 ? result.stdout.trim() : null;
    });
    if (length === null) {
      throw new Error(
        "Could not determine the Git object format. Check the checkout and retry --sha.",
      );
    }
    if (length !== 40) {
      throw new Error(
        "This Git repository uses SHA-256. This build supports SHA-1 commit pins only; use a SHA-1 checkout or a package install.",
      );
    }
  }
  if (!postCoreUpdateResume && opts.dryRun !== true && isGatewayExternallySupervised()) {
    throw new Error(formatExternalSupervisorUpdateRequired());
  }
  if (opts.sourceUpdate && installKind !== "git") {
    throw new Error("Doctor source update requires the accepted Git checkout.");
  }
  const controlPlaneUpdateSentinelMeta = await readControlPlaneUpdateSentinelMeta();
  const foreground =
    !postCoreUpdateResume &&
    (await resolveForegroundUpdateAdmission({
      root: discoveredRoot,
      meta: controlPlaneUpdateSentinelMeta,
    }));
  if (!postCoreUpdateResume && !foreground && opts.dryRun !== true) {
    preflightWindowsUpdateTask(opts.tag, timeoutMs);
  }
  const pkgOwnership = createSystemPackageOwnershipInspection(
    timeoutMs ?? UPDATE_RUNNER_TIMEOUT_MS,
  );
  // Inspect the invoking installation before a service can redirect its root,
  // runtime or state. This also covers package-to-Git and preview requests.
  await pkgOwnership.assertUnowned(discoveredRoot);
  // A post-core marker cannot bypass pending recovery without the live original
  // owner. Check both roots before config/autostart preparation or history.
  const packageActivationNotes: string[] = [];
  const packageActivationSteps: UpdateStepResult[] = [];
  const admitPackageActivation = async (root: string) => {
    if (!postCoreUpdateResume) {
      const settled = await settlePendingPackageActivation(
        resolveUpdateInstallRoot(root),
        undefined,
        undefined,
        { automatic: true, dryRun: opts.dryRun },
      ).catch((cause: unknown) => {
        throw new UpdateCommandPendingRecoveryFailure(
          { status: "error", mode: "unknown", root, steps: [], durationMs: 0 },
          formatErrorMessage(cause),
          { cause },
        );
      });
      if (settled) {
        const note = `${opts.dryRun ? "Would settle" : "Settled"} previous package update ${settled.operationId} (${settled.reason}); update can proceed past package recovery admission.${settled.resumed ? ` ${settled.resumed}` : ""}${settled.retained ? ` Evidence ${opts.dryRun ? "would be retained" : "retained"} at ${settled.retained}.` : ""}${settled.warning ? ` ${settled.warning}` : ""}`;
        if (opts.dryRun) {
          packageActivationNotes.push(note);
        } else {
          defaultRuntime.error(note);
          // The run does not exist yet; its target preparation records this step.
          packageActivationSteps.push({
            name: "package-publication-recovery",
            command: "settle previous package publication",
            cwd: root,
            durationMs: 0,
            exitCode: 0,
            warnings: [note],
          });
        }
      }
    }
    assertUpdatePackageActivationAdmission(root, {
      continuation: postCoreUpdateResume ? opts.run?.executorFence : undefined,
      dryRun: !postCoreUpdateResume && opts.dryRun,
    });
  };
  await admitPackageActivation(discoveredRoot);
  const servicePlan =
    installKind === "package" && !postCoreUpdateResume && !foreground
      ? await resolveManagedServicePackageUpdatePlan({
          root: discoveredRoot,
          pkgOwnership,
          rebind: shouldRestart,
        })
      : undefined;
  const packageAdmission = {
    continuation: postCoreUpdateResume ? opts.run?.executorFence : undefined,
    serviceRoot: servicePlan?.serviceRoot ?? servicePlan?.rootRedirect?.root,
    dryRun: !postCoreUpdateResume && opts.dryRun,
  };
  if (packageAdmission.serviceRoot && packageAdmission.serviceRoot !== discoveredRoot) {
    await admitPackageActivation(packageAdmission.serviceRoot);
  }
  opts.run?.executorFence?.assertCurrent();
  if (opts.dryRun !== true) {
    await assertOpenClawStateWriteAllowedAtPath({
      databasePath: resolveOpenClawStateSqlitePath(process.env),
      recoverOrphanedSidecars: false,
    });
  }
  opts.run?.executorFence?.assertCurrent();
  const handoffRoot = controlPlaneUpdateSentinelMeta?.root;
  if (handoffRoot) {
    const { assertManagedServiceUpdateHandoffRoot } =
      await import("../../infra/update-managed-service-handoff.js");
    // A release link and the release it selects are one installation; pass one spelling.
    const sameInstallation = (candidate: string | null) =>
      candidate && updateInstallRootsMatch(handoffRoot, candidate) ? handoffRoot : candidate;
    await assertManagedServiceUpdateHandoffRoot({
      expectedRoot: handoffRoot,
      root: sameInstallation(discoveredRoot)!,
      executingRoot: sameInstallation(executingRoot),
      postCore: postCoreUpdateResume,
    });
    opts.run?.executorFence?.assertCurrent();
  }
  assertUpdatePackageActivationAdmission(discoveredRoot, packageAdmission);
  if (opts.dryRun !== true) {
    try {
      assertConfigWriteAllowedInCurrentMode();
    } catch (err) {
      await disableCurrentOpenClawUpdateLaunchdJob().catch(() => undefined);
      throw err;
    }
  }
  return {
    startedAt,
    postCoreUpdateResume,
    ...(nodeSecurityWarning ? { nodeSecurityWarning } : {}),
    postCoreUpdateChannel,
    timeoutMs,
    shouldRestart,
    requestedChannel,
    devTarget,
    controlPlaneUpdateSentinelMeta,
    discoveredRoot,
    installKind,
    servicePlan,
    pkgOwnership,
    ...(packageActivationNotes.length ? { packageActivationNotes } : {}),
    ...(packageActivationSteps.length ? { packageActivationSteps } : {}),
  };
}

/** Prepare mutable runtime state only under the admitted installation owner. */
export async function prepareMutableUpdateRuntime(
  env: NodeJS.ProcessEnv | undefined,
  fence: UpdateRecoveryFence,
) {
  return await withOwnedManagedUpdateEnv(env, async () => {
    fence.assertCurrent();
    await assertOpenClawStateWriteAllowedAtPath({
      databasePath: resolveOpenClawStateSqlitePath(process.env),
    });
    fence.assertCurrent();
    await disableCurrentOpenClawUpdateLaunchdJob().catch(() => undefined);
    fence.assertCurrent();
    const records = await loadInstalledPluginIndexInstallRecords();
    fence.assertCurrent();
    return records;
  });
}
