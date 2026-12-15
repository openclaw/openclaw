import { UPDATE_RUN_PHASES } from "../../packages/gateway-protocol/src/update-run-vocabulary.js";
import { normalizeUpdateChannel } from "./update-channels.js";
import {
  formatSharedInstallGatewayFailure,
  formatUpdateFailureFact,
  selectUpdateFailureReportSteps,
} from "./update-failure-facts-format.js";
import {
  isAcknowledgedAbandonedUpdateRun,
  isUpdateRepairRun,
  updateStepDiagnostics,
  type UpdateRunRecord,
} from "./update-run-record.js";

export type UpdateRunNoticeKind = "ack" | "parking" | "activating" | "verifying" | "finished";
type NoticeRun = Pick<UpdateRunRecord, "status" | "reason"> &
  Partial<
    Pick<UpdateRunRecord, "phase" | "before" | "after" | "verification" | "steps" | "origin">
  >;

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
const UPDATE_RUN_DETAILS =
  "For details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.";
const PLUGIN_RETRY_FACT = "plugin-maintenance-retry";

export function createPluginMaintenanceRetry(
  action: "update" | "reload",
  ids: readonly unknown[],
  consent = false,
) {
  const prefix = `openclaw plugins ${action}`;
  const reload = action === "reload";
  const format = (command: string, plugins: string) =>
    consent
      ? `${plugins} new permissions: run \`${command}\` to review and approve.`
      : `Run \`${command}\` to retry${reload ? " activation" : ""}.`;
  const safeIds = ids.filter(
    (id): id is string =>
      typeof id === "string" &&
      /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(id),
  );
  let command = ids.length > 0 && safeIds.length === ids.length ? `${prefix} ${ids.join(" ")}` : "";
  let message = format(
    command,
    `${new Intl.ListFormat("en", { type: "conjunction" }).format(safeIds)} ${safeIds.length === 1 ? "wants" : "want"}`,
  );
  if (!command || message.length > 200) {
    command = `${prefix} ${reload ? "--help" : "--all"}`;
    message = reload
      ? `Run \`${command}\` for reload options.`
      : format(command, "Some plugins want");
  }
  return { command, fact: { check: "plugins", code: PLUGIN_RETRY_FACT, message } };
}

export function renderUpdateRunSummary(
  run: NoticeRun,
  options: { manualCommand?: string } = {},
): string {
  if (
    run.steps &&
    isAcknowledgedAbandonedUpdateRun({
      status: run.status,
      reason: run.reason,
      steps: run.steps,
    })
  ) {
    return `ℹ️ OpenClaw abandoned update reconciled.\n${UPDATE_RUN_DETAILS}`;
  }
  const repairRun = run.steps ? isUpdateRepairRun({ steps: run.steps }) : false;
  const finalVersion = run.after?.version;
  const success =
    run.status === "succeeded"
      ? repairRun
        ? `OpenClaw repair completed${finalVersion ? ` for ${finalVersion}` : ""}`
        : `OpenClaw updated${finalVersion ? ` to ${finalVersion}` : ""}`
      : undefined;
  const headline = success
    ? `✅ ${success}.`
    : repairRun && run.status === "failed"
      ? `⚠️ OpenClaw repair failed: ${run.reason ?? "unknown reason"}.`
      : run.status === "running" && run.phase
        ? `⬆️ OpenClaw update in progress: ${run.phase}.`
        : run.status !== "skipped"
          ? UPDATE_RUN_HEADLINES.get(run.status)
          : (SKIPPED_UPDATE_RUN_HEADLINES.get(run.reason) ?? "ℹ️ OpenClaw wasn't updated.");
  const nextStep = options.manualCommand
    ? `Open Settings → Updates in the OpenClaw app for details. To continue, run \`${options.manualCommand}\` in your terminal.`
    : run.origin?.nextAction
      ? `Next: ${run.origin.nextAction}`
      : run.status === "failed"
        ? `Run \`openclaw triage\` to diagnose and repair the failed update. ${UPDATE_RUN_DETAILS}`
        : UPDATE_RUN_DETAILS;
  const selected = updateFailureReportSteps(run.steps);
  const failedStep = lastFailedReportStep(selected);
  const diagnostics = new Set<string>();
  for (const step of selected) {
    if (step.step === "plugins") {
      continue;
    }
    const observed = updateStepDiagnostics(step);
    for (const value of [
      step.detail,
      observed.reasonDetails,
      ...observed.tails,
      ...(step.failureFacts?.map(formatUpdateFailureFact) ?? []),
    ]) {
      const text = value?.replace(/\s+/gu, " ").trim();
      if (text) {
        diagnostics.add(text);
      }
    }
  }
  const rollbackReason = run.verification?.rollbackOutcome?.reason?.replace(/\s+/gu, " ").trim();
  if (rollbackReason) {
    diagnostics.add(rollbackReason);
  }
  const detail = [...diagnostics].join(" ");
  if (failedStep && (run.status === "succeeded" || run.status === "skipped")) {
    const pluginRetry =
      failedStep.step === "plugins"
        ? failedStep.failureFacts?.find((fact) => fact.code === PLUGIN_RETRY_FACT)?.message
        : undefined;
    return [
      success ? `⚠️ ${success}.` : headline,
      `Failed step: ${failedStep.step}.${detail ? ` ${detail}` : ""}`,
      run.origin?.nextAction
        ? `Next: ${run.origin.nextAction}`
        : pluginRetry && !options.manualCommand
          ? `Next: ${pluginRetry}`
          : nextStep,
    ].join("\n");
  }
  if ((run.status === "failed" || run.status === "rolled-back") && run.steps) {
    const { phase, keptServing, serving } = updateRunFailureObservation(run);
    const reason = run.reason ?? (repairRun ? "repair-failed" : "update-failed");
    const sharedGatewayBlocker = formatSharedInstallGatewayFailure(run);
    const stepName = failedStep ? ` Failed step: ${failedStep.step}.` : "";
    return [
      headline,
      ...(serving && serving === run.before?.version
        ? [
            keptServing
              ? `The current version (${serving}) is still running.`
              : `The previous version (${serving}) is still serving.`,
          ]
        : []),
      sharedGatewayBlocker
        ? `${repairRun ? "Repair" : "Update"} failed ${FAILED_PHASE_DESCRIPTIONS.get(phase) ?? UNKNOWN_FAILED_PHASE}. ${sharedGatewayBlocker}`
        : `${repairRun ? "Repair" : "Update"} failed ${FAILED_PHASE_DESCRIPTIONS.get(phase) ?? UNKNOWN_FAILED_PHASE} (${reason}).${detail ? ` ${detail}` : ""}${stepName}`,
      sharedGatewayBlocker && !options.manualCommand
        ? UPDATE_RUN_DETAILS
        : run.origin?.nextAction && !options.manualCommand
          ? `Next: ${run.origin.nextAction.replace(/\s+/gu, " ")}`
          : nextStep,
    ].join("\n");
  }
  const repaired = run.steps
    ?.findLast((step) => step.step === "finalize:repaired-run")
    ?.detail?.replace(/\s+/gu, " ")
    .trim();
  return [
    headline,
    ...(repairRun && repaired ? [`Repaired update: ${repaired}`] : []),
    nextStep,
  ].join("\n");
}

const CONVERSATION_FAILED = "OpenClaw couldn’t finish the update.";
const CONVERSATION_REPAIR_FAILED = "OpenClaw couldn’t finish the repair.";
const CONVERSATION_ROLLBACK = "The update failed. OpenClaw returned to the previous version.";
const CONVERSATION_ABANDONED = "OpenClaw marked an earlier interrupted update as handled.";
const CONVERSATION_BUSY = "An earlier update is still blocking this request.";
const CONVERSATION_NOT_STARTED = "The update didn’t start automatically.";
const CHECK_UPDATES = " Check Settings → Updates in the OpenClaw app.";
const CHECK_WITH_OPERATOR = " Ask the Gateway operator to check its update status.";
const CONVERSATION_NOT_UPDATED = "OpenClaw wasn’t updated.";
const CONVERSATION_PLUGIN_FAILURE = ", but plugin maintenance didn’t finish.";
const CONVERSATION_PARTIAL = ", but some update work didn’t finish.";
const VERSION_TOKEN = "[a-zA-Z0-9][a-zA-Z0-9.+-]{0,127}";
const DISPLAY_VERSION = new RegExp(`^${VERSION_TOKEN}$`, "u");

function updateRunFailureObservation(run: NoticeRun) {
  const phase =
    run.steps?.findLast(
      (step) =>
        step.status === "failed" &&
        UPDATE_RUN_PHASES.some((candidate) => candidate !== "finished" && candidate === step.step),
    )?.step ?? "unknown";
  const observation = run.steps?.findLast((step) => step.step === "gateway recovery verification");
  const recovery = run.verification?.recovery;
  const keptServing =
    phase === "requested" &&
    !run.steps?.some((step) => ["activating", "restarting", "verifying"].includes(step.step));
  const serving =
    run.verification &&
    (observation
      ? resolveUpdateRunVerifiedServingVersion(run.verification, observation)
      : recovery?.serviceRestartSafe && recovery.service === "healthy"
        ? recovery.version
        : keptServing && run.verification.serviceRunning
          ? run.verification.runningVersion
          : undefined);
  return { phase, keptServing, serving };
}

function updateFailureReportSteps(steps: NoticeRun["steps"]) {
  return selectUpdateFailureReportSteps(
    steps?.filter(
      (step) =>
        step.status === "failed" || step.step === "outcome" || step.step === "diagnostic:startup",
    ) ?? [],
  );
}

function lastFailedReportStep(steps: Readonly<NonNullable<NoticeRun["steps"]>>) {
  return (
    steps.findLast(
      (step) =>
        step.status === "failed" &&
        step.step !== "outcome" &&
        !UPDATE_RUN_PHASES.some((phase) => phase === step.step),
    ) ?? steps.findLast((step) => step.status === "failed")
  );
}

const CONVERSATION_SKIPPED = new Map<string, string>([
  ["already-current", "OpenClaw is already up to date."],
  ["still-starting", "OpenClaw is installed and still starting."],
  [
    "gateway-readiness-unverified",
    "OpenClaw is installed, but Gateway readiness hasn’t been confirmed.",
  ],
  ["managed-service-handoff-already-running", CONVERSATION_BUSY],
  ["managed-service-handoff-unavailable", CONVERSATION_NOT_STARTED],
  ["update-campaign-applying", "A scheduled update is already being applied."],
  [
    "managed-service-handoff-started",
    "The update was handed off, but the result isn’t confirmed yet.",
  ],
  ["restart-health-pending", "OpenClaw hasn’t confirmed that the Gateway is ready yet."],
]);

type UpdateRunNoticeOptions = {
  detailsUrl?: string;
  settingsAvailable?: boolean;
  manualCommand?: string;
};

export function renderUpdateRunConversationOutcome(
  run: NoticeRun | undefined,
  { detailsUrl, settingsAvailable, manualCommand }: UpdateRunNoticeOptions = {},
): string | null {
  const withDetails = (text: string, fallback = "") =>
    detailsUrl ? `${text}\n\n[Open Updates](${detailsUrl})` : text + fallback;
  const settings = settingsAvailable ? CHECK_UPDATES : "";
  if (!run) {
    return withDetails(
      "Couldn’t confirm the outcome of the update request.",
      settings || CHECK_WITH_OPERATOR,
    );
  }
  if (run.status === "running") {
    return null;
  }
  if (run.steps && isAcknowledgedAbandonedUpdateRun({ ...run, steps: run.steps })) {
    return withDetails(CONVERSATION_ABANDONED, settings);
  }
  const repair = run.steps ? isUpdateRepairRun({ steps: run.steps }) : false;
  if (run.status === "failed" || run.status === "rolled-back") {
    const { phase, keptServing, serving } = updateRunFailureObservation(run);
    const description = FAILED_PHASE_DESCRIPTIONS.get(phase);
    const outcome =
      run.status === "rolled-back"
        ? CONVERSATION_ROLLBACK
        : repair
          ? CONVERSATION_REPAIR_FAILED
          : phase !== "requested" && description
            ? `The update failed ${description}.`
            : CONVERSATION_FAILED;
    return withDetails(
      serving && serving === run.before?.version && DISPLAY_VERSION.test(serving)
        ? `${outcome} The ${keptServing ? "current" : "previous"} version (${serving}) is still running.`
        : outcome,
    );
  }
  const finalVersion = run.after?.version;
  const version = finalVersion && DISPLAY_VERSION.test(finalVersion) ? finalVersion : undefined;
  const outcome =
    run.status === "succeeded"
      ? repair
        ? `OpenClaw completed the repair${version ? ` for ${version}` : ""}.`
        : `OpenClaw updated${version ? ` to ${version}` : ""}.`
      : (CONVERSATION_SKIPPED.get(run.reason ?? "") ?? CONVERSATION_NOT_UPDATED);
  if (run.status === "skipped" && run.reason === "managed-service-handoff-unavailable") {
    // Render only the supported update command shape, never prose or arbitrary shell arguments.
    const command = /^openclaw update(?: --channel ([a-z-]+))?$/u.exec(manualCommand ?? "");
    const channel = command?.[1];
    if (command && (!channel || normalizeUpdateChannel(channel))) {
      return withDetails(
        `${outcome} Run \`openclaw update${channel ? ` --channel ${channel}` : ""}\` in a terminal on the Gateway host to continue.`,
      );
    }
    return withDetails(outcome, settings || CHECK_WITH_OPERATOR);
  }
  const failed = lastFailedReportStep(updateFailureReportSteps(run.steps));
  if (failed) {
    return withDetails(
      `${outcome.slice(0, -1)}${failed.step === "plugins" ? CONVERSATION_PLUGIN_FAILURE : CONVERSATION_PARTIAL}`,
    );
  }
  return run.status === "succeeded" || run.reason === "already-current"
    ? outcome
    : withDetails(outcome, settings);
}

const CONVERSATION_FAILURE_HEADLINES = new Set([
  CONVERSATION_FAILED,
  CONVERSATION_REPAIR_FAILED,
  CONVERSATION_ROLLBACK,
  ...[...FAILED_PHASE_DESCRIPTIONS.values()].map(
    (description) => `The update failed ${description}.`,
  ),
]);
const CONVERSATION_SERVING = new RegExp(
  ` The (?:current|previous) version \\(${VERSION_TOKEN}\\) is still running\\.$`,
  "u",
);
const CONVERSATION_SUCCESS = new RegExp(
  `^OpenClaw (?:updated(?: to ${VERSION_TOKEN})?|completed the repair(?: for ${VERSION_TOKEN})?)\\.$`,
  "u",
);

function isUpdateRunConversationOutcome(text: string): boolean {
  if (CONVERSATION_FAILURE_HEADLINES.has(text.replace(CONVERSATION_SERVING, ""))) {
    return true;
  }
  const partial = [CONVERSATION_PLUGIN_FAILURE, CONVERSATION_PARTIAL].find((ending) =>
    text.endsWith(ending),
  );
  const outcome = partial ? `${text.slice(0, -partial.length)}.` : text;
  return (
    CONVERSATION_SUCCESS.test(outcome) ||
    [...CONVERSATION_SKIPPED.values()].includes(outcome) ||
    outcome === CONVERSATION_NOT_UPDATED ||
    outcome === "A previous update still holds this installation." ||
    (!partial &&
      (outcome === CONVERSATION_ABANDONED ||
        outcome === "OpenClaw reconciled an abandoned update."))
  );
}

export function isUpdateRunTerminalNoticeText(text: string): boolean {
  const outcome = text.replace(
    /\n\n\[Open Updates\]\((?:https:\/\/[^\s/()]+)?\/[^\s()]*settings\/updates\)$/u,
    "",
  );
  if (
    isUpdateRunConversationOutcome(
      outcome.endsWith(CHECK_UPDATES)
        ? outcome.slice(0, -CHECK_UPDATES.length)
        : outcome.endsWith(CHECK_WITH_OPERATOR)
          ? outcome.slice(0, -CHECK_WITH_OPERATOR.length)
          : outcome,
    )
  ) {
    return true;
  }
  const currentText = text.replace(
    "\nFor details, open Settings → Updates in the Control UI or run `openclaw update status` in your terminal.",
    "\nFor details, open Settings → Updates in the OpenClaw app or run `openclaw update status` in your terminal.",
  );
  const lines = currentText.split("\n");
  if (
    /^Failed step: .+\./u.test(lines[1] ?? "") &&
    (lines.slice(2).join("\n").startsWith("Next: ") ||
      (lines.length === 3 && lines[2] === UPDATE_RUN_DETAILS))
  ) {
    const headline = lines[0] ?? "";
    if (/^⚠️ OpenClaw (?:updated(?: to .+)?|repair completed(?: for .+)?)\.$/u.test(headline)) {
      return true;
    }
    for (const skippedHeadline of SKIPPED_UPDATE_RUN_HEADLINES.values()) {
      if (headline === skippedHeadline) {
        return true;
      }
    }
    return headline === "ℹ️ OpenClaw wasn't updated.";
  }
  if (/^✅ OpenClaw (?:updated(?: to .+)?|repair completed(?: for .+)?)\.$/u.test(lines[0] ?? "")) {
    const advice = lines
      .slice(
        lines[0]?.startsWith("✅ OpenClaw repair completed") &&
          lines[1]?.startsWith("Repaired update: ")
          ? 2
          : 1,
      )
      .join("\n");
    return advice.startsWith("Next: ") || advice === UPDATE_RUN_DETAILS;
  }
  const repairFailure = /^⚠️ OpenClaw repair failed: .+\.$/u.test(lines[0] ?? "");
  if (
    (lines[0] === UPDATE_RUN_HEADLINES.get("failed") ||
      lines[0] === UPDATE_RUN_HEADLINES.get("rolled-back") ||
      repairFailure) &&
    lines.length >= 3 &&
    lines.length <= 4
  ) {
    const failure = (lines.length === 4 ? lines[2] : lines[1]) ?? "";
    const operation = failure.startsWith("Repair failed ") ? "Repair" : "Update";
    if (
      (lines.length === 3 ||
        /^(?:The previous version \(.+\) is still serving|The current version \(.+\) is still running)\.$/u.test(
          lines[1] ?? "",
        )) &&
      [...FAILED_PHASE_DESCRIPTIONS.values(), UNKNOWN_FAILED_PHASE].some(
        (description) =>
          (failure.startsWith(`${operation} failed ${description} (`) &&
            /\)\.(?: .+)?$/u.test(failure)) ||
          failure.startsWith(`${operation} failed ${description}. `),
      )
    ) {
      return true;
    }
  }
  if (currentText === `ℹ️ OpenClaw abandoned update reconciled.\n${UPDATE_RUN_DETAILS}`) {
    return true;
  }
  return (
    [...UPDATE_RUN_HEADLINES.keys()].some(
      (status) =>
        status !== "running" &&
        (currentText === renderUpdateRunSummary({ status, reason: null }) ||
          currentText === `${UPDATE_RUN_HEADLINES.get(status)}\n${UPDATE_RUN_DETAILS}`),
    ) ||
    [null, ...SKIPPED_UPDATE_RUN_HEADLINES.keys()].some(
      (reason) => currentText === renderUpdateRunSummary({ status: "skipped", reason }),
    )
  );
}

export function renderUpdateRunNotice(
  run: NoticeRun & Pick<UpdateRunRecord, "phase">,
  kind: UpdateRunNoticeKind,
  options?: UpdateRunNoticeOptions,
): string | null {
  if (kind === "finished") {
    return renderUpdateRunConversationOutcome(run, options);
  }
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
