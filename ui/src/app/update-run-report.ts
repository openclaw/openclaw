import { readNodeSecurityWarning } from "../../../node-version.mjs";
import {
  UPDATE_RUN_CAUSES,
  UPDATE_RUN_PHASES,
} from "../../../packages/gateway-protocol/src/update-run-vocabulary.js";
import {
  formatSharedInstallGatewayFailure,
  formatUpdateFailureFact,
} from "../../../src/infra/update-failure-facts-format.ts";
import { updateRepairRefusalNextAction } from "../../../src/infra/update-preflight-details.ts";
import {
  classifyUpdateRunCause,
  type UpdateRunCause,
} from "../../../src/infra/update-run-cause.ts";
import { LEGACY_UPDATE_RUN_EXPIRED_REASON } from "../../../src/infra/update-run-legacy-expiry.js";
import { updateRunFailureObservation } from "../../../src/infra/update-run-notice.ts";
import type { UpdateRunRecord, UpdateRunStep } from "../../../src/infra/update-run-record.ts";
import { updateRunWarningMessages } from "../../../src/infra/update-run-step.ts";
import {
  formatUpdateActivationTimeoutGuidance,
  UPDATE_ACTIVATION_TIMEOUT_REASON,
} from "../../../src/shared/update-outcome.ts";
import { t } from "../i18n/index.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";
import { registerUpdateHistoryEnglish } from "../i18n/locales/en-update-history.ts";
import { resolveKnownUpdateGuidance } from "./update-guidance.ts";
import type { UpdateFailureTriage } from "./update-overlay-helpers.ts";

registerUpdateActionsEnglish();
registerUpdateHistoryEnglish();

export function visibleUpdateSteps(run: UpdateRunRecord) {
  return run.steps.filter(
    ({ step }) => !step.startsWith("notice:") && !step.startsWith("finalize:doctor-lint:"),
  );
}

function nodeWarningDetail(step: UpdateRunStep) {
  if (!step.detail) {
    return null;
  }
  return (
    readNodeSecurityWarning(step.detail) ??
    (step.step === "warning:node-security-patch" && step.status === "completed"
      ? readNodeSecurityWarning(step.detail, "preflight")
      : null)
  );
}

export function updateAdvisories(steps: UpdateRunStep[], historical = false) {
  const warnings = updateRunWarningMessages(steps.filter((step) => !nodeWarningDetail(step)));
  const advisories = warnings.map((message) => ({ title: t("updates.run.warning"), message }));
  for (const step of steps) {
    const node =
      (step.stderrTail && readNodeSecurityWarning(step.stderrTail)) ||
      nodeWarningDetail(step) ||
      step.failureFacts
        ?.map((fact) => fact.message && readNodeSecurityWarning(fact.message))
        .find(Boolean);
    if (node) {
      advisories.unshift({
        title: t("updates.run.nodeSecurityWarning"),
        message: node.version
          ? t("updates.run.nodeSecurityRecommendation", {
              version: node.version,
              recommended: node.recommended,
            })
          : t("updates.run.nodeSecurityDetails"),
      });
      break;
    }
  }
  if (!historical && independentMaintenance(steps)) {
    advisories.push({
      title: t("updates.run.warning"),
      message: t("updates.run.maintenanceFailed"),
    });
  }
  return advisories;
}

export function hasFailedUpdateFollowUp(run: UpdateRunRecord) {
  return (
    (run.status === "succeeded" || run.status === "skipped") &&
    visibleUpdateSteps(run).some((step) => step.status === "failed")
  );
}

function recordedCommand(run: UpdateRunRecord, command: string) {
  const action = run.origin.nextAction ?? "";
  for (const match of action.matchAll(
    /`openclaw (--profile [a-z0-9][a-z0-9_-]{0,63}|--container [a-z0-9][a-z0-9_.-]{0,127}) ([a-z -]+)`/giu,
  )) {
    if ("openclaw " + match[2] === command) {
      return match[0].slice(1, -1);
    }
  }
  return command;
}

function admittedInstalledGateway(run: UpdateRunRecord) {
  const { recovery } = run.verification;
  return (
    recovery?.serviceRestartSafe &&
    recovery.service === "healthy" &&
    !recovery.packageRollbackVerified &&
    !recoveryUnverified(run) &&
    run.verification.serviceRunning !== false &&
    run.steps.some(
      (step) =>
        step.step === "installed gateway recovery admission" &&
        step.status === "completed" &&
        step.exitCode === 0,
    )
  );
}

export function updateCompletionGuidance(run: UpdateRunRecord) {
  if (run.status !== "succeeded") {
    return undefined;
  }
  if (run.reason === "manual-gateway-start") {
    return t("updates.run.startGateway", {
      command: recordedCommand(run, "openclaw gateway start"),
    });
  }
  const { recovery } = run.verification;
  if (recovery?.serviceRestartSafe && recovery.service === "healthy") {
    return t("updates.run.finishRepair", {
      command: recordedCommand(run, "openclaw update repair"),
    });
  }
  if (
    run.origin.nextAction?.startsWith("Plugins updated; Gateway restart skipped (--no-restart).")
  ) {
    return t("updates.run.activatePlugins", {
      command: recordedCommand(run, "openclaw gateway restart"),
    });
  }
  return undefined;
}

function maintenanceRetry(step: UpdateRunStep) {
  return step.step === "plugins" && step.status === "failed"
    ? step.failureFacts?.find(
        (fact) => fact.check === "plugins" && fact.code === "plugin-maintenance-retry",
      )
    : undefined;
}

function independentMaintenance(steps: UpdateRunStep[]) {
  const maintenance = steps.findIndex(maintenanceRetry);
  return maintenance >= 0 &&
    steps.some(
      (step, index) =>
        index > maintenance &&
        step.status === "failed" &&
        ["activating", "restarting", "verifying"].includes(step.step),
    )
    ? steps[maintenance]
    : undefined;
}

export function pluginRetryMessage(run: UpdateRunRecord) {
  const step = run.steps.find(maintenanceRetry);
  return step && maintenanceRetry(step)?.message;
}

function isRecoveryCheck(step: UpdateRunStep) {
  return (
    step.step === "gateway recovery verification" || step.step === "rollback gateway verification"
  );
}

function recoveryUnverified(run: UpdateRunRecord) {
  const { recovery } = run.verification;
  return (
    recovery?.serviceRestartSafe === false ||
    recovery?.service === "failed" ||
    run.verification.settled === false ||
    run.steps.some((step) => isRecoveryCheck(step) && step.status === "failed")
  );
}

export function revision(version?: string | null, sha?: string | null, other?: string | null) {
  return version && sha && version === other
    ? `${version} (${sha.slice(0, 7)})`
    : (version ?? sha?.slice(0, 7));
}

function recoveryMessage(
  run: UpdateRunRecord,
  { phase, serving }: ReturnType<typeof updateRunFailureObservation>,
) {
  const { rollbackOutcome, recovery, serviceRunning, runningVersion } = run.verification;
  const failed = rollbackOutcome?.status === "failed";
  const restored =
    !failed &&
    (rollbackOutcome?.status === "succeeded" ||
      recovery?.packageRollbackVerified ||
      run.status === "rolled-back");
  const previous = revision(run.before.version, run.before.sha, run.target.version);
  const outcome = failed
    ? t("updates.run.restoreFailed")
    : restored
      ? previous
        ? t("updates.history.wentBack", { version: previous })
        : t("updates.run.restored")
      : "";
  const withOutcome = (health: string) => [outcome, health].filter(Boolean).join(" ");
  if (admittedInstalledGateway(run)) {
    return withOutcome(t("updates.run.retainedState"));
  }
  const uncertain = recoveryUnverified(run);
  const readyAfterRollback =
    rollbackOutcome?.status === "succeeded" &&
    serviceRunning &&
    run.verification.booted &&
    run.verification.coreReady;
  const version = serving ?? (readyAfterRollback ? runningVersion : undefined);
  if (version && !uncertain && serviceRunning !== false) {
    const unchanged = version === run.before.version && version !== run.target.version;
    if (unchanged && restored) {
      return t("updates.run.runningAfterRollback", { version });
    }
    return withOutcome(t("updates.run.recordedServing", { version }));
  }
  const mayHaveChanged =
    restored ||
    recovery ||
    rollbackOutcome?.status === "not-attempted" ||
    ["activating", "restarting", "verifying"].includes(phase);
  const health =
    serviceRunning === false
      ? t("updates.run.serviceDown")
      : uncertain || (mayHaveChanged && !serving)
        ? t("updates.run.unverified")
        : "";
  return withOutcome(health);
}

function failureGuidance(run: UpdateRunRecord, cause: UpdateRunCause) {
  if (admittedInstalledGateway(run)) {
    return t("updates.run.stopBeforeRepair", {
      command: recordedCommand(run, "openclaw update repair"),
    });
  }
  if (run.reason === UPDATE_ACTIVATION_TIMEOUT_REASON) {
    return formatUpdateActivationTimeoutGuidance((command) => recordedCommand(run, command));
  }
  if (run.verification.recovery?.serviceRestartSafe === false) {
    return t("updates.run.keepSnapshots");
  }
  if (run.target.installationMethod === "ocm") {
    return t("updates.run.ocm");
  }
  const refusal = updateRepairRefusalNextAction(run.reason, (command) =>
    recordedCommand(run, command),
  );
  if (refusal) {
    return refusal;
  }
  if (run.reason === "update-running") {
    return t("updates.run.waitForUpdate");
  }
  if (run.reason === "database-schema-preflight") {
    return t("updates.run.reviewRequirements");
  }
  const { rollbackOutcome, serviceRunning } = run.verification;
  const checkService =
    rollbackOutcome?.status === "failed" || serviceRunning === false || recoveryUnverified(run)
      ? t("updates.run.checkService")
      : undefined;
  if (run.steps.some((step) => step.step === "reconcile:abandoned" && step.status === "failed")) {
    const repair = t("updates.run.repairBeforeRetry", {
      command: recordedCommand(run, "openclaw update repair"),
    });
    return [checkService, repair].filter(Boolean).join(" ");
  }
  if (checkService) {
    return checkService;
  }
  if (cause === "disk-full") {
    return t("updates.run.disk");
  }
  if (cause === "node-unsupported") {
    return t("updates.run.node");
  }
  if (run.reason === "missing-tool") {
    return t("updates.run.missingTool");
  }
  if (cause === "plugin-failed") {
    return pluginRetryMessage(run) ?? t("updates.history.next.plugin");
  }
  return (
    resolveKnownUpdateGuidance(run.reason) ??
    (cause === "network" ? t("updates.history.next.retry") : undefined)
  );
}

function primaryFailureCause(
  run: UpdateRunRecord,
  failed: UpdateRunStep[],
  facts: NonNullable<UpdateRunStep["failureFacts"]>,
): UpdateRunCause {
  const reason = run.reason && /^[a-z0-9_:-]+$/iu.test(run.reason) ? run.reason : null;
  const classified = classifyUpdateRunCause({ status: run.status, reason, facts });
  const primary = UPDATE_RUN_CAUSES.includes(classified) ? classified : "unknown";
  const recorded = run.origin.cause;
  if (
    !recorded ||
    recorded === "none" ||
    recorded === "unknown" ||
    recorded === primary ||
    (recorded === "state-migration-failed" && run.reason === "state-migrated-no-rollback")
  ) {
    return primary;
  }
  const secondary = run.steps
    .filter((step) => !failed.includes(step))
    .flatMap((step) => step.failureFacts ?? []);
  if (classifyUpdateRunCause({ status: run.status, facts: secondary }) === recorded) {
    return primary;
  }
  return primary === "unknown" || primary === "install-failed" ? recorded : "unknown";
}

export function describeUpdateFailure(run: UpdateRunRecord) {
  const observation = updateRunFailureObservation(run);
  const { phase } = observation;
  const maintenance = independentMaintenance(run.steps);
  const failed = visibleUpdateSteps(run).filter(
    (step) =>
      step !== maintenance &&
      step.status === "failed" &&
      !isRecoveryCheck(step) &&
      !step.step.startsWith("warning:"),
  );
  const facts = failed.flatMap((step) => step.failureFacts ?? []);
  const shared = formatSharedInstallGatewayFailure({ reason: run.reason, steps: failed });
  const prerequisite =
    run.reason === "package-not-writable"
      ? t("updates.history.cause.permission-denied")
      : run.reason === "database-schema-preflight"
        ? t("updates.run.checkDatabase")
        : run.reason === "service-pins-release"
          ? t("updates.run.pinnedRelease")
          : run.reason === "update-running"
            ? t("updates.run.pendingUpdate")
            : undefined;
  const cause: UpdateRunCause = prerequisite ? "refused" : primaryFailureCause(run, failed, facts);
  const plugin = facts.find((fact) => fact.check === "plugins" && fact.pluginId)?.pluginId;
  const stopped =
    UPDATE_RUN_PHASES.some((name) => name === phase) && phase !== "finished"
      ? t(`updates.run.stopped.${phase}`)
      : "";
  const explanation =
    shared ||
    prerequisite ||
    (cause === "plugin-failed" && plugin
      ? t("updates.history.cause.pluginNamed", { plugin })
      : cause === "unknown" || cause === "none"
        ? ""
        : t(`updates.history.cause.${cause}`));
  const recovery = recoveryMessage(run, observation);
  const next = shared ? undefined : failureGuidance(run, cause);
  const summary =
    [stopped, explanation, recovery].filter(Boolean).join(" ") ||
    t("updates.history.cause.unknown");
  return { cause, phase, summary, next, explanation, recovery };
}

export function updateDiagnostics(
  run: UpdateRunRecord,
  steps: UpdateRunStep[],
  shownAction?: string,
) {
  const parts: string[] = [];
  const seen = new Set([shownAction]);
  const add = (label: string, value?: string | null) => {
    if (value && !seen.has(value)) {
      seen.add(value);
      parts.push(`[${label}]\n${value}`);
    }
  };
  const failures = steps.filter((step) => step.status === "failed");
  const diagnostics = steps.filter(
    (step) =>
      step.status !== "failed" &&
      (step.step.startsWith("diagnostic:") ||
        step.step === "outcome" ||
        step.step === "finalize:repaired-run" ||
        step.step.startsWith("finalize:owed:") ||
        nodeWarningDetail(step) ||
        step.stderrTail ||
        step.failureFacts?.length),
  );
  for (const step of [...failures, ...diagnostics]) {
    const lines = (step.failureFacts ?? []).flatMap((fact) =>
      fact.code === "plugin-maintenance-retry" && shownAction && fact.message === shownAction
        ? []
        : [
            [formatUpdateFailureFact(fact), fact.npmErrorCode, fact.packageSpec]
              .filter(Boolean)
              .join(" · "),
          ],
    );
    if (step.detail && !step.stderrTail?.includes(step.detail)) {
      lines.push(step.detail);
    }
    if (step.stderrTail) {
      lines.push(step.stderrTail);
    }
    if (lines.length) {
      parts.push(`[${step.step}]\n${lines.join("\n")}`);
      for (const line of lines) {
        seen.add(line);
      }
    }
  }
  add(t("updates.run.reason"), run.reason);
  add(t("updates.run.rollback"), run.verification.rollbackOutcome?.reason);
  add(t("updates.run.recovery"), run.verification.recovery?.reason);
  add(t("updates.run.recordedAction"), run.origin.nextAction);
  return parts.join("\n\n");
}

export function projectRunFailure(run: UpdateRunRecord): UpdateFailureTriage {
  const failure = describeUpdateFailure(run);
  const step = run.steps.findLast((entry) => entry.status === "failed");
  return {
    id: run.runId,
    reconciledRecord: { id: run.runId, timestampMs: run.finishedAtMs ?? run.updatedAtMs },
    outcome: "failed",
    banner: {
      tone: run.reason === LEGACY_UPDATE_RUN_EXPIRED_REASON ? "warn" : "danger",
      text: [failure.summary, failure.next].filter(Boolean).join(" "),
    },
    attempt: {
      timestampMs: run.finishedAtMs ?? run.updatedAtMs,
      status: run.status,
      reason: run.reason ?? "unexpected-error",
      installKind: run.target.kind ?? null,
      beforeVersion: run.before.version ?? null,
      beforeSha: run.before.sha ?? null,
      afterVersion: run.after.version ?? null,
      afterSha: run.after.sha ?? null,
      failure: step ? { step: step.step, detail: step.detail ?? "" } : null,
    },
  };
}
