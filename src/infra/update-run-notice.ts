import { UPDATE_RUN_PHASES } from "../../packages/gateway-protocol/src/update-run-vocabulary.js";
import { formatUpdatePluginRetryLine } from "../shared/update-plugin-retry-line.js";
import type { UpdateRunRecord } from "./update-run-record.js";

export type UpdateRunNoticeKind = "ack" | "parking" | "activating" | "verifying" | "finished";
type NoticeRun = Pick<UpdateRunRecord, "status" | "reason"> &
  Partial<Pick<UpdateRunRecord, "before" | "verification" | "steps" | "origin">>;

/** Serving observation is independent of permission to restart or roll back. */
export function resolveUpdateRunVerifiedServingVersion(
  verification: UpdateRunRecord["verification"],
  observation: Pick<UpdateRunRecord["steps"][number], "failureFacts" | "exitCode"> | undefined,
): string | undefined {
  if (observation?.exitCode !== 0 || observation.failureFacts?.length) {
    return undefined;
  }
  const { recovery } = verification;
  return recovery?.serviceRestartSafe && recovery.service === "healthy"
    ? recovery.version
    : verification.versionMatch &&
        (verification.coreReady ?? verification.readyz) &&
        verification.settled
      ? verification.runningVersion
      : undefined;
}

const UPDATE_RUN_HEADLINES = new Map<UpdateRunRecord["status"], string>([
  ["succeeded", "✅ OpenClaw updated."],
  ["failed", "⚠️ OpenClaw couldn't finish updating."],
  ["rolled-back", "↩️ The update couldn't finish. OpenClaw returned to the previous version."],
  ["running", "⬆️ OpenClaw is updating."],
]);

const SKIPPED_UPDATE_RUN_HEADLINES = new Map<string | null, string>([
  ["already-current", "✅ OpenClaw is already up to date."],
  ["still-starting", "⏳ OpenClaw is installed and still starting."],
  ["gateway-readiness-unverified", "⚠️ OpenClaw is installed, but we couldn't confirm it's ready."],
  [
    "managed-service-handoff-already-running",
    "⚠️ A previous update still holds this installation.",
  ],
]);

const FAILED_PHASE_DESCRIPTIONS = new Map<string, string>([
  ["requested", "before the update started"],
  ["staging", "while preparing the update"],
  ["validating", "while validating the update"],
  ["repairing", "while repairing the installation"],
  ["activating", "while activating"],
  ["restarting", "while restarting the Gateway"],
  ["verifying", "while checking Gateway readiness"],
]);
const UNKNOWN_FAILED_PHASE = "before completion";
const PLUGIN_FAILURE_DETAILS_GUIDANCE =
  "A plugin step failed; run `openclaw update status` for details.";
const PLUGINS_REFRESHING_NOTICE =
  "✅ OpenClaw core updated; plugins are still refreshing. Check `openclaw update status` for the final plugin result.";
const PLUGIN_RETRY_COMMAND_PATTERN =
  /`(openclaw plugins (?:update|reload) (?:--all|[A-Za-z0-9@][A-Za-z0-9@/._-]*(?: [A-Za-z0-9@][A-Za-z0-9@/._-]*)*))`/u;

function canonicalPluginRetryLine(detail: string | undefined): string | undefined {
  if (!detail) {
    return undefined;
  }
  const line = detail.slice(detail.lastIndexOf("\n") + 1);
  const nextAction = PLUGIN_RETRY_COMMAND_PATTERN.exec(line)?.[1];
  if (!nextAction) {
    return undefined;
  }
  const retry = formatUpdatePluginRetryLine(nextAction);
  if (line === retry) {
    return retry;
  }
  const activation = formatUpdatePluginRetryLine(nextAction, true);
  return line === activation ? activation : undefined;
}

/** Chat shows outcomes and canonical recovery; update views keep diagnostics. */
export function renderUpdateRunSummary(
  run: NoticeRun,
  options: { manualCommand?: string } = {},
): string {
  const headline =
    run.status !== "skipped"
      ? UPDATE_RUN_HEADLINES.get(run.status)
      : (SKIPPED_UPDATE_RUN_HEADLINES.get(run.reason) ?? "ℹ️ OpenClaw wasn't updated.");
  const nextStep = options.manualCommand
    ? `Open Settings → Updates in the OpenClaw app for details. To continue, run \`${options.manualCommand}\` in your terminal.`
    : "For details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.";
  if (run.status === "failed" && run.steps) {
    const phase =
      run.steps.findLast(
        (step) =>
          step.status === "failed" &&
          UPDATE_RUN_PHASES.some(
            (candidate) => candidate !== "finished" && candidate === step.step,
          ),
      )?.step ?? "unknown";
    const reason = run.reason ?? "update-failed";
    const observation = run.steps.findLast((step) => step.step === "gateway recovery verification");
    const recovery = run.verification?.recovery;
    // The request receipt proves continued service only before activation can stop it.
    const keptServing =
      phase === "requested" &&
      !run.steps.some((step) => ["activating", "restarting", "verifying"].includes(step.step));
    const serving =
      run.verification &&
      (observation
        ? resolveUpdateRunVerifiedServingVersion(run.verification, observation)
        : recovery?.serviceRestartSafe && recovery.service === "healthy"
          ? recovery.version
          : keptServing && run.verification.serviceRunning
            ? run.verification.runningVersion
            : undefined);
    return [
      headline,
      ...(serving && serving === run.before?.version
        ? [
            keptServing
              ? `The current version (${serving}) is still running.`
              : `The previous version (${serving}) is still serving.`,
          ]
        : []),
      `Update failed ${FAILED_PHASE_DESCRIPTIONS.get(phase) ?? UNKNOWN_FAILED_PHASE} (${reason}).`,
      run.origin?.nextAction && !options.manualCommand
        ? `Next: ${run.origin.nextAction.replace(/\s+/gu, " ")}`
        : nextStep,
    ].join("\n");
  }
  const pluginStep = run.steps?.findLast((step) => step.step === "plugins");
  if (run.status === "succeeded" && pluginStep?.status === "failed") {
    return [
      headline,
      "Failed step: plugins.",
      run.origin?.nextAction && !options.manualCommand
        ? `Next: ${run.origin.nextAction.replace(/\s+/gu, " ")}`
        : options.manualCommand
          ? nextStep
          : (canonicalPluginRetryLine(pluginStep.detail) ?? PLUGIN_FAILURE_DETAILS_GUIDANCE),
    ].join("\n");
  }
  return `${headline}\n${nextStep}`;
}

/** Only this renderer's terminal summaries may settle an earlier completion. */
export function isUpdateRunTerminalNoticeText(text: string): boolean {
  if (text === PLUGINS_REFRESHING_NOTICE) {
    return true;
  }
  const lines = text.split("\n");
  if (lines[0] === UPDATE_RUN_HEADLINES.get("failed") && lines.length >= 3 && lines.length <= 4) {
    const failure = (lines.length === 4 ? lines[2] : lines[1]) ?? "";
    if (
      (lines.length === 3 ||
        /^(?:The previous version \(.+\) is still serving|The current version \(.+\) is still running)\.$/u.test(
          lines[1] ?? "",
        )) &&
      [...FAILED_PHASE_DESCRIPTIONS.values(), UNKNOWN_FAILED_PHASE].some(
        (description) =>
          failure.startsWith(`Update failed ${description} (`) &&
          /\([a-z0-9-]+\)\.$/u.test(failure),
      )
    ) {
      return true;
    }
  }
  if (
    lines[0] === UPDATE_RUN_HEADLINES.get("succeeded") &&
    lines[1] === "Failed step: plugins." &&
    lines.length === 3 &&
    (lines[2]?.startsWith("Next: ") ||
      lines[2] === renderUpdateRunSummary({ status: "succeeded", reason: null }).split("\n")[1] ||
      lines[2] === PLUGIN_FAILURE_DETAILS_GUIDANCE ||
      canonicalPluginRetryLine(lines[2]) !== undefined)
  ) {
    return true;
  }
  // Previously stored completion notices keep their original wording on replay.
  const currentText = text.replace(
    "\nFor details, open Settings → Updates in the Control UI or run `openclaw update status` in your terminal.",
    "\nFor details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.",
  );
  return (
    [...UPDATE_RUN_HEADLINES.keys()].some(
      (status) =>
        status !== "running" && currentText === renderUpdateRunSummary({ status, reason: null }),
    ) ||
    [null, ...SKIPPED_UPDATE_RUN_HEADLINES.keys()].some(
      (reason) => currentText === renderUpdateRunSummary({ status: "skipped", reason }),
    )
  );
}

/** Only the current milestone may produce a conversation notice. */
export function renderUpdateRunNotice(
  run: NoticeRun & Pick<UpdateRunRecord, "phase">,
  kind: UpdateRunNoticeKind,
  pluginWorkScheduled = false,
): string | null {
  if (kind === "finished") {
    const plugin = run.steps?.findLast((step) => step.step === "plugins");
    if (
      run.status === "succeeded" &&
      pluginWorkScheduled &&
      (!plugin || plugin.status === "in_progress")
    ) {
      return PLUGINS_REFRESHING_NOTICE;
    }
    return run.status === "running" ? null : renderUpdateRunSummary(run);
  }
  // Managed parking precedes updater staging; its notice must not advance the ledger phase.
  const noticePhase = kind === "ack" || kind === "parking" ? "requested" : kind;
  if (run.status !== "running" || run.phase !== noticePhase) {
    return null;
  }
  if (kind === "ack") {
    return "⬆️ Updating OpenClaw… You'll get a message here when it's done.";
  }
  if (kind === "activating" || kind === "parking") {
    return "⏳ Preparing to restart OpenClaw… The update is not complete yet.";
  }
  return "🔁 Checking that OpenClaw is ready…";
}
