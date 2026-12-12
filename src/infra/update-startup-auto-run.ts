import { classifyUpdateOutcome } from "../shared/update-outcome-classification.js";
import { VERSION } from "../version.js";
import { extractErrorCode, formatErrorMessage } from "./errors.js";
import { resolveGatewayRestartDeferralTimeoutMs } from "./restart-budget.js";
import {
  readRestartSentinelSnapshot,
  writeRestartSentinelIfUnchanged,
} from "./restart-sentinel.js";
import type { UpdateCampaignController } from "./update-campaign.js";
import { isPendingControlPlaneUpdateRestartSentinel } from "./update-control-plane-sentinel.js";
import type { TrackedDevUpdateTarget } from "./update-dev-target.js";
import { createUpdateErrorFact } from "./update-failure-facts.js";
import type { UpdateInstallKind } from "./update-install-kind.js";
import { buildUpdateRestartSentinelPayload } from "./update-restart-sentinel-payload.js";
import { getUpdateRunAsync as getUpdateRun, listUpdateRunsAsync } from "./update-run-reader.js";
import type { UpdateRunRecord } from "./update-run-record.js";
import { updateRunStepsFromResultStep } from "./update-run-step.js";
import { AUTO_UPDATE_STEP_TIMEOUT_MS } from "./update-run-timeouts.js";
import {
  createUpdateRunAsync as createUpdateRun,
  finishUpdateRunAsync as finishUpdateRun,
  recordUpdateRunPhaseAsync as recordUpdateRunPhase,
  recordUpdateRunDiagnosticsAsync as recordUpdateRunDiagnostics,
  recordUpdateRunStepAsync as recordUpdateRunStep,
} from "./update-run-write.async.js";
import type { UpdateRunResult } from "./update-runner-types.js";

export type AutoUpdateRunResult =
  | { status: "handoff"; command?: string; logPath?: string }
  | { status: "failed" | "skipped"; result: UpdateRunResult; message: string };

export type AutoUpdateRunParams = {
  runId: string;
  admittedInstallKind: UpdateInstallKind;
  channel: "stable" | "beta" | "dev";
  mode: UpdateRunResult["mode"];
  timeoutMs: number;
  restartDrainTimeoutMs: number | undefined;
  root?: string;
  packageTargetVersion?: string;
  devTarget?: TrackedDevUpdateTarget;
  signal?: AbortSignal;
};

export async function runAutoUpdateCommand(
  params: AutoUpdateRunParams,
  _log: { info: (msg: string, meta?: Record<string, unknown>) => void },
): Promise<AutoUpdateRunResult> {
  const startedAt = Date.now();
  const failure = (
    reason: string,
    message: string,
    status: "error" | "skipped" = "error",
  ): Exclude<AutoUpdateRunResult, { status: "handoff" }> => ({
    status: "failed",
    result: {
      status,
      mode: params.mode,
      root: params.root,
      reason,
      before: { version: VERSION },
      steps: [],
      durationMs: Date.now() - startedAt,
    },
    message,
  });
  const { resolveGatewayUpdateRefusal } = await import("./process-respawn.js");
  const refusal = resolveGatewayUpdateRefusal();
  if (refusal) {
    return failure(refusal.reason, refusal.message, "skipped");
  }
  params.signal?.throwIfAborted();
  if (!params.root) {
    return failure(
      "missing-install-root",
      "The OpenClaw installation root is unavailable.",
      "skipped",
    );
  }
  // Owned installs prepare a release and restart into the launcher's trial; no handoff helper.
  {
    const [{ prepareUpdate }, { scheduleGatewayRestart }] = await Promise.all([
      import("../update/run.js"),
      import("./restart.js"),
    ]);
    // prepareUpdate settles the run itself unless a trial is pending; later writes are no-ops.
    const outcome = await prepareUpdate({
      runId: params.runId,
      runningRoot: params.root,
      admittedInstallKind: params.admittedInstallKind,
      runningVersion: VERSION,
      channel: params.channel,
      ...(params.devTarget ? { sha: params.devTarget.upstreamSha } : {}),
      tag: params.packageTargetVersion,
      timeoutMs: params.timeoutMs,
    });
    if (outcome.status === "current") {
      // Changed plugins load in a new process, as after a core update.
      if (outcome.restartRequired) {
        scheduleGatewayRestart({ reason: "update.auto", updateRunId: params.runId });
      }
      return failure(
        "already-current",
        outcome.restartDeferred ?? `OpenClaw ${outcome.version} is already current.`,
        "skipped",
      );
    }
    if (outcome.status === "failed") {
      return failure(outcome.reason, outcome.message);
    }
    await recordUpdateRunPhase(params.runId, "restarting");
    scheduleGatewayRestart({ reason: "update.auto", updateRunId: params.runId });
    return { status: "handoff" };
  }
}

export type AutoUpdateRunner = (params: AutoUpdateRunParams) => Promise<AutoUpdateRunResult>;

// A release that fails these checks rolls back; retrying the same release fails the same way.
const ACTIVATION_CHECK_STEPS = new Set([
  "openclaw doctor",
  "post-update verification",
  "activated-gateway-startup",
]);

function activationFailureSignature(run: UpdateRunRecord): string | undefined {
  // A failed activation usually restores the previous release, which records `rolled-back`.
  if (
    run.trigger !== "campaign" ||
    (run.status !== "failed" && run.status !== "rolled-back") ||
    !run.reason
  ) {
    return undefined;
  }
  const failed = run.steps.filter(
    (step) => step.status === "failed" && ACTIVATION_CHECK_STEPS.has(step.step),
  );
  if (!failed.length) {
    return undefined;
  }
  // Elapsed time and the launcher's per-attempt process facts change between identical failures.
  const stable = (detail: string | undefined) =>
    detail
      ?.replace(/\(\d+ms\)/gu, "(elapsed)")
      .replace(/; attempt \d+, last startup phase: [^;]*/gu, "");
  return JSON.stringify([
    stable(run.reason),
    failed
      .toSorted((a, b) => a.step.localeCompare(b.step))
      .map((step) => [
        step.step,
        step.exitCode,
        step.failureFacts?.length
          ? step.failureFacts
              .map((fact) =>
                JSON.stringify([
                  fact.check,
                  fact.code,
                  fact.affectedKey,
                  fact.pluginId,
                  stable(fact.message),
                ]),
              )
              .toSorted()
          : stable(step.detail),
      ]),
  ]);
}

const AUTOMATIC_RETRY_BASE_MS = 60 * 60 * 1000;
const AUTOMATIC_RETRY_MAX_MS = 24 * AUTOMATIC_RETRY_BASE_MS;
// After the hourly first retry the wait doubles: 2, 4, 8, 16, then the 24 h cap at six failures.
const AUTOMATIC_FAILURE_HISTORY = 6;

// The owner joins handoff readiness, never the helper's subsequent wait for Gateway exit.
export async function runCampaignUpdate(params: {
  admittedInstallKind: UpdateInstallKind;
  channel: "stable" | "beta" | "dev";
  mode: UpdateRunResult["mode"];
  version: string;
  tag: string;
  forced: boolean;
  root?: string;
  devTarget?: TrackedDevUpdateTarget;
  log: { info: (msg: string, meta?: Record<string, unknown>) => void };
  runAuto: AutoUpdateRunner;
  canApply: () => boolean;
  campaign: UpdateCampaignController;
  onAttempt: (version: string) => Promise<void> | void;
  onUpdateRunCreated?: () => void;
  signal?: AbortSignal;
}): Promise<"handoff" | "applied" | "failed"> {
  const campaignId = params.campaign.getState()?.id;
  const isCurrent = () =>
    campaignId !== undefined &&
    !params.signal?.aborted &&
    params.campaign.getState()?.id === campaignId;
  // The countdown may outlive its config. After this admission, the applying
  // owner retains its target until handoff or stop/drain settles it.
  if (campaignId === undefined || !isCurrent() || !params.canApply()) {
    return "failed";
  }
  const recent = await listUpdateRunsAsync({
    limit: AUTOMATIC_FAILURE_HISTORY,
    excludeReason: "dry-run",
  }).catch((error: unknown) => {
    params.log.info("Warning: Automatic update retry history is unavailable; continuing update.", {
      error: formatErrorMessage(error),
    });
    return [];
  });
  if (!isCurrent() || !params.canApply()) {
    return "failed";
  }
  // The existing terminal rows are the durable backoff fact. A new candidate, a
  // success, or an intervening operator run breaks the streak without another state store.
  const failureClass = (run: UpdateRunRecord) =>
    run.trigger === "campaign" &&
    (run.status === "failed" || run.status === "rolled-back") &&
    run.target.channel === params.channel &&
    (params.mode === "git" ? run.target.sha : run.target.version) === params.version
      ? (activationFailureSignature(run) ?? run.reason ?? undefined)
      : undefined;
  const headClass = recent[0] && failureClass(recent[0]);
  const streakEnd = recent.findIndex((run) => !headClass || failureClass(run) !== headClass);
  const streak = streakEnd === -1 ? recent.length : streakEnd;
  if (streak >= 2 && activationFailureSignature(recent[0]!)) {
    const nextAction =
      "Inspect `openclaw update status`, resolve the reported check, then run `openclaw update` to retry; a new candidate also resumes automatic updates.";
    params.log.info(
      `Warning: Automatic updates paused after repeated activation failure. ${nextAction}`,
      {
        version: params.version,
        reason: recent[0]?.reason,
        runIds: recent.slice(0, 2).map((run) => run.runId),
        nextAction,
      },
    );
    return "failed";
  }
  // Other identical failures, such as a pre-mutation refusal, keep the hourly first
  // retry, then double the wait up to the cap.
  const retryAtMs =
    streak >= 2
      ? recent[0]!.updatedAtMs +
        Math.min(AUTOMATIC_RETRY_BASE_MS * 2 ** (streak - 1), AUTOMATIC_RETRY_MAX_MS)
      : 0;
  if (Date.now() < retryAtMs) {
    const nextAction =
      "Inspect `openclaw update status`, resolve the reported check, then run `openclaw update` to retry now.";
    params.log.info(
      `Automatic update deferred after ${streak} identical failures; next attempt after ${new Date(retryAtMs).toISOString()}.`,
      { version: params.version, reason: recent[0]?.reason, retryAtMs, nextAction },
    );
    return "failed";
  }
  const run = await createUpdateRun({
    trigger: "campaign",
    origin: { campaignId },
    target: {
      channel: params.channel,
      tag: params.tag,
      kind: params.mode === "git" ? "git" : "package",
      ...(params.mode === "unknown"
        ? {}
        : { installationMethod: params.mode === "git" ? "git-checkout" : `${params.mode}-global` }),
      ...(params.mode === "git" ? { sha: params.version } : { version: params.version }),
    },
    before: { version: VERSION },
  });
  const runId = run.runId;
  params.campaign.bindRun(campaignId, runId);
  params.onUpdateRunCreated?.();
  const { channel, forced, tag, version } = params;
  const attempt = { channel, forced, tag, version };
  let terminal: Parameters<typeof finishUpdateRun>[1] | undefined = {
    status: "failed",
    reason: "unexpected-error",
  };
  try {
    // Capture recovery code before the updater can replace the running installation.
    const { runUpdateFailureTriage } = await import("./update-triage.js");
    const { sentinel, revision } = await readRestartSentinelSnapshot();
    if (!isCurrent()) {
      return "failed";
    }
    await params.onAttempt(params.version);
    if (!isCurrent()) {
      return "failed";
    }

    const outcome = await params.runAuto({
      runId,
      admittedInstallKind: params.admittedInstallKind,
      channel: params.channel,
      mode: params.mode,
      timeoutMs: AUTO_UPDATE_STEP_TIMEOUT_MS,
      restartDrainTimeoutMs: resolveGatewayRestartDeferralTimeoutMs(),
      ...(params.root ? { root: params.root } : {}),
      ...(params.channel === "dev" ? {} : { packageTargetVersion: params.version }),
      ...(params.devTarget ? { devTarget: params.devTarget } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (outcome.status === "handoff") {
      terminal = undefined;
      if (!isCurrent()) {
        return "failed";
      }
      params.log.info("auto-update handoff started", {
        ...attempt,
        ...(outcome.command ? { command: outcome.command } : {}),
        ...(outcome.logPath ? { logPath: outcome.logPath } : {}),
      });
      return "handoff";
    }
    terminal = {
      status: outcome.result.status === "skipped" ? "skipped" : "failed",
      reason: outcome.result.reason,
      after: outcome.result.after,
    };
    await recordUpdateRunDiagnostics(
      runId,
      { recovery: outcome.result.recovery, rollbackOutcome: outcome.result.rollbackOutcome },
      (message) => params.log.info(message),
      { preserveRecovery: true },
    );
    await recordUpdateRunPhase(runId, "requested", {
      before: outcome.result.before,
      origin: { nextAction: outcome.message },
    });
    for (const step of outcome.result.steps.flatMap(updateRunStepsFromResultStep)) {
      await recordUpdateRunStep(runId, { ...step, endedAtMs: Date.now() });
    }
    if (!isCurrent()) {
      return "failed";
    }
    let triageHint: string | undefined;
    if (classifyUpdateOutcome(outcome.result) === "failed") {
      const triage = await runUpdateFailureTriage({
        failure: { result: outcome.result, error: outcome.message },
        target: { root: params.root, env: process.env },
        mode: "json",
        runtime: {
          log: (message) => params.log.info(message),
          error: (message) => params.log.info(message),
        },
        signal: params.signal,
        isCurrent,
      });
      if (triage.status !== "cancelled") {
        triageHint = triage.hint;
        await recordUpdateRunPhase(runId, "requested", { origin: { doctorHint: triageHint } });
      }
    }
    if (!isCurrent()) {
      return "failed";
    }
    // Publish before campaign-ended observers refresh status. A concurrent restart
    // or update keeps its notification; this attempt may replace only its snapshot.
    if (!sentinel || !isPendingControlPlaneUpdateRestartSentinel(sentinel.payload)) {
      await writeRestartSentinelIfUnchanged({
        payload: {
          ...buildUpdateRestartSentinelPayload({
            result: outcome.result,
            meta: { runId, root: params.root, note: outcome.message },
          }),
          ...(triageHint ? { doctorHint: triageHint } : {}),
        },
        expectedRevision: revision,
        isCurrent,
      });
    }
    if (!isCurrent()) {
      return "failed";
    }
    const skipped = classifyUpdateOutcome(outcome.result) === "noop";
    params.log.info(skipped ? "auto-update attempt skipped" : "auto-update attempt failed", {
      ...attempt,
      reason: outcome.result.reason,
      message: outcome.message,
      ...(triageHint ? { triage: triageHint } : {}),
    });
    if (skipped) {
      await finishUpdateRun(runId, terminal);
      terminal = undefined;
      params.campaign.clear();
    }
    return skipped ? "applied" : "failed";
  } catch (error) {
    const detail = formatErrorMessage(error);
    params.log.info(`auto-update attempt failed error=${detail}`, attempt);
    // A handed-off run belongs to the successor; only finish campaign-owned work.
    if (terminal) {
      terminal.status = "failed";
      terminal.reason = extractErrorCode(error) || "unexpected-error";
      let current = run;
      try {
        current = (await getUpdateRun(runId)) ?? run;
      } catch {
        params.log.info(
          "Update history could not be read; preserving the original automatic update failure with captured admission facts.",
        );
      }
      const step =
        current.steps.findLast((entry) => entry.status === "in_progress")?.step ?? current.phase;
      const fact = createUpdateErrorFact(step, error);
      await recordUpdateRunDiagnostics(
        runId,
        { failure: { step, detail: fact.message, failureFacts: [fact] } },
        (message) => params.log.info(message),
      );
      await recordUpdateRunDiagnostics(
        runId,
        {
          rollbackOutcome: {
            status: "not-attempted",
            reason: "The startup campaign does not roll back a failed automatic update handoff",
          },
        },
        (message) => params.log.info(message),
        { preserveRecovery: true },
      );
    }
    throw error;
  } finally {
    if (terminal) {
      await finishUpdateRun(runId, terminal);
    }
  }
}
