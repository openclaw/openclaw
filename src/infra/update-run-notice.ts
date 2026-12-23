import { UPDATE_RUN_PHASES } from "../../packages/gateway-protocol/src/update-run-vocabulary.js";
import { formatCliCommand } from "../cli/command-format.js";
import { formatOfflinePluginUpdateHint } from "../plugins/offline-plugin-update-hint.js";
import {
  SANDBOX_WORKSPACE_PREPARATION_NOTICE,
  SANDBOX_WORKSPACE_PREPARATION_STEP,
} from "../shared/sandbox-workspace-preparation.js";
import {
  formatSharedInstallGatewayFailure,
  formatUpdateFailureCause,
  selectUpdateFailureReportSteps,
} from "./update-failure-facts-format.js";
import {
  isAcknowledgedAbandonedUpdateRun,
  isUpdateRepairRun,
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
const ERROR_LINE = /^(?:\s*ERROR\s+|\[openclaw\] Reason: *|\w*Error(?: \[[^\]]+\])?: *)+/u;
const NOISE_LINE =
  /^\s+at |^Node\.js v\d|^\s*\^+\s*$|^…$|^\s*(?:openclaw: )?warning\b|^\[openclaw\] (?!Reason:|error:)/iu;

export function createPluginMaintenanceRetry(
  action: "update" | "reload",
  ids: readonly unknown[],
  consent = false,
) {
  const safeIds = ids.filter(
    (id): id is string =>
      typeof id === "string" &&
      /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(id),
  );
  const named = ids.length > 0 && safeIds.length === ids.length;
  let message = "";
  if (action === "reload") {
    const command = formatCliCommand(`openclaw plugins reload ${ids.join(" ")}`);
    message = named ? `Run \`${command}\` to retry activation.` : "";
    if (!message || message.length > 200) {
      message = `Run \`${formatCliCommand("openclaw plugins reload --help")}\` for reload options.`;
    }
  } else {
    const purpose = consent ? "to review and approve" : "to retry";
    const withConsent = (plugins: string, hint: string) =>
      consent ? `${plugins} new permissions. ${hint}` : hint;
    if (named) {
      const plugins = `${new Intl.ListFormat("en", { type: "conjunction" }).format(safeIds)} ${safeIds.length === 1 ? "wants" : "want"}`;
      message =
        [
          withConsent(plugins, formatOfflinePluginUpdateHint(safeIds, { purpose })),
          formatOfflinePluginUpdateHint(safeIds, {
            purpose: consent ? "to review and approve new permissions" : purpose,
          }),
          `${consent ? "New permissions needed. " : ""}Stop the Gateway, run \`${formatCliCommand(`openclaw plugins update ${safeIds.join(" ")}`)}\`, then start it again either way.`,
        ].find((candidate) => candidate.length <= 200) ?? "";
    }
    if (!message) {
      const count = `${ids.length} ${ids.length === 1 ? "plugin" : "plugins"} ${consent ? `${ids.length === 1 ? "needs" : "need"} approval` : "failed"}. `;
      const prefix = ids.length > 0 ? count : "";
      message = `${prefix}${formatOfflinePluginUpdateHint(["--all"], { purpose })}`;
      if (message.length > 200) {
        // A long profile name must not push out the restart step.
        message = `${prefix}Stop the Gateway, run \`${formatCliCommand("openclaw plugins update --all")}\`, then start it again either way.`;
      }
    }
  }
  return { fact: { check: "plugins", code: PLUGIN_RETRY_FACT, message } };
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
      ? "⚠️ OpenClaw couldn't finish the repair."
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
  const values: string[] = run.reason?.includes(" ") ? [run.reason] : [];
  for (const step of selected) {
    if (step.step === "plugins") {
      continue;
    }
    const observed = updateStepDiagnostics(step);
    const raw = [step.detail, observed.reasonDetails, ...observed.tails].map((value) =>
      (value ?? "")
        .split(/\r?\n/u)
        .map((line) => line.replace(/^npm (?:error|ERR!) ?/u, ""))
        .filter((line) => !NOISE_LINE.test(line))
        .map((line) => line.replace(ERROR_LINE, ""))
        .join(" "),
    );
    values.push(...raw, ...(step.failureFacts ?? []).map(formatUpdateFailureCause));
  }
  const diagnostics = new Set<string>();
  for (const value of [...values, run.verification?.rollbackOutcome?.reason ?? ""]) {
    const text = value.replace(/\s+/gu, " ").trim();
    if (text && ![...diagnostics].some((seen) => seen.includes(text))) {
      for (const seen of diagnostics) {
        if (text.includes(seen)) {
          diagnostics.delete(seen);
        }
      }
      diagnostics.add(text);
    }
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
      `${failedStep.step === "plugins" ? "Plugin maintenance" : "Some update work"} didn't finish.${detail ? ` ${detail}` : ""}`,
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
        : `${repairRun ? "Repair" : "Update"} failed ${FAILED_PHASE_DESCRIPTIONS.get(phase) ?? UNKNOWN_FAILED_PHASE}${detail ? `. ${detail}` : run.reason ? ` (${run.reason}).` : "."}`,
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
    ...(run.status === "succeeded" &&
    run.steps?.some(
      (step) => step.step === SANDBOX_WORKSPACE_PREPARATION_STEP && step.status !== "completed",
    )
      ? [SANDBOX_WORKSPACE_PREPARATION_NOTICE]
      : []),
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
