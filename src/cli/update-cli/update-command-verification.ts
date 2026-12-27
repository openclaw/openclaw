import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { resolveStateDir } from "../../config/paths.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { resolveGatewayRestartLogPath } from "../../daemon/restart-logs.js";
import type { SystemdServiceStartRefusal } from "../../daemon/service-inspection-error.js";
import type { GatewayServiceRuntime } from "../../daemon/service-runtime.js";
import { resolveGatewayService } from "../../daemon/service.js";
import { readGatewayOwnerLease } from "../../infra/gateway-owner-lease.js";
import { settleGitReleaseTrial } from "../../infra/git-release.js";
import { inspectPortUsage } from "../../infra/ports-inspect.js";
import {
  normalizeUpdateFailureFacts,
  type UpdateFailureFact,
} from "../../infra/update-failure-facts.js";
import {
  getUpdateRun,
  recordUpdateRunStep,
  recordUpdateRunVerification,
} from "../../infra/update-run-ledger.js";
import { updateRunStepsFromResultStep } from "../../infra/update-run-step.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import { redactSupportDiagnosticLine } from "../../logging/diagnostic-support-redaction.js";
import {
  CommandProcessCleanupError,
  hasCommandProcessCleanupError,
} from "../../process/exec-result.js";
import { defaultRuntime } from "../../runtime.js";
import { formatCliCommand } from "../command-format.js";
import { createGatewayRestartDeadline } from "../daemon-cli/restart-health-deadline.js";
import { getGatewayChannelWarnings } from "../daemon-cli/restart-health-diagnostics.js";
import { GATEWAY_RESTART_PROBE_TIMEOUT_MS } from "../daemon-cli/restart-health-probe.js";
import {
  renderRestartDiagnostics,
  type GatewayRestartSnapshot,
} from "../daemon-cli/restart-health.js";
import { allListenersOwnedByRuntimePid } from "../daemon-cli/restart-port-ownership.js";
import type { UpdateCommandOptions } from "./shared.js";
import type { FinishUpdateParams } from "./update-command-finish-types.js";
import {
  createPluginUpdateWarning,
  type PluginUpdateWarning,
} from "./update-command-plugins-internals.js";
import {
  captureUpdateGatewayReadinessOwner,
  gatewayReadinessPending,
  observeUpdateGatewayReadiness,
  verifyPreviousGatewayForUpdate,
  type UpdateGatewayReadinessParams,
} from "./update-command-readiness.js";
import { isPackageManagerUpdateMode } from "./update-command-service-command.js";
import type { PreManagedServiceStop } from "./update-command-service-context-types.js";

export async function readFailedUpdateGatewayState(
  run: UpdateCommandOptions["run"],
  env: NodeJS.ProcessEnv,
  timeoutMs = resolveTimeoutMs(
    "cli.restart-health-probe.gateway-restart-probe",
    GATEWAY_RESTART_PROBE_TIMEOUT_MS,
  ),
): Promise<UpdateRunResult["verification"]> {
  if (!run) {
    return undefined;
  }
  const executor = run.executorFence;
  executor?.assertCurrent();
  const deadline =
    run.deadline ??
    createGatewayRestartDeadline({
      timeoutMs: Math.min(
        timeoutMs,
        resolveTimeoutMs(
          "cli.restart-health-probe.gateway-restart-probe",
          GATEWAY_RESTART_PROBE_TIMEOUT_MS,
        ),
      ),
    });
  let runtime: GatewayServiceRuntime | undefined;
  try {
    runtime = await deadline.run(() =>
      deadline.read("failed update service state", () =>
        resolveGatewayService().readRuntime(env, { timeoutMs: deadline.remainingMs() }),
      ),
    );
  } catch (error) {
    const cleanup = await deadline.cleanup;
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    if (cleanup === "unknown") {
      throw new CommandProcessCleanupError({ cause: error });
    }
  } finally {
    if (!run.deadline) {
      deadline.dispose();
    }
  }
  executor?.assertCurrent();
  const verified = getUpdateRun(run.runId, { env: run.env })?.verification;
  if (
    runtime?.status === "running" &&
    typeof runtime.pid === "number" &&
    verified?.serviceRunning === true &&
    verified.pid === runtime.pid
  ) {
    const facts = { ...verified };
    delete facts.recovery;
    delete facts.rollbackOutcome;
    return facts;
  }
  return {
    serviceRunning:
      runtime?.status === "running" ? true : runtime?.status === "stopped" ? false : undefined,
    pid: typeof runtime?.pid === "number" ? runtime.pid : undefined,
    runningVersion: undefined,
    runningBuildId: undefined,
    versionMatch: undefined,
    readyz: false,
    coreReady: false,
    settled: false,
    channelsReady: false,
  };
}

async function hasObservedGatewayLaunch(
  params: Pick<FinishUpdateParams, "opts" | "preManagedServiceStop">,
  result: UpdateRunResult,
): Promise<boolean> {
  const expectedVersion = result.after?.version;
  const previousVersion = result.before?.version;
  if (!expectedVersion || !previousVersion || expectedVersion === previousVersion) {
    return false;
  }
  const run = params.opts.run;
  const env = params.preManagedServiceStop?.serviceEnv ?? run?.env ?? process.env;
  let verified: UpdateRunResult["verification"];
  try {
    verified = await readFailedUpdateGatewayState(run, env);
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return false;
  }
  const pid = verified?.pid;
  const expectedBuildId = result.after?.buildId;
  if (
    verified?.serviceRunning !== true ||
    typeof pid !== "number" ||
    typeof verified.port !== "number" ||
    verified.runningVersion !== expectedVersion ||
    verified.versionMatch === false ||
    (expectedBuildId && verified.runningBuildId !== expectedBuildId)
  ) {
    return false;
  }
  try {
    const usage = await inspectPortUsage(verified.port, {
      knownRuntimePid: pid,
      signal: AbortSignal.timeout(
        resolveTimeoutMs(
          "cli.restart-health-probe.gateway-restart-probe",
          GATEWAY_RESTART_PROBE_TIMEOUT_MS,
        ),
      ),
    });
    return allListenersOwnedByRuntimePid(usage.listeners, pid);
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return false;
  }
}

export async function releaseLaunchedState(
  params: Pick<
    FinishUpdateParams,
    "opts" | "rollbackBlockedReason" | "originalManagedServiceRuntime" | "preManagedServiceStop"
  >,
  restarted: string,
  result: UpdateRunResult,
): Promise<boolean> {
  const run = params.opts.run;
  if (
    !run ||
    restarted !== "restart-health-failed" ||
    params.rollbackBlockedReason !== "state-migrated-no-rollback" ||
    params.originalManagedServiceRuntime ||
    !(await hasObservedGatewayLaunch(params, result))
  ) {
    return false;
  }
  try {
    recordUpdateRunVerification(
      run.runId,
      { rollbackOutcome: { status: "not-attempted", reason: "state-migrated-no-rollback" } },
      run,
    );
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return false;
  }
  params.rollbackBlockedReason = undefined;
  return true;
}

export async function recordFailedUpdateGatewayState(
  run: UpdateCommandOptions["run"],
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
  timeoutMs?: number,
): Promise<void> {
  const facts = await readFailedUpdateGatewayState(run, env, timeoutMs);
  assertCurrent();
  if (run && facts) {
    recordUpdateRunVerification(run.runId, facts, run);
  }
}

export async function verifyPreviousManagedGatewayForUpdate(
  params: Parameters<typeof verifyPreviousGatewayForUpdate>[0] & {
    service: PreManagedServiceStop;
    onVerification: (verified: boolean) => void;
  },
): Promise<void> {
  const verdict = params.service.serviceUpdateVerdict;
  const installationDrift = verdict?.kind === "owned" && verdict.requiresInstallRootRefresh;
  const identity = installationDrift
    ? await (
        await import("./update-command-package-identity.js")
      ).readPackageUpdateIdentity(params.root)
    : undefined;
  params.assertCurrent?.();
  let verified = false;
  params.onVerification(false);
  if (!installationDrift || identity?.version) {
    verified = await verifyPreviousGatewayForUpdate({
      ...params,
      expectedVersion: identity?.version ?? undefined,
      gatewayPort: params.service.servicePort,
      waitForStartup: false,
    });
    params.onVerification(verified);
    if (verified && identity?.version) {
      params.service.serviceIdentity = { ...identity, version: identity.version };
    }
  }
  params.assertCurrent?.();
  const run = params.opts.run;
  if (run) {
    recordUpdateRunStep(
      run.runId,
      {
        step: "previous gateway verification",
        status: "completed",
        detail: verified
          ? "Previous package is running and ready."
          : "Previous gateway was not verified; automatic rollback cannot restart it.",
        endedAtMs: Date.now(),
      },
      run,
    );
  }
}

function updateGatewayHealthFacts(
  health: GatewayRestartSnapshot,
  port: number,
  readyz: boolean,
  coreReady?: boolean,
): NonNullable<UpdateRunResult["verification"]> {
  return {
    serviceRunning:
      health.runtime.status === "running"
        ? true
        : health.runtime.status === "stopped"
          ? false
          : undefined,
    pid: typeof health.runtime.pid === "number" ? health.runtime.pid : undefined,
    port,
    runningVersion: health.gatewayVersion ?? undefined,
    runningBuildId: health.gatewayBuildId ?? undefined,
    versionMatch:
      health.expectedVersion && health.gatewayVersion != null
        ? health.gatewayVersion === health.expectedVersion && !health.buildIdMismatch
        : undefined,
    pluginErrors: [
      ...(health.activatedPluginErrors?.map((error) => JSON.stringify(error)) ?? []),
      ...(health.unavailablePlugins?.map((error) => JSON.stringify(error)) ?? []),
    ],
    channelsReady: readyz && getGatewayChannelWarnings(health).length === 0,
    settled: health.healthy,
    readyz,
    ...(coreReady !== undefined ? { coreReady } : {}),
  };
}

function verifiedLateGitSuccessor(
  params: UpdateGatewayReadinessParams,
  health: GatewayRestartSnapshot,
  incumbentPid: number | undefined,
  waitStartedAtMs: number,
): boolean {
  const { runtime, portUsage } = health;
  if (
    !incumbentPid ||
    !params.expectedVersion ||
    health.gatewayVersion !== params.expectedVersion ||
    !params.expectedBuildId ||
    health.gatewayBuildId !== params.expectedBuildId ||
    runtime.status !== "running" ||
    runtime.pid === undefined ||
    portUsage.status !== "busy" ||
    !allListenersOwnedByRuntimePid(portUsage.listeners, runtime.pid)
  ) {
    return false;
  }
  const listenerPid = portUsage.listeners[0]?.pid;
  if (
    !listenerPid ||
    listenerPid === incumbentPid ||
    !portUsage.listeners.every((listener) => listener.pid === listenerPid)
  ) {
    return false;
  }
  try {
    const owner = readGatewayOwnerLease({
      env: params.serviceEnv,
      port: params.gatewayPort,
      current: true,
    });
    return Boolean(
      owner?.owner &&
      owner.state === "live" &&
      !owner.expired &&
      owner.pid === listenerPid &&
      owner.listeningAt !== undefined &&
      owner.listeningAt > waitStartedAtMs &&
      owner.listeningAt <= Date.now(),
    );
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return false;
  }
}

export async function verifyUpdatedGateway(
  params: UpdateGatewayReadinessParams & {
    result: UpdateRunResult;
    opts: UpdateCommandOptions;
    onVerified?: (verifiedAtMs: number) => void;
    unverifiedGitHandoff?: { incumbentPid?: number; waitStartedAtMs?: number };
    purpose?: "recovery" | "package-replacement";
    rollbackBlockedReason?: FinishUpdateParams["rollbackBlockedReason"];
  },
): Promise<{
  ok: boolean;
  summary: string;
  stopReason?: "still-starting" | "gateway-readiness-pending";
  serviceStoppedFree?: true;
  pluginWarnings?: PluginUpdateWarning[];
  serviceDefinitionRefusal?: SystemdServiceStartRefusal;
}> {
  const startedAtMs = Date.now();
  const { proofOptions, assertCurrent } = captureUpdateGatewayReadinessOwner(params);
  const { health, readyz, http, launchAgentRecovery } = await observeUpdateGatewayReadiness({
    ...params,
    assertCurrent,
    deadline: params.opts.run?.deadline ?? params.deadline,
  });
  const coreReady = http?.coreReady ?? readyz;
  const verificationWarnings = getGatewayChannelWarnings(health, http).map(({ id, error }) =>
    redactSupportDiagnosticLine(
      `Channel health warning (${id}: ${error}). Run openclaw channels status --probe or openclaw health --json to inspect it.`,
      { env: params.serviceEnv, stateDir: resolveStateDir(params.serviceEnv) },
    ),
  );
  if (health.healthy && health.authenticationError) {
    verificationWarnings.push(
      redactSupportDiagnosticLine(
        `Gateway RPC authentication rejected (${health.authenticationError}); verified through local HTTP readiness and runtime identity.`,
        { env: params.serviceEnv, stateDir: resolveStateDir(params.serviceEnv) },
      ),
    );
  }
  if (health.healthy && health.protocolMismatch) {
    verificationWarnings.push(
      redactSupportDiagnosticLine(
        `Gateway RPC protocol differs from this updater (${health.protocolMismatch}); verified through local HTTP readiness and runtime identity.`,
        { env: params.serviceEnv, stateDir: resolveStateDir(params.serviceEnv) },
      ),
    );
  }
  if (launchAgentRecovery && launchAgentRecovery.status !== "not-needed") {
    defaultRuntime.error(
      launchAgentRecovery.status === "recovered"
        ? launchAgentRecovery.message
        : launchAgentRecovery.detail,
    );
  }
  const serviceRunning = !params.requireRunningService || health.runtime.status === "running";
  const before = params.result.before;
  const distinctCore =
    (before?.version && params.expectedVersion && before.version !== params.expectedVersion) ||
    (before?.buildId && params.expectedBuildId && before.buildId !== params.expectedBuildId);
  const handoffPending =
    health.healthy &&
    params.unverifiedGitHandoff &&
    (!distinctCore || params.result.postUpdate?.plugins?.changed) &&
    !verifiedLateGitSuccessor(
      params,
      health,
      params.unverifiedGitHandoff.incumbentPid,
      params.unverifiedGitHandoff.waitStartedAtMs ?? startedAtMs,
    );
  const observed = updateGatewayHealthFacts(health, params.gatewayPort, readyz, http?.coreReady);
  if (handoffPending) {
    observed.settled = false;
  }
  assertCurrent();
  if (params.purpose === "recovery") {
    params.result.verification = observed;
  } else if (proofOptions.run) {
    recordUpdateRunVerification(proofOptions.run.runId, observed, proofOptions.run);
  }
  const serviceDefinitionRefusal = health.runtime?.systemd?.startRefusal;
  if (
    params.purpose !== "package-replacement" &&
    serviceDefinitionRefusal &&
    (!health.healthy || !serviceRunning || !coreReady)
  ) {
    return {
      ok: false,
      summary: serviceDefinitionRefusal.message,
      serviceDefinitionRefusal,
    };
  }
  const recordVerificationStep = (
    failureFacts?: UpdateFailureFact[],
    detail?: string,
    warning?: string,
    endedAtMs = Date.now(),
  ) => {
    const step: UpdateStepResult = {
      name:
        params.purpose === "recovery"
          ? "gateway recovery verification"
          : params.result.recovery?.packageRollbackVerified
            ? "rollback gateway verification"
            : "gateway verification",
      command: "gateway verification",
      cwd: params.result.root ?? process.cwd(),
      durationMs: endedAtMs - startedAtMs,
      exitCode: failureFacts ? 1 : warning && params.purpose === "recovery" ? null : 0,
      ...(failureFacts ? { failureFacts } : {}),
      ...(verificationWarnings.length
        ? { warnings: [...(warning ? [warning] : []), ...verificationWarnings] }
        : {}),
      ...(warning
        ? {
            ...(params.purpose === "package-replacement"
              ? {}
              : { termination: "timeout" as const }),
            advisory: { kind: "recoverable-maintenance" as const, message: warning },
          }
        : {}),
    };
    const index = params.result.steps.findIndex((entry) => entry.name === step.name);
    if (index === -1) {
      params.result.steps.push(step);
    } else {
      params.result.steps[index] = step;
    }
    const run = proofOptions.run;
    if (run && params.purpose !== "recovery") {
      for (const row of updateRunStepsFromResultStep(step)) {
        if (row.step === step.name) {
          row.startedAtMs = startedAtMs;
        }
        assertCurrent();
        recordUpdateRunStep(
          run.runId,
          { failureFacts: undefined, ...row, endedAtMs, detail: row.detail ?? detail },
          run,
        );
      }
    }
  };
  if (health.healthy && serviceRunning && coreReady && !handoffPending) {
    const pluginFailures = new Map<string, string>();
    for (const failure of health.activatedPluginErrors ?? []) {
      pluginFailures.set(failure.id, failure.error);
    }
    for (const failure of health.unavailablePlugins ?? []) {
      pluginFailures.set(failure.id, `${failure.reason}: ${failure.detail}`);
    }
    const pluginWarnings = Array.from(pluginFailures, ([pluginId, reason]) =>
      createPluginUpdateWarning({ pluginId, reason, kind: "load", env: params.serviceEnv }),
    );
    assertCurrent();
    const verifiedAtMs = Date.now();
    params.onVerified?.(verifiedAtMs);
    await settleGitReleaseTrial(params.result.root ?? null).catch(() => {});
    assertCurrent();
    recordVerificationStep(undefined, undefined, undefined, verifiedAtMs);

    if (!params.opts.json) {
      defaultRuntime.log(
        theme.success(
          params.purpose === "recovery"
            ? "Gateway: verified serving after update failure."
            : "Gateway: restarted and verified.",
        ),
      );
      for (const warning of [
        ...pluginWarnings.map((entry) => entry.message),
        ...verificationWarnings,
      ]) {
        defaultRuntime.log(theme.warn(warning));
      }
    }
    return {
      ok: true,
      summary: health.authenticationError
        ? "Gateway service, version, and readiness verified through local HTTP; RPC authentication needs attention."
        : verificationWarnings.length > 0
          ? "Gateway service, version, and readiness verified; channel warnings need attention."
          : pluginWarnings.length > 0
            ? "Gateway service, version, channels, and readiness verified; plugin failures need a retry."
            : "Gateway service, version, plugins, channels, and readiness verified.",
      ...(pluginWarnings.length > 0 ? { pluginWarnings } : {}),
    };
  }
  if (
    params.purpose !== "package-replacement" &&
    (handoffPending || gatewayReadinessPending(health))
  ) {
    const summary = handoffPending
      ? "Gateway is serving, but the cooperative Git release restart remains unverified."
      : "Gateway is still starting; readiness remains unverified.";
    const incumbentPid = params.unverifiedGitHandoff?.incumbentPid;
    const detail = [
      handoffPending
        ? `${summary}${incumbentPid ? ` Previous Gateway PID: ${incumbentPid}.` : ""} No second restart was requested.`
        : "Gateway readiness is pending; leaving the observed running process starting without another recovery restart or rollback.",
      ...renderRestartDiagnostics(health),
      ...(http ? [`Last HTTP readiness response: ${http.readyz ?? "unavailable"}.`] : []),
      `Keep recovery backups and check progress with \`${formatCliCommand("openclaw gateway status --deep")}\`.`,
    ].join("\n");
    recordVerificationStep(undefined, detail, detail);
    defaultRuntime.error(detail);
    return {
      ok: false,
      summary,
      stopReason:
        health.waitOutcome === "still-starting" ? "still-starting" : "gateway-readiness-pending",
    };
  }
  const httpFailed = http !== undefined && !coreReady;
  const diagnosticLines: [string, ...string[]] = [
    params.purpose === "package-replacement"
      ? "Package update installed; Gateway readiness remains unverified with --no-restart. Its replacement restart may still be starting."
      : params.purpose === "recovery"
        ? "Gateway recovery check did not verify serving health."
        : "Gateway did not become healthy after restart.",
    ...(httpFailed ? ["Gateway /readyz did not return HTTP 200."] : []),
    ...(health.healthy && params.requireRunningService
      ? ["Gateway responded, but the managed service did not report running after restart."]
      : []),
    ...renderRestartDiagnostics(health),
    ...(launchAgentRecovery && launchAgentRecovery.status !== "not-needed"
      ? [
          launchAgentRecovery.status === "recovered"
            ? `LaunchAgent recovery: ${launchAgentRecovery.message}`
            : `LaunchAgent recovery failed: ${launchAgentRecovery.detail}`,
        ]
      : []),
    `Restart log: ${resolveGatewayRestartLogPath(params.serviceEnv)}`,
    `Run \`${formatCliCommand("openclaw gateway status --deep")}\` for details.`,
  ];
  const platform = process.platform;
  const restartCommand = formatCliCommand("openclaw gateway restart");
  const installCommand = formatCliCommand("openclaw gateway install --force");
  const statusCommand = formatCliCommand("openclaw gateway status --deep");
  const condition =
    platform === "darwin"
      ? "LaunchAgent is installed but not loaded"
      : platform === "linux"
        ? "systemd user service is missing, stale, or not active"
        : platform === "win32"
          ? "gateway Scheduled Task or Windows login item is missing, stale, or not running"
          : "local service manager reports the gateway service is missing, stale, or not running";
  const session = platform === "darwin" ? "logged-in macOS user session" : "same user account";
  diagnosticLines.push(
    `Recovery: run \`${restartCommand}\`; if the ${condition}, run \`${installCommand}\` from the ${session}, then rerun \`${statusCommand}\`.`,
  );
  const beforeVersion = normalizeOptionalString(params.result.before?.version);
  const refusal = params.rollbackBlockedReason ?? params.result.rollbackOutcome?.reason;
  if (refusal === "state-migrated-no-rollback" || refusal === "rollback-state-unverified") {
    diagnosticLines.push(
      refusal === "state-migrated-no-rollback"
        ? "Rollback: unavailable; update state was migrated, so keep this installation installed."
        : "Rollback: unavailable; rollback safety could not be verified, so keep this installation installed.",
    );
  } else if (isPackageManagerUpdateMode(params.result.mode) && beforeVersion) {
    diagnosticLines.push(
      `Rollback: reinstall OpenClaw ${beforeVersion} with the same package manager, then rerun \`${installCommand}\`.`,
    );
  }
  const reason = health.versionMismatch
    ? "version-mismatch"
    : health.buildIdMismatch
      ? "build-id-mismatch"
      : httpFailed
        ? "readyz-unhealthy"
        : !serviceRunning
          ? "service-not-running"
          : (health.waitOutcome ?? "restart-unhealthy");
  const facts: UpdateFailureFact[] = [];
  for (const [mismatch, label, code] of [
    [health.versionMismatch, "version", "version-mismatch"],
    [health.buildIdMismatch, "build", "build-id-mismatch"],
  ] as const) {
    if (mismatch) {
      facts.push({
        check: "versionMatch",
        code,
        message: `Expected Gateway ${label} ${mismatch.expected}; observed ${mismatch.actual ?? "unavailable"}.`,
      });
    }
  }
  if (httpFailed) {
    facts.push({
      check: "readyz",
      code: "readyz-unhealthy",
      message: `Gateway readiness endpoint returned HTTP ${http.readyz ?? "unavailable"}; expected HTTP 200.`,
    });
  }
  if (!serviceRunning) {
    facts.push({
      check: "service",
      code: "service-not-running",
      message: `Managed Gateway service status: ${health.runtime.status ?? "unknown"}.`,
    });
  }
  if (!facts.length || health.waitOutcome === "timeout") {
    facts.push({
      check: "settled",
      code: health.waitOutcome ?? "restart-unhealthy",
      message:
        health.probeError ??
        `Gateway readiness was not verified; service status: ${health.runtime.status ?? "unknown"}${health.startupPhase ? `; startup phase: ${health.startupPhase}` : ""}. Check ${formatCliCommand("openclaw gateway status --deep", params.serviceEnv)}.`,
    });
  }
  recordVerificationStep(
    params.purpose === "package-replacement"
      ? undefined
      : normalizeUpdateFailureFacts(facts, params.serviceEnv),
    httpFailed ? "Gateway /readyz did not return HTTP 200." : reason,
    params.purpose === "package-replacement" ? diagnosticLines.join("\n") : undefined,
  );
  if (params.opts.json) {
    defaultRuntime.error(diagnosticLines.join("\n"));
  } else {
    defaultRuntime.log(theme.warn(diagnosticLines[0]));
    for (const line of diagnosticLines.slice(1)) {
      defaultRuntime.log(theme.muted(line));
    }
  }
  return {
    ok: params.purpose === "package-replacement",
    summary: reason,
    ...(health.waitOutcome === "stopped-free" &&
    health.runtime.status === "stopped" &&
    health.portUsage.status === "free"
      ? { serviceStoppedFree: true }
      : {}),
  };
}

export { verifyPreviousGatewayForUpdate } from "./update-command-readiness.js";
