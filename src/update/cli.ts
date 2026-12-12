// `openclaw update`, after the update command's refusals: a client of the
// running Gateway's `update.run`, or the same steps in-process when no Gateway answers.
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { UpdateRunParams } from "../../packages/gateway-protocol/src/index.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { formatCliCommand } from "../cli/command-format.js";
import { ExpectedCliError, recordCliGatewayRunFailure } from "../cli/failure-output.js";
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
import {
  requireGitUpdateIdentity,
  resolveUpdateInstallIdentity,
  resolveUpdateInstallKind,
} from "../infra/update-check.js";
import type { DevUpdateTarget } from "../infra/update-dev-target.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import type { UpdateInstallKind } from "../infra/update-install-kind.js";
import { resolveStartupInstallStatus } from "../infra/update-install-status.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { renderUpdateRunSummary } from "../infra/update-run-notice.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { createUpdateRunAsync, finishUpdateRunAsync } from "../infra/update-run-write.async.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { releaseOpenClawStateDatabaseCustody } from "../state/openclaw-state-db-cache.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import { VERSION } from "../version.js";
import { markForwarding } from "./attach-launcher.js";
import { readUpdateChannelContext } from "./channel-context.js";
import { updateSystemServicePackage } from "./cli-system-service.js";
import {
  checkUpdateInstallationSlot,
  resolveInstalledPackageFrontend,
  resolveUpdateInstallationIdentity,
  UnverifiedForegroundUpdateOwnerError,
} from "./installation-identity.js";
import { TRIAL_BUDGET_MS } from "./launcher.js";
import {
  PREPARE_DEADLINE_MS,
  prepareUpdate,
  restoreUpdateChannel,
  writeUpdateChannel,
  type UpdateChannelChange,
  type UpdateChannelExpectation,
} from "./run.js";
import { readTrial, resolvePrefix } from "./store.js";
import {
  assertGitUpdateOptions,
  resolveGitReleaseTag,
  resolveTarget,
  resolveTargetKind,
} from "./target.js";

const POLL_MS = 2_000;
/** Prepare, plus a trial that includes the boot migration. */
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

/** Expiry ends client work; the RPC owner still joins socket and durable-auth cleanup. */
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
    // A different RPC/auth failure can finish settling after our timer fires.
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
  /** The installation the update command admitted. */
  runningRoot: string;
  /** The class established before delegation or local preparation. */
  admittedInstallKind?: UpdateInstallKind;
  /** The invoking operator's environment, before selecting the managed service's state. */
  operatorEnv?: NodeJS.ProcessEnv;
  /** Only check prepared-update options when the winner belongs to the resident. */
  firstDevSwitch?: {
    devTarget?: DevUpdateTarget;
    reapplyLocalOverrides?: boolean;
    assertOptions?: () => void;
  };
  /** Requested with --channel; persisted before the update. */
  channel?: UpdateChannel;
  /** The saved `update.channel`, used when nothing was requested. */
  storedChannel?: UpdateChannel;
  sha?: string;
  /** Explicit package target; the current RPC has no package-target field. */
  tag?: string;
  gitTag?: string;
  /** `--timeout`: one overall budget for preparing and following the run. */
  timeoutMs?: number;
  /** `--accept-capabilities`, including plugin maintenance through the running Gateway. */
  acceptCapabilities?: boolean;
  yes?: boolean;
};

function installedPackageRetry(root: string): string {
  const quote = process.platform === "win32" ? quotePowerShellArg : quoteCliArg;
  return formatCliCommand(`openclaw update --tag ${quote(`file:${path.resolve(root)}`)}`);
}

/** Prepare for an admitted managed action; its native owner still activates the release. */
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

/** Preparation serializes one trial; its launcher-owned outcome is observed without opening state. */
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
        `The installed CLI attachment to the resident launcher could not be confirmed: ${formatErrorMessage(error)}. Check ${formatCliCommand("openclaw update status")} before retrying.`,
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
  // Profile/state selection already ran. The resident owns VERSION, before and trial.previous.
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

/** Root owns the package, never the state of a system unit's User=. */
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
  assertGitUpdateOptions(opts);
  const startedAt = Date.now();
  const admittedInstallKind =
    opts.admittedInstallKind ??
    (await resolveUpdateInstallKind(opts.runningRoot, { timeoutMs: opts.timeoutMs }));
  if (!opts.firstDevSwitch && (await delegateInstalledPackageUpdate(opts))) {
    return;
  }
  const deadline: ReleaseUpdateDeadline = {
    at: startedAt + (opts.timeoutMs ?? RUN_DEADLINE_MS),
    expired: new Error(UPDATE_TIMEOUT_MESSAGE),
  };
  // A kind switch, explicit artifact and first dev switch use the existing local preparer.
  const switchingToPackage =
    opts.channel !== undefined &&
    resolveTargetKind("git", opts.channel) === "package" &&
    admittedInstallKind === "git";
  // The Gateway pin schema requires an upstream; pins without one prepare locally.
  let upstreamRef: string | null | undefined;
  if (opts.sha) {
    const { status } = await resolveStartupInstallStatus(false, new AbortController().signal);
    if (status.installKind !== "git") {
      requireGitUpdateIdentity(status);
    }
    if (status.error || !status.git) {
      throw new UpdatePreMutationError(
        "git-target-lookup-failed",
        status.error?.message ??
          "Git update discovery could not verify the checkout. Retry the update from the intended checkout.",
      );
    }
    // An explicit pin may use unreadable channel identity, but never failed install discovery.
    upstreamRef = status.git.upstream;
  }
  const prepareLocally = Boolean(
    opts.gitTag ||
    opts.tag ||
    opts.firstDevSwitch ||
    switchingToPackage ||
    (opts.sha && !upstreamRef),
  );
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
    // A local update.run can identify its own argv; preparation rechecks under its lock.
  }
  const { channel } = opts;
  if (!opts.yes && !opts.firstDevSwitch && !opts.gitTag) {
    const { status } = await resolveStartupInstallStatus(false, new AbortController().signal);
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
  const target =
    opts.sha && upstreamRef
      ? { kind: "git" as const, upstreamRef, upstreamSha: opts.sha }
      : undefined;
  requireUpdateBudget(deadline);
  let channelChange: UpdateChannelChange | undefined;
  let expectedChannel: UpdateChannelExpectation | undefined;
  const saveChannel = async () => {
    if (channel) {
      channelChange = await writeUpdateChannel(channel);
    }
  };
  if (opts.restart && !prepareLocally) {
    await saveChannel();
  }
  // --no-restart prepares in this process; the release starts at the Gateway's next start.
  const requestOpts = channelChange ? { ...opts, storedChannel: channelChange.previous } : opts;
  let request =
    opts.restart && !prepareLocally
      ? await requestGatewayUpdate(target, requestOpts, deadline)
      : null;
  if (!request && channelChange) {
    // Only a definite RPC fallback reaches here. Uncertain dispatched requests throw
    // above and retain their channel; local preparation captures its own value under lock.
    const restored = await restoreUpdateChannel(channelChange);
    if (!restored.result) {
      const message =
        "The update channel changed while contacting the Gateway. No local update was started. Retry openclaw update with the intended channel.";
      throw new ExpectedCliError({ message, humanOutput: message, machineOutput: message });
    }
    expectedChannel = { value: channelChange.previous };
    channelChange = undefined;
  }
  let record: UpdateRunRecord | undefined;
  let followedActivation = request !== null;
  let expiredBeforeRestart = false;
  try {
    let restartConnection: RestartConnection | null | undefined;
    const { record: result, channelChange: localChannelChange } = request
      ? {
          record: await followRun(request.runId, request.connection, opts.json, deadline),
          channelChange: undefined,
        }
      : await updateWithoutGateway(
          { ...opts, admittedInstallKind },
          deadline,
          async () => {
            if (opts.restart && (prepareLocally || opts.sha || opts.tag || opts.gitTag)) {
              // Keep this eligibility in sync with pending and plugin-only restart consumers.
              // Capture their config/auth while the original schema is still readable.
              restartConnection = (await prepareLocalGatewayRestartConnection()) ?? null;
            }
            return restartConnection ?? null;
          },
          expectedChannel,
        );
    record = result;
    if (localChannelChange) {
      channelChange = localChannelChange;
    }
    if (prepareLocally && opts.restart && record && isPendingActivation(record)) {
      expiredBeforeRestart = remainingUpdateBudget(deadline) === 0;
      const restart = await requestLocalGatewayRestart(deadline, restartConnection).catch(
        (error: unknown) => {
          // Publication already succeeded; its pending trial remains valid for the
          // launcher's next start even when this client's restart budget expires.
          if (error === deadline.expired) {
            return null;
          }
          throw error;
        },
      );
      const connection = restart?.status === "requested" ? restart.connection : null;
      if (connection) {
        followedActivation = true;
        const releaseAdmission = opts.json ? record.origin.releaseAdmission : undefined;
        record = (await followRun(record.runId, connection, opts.json, deadline)) ?? record;
        // The local preparer recorded admission; the Gateway follow-up carries only wire fields.
        if (record && releaseAdmission) {
          record = { ...record, origin: { ...record.origin, releaseAdmission } };
        }
      }
    }
    // A later consent failure does not undo a successful core update.
    if (channelChange && (record?.status === "failed" || record?.status === "rolled-back")) {
      await restoreUpdateChannel(channelChange);
    }
    if (
      request &&
      !request.supportsConsent &&
      opts.acceptCapabilities &&
      (record?.status === "succeeded" || record?.status === "skipped")
    ) {
      // Shipped Gateways reject unknown fields. Update once with the old request, then
      // apply consent through the now-new Gateway's existing already-current/plugin path.
      const retry = await requestGatewayUpdate(target, opts, deadline, record);
      if (retry) {
        // Consent starts another run; failed observation must not report the old ID.
        request = retry;
        record = await followRun(retry.runId, retry.connection, opts.json, deadline);
      }
    }
  } catch (error) {
    recordCliGatewayRunFailure(error, request?.runId);
    throw error;
  }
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
    const overrideWarning = record.steps.find(
      (step) => step.step === "local-overrides" && step.status === "failed",
    )?.detail;
    if (overrideWarning) {
      defaultRuntime.error(overrideWarning);
    }
    // Nothing starts a prepared release on its own when no Gateway service is installed.
    // An inspection that fails or cannot tell keeps the existing wording.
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
          ? `OpenClaw ${record.after?.version} is ready and starts the next time the Gateway starts.`
          : followedActivation
            ? "The CLI's update time limit ended, but the update is still switching to the new release and continues without the CLI. Run `openclaw update status` to see the result."
            : expiredBeforeRestart
              ? "The CLI's update time limit ended before requesting the Gateway restart; the update did not finish and the current version keeps serving. Run `openclaw update status` to see the result."
              : "The release is prepared, but the Gateway restart could not be confirmed. Run `openclaw update status` to see the result.",
    );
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
    isPendingActivation(record)
      ? 0
      : 1;
}

async function requestLocalGatewayRestart(
  deadline: ReleaseUpdateDeadline,
  prepared?: RestartConnection | null,
): Promise<
  | { status: "unavailable" }
  | { status: "unconfirmed"; error: unknown }
  | { status: "requested"; connection: RestartConnection }
> {
  requireUpdateBudget(deadline);
  const connection =
    prepared === undefined ? await prepareLocalGatewayRestartConnection() : prepared;
  if (!connection) {
    return { status: "unavailable" };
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
    return { status: "requested", connection };
  } catch (error) {
    if (isGatewayTransportError(error) || isGatewayCredentialsRequiredError(error)) {
      return { status: "unconfirmed", error };
    }
    throw error;
  }
}

async function requestGatewayUpdate(
  target: { kind: "git"; upstreamRef: string; upstreamSha: string } | undefined,
  opts: ReleaseUpdateOptions,
  deadline: ReleaseUpdateDeadline,
  consentRetry?: UpdateRunRecord,
): Promise<{ runId: string; supportsConsent: boolean; connection: RestartConnection } | null> {
  // The first update may have succeeded; expiry here must still surface unconfirmed consent.
  const requestDeadline = consentRetry
    ? {
        ...deadline,
        expired: new Error(
          `Capability consent could not be confirmed before the update timeout. Run \`openclaw update status\` before retrying. ${consentRetry.origin.nextAction ?? "Run `openclaw update --accept-capabilities` to retry."}`,
        ),
      }
    : deadline;
  let mayHaveDispatched = false;
  let rpcAttempted = false;
  let supportsConsent = false;
  let connection: RestartConnection;
  let response: { runId: string | null; ok: boolean; code?: string; message?: string };
  try {
    requireUpdateBudget(requestDeadline);
    // A remote or overridden Gateway would update another installation.
    const preparedConnection = await prepareLocalGatewayRestartConnection();
    if (!preparedConnection) {
      if (consentRetry) {
        throw new Error(
          `Capability consent was not applied because the updated Gateway is no longer local. ${consentRetry.origin.nextAction ?? "Run `openclaw update --accept-capabilities` against that installation to retry."}`,
        );
      }
      return null;
    }
    connection = preparedConnection;
    const checkout = await resolveUpdateInstallationIdentity(opts.runningRoot);
    const params: UpdateRunParams = target ? { target } : {};
    rpcAttempted = true;
    response = await callGatewayBeforeDeadline<typeof response>(requestDeadline, {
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
        // callGateway runs this synchronous fence immediately before client.request.
        // Once it passes, a later failure cannot prove that the update was unsent.
        mayHaveDispatched = true;
      },
      timeoutMs: requireUpdateBudget(requestDeadline),
    });
  } catch (error) {
    if (rpcAttempted && isGatewayTransportError(error) && error.requestDispatched === true) {
      throw new Error(UPDATE_TIMEOUT_MESSAGE, { cause: error });
    }
    if (
      rpcAttempted &&
      !consentRetry &&
      (isGatewayTransportError(error) || isGatewayCredentialsRequiredError(error))
    ) {
      // The existing local-fallback caller owns restoration for this returned outcome.
      return null;
    }
    if (!mayHaveDispatched && opts.channel && !consentRetry) {
      let restorationFailure: { cause: unknown } | undefined;
      try {
        await restoreUpdateChannel({ previous: opts.storedChannel, written: opts.channel });
      } catch (restoreError) {
        restorationFailure = { cause: restoreError };
      }
      if (restorationFailure) {
        throw new AggregateError(
          [error, restorationFailure.cause],
          "The Gateway update was not dispatched and its provisional channel could not be restored.",
          { cause: error },
        );
      }
    }
    throw error;
  }
  // A definite no-run response has its own restoration path; do not catch its refusal
  // as an unconfirmed dispatch or restore the same provisional write twice.
  if (!response.runId) {
    if (opts.channel && !consentRetry) {
      await restoreUpdateChannel({ previous: opts.storedChannel, written: opts.channel });
    }
    if (
      response.runId === null &&
      !response.ok &&
      (response.code === "git-target-lookup-failed" || response.code === "installation-mismatch")
    ) {
      throw new UpdatePreMutationError(
        response.code,
        response.message ?? "The Gateway refused the update.",
      );
    }
    throw new Error(response.message ?? "The Gateway refused the update.");
  }
  if (!opts.json) {
    defaultRuntime.log(`Update run: ${response.runId}`);
  }
  return { runId: response.runId, supportsConsent, connection };
}

/** The Gateway restarts during a run; until the deadline, its unavailability is expected. */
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
      // A draining or starting Gateway refuses with a retryable UNAVAILABLE error, not a closed socket.
      const restarting =
        isGatewayTransportError(error) ||
        (error instanceof GatewayClientRequestError &&
          error.retryable &&
          error.gatewayCode === "UNAVAILABLE");
      if (!restarting) {
        throw error;
      }
    }
    if (record) {
      const step = record.steps.at(-1)?.step ?? record.phase;
      const line = step.startsWith("notice:") ? record.phase : `${record.phase}: ${step}`;
      if (!json && line !== lastLine) {
        defaultRuntime.log(line);
        lastLine = line;
      }
      if (record.status !== "running") {
        return record;
      }
    }
    const remaining = remainingUpdateBudget(deadline);
    if (remaining > 0) {
      await sleep(Math.min(POLL_MS, remaining));
    }
  }
  return record;
}

async function updateWithoutGateway(
  opts: ReleaseUpdateOptions & { admittedInstallKind: UpdateInstallKind },
  deadline: ReleaseUpdateDeadline,
  beforePreparation: () => Promise<RestartConnection | null>,
  expectedChannel?: UpdateChannelExpectation,
): Promise<{
  record: UpdateRunRecord | undefined;
  channelChange?: UpdateChannelChange;
}> {
  requireUpdateBudget(deadline);
  if (opts.firstDevSwitch) {
    opts.firstDevSwitch.assertOptions?.();
  }
  const restartConnection = await beforePreparation();
  const context = !opts.firstDevSwitch
    ? await readUpdateChannelContext({
        root: opts.runningRoot,
        admittedInstallKind: opts.admittedInstallKind,
        timeoutMs: requireUpdateBudget(deadline),
      })
    : undefined;
  const runningRoot = context?.root ?? opts.runningRoot;
  const currentVersion = context ? context.currentVersion : VERSION;
  const inferChannel = async () => {
    const identity =
      context?.installKind === "git"
        ? await resolveUpdateInstallIdentity({
            root: runningRoot,
            timeoutMs: requireUpdateBudget(deadline),
          })
        : (await resolveStartupInstallStatus(false, new AbortController().signal)).status;
    return resolveEffectiveUpdateChannel({
      ...identity,
      ...(context?.installKind === "git" ? { git: requireGitUpdateIdentity(identity) } : {}),
      currentVersion,
      ...(context?.installKind === "git"
        ? { gitTarget: { sha: opts.sha, tag: opts.gitTag ?? resolveGitReleaseTag(opts) } }
        : {}),
    }).channel;
  };
  const channel = opts.channel ?? opts.storedChannel ?? (await inferChannel());
  requireUpdateBudget(deadline);
  const { runId } = await createUpdateRunAsync({
    trigger: "cli",
    before: opts.gitTag ? {} : { version: currentVersion },
  });
  let outcome: Awaited<ReturnType<typeof prepareUpdate>>;
  try {
    if (!opts.json) {
      defaultRuntime.log(`Update run: ${runId}`);
    }
    // The checkout's tag and branch facts, as the Gateway route passes: a stable tag stays stable.
    outcome = await prepareUpdate({
      runId,
      runningRoot: opts.runningRoot,
      admittedInstallKind: context?.installKind ?? opts.admittedInstallKind,
      firstDevSwitch: opts.firstDevSwitch,
      runningVersion: VERSION,
      channel,
      requestedChannel: opts.channel,
      expectedChannel,
      sha: opts.sha,
      tag: opts.tag,
      gitPin: opts.gitTag ? { tag: opts.gitTag, yes: opts.yes, json: opts.json } : undefined,
      timeoutMs: opts.timeoutMs === undefined ? undefined : requireUpdateBudget(deadline),
      acceptCapabilities: opts.acceptCapabilities,
    });
  } catch (error) {
    await finishUpdateRunAsync(runId, {
      status: "failed",
      reason: error === deadline.expired ? "timeout" : "update-failed",
      nextAction: "Run openclaw update status to inspect this run, then retry the update.",
    }).catch((finishError: unknown) => {
      throw new AggregateError(
        [error, finishError],
        "The local update failed and its outcome could not be recorded.",
        { cause: error },
      );
    });
    throw error;
  }
  // Preparation hands a published trial to its successor. Later observation or restart
  // failures must not settle that successor's run from this CLI.
  if (outcome.status === "failed") {
    return { record: outcome.record };
  }
  if (outcome.status === "pending") {
    return { record: outcome.record, channelChange: outcome.channelChange };
  }
  if ((opts.tag || opts.gitTag || opts.sha) && opts.restart && outcome.restartRequired) {
    const restart = await requestLocalGatewayRestart(deadline, restartConnection).catch(
      (error: unknown) => {
        if (error === deadline.expired) {
          throw new Error(
            "Plugin maintenance completed, but the Gateway restart could not be confirmed before the update timeout. Run `openclaw update status` before retrying the restart.",
          );
        }
        throw error;
      },
    );
    if (restart.status !== "requested") {
      const message =
        restart.status === "unavailable"
          ? "Plugin maintenance completed, but no eligible local Gateway connection was available to request a restart. Restart the Gateway through its owner, then run `openclaw update status`."
          : "Plugin maintenance completed, but the Gateway restart could not be confirmed. Run `openclaw update status` before retrying the restart.";
      throw new ExpectedCliError({
        message,
        humanOutput: message,
        machineOutput: message,
        ...(restart.status === "unconfirmed" ? { cause: restart.error } : {}),
      });
    }
  }
  return { record: await getUpdateRunAsync(runId) };
}

function isPendingActivation(record: UpdateRunRecord | undefined) {
  return record?.status === "running" && record.phase === "activating";
}
