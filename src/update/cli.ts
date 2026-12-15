import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { UpdateRunParams } from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { formatCliCommand } from "../cli/command-format.js";
import { recordCliGatewayRunFailure } from "../cli/failure-output.js";
import { quoteCliArg, quotePowerShellArg } from "../cli/quote-cli-arg.js";
import { isTerminalInteractive } from "../cli/terminal-interactivity.js";
import {
  assertGlobalUpdateOwner,
  requestUpdateDowngradeConfirmation,
  type UpdateCommandOptions,
} from "../cli/update-cli/shared.js";
import { findSystemServiceAccountMismatch } from "../cli/update-cli/update-command-admit-service-account.js";
import { readGatewayServiceState, resolveGatewayService } from "../daemon/service.js";
import type { CallGatewayOptions } from "../gateway/call-options.js";
import {
  callGateway,
  isGatewayCredentialsRequiredError,
  isGatewayTransportError,
  prepareLocalGatewayRestartConnection,
} from "../gateway/call.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import { isAbortError } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { resolveEffectiveUpdateChannel, type UpdateChannel } from "../infra/update-channels.js";
import type { DevUpdateTarget } from "../infra/update-dev-target.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { resolveStartupInstallStatus } from "../infra/update-install-status.js";
import { renderUpdateRunSummary } from "../infra/update-run-notice.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { releaseOpenClawStateDatabaseCustody } from "../state/openclaw-state-db-cache.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import { VERSION } from "../version.js";
import { markForwarding } from "./attach-launcher.js";
import { updateSystemServicePackage } from "./cli-system-service.js";
import { resolveGitReleaseCheckout } from "./git-wrapper.js";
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
import { resolveGitPin, resolveTarget, resolveTargetKind } from "./target.js";

const POLL_MS = 2_000;
const RUN_DEADLINE_MS = PREPARE_DEADLINE_MS + 30 * 60_000;
const UPDATE_TIMEOUT_MESSAGE =
  "The update did not finish in time. Run `openclaw update status` to see it.";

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
  request: Omit<CallGatewayOptions, "signal">,
): Promise<T> {
  const remaining = requireUpdateBudget(deadline);
  const controller = new AbortController();
  const cancelDeadline = scheduleAbsoluteDeadline(deadline.at, () =>
    controller.abort(deadline.expired),
  );
  try {
    return await callGateway<T>({
      ...request,
      timeoutMs: Math.min(request.timeoutMs ?? remaining, remaining),
      signal: controller.signal,
      assertDispatchCurrent: () => {
        requireUpdateBudget(deadline);
        request.assertDispatchCurrent?.();
      },
    });
  } catch (error) {
    if (controller.signal.aborted && isAbortError(error)) {
      throw deadline.expired;
    }
    throw error;
  } finally {
    cancelDeadline();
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
  return formatCliCommand(`openclaw update --tag ${quote(`file:${path.resolve(root)}`)}`);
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
      return "The update trial is no longer available. Run `openclaw update status` to see the result.";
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
  const frontend = await resolveInstalledPackageFrontend(opts.runningRoot);
  if (!frontend) {
    return false;
  }
  const prefix = resolvePrefix();
  const launcher = path.join(prefix, "openclaw-launcher.mjs");
  await assertGlobalUpdateOwner({
    root: opts.runningRoot,
    installKind: "package",
    timeoutMs: opts.timeoutMs ?? 10_000,
  });
  const order = compareSemverStrings(frontend.version, frontend.selectedVersion);
  const sameBuild =
    order === 0 && Boolean(frontend.buildId) && frontend.buildId === frontend.selectedBuildId;
  const installedTarget =
    !opts.tag &&
    !opts.channel &&
    !opts.sha &&
    (order === 1 || (order === 0 && !sameBuild && !action));
  const notice = (message: string) =>
    opts.json ? defaultRuntime.error(message) : defaultRuntime.log(message);
  if (order === -1) {
    notice(
      `The managed Gateway is newer than this installed package. It was not downgraded. To try switching to ${frontend.version}, run: ${formatCliCommand(`openclaw update --tag ${frontend.version}`)}`,
    );
  }
  if (sameBuild || order === -1) {
    await markForwarding(opts.runningRoot, launcher, prefix).catch((error: unknown) =>
      notice(
        `The installed CLI could not be attached to the resident launcher: ${formatErrorMessage(error)}. It remains a separate CLI.`,
      ),
    );
  }
  if (action && !installedTarget) {
    if (!sameBuild && order !== -1) {
      notice(
        `CLI and active release have different or unknown builds. Run: ${formatCliCommand("openclaw update")}`,
      );
    }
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
  const argv = [
    process.execPath,
    launcher,
    "update",
    ...(installedTarget
      ? ["--tag", `file:${path.resolve(opts.runningRoot)}`]
      : opts.tag
        ? ["--tag", opts.tag]
        : []),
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
    process.platform !== "linux" ||
    process.geteuid?.() !== 0 ||
    opts.dryRun ||
    opts.run ||
    opts.recovery ||
    opts.sourceUpdate ||
    process.env.OPENCLAW_UPDATE_POST_CORE === "1"
  ) {
    return false;
  }
  const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  if (!root) {
    return false;
  }
  const unit = await findSystemServiceAccountMismatch({ env: process.env, root });
  if (!unit || !unit.serviceUser || ["root", "0"].includes(unit.serviceUser)) {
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
    expired: new Error(UPDATE_TIMEOUT_MESSAGE),
  };
  const { channel, runningRoot, sha } = opts;
  const switchingToPackage =
    resolveTargetKind("git", channel) === "package" &&
    (await detectUpdateInstall(runningRoot)).kind === "git";
  const gitPin = switchingToPackage
    ? undefined
    : await resolveGitPin(opts, runningRoot, remainingUpdateBudget(deadline));
  const pin = opts.gitTag ?? gitPin?.sha;
  const prepareLocally = Boolean(pin || opts.tag || opts.firstDevSwitch || switchingToPackage);
  const viaGateway = opts.restart && (!prepareLocally || Boolean(gitPin?.upstream));
  try {
    await checkUpdateInstallationSlot(opts.runningRoot);
  } catch (error) {
    if (!viaGateway || !(error instanceof UnverifiedForegroundUpdateOwnerError)) {
      throw error;
    }
  }
  let discovery: ReturnType<typeof resolveStartupInstallStatus> | undefined;
  const installStatus = () =>
    (discovery ??= resolveStartupInstallStatus(false, new AbortController().signal));
  if (!opts.yes && !opts.firstDevSwitch && !pin) {
    const { status } = await installStatus();
    if (status.installKind === "package" || switchingToPackage) {
      const selected = await resolveTarget({
        kind: "package",
        channel: resolveEffectiveUpdateChannel({
          configChannel: channel ?? opts.storedChannel,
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
  const upstreamRef =
    gitPin?.upstream ?? (sha && !pin && (await installStatus()).status.git?.upstream);
  if (sha && !pin && !upstreamRef) {
    throw new Error(
      "--sha needs a checkout that tracks an upstream branch (git branch --set-upstream-to).",
    );
  }
  const target =
    sha && upstreamRef ? { kind: "git" as const, upstreamRef, upstreamSha: sha } : undefined;
  requireUpdateBudget(deadline);
  const channelChanged = Boolean(channel && channel !== opts.storedChannel);
  let channelWritten = false;
  const saveChannel = async () => {
    if (channelChanged) {
      await writeUpdateChannel(channel, Boolean(gitPin));
      channelWritten = true;
    }
  };
  if (!opts.firstDevSwitch && (!pin || viaGateway)) {
    await saveChannel();
  }
  const restore = () => writeUpdateChannel(opts.storedChannel, Boolean(gitPin));
  const onRefusal = channelWritten ? restore : undefined;
  let request = viaGateway
    ? await requestGatewayUpdate(target, opts, deadline, undefined, onRefusal)
    : null;
  let record: UpdateRunRecord | undefined;
  let followedActivation = request !== null;
  let expiredBeforeRestart = false;
  try {
    let restartConnection: RestartConnection | null | undefined;
    if (opts.firstDevSwitch) {
      requireUpdateBudget(deadline);
      opts.firstDevSwitch.assertOptions?.();
      if (opts.restart) {
        restartConnection = (await prepareLocalGatewayRestartConnection()) ?? null;
      }
      await saveChannel();
    }
    const checkout =
      !request && gitPin?.upstream
        ? await resolveGitReleaseCheckout(runningRoot, runningRoot, requireUpdateBudget(deadline))
        : runningRoot;
    const { yes, json, storedChannel: previousChannel } = opts;
    const localPin = pin ? { ref: pin, checkout, yes, json, previousChannel } : undefined;
    record = request
      ? await followRun(request.runId, request.connection, opts.json, deadline)
      : await updateWithoutGateway(opts, deadline, installStatus, localPin);
    const restartLocally =
      !request && prepareLocally && opts.restart && !pendingSyncFailure(record);
    if (restartLocally && record && isPendingActivation(record)) {
      channelWritten ||= Boolean(pin && channelChanged);
      expiredBeforeRestart = remainingUpdateBudget(deadline) === 0;
      const connection = await requestLocalGatewayRestart(deadline, restartConnection).catch(
        (error: unknown) => {
          if (error === deadline.expired) {
            return null;
          }
          throw error;
        },
      );
      if (connection) {
        followedActivation = true;
        const releaseAdmission = opts.json ? record.origin.releaseAdmission : undefined;
        record = (await followRun(record.runId, connection, opts.json, deadline)) ?? record;
        if (record && releaseAdmission) {
          record = { ...record, origin: { ...record.origin, releaseAdmission } };
        }
      }
    }
    const declined =
      record?.reason === "cancelled" || record?.reason === "downgrade-confirmation-required";
    if (
      channelWritten &&
      (record?.status === "failed" || record?.status === "rolled-back" || (gitPin && declined))
    ) {
      await restore();
    }
    if (
      request &&
      !request.supportsConsent &&
      opts.acceptCapabilities &&
      (record?.status === "succeeded" || record?.status === "skipped")
    ) {
      const retry = await requestGatewayUpdate(target, opts, deadline, record);
      if (retry) {
        request = retry;
        record = await followRun(retry.runId, retry.connection, opts.json, deadline);
      }
    }
  } catch (error) {
    recordCliGatewayRunFailure(error, request?.runId);
    throw error;
  }
  const syncFailure = pendingSyncFailure(record);
  if (opts.json) {
    defaultRuntime.writeJson(
      record ?? { status: "unknown", ...(request?.runId ? { runId: request.runId } : {}) },
    );
  } else if (
    !record ||
    (record.status === "running" && !isPendingActivation(record)) ||
    (opts.gitTag && record.reason === "timeout")
  ) {
    defaultRuntime.error(UPDATE_TIMEOUT_MESSAGE);
  } else if (isPendingActivation(record)) {
    for (const warning of record.origin.releaseAdmission?.warnings ?? []) {
      if (warning.code === "startup-state-database-check") {
        defaultRuntime.log(warning.message);
      }
    }
    for (const { step, status, detail } of record.steps) {
      if (status === "failed" && detail && (step === "local-overrides" || step === "trial-sync")) {
        defaultRuntime.error(detail);
      }
    }
    const stepDetail = (name: string) => record?.steps.find((s) => s.step === name)?.detail;
    const guidance = stepDetail("checkout-forwarding") ?? (sha && stepDetail("service-definition"));
    if (guidance && !syncFailure && !followedActivation && !expiredBeforeRestart) {
      const quote = process.platform === "win32" ? quotePowerShellArg : quoteCliArg;
      defaultRuntime.log(
        `${guidance} Check \`openclaw update status\`. Once the Gateway is stopped, start it with ${quote === quotePowerShellArg ? "& " : ""}${quote(process.execPath)} ${quote(path.join(resolvePrefix(), "openclaw-launcher.mjs"))} gateway run`,
      );
    } else if (!syncFailure) {
      const service =
        followedActivation || expiredBeforeRestart
          ? undefined
          : await readGatewayServiceState(resolveGatewayService(), { env: process.env }).catch(
              () => undefined,
            );
      const noService = service?.installed === false && service.loadState.status === "not-loaded";
      defaultRuntime.log(
        noService
          ? `OpenClaw ${record.after?.version} is prepared but not active: no Gateway service is installed. Start the Gateway with ${formatCliCommand("openclaw gateway run")}, or stop and rerun it if it is already running.`
          : !opts.restart
            ? `OpenClaw ${record.after?.version} is ready. The OpenClaw launcher will try it the next time it starts the Gateway.`
            : followedActivation
              ? "The CLI's update time limit ended, but the update is still switching to the new release and continues without the CLI. Run `openclaw update status` to see the result."
              : expiredBeforeRestart
                ? "The CLI's update time limit ended before requesting the Gateway restart; the update did not finish and the current version keeps serving. Run `openclaw update status` to see the result."
                : "The release is prepared, but the Gateway restart could not be confirmed. Run `openclaw update status` to see the result.",
      );
    }
  } else {
    const summary = renderUpdateRunSummary(record);
    if (record.status === "failed" || record.status === "rolled-back") {
      defaultRuntime.error(summary);
      if (
        !followedActivation &&
        !opts.yes &&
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
    (isPendingActivation(record) && !syncFailure)
      ? 0
      : 1;
}

async function requestLocalGatewayRestart(
  deadline: ReleaseUpdateDeadline,
  prepared?: RestartConnection | null,
): Promise<RestartConnection | null> {
  requireUpdateBudget(deadline);
  const connection =
    prepared === undefined ? await prepareLocalGatewayRestartConnection() : prepared;
  if (!connection) {
    return null;
  }
  try {
    const response = await callGatewayBeforeDeadline<{ ok: boolean }>(deadline, {
      ...connection,
      method: "gateway.restart.request",
      params: { reason: "update.run" },
      timeoutMs: 30_000,
      prepareDispatchCurrent: releaseOpenClawStateDatabaseCustody,
    });
    if (!response.ok) {
      throw new Error("The Gateway refused to restart into the prepared release.");
    }
    return connection;
  } catch (error) {
    if (isGatewayTransportError(error) || isGatewayCredentialsRequiredError(error)) {
      return null;
    }
    throw error;
  }
}

async function requestGatewayUpdate(
  target: { kind: "git"; upstreamRef: string; upstreamSha: string } | undefined,
  opts: ReleaseUpdateOptions,
  deadline: ReleaseUpdateDeadline,
  consentRetry?: UpdateRunRecord,
  restoreChannel?: () => Promise<unknown>,
): Promise<{ runId: string; supportsConsent: boolean; connection: RestartConnection } | null> {
  const requestDeadline = consentRetry
    ? {
        ...deadline,
        expired: new Error(
          `Capability consent could not be confirmed before the update timeout. Run \`openclaw update status\` before retrying. ${consentRetry.origin.nextAction ?? "Run `openclaw update --accept-capabilities` to retry."}`,
        ),
      }
    : deadline;
  requireUpdateBudget(requestDeadline);
  const connection = await prepareLocalGatewayRestartConnection();
  if (!connection) {
    if (consentRetry) {
      throw new Error(
        `Capability consent was not applied because the updated Gateway is no longer local. ${consentRetry.origin.nextAction ?? "Run `openclaw update --accept-capabilities` against that installation to retry."}`,
      );
    }
    return null;
  }
  const checkout = await resolveUpdateInstallationIdentity(opts.runningRoot);
  const params: UpdateRunParams = target ? { target } : {};
  let supportsConsent = false;
  try {
    type Reply = { runId: string | null; ok: boolean; message?: string };
    const response = await callGatewayBeforeDeadline<Reply>(requestDeadline, {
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
            `Capability consent was not applied because the updated Gateway does not support it. ${consentRetry.origin.nextAction ?? "Run `openclaw update --accept-capabilities` to retry."}`,
          );
        }
      },
      timeoutMs: requireUpdateBudget(requestDeadline),
    });
    if (!response.runId) {
      await restoreChannel?.();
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
    throw error;
  }
}

async function followRun(
  runId: string,
  connection: RestartConnection,
  json: boolean,
  deadline: ReleaseUpdateDeadline,
): Promise<UpdateRunRecord | undefined> {
  let lastLine = "";
  let record: UpdateRunRecord | undefined;
  while (remainingUpdateBudget(deadline) > 0) {
    try {
      record =
        (
          await callGatewayBeforeDeadline<{ run: UpdateRunRecord | null }>(deadline, {
            ...connection,
            method: "update.runs.get",
            params: { runId },
            timeoutMs: 10_000,
          })
        ).run ?? undefined;
    } catch (error) {
      if (error === deadline.expired) {
        break;
      }
      const restarting =
        isGatewayTransportError(error) ||
        (error instanceof GatewayClientRequestError &&
          error.retryable &&
          error.gatewayCode === "UNAVAILABLE");
      if (!restarting) {
        throw error;
      }
      const lock = await readUpdateLock().catch(() => null);
      // A dead preparer with no active trial exited before any restart; failed reads keep polling.
      const trial = lock?.dead ? await readTrial().catch(() => undefined) : undefined;
      if (trial === null || trial?.phase === "committed" || trial?.phase === "rolled-back") {
        throw new Error(
          `The Gateway exited while preparing update ${runId}. If it does not restart on its own, start it, then run ${formatCliCommand("openclaw update status")}.`,
          { cause: error },
        );
      }
    }
    if (record) {
      const step = record.steps.at(-1)?.step ?? record.phase;
      const line = step.startsWith("notice:") ? record.phase : `${record.phase}: ${step}`;
      if (!json && line !== lastLine) {
        defaultRuntime.log(line);
        lastLine = line;
      }
      if (record.status !== "running" || pendingSyncFailure(record)) {
        return record;
      }
    }
    await sleep(Math.min(POLL_MS, remainingUpdateBudget(deadline)));
  }
  return record;
}

async function updateWithoutGateway(
  opts: ReleaseUpdateOptions,
  deadline: ReleaseUpdateDeadline,
  installStatus: () => ReturnType<typeof resolveStartupInstallStatus>,
  pin: Parameters<typeof prepareUpdate>[0]["gitPin"],
) {
  requireUpdateBudget(deadline);
  const before = pin ? {} : { version: VERSION };
  const { runId } = await createUpdateRunAsync({ trigger: "cli", before });
  if (!opts.json) {
    defaultRuntime.log(`Update run: ${runId}`);
  }
  const channel =
    opts.channel ??
    opts.storedChannel ??
    resolveEffectiveUpdateChannel({ currentVersion: VERSION, ...(await installStatus()).status })
      .channel;
  const outcome = await prepareUpdate({
    runId,
    runningRoot: opts.runningRoot,
    firstDevSwitch: opts.firstDevSwitch,
    runningVersion: VERSION,
    channel,
    requestedChannel: opts.channel,
    sha: opts.sha,
    tag: opts.tag,
    gitPin: pin,
    timeoutMs: opts.timeoutMs === undefined ? undefined : requireUpdateBudget(deadline),
    acceptCapabilities: opts.acceptCapabilities,
    forecastStateCheck: !opts.restart,
  });
  if (outcome.status === "failed" || (opts.firstDevSwitch && outcome.status === "pending")) {
    return outcome.record;
  }
  if ((opts.tag || pin) && opts.restart && outcome.status === "current" && outcome.pluginsChanged) {
    await requestLocalGatewayRestart(deadline).catch((error: unknown) => {
      if (error === deadline.expired) {
        throw new Error(
          "Plugin maintenance completed, but the Gateway restart could not be confirmed before the update timeout. Run `openclaw update status` before retrying the restart.",
        );
      }
      throw error;
    });
  }
  return await getUpdateRunAsync(runId);
}

function isPendingActivation(record: UpdateRunRecord | undefined) {
  return record?.status === "running" && record.phase === "activating";
}

function pendingSyncFailure(record: UpdateRunRecord | undefined) {
  return (
    isPendingActivation(record) &&
    record?.steps.some((step) => step.step === "trial-sync" && step.status === "failed")
  );
}
