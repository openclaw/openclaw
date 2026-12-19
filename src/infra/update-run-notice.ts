import { UPDATE_RUN_PHASES } from "../../packages/gateway-protocol/src/update-run-vocabulary.js";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import {
  formatSharedInstallGatewayFailure,
  UPDATE_DESTINATION_RECOVERY,
  selectUpdateFailureReportSteps,
} from "./update-failure-facts-format.js";
import {
  isAcknowledgedAbandonedUpdateRun,
  isUpdateRepairRun,
  summarizeUpdateStepFailure,
  updateStepDiagnostics,
  type UpdateRunRecord,
} from "./update-run-record.js";

export type NoticeRun = Pick<UpdateRunRecord, "status" | "reason"> &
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

export const UPDATE_RUN_HEADLINES = new Map<UpdateRunRecord["status"], string>([
  ["succeeded", "✅ OpenClaw updated."],
  ["failed", "⚠️ OpenClaw couldn't finish updating."],
  ["rolled-back", "↩️ The update couldn't finish. OpenClaw returned to the previous version."],
  ["running", "⬆️ OpenClaw is updating."],
]);

export const SKIPPED_UPDATE_RUN_HEADLINES = new Map<string | null, string>([
  ["already-current", "✅ OpenClaw is already up to date."],
  ["still-starting", "⏳ OpenClaw is installed and still starting."],
  ["gateway-readiness-unverified", "⚠️ OpenClaw is installed, but we couldn't confirm it's ready."],
  [
    "managed-service-handoff-already-running",
    "⚠️ A previous update still holds this installation.",
  ],
]);

export const FAILED_PHASE_DESCRIPTIONS = new Map<string, string>([
  ["requested", "before the update started"],
  ["staging", "while preparing the update"],
  ["validating", "while validating the update"],
  ["repairing", "while repairing the installation"],
  ["activating", "while activating"],
  ["restarting", "while restarting the Gateway"],
  ["verifying", "while checking Gateway readiness"],
]);
export const UNKNOWN_FAILED_PHASE = "before completion";
export const UPDATE_RUN_DETAILS =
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

function updateRunDiagnosticDetail(step: UpdateRunRecord["steps"][number]): string | undefined {
  const outcome = {
    name: step.step,
    exitCode: step.exitCode ?? null,
    termination: step.termination,
    signal: step.signal,
  };
  const prefix = summarizeUpdateStepFailure(outcome);
  const summarized = summarizeUpdateStepFailure({ ...outcome, failureFacts: step.failureFacts });
  if (step.detail === prefix && step.termination && step.termination !== "exit") {
    return step.detail;
  }
  if (step.detail === summarized || step.detail === prefix) {
    return undefined;
  }
  if (!step.detail?.startsWith(`${prefix}; `)) {
    return step.detail;
  }
  const detail = step.detail.slice(prefix.length + 2);
  const excerpt = summarized.slice(prefix.length + 2);
  return excerpt && detail.endsWith(`; ${excerpt}`) ? detail.slice(0, -excerpt.length - 2) : detail;
}

function formatUpdateRunDiagnostic(value: string): string {
  const lines = stripAnsi(value)
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.replace(/^npm (?:error|ERR!)(?: |$)/u, ""));
  const error = lines.findIndex((line) =>
    /^(?:\w*Error|error|E[A-Z0-9_]+)(?: \[[^\]]+\])?:/u.test(line),
  );
  if (error !== -1) {
    lines.splice(0, error);
  }
  const frame = lines.findIndex((line) =>
    /^\s+(?:at |(?:path|syscall|errno|code):)|^(?:Bun|Node\.js) v\d/u.test(line),
  );
  if (frame !== -1) {
    lines.splice(frame);
  }
  return lines
    .join(" ")
    .replace(/^(?:\w*Error|error)(?: \[[^\]]+\])?:\s*/u, "")
    .replace(/\s+/gu, " ")
    .trim();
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
      ? "⚠️ OpenClaw couldn’t finish the repair."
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
      updateRunDiagnosticDetail(step),
      observed.reasonDetails,
      ...observed.tails,
      ...(step.failureFacts?.map(
        (fact) => fact.message ?? (fact.destination ? UPDATE_DESTINATION_RECOVERY : undefined),
      ) ?? []),
    ]) {
      const text = value ? formatUpdateRunDiagnostic(value) : undefined;
      if (text) {
        diagnostics.add(text);
      }
    }
    for (const fact of step.failureFacts ?? []) {
      if (fact.affectedKey && fact.affectedKey !== "<root>" && fact.message) {
        const message = formatUpdateRunDiagnostic(fact.message);
        if (message) {
          diagnostics.delete(message);
          diagnostics.add(
            message.startsWith(`${fact.affectedKey}:`)
              ? message
              : `${fact.affectedKey}: ${message}`,
          );
        }
      }
    }
  }
  const rollbackReason = run.verification?.rollbackOutcome?.reason?.replace(/\s+/gu, " ").trim();
  if (rollbackReason) {
    diagnostics.add(rollbackReason);
  }
  const detail = [...diagnostics].join(" ");
  const migrations =
    run.status === "succeeded" || (run.status === "skipped" && run.reason === "already-current")
      ? [
          ...new Set(
            run.steps?.flatMap((step) =>
              step.status === "completed" &&
              step.configChange?.kind === "migration" &&
              step.configChange.message !==
                "Saved a config migration stage; remaining repairs are still pending."
                ? [step.configChange.message]
                : [],
            ),
          ),
        ]
      : [];
  const settingsChanges = migrations.length
    ? [
        "Settings changed:",
        ...migrations.map((message) => `- ${message.replace(/\s+/gu, " ").trim()}`),
      ]
    : [];
  if (failedStep && (run.status === "succeeded" || run.status === "skipped")) {
    const pluginRetry =
      failedStep.step === "plugins"
        ? failedStep.failureFacts?.find((fact) => fact.code === PLUGIN_RETRY_FACT)?.message
        : undefined;
    return [
      success ? `⚠️ ${success}.` : headline,
      `${failedStep.step === "plugins" ? "Plugin maintenance didn’t finish." : "Some update work didn’t finish."}${detail ? ` ${detail}` : ""}`,
      ...settingsChanges,
      run.origin?.nextAction
        ? `Next: ${run.origin.nextAction}`
        : pluginRetry && !options.manualCommand
          ? `Next: ${pluginRetry}`
          : nextStep,
    ].join("\n");
  }
  if ((run.status === "failed" || run.status === "rolled-back") && run.steps) {
    const { phase, keptServing, serving } = updateRunFailureObservation(run);
    const sharedGatewayBlocker = formatSharedInstallGatewayFailure(run);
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
        : `${repairRun ? "Repair" : "Update"} failed ${FAILED_PHASE_DESCRIPTIONS.get(phase) ?? UNKNOWN_FAILED_PHASE}.${detail ? ` ${detail}` : ""}`,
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
    ...settingsChanges,
    nextStep,
  ].join("\n");
}

export function updateRunFailureObservation(run: NoticeRun) {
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

export function updateFailureReportSteps(steps: NoticeRun["steps"]) {
  return selectUpdateFailureReportSteps(
    steps?.filter(
      (step) =>
        step.status === "failed" || step.step === "outcome" || step.step === "diagnostic:startup",
    ) ?? [],
  );
}

export function lastFailedReportStep(steps: Readonly<NonNullable<NoticeRun["steps"]>>) {
  return (
    steps.findLast(
      (step) =>
        step.status === "failed" &&
        step.step !== "outcome" &&
        !UPDATE_RUN_PHASES.some((phase) => phase === step.step),
    ) ?? steps.findLast((step) => step.status === "failed")
  );
}
