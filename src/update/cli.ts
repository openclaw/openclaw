import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { UpdateRunParams } from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { recordCliGatewayRunFailure } from "../cli/failure-output.js";
import { isOtherShellPackage } from "../cli/profile-launcher.js";
import { quoteCliArg, quotePowerShellArg } from "../cli/quote-cli-arg.js";
import { runWithSignalExitAbort } from "../cli/signal-exit-barrier.js";
import { isTerminalInteractive } from "../cli/terminal-interactivity.js";
import {
  assertGlobalUpdateOwner,
  requestUpdateDowngradeConfirmation,
  UpdatePreMutationError,
  type UpdateCommandOptions,
} from "../cli/update-cli/shared.js";
import { findSystemServicePackageUnit } from "../cli/update-cli/update-command-admit-service-account.js";
import { readGatewayServiceState, resolveGatewayService } from "../daemon/service.js";
import type { CallGatewayOptions } from "../gateway/call-options.js";
import {
  callGateway,
  isGatewayCredentialsRequiredError,
  isGatewayTransportError,
  prepareLocalGatewayRestartConnection,
} from "../gateway/call.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import { isGatewaySecretRefUnavailableError } from "../gateway/credentials.js";
import { isAbortError } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { GATEWAY_RESTART_REPLACEMENT_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { resolveEffectiveUpdateChannel, type UpdateChannel } from "../infra/update-channels.js";
import type { DevUpdateTarget } from "../infra/update-dev-target.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { resolveStartupInstallStatus } from "../infra/update-install-status.js";
import { renderUpdateRunSummary } from "../infra/update-run-notice.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { finishUpdateRunRecord, type UpdateRunRecord } from "../infra/update-run-record.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { isSecretResolutionError } from "../secrets/resolve-errors.js";
import { releaseOpenClawStateDatabaseCustody } from "../state/openclaw-state-db-cache.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import { VERSION } from "../version.js";
import { markForwarding } from "./attach-launcher.js";
import { updateSystemServicePackage } from "./cli-system-service.js";
import {
  checkUpdateInstallationSlot,
  detectUpdateInstall,
  resolveInstalledPackageFrontend,
  resolveUpdateInstallationIdentity,
  UnverifiedForegroundUpdateOwnerError,
} from "./installation-identity.js";
import { TRIAL_BUDGET_MS } from "./launcher.js";
import { PREPARE_DEADLINE_MS, prepareUpdate, writeUpdateChannel } from "./run.js";
import { readTrial, readUpdateLock, resolvePrefix } from "./store.js";
import { localGitCommit, resolveTarget, resolveTargetKind } from "./target.js";

const POLL_MS = 2_000;
const RUN_DEADLINE_MS = PREPARE_DEADLINE_MS + 30 * 60_000;
const UPDATE_STATUS_COMMAND = `\`${formatRecoveryCommand("openclaw update status")}\``;
const UPDATE_TIMEOUT_MESSAGE = `The update did not finish in time. Run ${UPDATE_STATUS_COMMAND} to see it.`;

type ReleaseUpdateDeadline = { at: number; expired: Error };

function remainingUpdateBudget(deadline: ReleaseUpdateDeadline): number {
  return Math.max(0, deadline.at - Date.now());
}

function requireUpdateBudget(deadline: ReleaseUpdateDeadline): number {
  const remaining = remainingUpdateBudget(deadline);
  if (remaining === 0) {
    throw deadline.expired;
  }
  return remaining;
}

async function callGatewayBeforeDeadline<T>(
  deadline: ReleaseUpdateDeadline,
  request: CallGatewayOptions<T>,
): Promise<T> {
  const remaining = requireUpdateBudget(deadline);
  const controller = new AbortController();
  const cancel = scheduleAbsoluteDeadline(deadline.at, () => controller.abort(deadline.expired));
  try {
    return await callGateway<T>({
      ...request,
      timeoutMs: Math.min(request.timeoutMs ?? remaining, remaining),
      signal: AbortSignal.any([controller.signal, request.signal ?? controller.signal]),
      assertDispatchCurrent: () => {
        requireUpdateBudget(deadline);
        request.assertDispatchCurrent?.();
      },
    });
  } catch (error) {
    throw controller.signal.aborted && isAbortError(error) ? deadline.expired : error;
  } finally {
    cancel();
  }
}

type RestartConnection = NonNullable<
  Awaited<ReturnType<typeof prepareLocalGatewayRestartConnection>>
>;

export type ReleaseUpdateOptions = {
  json: boolean;
  restart: boolean;
  runningRoot: string;
  operatorEnv?: NodeJS.ProcessEnv;
  firstDevSwitch?: {
    devTarget?: DevUpdateTarget;
    reapplyLocalOverrides?: boolean;
    assertOptions?: () => void;
  };
  channel?: UpdateChannel;
  storedChannel?: UpdateChannel;
  sha?: string;
  tag?: string;
  gitTag?: string;
  timeoutMs?: number;
  acceptCapabilities?: boolean;
  yes?: boolean;
};

function installedPackageRetry(root: string): string {
  const quote = process.platform === "win32" ? quotePowerShellArg : quoteCliArg;
  return formatRecoveryCommand(`openclaw update --tag ${quote(`file:${path.resolve(root)}`)}`);
}

export async function tryAdoptInstalledPackageForGateway(opts: {
  json: boolean;
  action: "start" | "restart";
}): Promise<string | false | undefined> {
  const trial = await readTrial();
  if (trial?.phase === "pending") {
    return trial.runId;
  }
  const runningRoot = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  if (!runningRoot) {
    return undefined;
  }
  const delegated = await delegateInstalledPackageUpdate(
    { json: opts.json, runningRoot, restart: false },
    opts.action,
    trial?.phase === "rolled-back" ? trial.buildId : undefined,
  );
  if (!delegated) {
    return undefined;
  }
  if (process.exitCode !== 0) {
    return false;
  }
  const prepared = await readTrial();
  return prepared?.phase === "pending" ? prepared.runId : undefined;
}

export async function waitForReleaseUpdateFailure(): Promise<string | undefined> {
  let deadline = Date.now() + TRIAL_BUDGET_MS;
  for (;;) {
    const trial = await readTrial();
    if (!trial) {
      return `The update trial is no longer available. Run ${UPDATE_STATUS_COMMAND} to see the result.`;
    }
    if (trial.phase === "committed") {
      return undefined;
    }
    if (trial.phase === "rolled-back") {
      const failure = `Update failed: ${trial.outcome?.reason ?? "new build failed to start"}`;
      if (trial.buildId) {
        const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
        if (root && (await readBuiltGatewayBuildId(root)) === trial.buildId) {
          return `${failure}\nRun ${installedPackageRetry(root)} to retry this build.`;
        }
      }
      return failure;
    }
    if (trial.phase !== "pending" && trial.createdAt > 0) {
      deadline = Math.min(deadline, trial.createdAt + TRIAL_BUDGET_MS);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return UPDATE_TIMEOUT_MESSAGE;
    }
    await sleep(Math.min(POLL_MS, remaining));
  }
}

async function delegateInstalledPackageUpdate(
  opts: ReleaseUpdateOptions,
  action?: "start" | "restart",
  rolledBackBuildId?: string,
): Promise<boolean> {
  const frontend = await resolveInstalledPackageFrontend(opts.runningRoot, opts, action);
  if (!frontend) {
    return false;
  }
  const launcher = path.join(resolvePrefix(), "openclaw-launcher.mjs");
  await assertGlobalUpdateOwner({
    root: opts.runningRoot,
    installKind: "package",
    timeoutMs: opts.timeoutMs ?? 10_000,
  });
  const { order, sameBuild, installedTarget } = frontend;
  const notice = (message: string) =>
    opts.json ? defaultRuntime.error(message) : defaultRuntime.log(message);
  if (order === -1) {
    notice(
      `The managed Gateway is newer than this installed package. It was not downgraded. To try switching to ${frontend.version}, run: ${formatRecoveryCommand(`openclaw update --tag ${frontend.version}`)}`,
    );
  } else if (action && !installedTarget && !sameBuild) {
    notice(
      `CLI and active release have different or unknown builds. Run: ${formatRecoveryCommand("openclaw update")}`,
    );
  }
  if ((sameBuild || order === -1) && !(action && isOtherShellPackage(opts.runningRoot))) {
    await markForwarding(opts.runningRoot, launcher).catch((error: unknown) =>
      notice(
        `The installed CLI could not be attached to the resident launcher: ${formatErrorMessage(error)}. It remains a separate CLI.`,
      ),
    );
  }
  if (action && !installedTarget) {
    return false;
  }
  if (installedTarget) {
    if (rolledBackBuildId && rolledBackBuildId === frontend.buildId) {
      notice(
        `OpenClaw ${frontend.version} rolled back. Run ${installedPackageRetry(frontend.root)} to retry this build.`,
      );
      return false;
    }
    notice(
      action
        ? `Applying the installed OpenClaw ${frontend.version} before starting the Gateway.`
        : `Applying the installed OpenClaw ${frontend.version}. The selected Gateway release is ${frontend.selectedVersion} while checks run.`,
    );
  }
  const tag = installedTarget ?? opts.tag;
  const argv = [
    process.execPath,
    launcher,
    "update",
    ...(tag ? ["--tag", tag] : []),
    ...(opts.channel ? ["--channel", opts.channel] : []),
    ...(opts.sha ? ["--sha", opts.sha] : []),
    ...(opts.json ? ["--json"] : []),
    ...(!opts.restart ? ["--no-restart"] : []),
    ...(opts.yes ? ["--yes"] : []),
    ...(opts.acceptCapabilities ? ["--accept-capabilities"] : []),
    ...(opts.timeoutMs ? ["--timeout", String(Math.ceil(opts.timeoutMs / 1000))] : []),
  ];
  const preparationJson = Boolean(action && opts.json);
  await releaseOpenClawStateDatabaseCustody();
  const result = await runCommandWithTimeout(argv, {
    timeoutMs: opts.timeoutMs ?? RUN_DEADLINE_MS,
    stdinFileDescriptor: process.stdin.fd,
    outputCapture: preparationJson ? { stdout: "head", stderr: "discard" } : "discard",
    onOutputChunk: (chunk, stream) => {
      process[preparationJson ? "stderr" : stream].write(chunk);
    },
    killProcessTree: true,
  });
  process.exitCode = result.code ?? 1;
  if (preparationJson && process.exitCode !== 0) {
    process.stdout.write(result.stdout);
  }
  return true;
}

export async function tryRunSystemServicePackageUpdate(
  opts: UpdateCommandOptions,
): Promise<boolean> {
  if (
    opts.dryRun ||
    opts.run ||
    opts.sourceUpdate ||
    process.env.OPENCLAW_UPDATE_POST_CORE === "1"
  ) {
    return false;
  }
  const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  const unit = root && (await findSystemServicePackageUnit(process.env, root));
  if (!root || !unit) {
    return false;
  }
  await updateSystemServicePackage(opts, root, unit);
  return true;
}

export async function runReleaseUpdateCli(opts: ReleaseUpdateOptions): Promise<void> {
  const startedAt = Date.now();
  if (!opts.firstDevSwitch && (await delegateInstalledPackageUpdate(opts))) {
    return;
  }
  const deadline: ReleaseUpdateDeadline = {
    at: startedAt + (opts.timeoutMs ?? RUN_DEADLINE_MS),
    expired: new UpdatePreMutationError("timeout", UPDATE_TIMEOUT_MESSAGE),
  };
  const switchingToPackage =
    opts.channel !== undefined &&
    resolveTargetKind("git", opts.channel) === "package" &&
    (await detectUpdateInstall(opts.runningRoot)).kind === "git";
  const pin = opts.gitTag ?? localGitCommit(opts);
  const prepareLocally = Boolean(pin || opts.tag || opts.firstDevSwitch || switchingToPackage);
  try {
    await checkUpdateInstallationSlot(opts.runningRoot);
  } catch (error) {
    if (
      !(error instanceof UnverifiedForegroundUpdateOwnerError) ||
      !opts.restart ||
      prepareLocally
    ) {
      throw error;
    }
  }
  let discovery: ReturnType<typeof resolveStartupInstallStatus> | undefined;
  const installStatus = () =>
    (discovery ??= resolveStartupInstallStatus(false, new AbortController().signal));
  if (!opts.yes && !opts.firstDevSwitch && !opts.gitTag) {
    const { status } = await installStatus();
    if (status.installKind === "package" || switchingToPackage) {
      const selected = await resolveTarget({
        kind: "package",
        channel: resolveEffectiveUpdateChannel({
          configChannel: opts.channel ?? opts.storedChannel,
          currentVersion: VERSION,
          installKind: "package",
        }).channel,
        tag: opts.tag,
        timeoutMs: opts.timeoutMs === undefined ? undefined : requireUpdateBudget(deadline),
      });
      if ((compareSemverStrings(VERSION, selected.version) ?? 0) > 0) {
        const decision = await requestUpdateDowngradeConfirmation({
          json: opts.json,
          currentVersion: VERSION,
          targetVersion: selected.version,
          tag: opts.tag ?? selected.version,
        });
        if (decision !== "confirmed") {
          const reason = decision === "cancelled" ? "cancelled" : "downgrade-confirmation-required";
          if (opts.json) {
            defaultRuntime.writeJson({ status: "skipped", reason });
          } else if (decision === "cancelled") {
            defaultRuntime.log("Update cancelled.");
          } else {
            defaultRuntime.error(
              "Downgrade confirmation required.\nDowngrading can break configuration. Re-run in a TTY to confirm.",
            );
          }
          process.exitCode = decision === "cancelled" ? 0 : 1;
          return;
        }
      }
    }
  }
  const needsUpstream = opts.sha && !pin;
  const upstreamRef = needsUpstream ? (await installStatus()).status.git?.upstream : undefined;
  if (needsUpstream && !upstreamRef) {
    throw new Error(
      "--sha needs a checkout that tracks an upstream branch (git branch --set-upstream-to).",
    );
  }
  const target =
    opts.sha && upstreamRef
      ? { kind: "git" as const, upstreamRef, upstreamSha: opts.sha }
      : undefined;
  let savedChannel = opts.storedChannel;
  const saveChannel = async (channel: UpdateChannel | undefined) => {
    if (channel !== savedChannel) {
      await writeUpdateChannel(channel);
      savedChannel = channel;
    }
  };
  const restoreChannel = () => saveChannel(opts.storedChannel);
  let restartConnection: RestartConnection | undefined;
  const admitTarget = async (current: boolean) => {
    requireUpdateBudget(deadline);
    restartConnection ??= opts.restart && !current ? await connectBeforeUpdate() : undefined;
    requireUpdateBudget(deadline);
    await saveChannel(opts.channel ?? opts.storedChannel);
    if (remainingUpdateBudget(deadline) === 0) {
      await restoreChannel();
      throw deadline.expired;
    }
  };
  let request: Awaited<ReturnType<typeof requestGatewayUpdate>> = null;
  if (opts.restart && !prepareLocally) {
    await admitTarget(false);
    request = await requestGatewayUpdate(target, opts, deadline, restoreChannel, restartConnection);
  }
  let record: UpdateRunRecord | undefined;
  let followedActivation = request !== null;
  let expiredBeforeRestart = false;
  let lastLine = "";
  const logProgress = (run: UpdateRunRecord) => {
    const { step = run.phase, detail, status } = run.steps.at(-1) ?? {};
    const isDb = step === "prepare:databases";
    if (isDb && (run.status !== "running" || status === "failed")) {
      return;
    }
    const label = isDb ? `Checking database compatibility${detail ? ` (${detail})` : ""}` : step;
    const line =
      step === run.phase || step.startsWith("notice:") ? run.phase : `${run.phase}: ${label}`;
    if (line !== lastLine) {
      defaultRuntime[opts.json ? "error" : "log"](line);
      lastLine = line;
    }
  };
  const hooks = { onProgress: logProgress, admitTarget, restoreChannel };
  try {
    record = request
      ? await followRun(request.runId, request.connection, logProgress, deadline)
      : await updateWithoutGateway(opts, deadline, installStatus, hooks);
    if (prepareLocally && opts.restart && record && isPendingActivation(record)) {
      expiredBeforeRestart = remainingUpdateBudget(deadline) === 0;
      const connection = await requestLocalGatewayRestart(deadline, restartConnection);
      if (connection) {
        followedActivation = true;
        const releaseAdmission = opts.json ? record.origin.releaseAdmission : undefined;
        record = await followRun(record.runId, connection, logProgress, deadline, record);
        if (record && releaseAdmission) {
          record = { ...record, origin: { ...record.origin, releaseAdmission } };
        }
      }
    }
    if (record?.status === "failed" || record?.status === "rolled-back") {
      await restoreChannel();
    }
    if (
      request &&
      !request.supportsConsent &&
      opts.acceptCapabilities &&
      (record?.status === "succeeded" || record?.status === "skipped")
    ) {
      const retry = await requestGatewayUpdate(target, opts, deadline, null, undefined, record);
      if (retry) {
        request = retry;
        record = await followRun(retry.runId, retry.connection, logProgress, deadline);
      }
    }
  } catch (error) {
    recordCliGatewayRunFailure(error, request?.runId);
    throw error;
  }
  if (opts.json) {
    defaultRuntime.writeJson(record ?? { status: "unknown", runId: request?.runId });
  } else if (
    !record ||
    (record.status === "running" && !isPendingActivation(record)) ||
    (pin && record.reason === "timeout")
  ) {
    defaultRuntime.error(UPDATE_TIMEOUT_MESSAGE);
  } else if (isPendingActivation(record)) {
    const overrideWarning = record.steps.find(
      (step) => step.step === "local-overrides" && step.status === "failed",
    )?.detail;
    if (overrideWarning) {
      defaultRuntime.error(overrideWarning);
    }
    const service =
      followedActivation || expiredBeforeRestart
        ? undefined
        : await readGatewayServiceState(resolveGatewayService(), { env: process.env }).catch(
            () => undefined,
          );
    const noService = service?.installed === false && service.loadState.status === "not-loaded";
    defaultRuntime.log(
      noService
        ? `OpenClaw ${record.after?.version} is prepared but not active: no Gateway service is installed. Start the Gateway with ${formatRecoveryCommand("openclaw gateway run")}, or stop and rerun it if it is already running.`
        : !opts.restart
          ? `OpenClaw ${record.after?.version} is ready and starts the next time the Gateway starts.`
          : followedActivation
            ? `The CLI's update time limit ended, but the update is still switching to the new release and continues without the CLI. Run ${UPDATE_STATUS_COMMAND} to see the result.`
            : expiredBeforeRestart
              ? `The CLI's update time limit ended before requesting the Gateway restart; the update did not finish and the current version keeps serving. Run ${UPDATE_STATUS_COMMAND} to see the result.`
              : `The release is prepared, but the Gateway restart could not be confirmed. Run ${UPDATE_STATUS_COMMAND} to see the result.`,
    );
  } else {
    const summary = renderUpdateRunSummary(record);
    if (record.status === "failed" || record.status === "rolled-back") {
      defaultRuntime.error(summary);
      if (
        !followedActivation &&
        !opts.yes &&
        record.reason !== "interrupted" &&
        record.reason !== "gateway-credentials-unavailable" &&
        isTerminalInteractive() &&
        process.env.OPENCLAW_UPDATE_RUN_HANDOFF !== "1"
      ) {
        const { runInteractiveUpdateFailureAction } =
          await import("../cli/update-cli/update-command-report.js");
        const action = await runInteractiveUpdateFailureAction({
          run: record,
          env: process.env,
          runtime: defaultRuntime,
          rollbackCompleted: record.status === "rolled-back",
        });
        if (action === "triage") {
          const { prepareUpdateFailureTriage } = await import("../infra/update-triage.js");
          const diagnose = await prepareUpdateFailureTriage({
            mode: "interactive",
            runtime: defaultRuntime,
            operatorEnv: opts.operatorEnv,
          });
          await diagnose({
            target: { root: opts.runningRoot, env: process.env },
            failure: {
              error: summary,
              result: {
                runId: record.runId,
                status: "error",
                mode: record.target.kind === "git" ? "git" : "unknown",
                reason: record.reason ?? undefined,
                before: record.before,
                target: record.target,
                steps: [],
              },
            },
          });
        }
      }
    } else {
      defaultRuntime.log(summary);
    }
  }
  process.exitCode =
    record?.status === "succeeded" ||
    (record?.status === "skipped" && record.reason !== "downgrade-confirmation-required") ||
    isPendingActivation(record)
      ? 0
      : 1;
}

const connectBeforeUpdate = () =>
  prepareLocalGatewayRestartConnection().catch((error: unknown) => {
    if (!isGatewaySecretRefUnavailableError(error) && !isSecretResolutionError(error)) {
      throw error;
    }
    const text = `No new version was activated. ${error.message}\nThen run the update again. Or rerun now with --no-restart to apply the update the next time the Gateway starts.`;
    throw new UpdatePreMutationError("gateway-credentials-unavailable", text);
  });

async function requestLocalGatewayRestart(
  deadline: ReleaseUpdateDeadline,
  prepared?: RestartConnection,
  reason: "activation" | "plugins" = "activation",
): Promise<RestartConnection | null> {
  let connection: RestartConnection | undefined;
  try {
    requireUpdateBudget(deadline);
    connection = prepared ?? (await prepareLocalGatewayRestartConnection());
    if (!connection) {
      return null;
    }
    const response = await callGatewayBeforeDeadline<{ ok: boolean; message?: string }>(deadline, {
      ...connection,
      method: "gateway.restart.request",
      params: { reason: "update.run" },
      timeoutMs: 30_000,
      prepareDispatchCurrent: releaseOpenClawStateDatabaseCustody,
    });
    if (!response.ok) {
      throw new Error(response.message ?? "The Gateway refused the restart.");
    }
    return connection;
  } catch (error) {
    if (error === deadline.expired && reason === "plugins") {
      throw new Error(
        `Plugin maintenance completed, but the Gateway restart could not be confirmed before the update timeout. Run ${UPDATE_STATUS_COMMAND} before retrying the restart.`,
        { cause: error },
      );
    }
    const unavailable = isGatewayTransportError(error) || isGatewayCredentialsRequiredError(error);
    if (error === deadline.expired || (connection && unavailable)) {
      return null;
    }
    throw error;
  }
}

async function requestGatewayUpdate(
  target: { kind: "git"; upstreamRef: string; upstreamSha: string } | undefined,
  opts: ReleaseUpdateOptions,
  deadline: ReleaseUpdateDeadline,
  restoreChannel: (() => Promise<void>) | null,
  prepared: RestartConnection | undefined,
  consentRetry?: UpdateRunRecord,
): Promise<{ runId: string; supportsConsent: boolean; connection: RestartConnection } | null> {
  const requestDeadline = consentRetry
    ? {
        ...deadline,
        expired: new Error(
          `Capability consent could not be confirmed before the update timeout. Run ${UPDATE_STATUS_COMMAND} before retrying. ${consentRetry.origin.nextAction ?? `Run \`${formatRecoveryCommand("openclaw update --accept-capabilities")}\` to retry.`}`,
        ),
      }
    : deadline;
  requireUpdateBudget(requestDeadline);
  const connection = prepared ?? (await prepareLocalGatewayRestartConnection());
  if (!connection) {
    if (consentRetry) {
      throw new Error(
        `Capability consent was not applied because the updated Gateway is no longer local. ${consentRetry.origin.nextAction ?? `Run \`${formatRecoveryCommand("openclaw update --accept-capabilities")}\` against that installation to retry.`}`,
      );
    }
    return null;
  }
  const checkout = await resolveUpdateInstallationIdentity(opts.runningRoot);
  const params: UpdateRunParams = target ? { target } : {};
  let supportsConsent = false;
  try {
    const response = await callGatewayBeforeDeadline<{
      runId: string | null;
      ok: boolean;
      message?: string;
    }>(requestDeadline, {
      ...connection,
      method: "update.run",
      params,
      onHelloOk: (hello) => {
        supportsConsent =
          hello.features.capabilities?.includes(GATEWAY_SERVER_CAPS.UPDATE_RUN_CONSENT_IDENTITY) ??
          false;
        if (supportsConsent) {
          params.checkout = checkout;
          params.acceptCapabilities = opts.acceptCapabilities;
        }
      },
      prepareDispatchCurrent: releaseOpenClawStateDatabaseCustody,
      assertDispatchCurrent: () => {
        if (opts.timeoutMs !== undefined) {
          params.timeoutMs = requireUpdateBudget(requestDeadline);
        }
        if (consentRetry && !supportsConsent) {
          throw new Error(
            `Capability consent was not applied because the updated Gateway does not support it. ${consentRetry.origin.nextAction ?? `Run \`${formatRecoveryCommand("openclaw update --accept-capabilities")}\` to retry.`}`,
          );
        }
      },
    });
    if (!response.runId) {
      throw new Error(response.message ?? "The Gateway refused the update.");
    }
    if (!opts.json) {
      defaultRuntime.log(`Update run: ${response.runId}`);
    }
    return { runId: response.runId, supportsConsent, connection };
  } catch (error) {
    if (isGatewayTransportError(error) && error.requestDispatched === true) {
      throw new Error(UPDATE_TIMEOUT_MESSAGE, { cause: error });
    }
    if (
      !consentRetry &&
      (isGatewayTransportError(error) || isGatewayCredentialsRequiredError(error))
    ) {
      return null;
    }
    if (error !== requestDeadline.expired) {
      await restoreChannel?.();
    }
    throw error;
  }
}

async function followRun(
  runId: string,
  connection: RestartConnection,
  logProgress: (record: UpdateRunRecord) => void,
  deadline: ReleaseUpdateDeadline,
  prepared?: UpdateRunRecord,
): Promise<UpdateRunRecord | undefined> {
  let record = prepared;
  let rollback: string | undefined;
  const readTrialPhase = async () => {
    const trial = await readTrial().catch(() => undefined);
    if (!rollback && trial?.runId === runId && trial.phase === "rolled-back") {
      rollback = `${trial.outcome?.reason ?? "new build failed to start"}; the previous release was restored`;
      deadline.at = Math.min(deadline.at, Date.now() + GATEWAY_RESTART_REPLACEMENT_TIMEOUT_MS);
    }
    return trial === null ? "none" : (trial?.phase ?? "unreadable");
  };
  const stopped = `Update ${runId} keeps running in the Gateway. Run ${formatRecoveryCommand("openclaw update status")} to see the result.`;
  return await runWithSignalExitAbort({ reason: new Error(stopped) }, async (signal) => {
    const pause = (active: AbortSignal) =>
      sleep(Math.min(POLL_MS, remainingUpdateBudget(deadline)), undefined, { signal: active });
    const poll = { method: "update.runs.get", params: { runId }, timeoutMs: 10_000 };
    while (remainingUpdateBudget(deadline) > 0) {
      try {
        await callGatewayBeforeDeadline<{ run: UpdateRunRecord | null }>(deadline, {
          ...connection,
          ...poll,
          signal,
          async onResponse(request, connected, first, refresh) {
            let response = first;
            for (;;) {
              record = response.run ?? prepared;
              if (record) {
                logProgress(record);
                if (record.status !== "running") {
                  return;
                }
              }
              refresh?.();
              await pause(connected);
              requireUpdateBudget(deadline);
              refresh?.();
              response = await request(poll.method, poll.params, { signal: connected });
            }
          },
        });
        return record;
      } catch (error) {
        signal.throwIfAborted();
        if (error === deadline.expired) {
          break;
        }
        const restarting =
          isGatewayTransportError(error) ||
          (error instanceof GatewayClientRequestError &&
            error.gatewayCode === "UNAVAILABLE" &&
            (error.retryable ||
              error.message ===
                "AbortError: agent run aborted for restart: code=OPENCLAW_RESTART_ABORT"));
        if (!restarting) {
          throw error;
        }
        const lock = await readUpdateLock().catch(() => null);
        const phase = await readTrialPhase();
        if (!rollback && lock?.dead && ["none", "committed", "rolled-back"].includes(phase)) {
          throw new Error(
            `The Gateway exited while preparing update ${runId}. If it does not restart on its own, start it, then run ${formatRecoveryCommand("openclaw update status")}.`,
            { cause: error },
          );
        }
      }
      await pause(signal).catch(() => signal.throwIfAborted());
    }
    await readTrialPhase();
    if (record && rollback) {
      finishUpdateRunRecord(record, { status: "failed", reason: rollback });
      record.verification = { rollbackOutcome: { status: "succeeded", reason: rollback } };
    }
    return record;
  });
}

async function updateWithoutGateway(
  opts: ReleaseUpdateOptions,
  deadline: ReleaseUpdateDeadline,
  installStatus: () => ReturnType<typeof resolveStartupInstallStatus>,
  hooks: Pick<Parameters<typeof prepareUpdate>[0], "onProgress" | "admitTarget" | "restoreChannel">,
) {
  requireUpdateBudget(deadline);
  if (opts.firstDevSwitch) {
    opts.firstDevSwitch.assertOptions?.();
    await hooks.admitTarget?.(false);
  }
  const pin = opts.gitTag ?? localGitCommit(opts);
  const { runId } = await createUpdateRunAsync({
    trigger: "cli",
    before: pin ? {} : { version: VERSION },
  });
  if (!opts.json) {
    defaultRuntime.log(`Update run: ${runId}`);
  }
  const channel =
    opts.channel ??
    opts.storedChannel ??
    resolveEffectiveUpdateChannel({
      currentVersion: VERSION,
      ...(await installStatus()).status,
    }).channel;
  const outcome = await runWithSignalExitAbort({ hangup: true }, (signal) =>
    prepareUpdate({
      runId,
      runningRoot: opts.runningRoot,
      restart: opts.restart,
      ...hooks,
      firstDevSwitch: opts.firstDevSwitch,
      runningVersion: VERSION,
      channel,
      requestedChannel: opts.channel,
      sha: opts.sha,
      tag: opts.tag,
      gitPin: pin ? { ref: pin, yes: opts.yes, json: opts.json } : undefined,
      timeoutMs: opts.timeoutMs === undefined ? undefined : requireUpdateBudget(deadline),
      acceptCapabilities: opts.acceptCapabilities,
      signal,
    }),
  );
  if (outcome.status === "failed" || (opts.firstDevSwitch && outcome.status === "pending")) {
    return outcome.record;
  }
  if ((opts.tag || pin) && opts.restart && outcome.status === "current" && outcome.pluginsChanged) {
    await requestLocalGatewayRestart(deadline, undefined, "plugins");
  }
  return await getUpdateRunAsync(runId);
}

function isPendingActivation(record: UpdateRunRecord | undefined) {
  return record?.status === "running" && record.phase === "activating";
}
