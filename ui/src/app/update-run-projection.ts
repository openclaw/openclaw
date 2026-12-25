import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { UPDATE_RUN_PHASES } from "../../../packages/gateway-protocol/src/update-run-vocabulary.js";
import {
  formatDurationCompact,
  formatDurationPrecise,
} from "../../../src/infra/format-time/format-duration.ts";
import type { UpdateRunServingIdentity } from "../../../src/infra/update-run-history-projection.ts";
import {
  renderUpdateRunSummary,
  UPDATE_RUN_DETAILS,
  UPDATE_RUN_HEADLINES,
} from "../../../src/infra/update-run-notice.ts";
import {
  formatUpdateOwedStep,
  listUpdateOwedSteps,
} from "../../../src/infra/update-run-owed-step.ts";
import {
  isAcknowledgedAbandonedUpdateRun,
  isUpdateRepairRun,
  type UpdateRunRecord,
  type UpdateRunStep,
} from "../../../src/infra/update-run-record.ts";
import { isReleaseUpdateRun } from "../../../src/infra/update-run-timing.ts";
import { t } from "../i18n/index.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";
import { historicalUpdateHeadline, resolveKnownUpdateGuidance } from "./update-guidance.ts";
import {
  describeUpdateFailure,
  hasFailedUpdateFollowUp,
  pluginRetryMessage,
  updateAdvisories,
  updateCompletionGuidance,
  updateDiagnostics,
  visibleUpdateSteps,
} from "./update-run-report.ts";

registerUpdateActionsEnglish();

export function updateRunStepOwner(step: string): string {
  return step.replace(/^(?:diagnostic|warning):(.+?)(?::\d+)?$/u, "$1");
}

export function formatUpdateRunDuration(ms: number): string {
  return ms < 1000
    ? "<1s"
    : (formatDurationCompact(Math.floor(ms / 1000) * 1000, { spaced: true }) ?? "<1s");
}

function isServingUpdateTarget(
  run: UpdateRunRecord,
  { version, buildId }: UpdateRunServingIdentity,
) {
  const { reason, before, after, target, verification } = run;
  const rollback = verification.rollbackOutcome?.status;
  if (
    (reason !== "post-update-failed" &&
      reason !== "version-mismatch" &&
      reason !== "build-id-mismatch") ||
    rollback === "succeeded" ||
    rollback === "failed" ||
    verification.recovery?.packageRollbackVerified ||
    (after.version && after.version !== version) ||
    (target.version && target.version !== version) ||
    (target.sha && target.sha !== after.sha)
  ) {
    return false;
  }
  return after.buildId
    ? buildId === after.buildId &&
        buildId !== before.buildId &&
        buildId !== verification.runningBuildId
    : reason !== "build-id-mismatch" &&
        target.kind === "package" &&
        Boolean(
          version &&
          target.version === version &&
          verification.runningVersion &&
          version !== verification.runningVersion &&
          version !== before.version,
        );
}

export function projectUpdateRun(
  run: UpdateRunRecord,
  connected = true,
  serving?: UpdateRunServingIdentity,
) {
  const terminal = run.status !== "running";
  const visibleSteps = visibleUpdateSteps(run);
  const repairRun = isUpdateRepairRun(run);
  const managedByOcm = run.target.installationMethod === "ocm";
  const releaseRun = isReleaseUpdateRun(run);
  const historical = connected ? historicalUpdateHeadline(run, serving) : null;
  const targetNote =
    historical && serving && isServingUpdateTarget(run, serving)
      ? t("updates.run.servingTarget")
      : null;
  const reconciled = isAcknowledgedAbandonedUpdateRun(run);
  const failure =
    !reconciled && (run.status === "failed" || run.status === "rolled-back")
      ? describeUpdateFailure(run)
      : null;
  const partial = !reconciled && hasFailedUpdateFollowUp(run);
  const rollback =
    !historical &&
    failure?.phase === "restarting" &&
    run.verification.rollbackOutcome?.status === "succeeded";
  const next = failure?.next ?? (partial ? pluginRetryMessage(run) : undefined);
  const diagnosticText = terminal
    ? updateDiagnostics(run, visibleSteps, historical ? undefined : next)
    : "";
  const summary =
    historical ??
    (failure
      ? repairRun
        ? `⚠️ ${t("updates.run.repairFailed")}`
        : UPDATE_RUN_HEADLINES.get("failed")!
      : renderUpdateRunSummary({
          ...run,
          origin: {},
          steps: visibleSteps.filter(
            (step) => step.status !== "failed" && step.step !== "finalize:repaired-run",
          ),
        }));
  const [title = summary, ...summaryLines] = summary.split("\n");
  const headline = partial ? title.replace(/^(?:✅|ℹ️)/u, "⚠️") : title;
  const reportLines: string[] = [];
  if (historical) {
    if (targetNote) {
      reportLines.push(targetNote);
    }
  } else if (failure) {
    reportLines.push(
      rollback
        ? [failure.explanation, failure.recovery].filter(Boolean).join(" ")
        : failure.summary,
    );
    if (next) {
      reportLines.push(next);
    } else if (diagnosticText && (!failure.explanation || run.origin.nextAction)) {
      reportLines.push(t("updates.run.inspect"));
    }
  } else {
    const completion = updateCompletionGuidance(run);
    const skippedGuidance =
      run.status === "skipped"
        ? run.reason === "update-running"
          ? t("updates.run.waitForUpdate")
          : (resolveKnownUpdateGuidance(run.reason) ??
            (run.origin.nextAction ? t("updates.run.inspect") : undefined))
        : undefined;
    const customGuidance = completion || partial || managedByOcm || skippedGuidance;
    reportLines.push(
      ...summaryLines.filter((line) => line && !(customGuidance && line === UPDATE_RUN_DETAILS)),
    );
    if (completion) {
      reportLines.push(completion);
    }
    if (partial) {
      reportLines.push(next ?? t("updates.run.followUp"));
    } else if (managedByOcm) {
      reportLines.push(t("updates.run.ocm"));
    } else if (skippedGuidance) {
      reportLines.push(skippedGuidance);
    }
  }
  if (!historical) {
    for (const step of listUpdateOwedSteps(run)) {
      reportLines.push(formatUpdateOwedStep({ ...step, reason: t("updates.run.step.skipped") }));
    }
  }
  if (run.downtimeMs != null) {
    reportLines.push(`Gateway downtime: ${formatDurationPrecise(run.downtimeMs)}.`);
  }
  const report = {
    startupRollback: rollback,
    headline: rollback ? `× ${t("updates.run.restartFailed")}` : headline,
    lines: reportLines,
    advisories: terminal ? updateAdvisories(visibleSteps, Boolean(historical)) : [],
  };
  const currentIndex = UPDATE_RUN_PHASES.indexOf(run.phase);
  const phases = UPDATE_RUN_PHASES.flatMap((phase, index) => {
    const recorded = visibleSteps.find((step) => step.step === phase);
    if (
      !recorded &&
      phase !== run.phase &&
      (phase === "repairing" ||
        (repairRun && phase !== "finished") ||
        (releaseRun && phase === "verifying"))
    ) {
      return [];
    }
    let status: UpdateRunStep["status"] = recorded?.status ?? "pending";
    if (!recorded) {
      if (phase === "finished" && terminal) {
        status =
          run.status === "succeeded"
            ? "completed"
            : run.status === "skipped"
              ? "skipped"
              : "failed";
      } else if (phase === run.phase) {
        status = "in_progress";
      } else if (terminal || index < currentIndex) {
        status = "skipped";
      }
    }
    return [
      {
        step: phase,
        status,
        label: t(`updates.run.phase.${phase}`),
        startedAtMs: recorded?.startedAtMs,
      },
    ];
  });
  const steps = visibleSteps.filter(
    (step) =>
      !step.step.startsWith("diagnostic:") &&
      !UPDATE_RUN_PHASES.some((phase) => phase === step.step),
  );
  const detailStep =
    (diagnosticText
      ? (visibleSteps.find((step) => step.step === "diagnostic:startup") ??
        visibleSteps.find((step) => step.status === "failed"))
      : undefined) ??
    steps.findLast((step) => step.status === "in_progress") ??
    visibleSteps.findLast((step) => step.status === "in_progress" && step.detail) ??
    visibleSteps.findLast((step) => step.detail);
  const groupedDetails = new Map<string, string[]>();
  for (const step of visibleSteps) {
    if (!step.detail) {
      continue;
    }
    const owner = updateRunStepOwner(step.step);
    const lines = groupedDetails.get(owner) ?? [];
    lines.push(step.detail);
    groupedDetails.set(owner, lines);
  }
  const stepDetails = new Map<string, string>(
    Array.from(groupedDetails, ([owner, lines]) => [
      owner,
      sliceUtf16Safe(lines.join("\n"), -4096).split(/\r?\n/u).slice(-80).join("\n"),
    ]),
  );
  const details =
    diagnosticText ||
    (detailStep ? (stepDetails.get(updateRunStepOwner(detailStep.step)) ?? "") : "");
  const facts = run.verification;
  const identityMismatch =
    Boolean(
      facts.runningVersion && run.after.version && facts.runningVersion !== run.after.version,
    ) ||
    Boolean(
      facts.runningBuildId && run.after.buildId && facts.runningBuildId !== run.after.buildId,
    );
  const booleanState = (value: boolean | undefined): "pass" | "warn" | "fail" | "pending" =>
    value === undefined ? (terminal ? "warn" : "pending") : value ? "pass" : "fail";
  const oracles = [
    {
      name: "service",
      state: booleanState(facts.serviceRunning),
      observed: facts.serviceRunning !== undefined,
    },
    {
      name: "version",
      state:
        facts.versionMatch === false && !identityMismatch
          ? "warn"
          : booleanState(facts.versionMatch),
      observed: facts.versionMatch !== undefined,
    },
    {
      name: "plugins",
      state: booleanState(
        facts.pluginErrors === undefined ? undefined : facts.pluginErrors.length === 0,
      ),
      observed: facts.pluginErrors !== undefined,
    },
    {
      name: "channels",
      state: booleanState(facts.channelsReady),
      observed: facts.channelsReady !== undefined,
    },
  ] as const;
  const completed = phases.filter((phase) => phase.status === "completed").length;
  const total = phases.filter((phase) => phase.status !== "skipped").length;
  return {
    report,
    terminal,
    reconciled,
    headline:
      !connected &&
      !terminal &&
      (run.phase === "activating" || run.phase === "restarting" || run.phase === "verifying")
        ? t("updates.run.restarting")
        : headline,
    compactLabel: managedByOcm
      ? ""
      : t("updates.run.progress", { completed: String(completed), total: String(total) }),
    phases: managedByOcm
      ? []
      : phases.map(({ step, status, label, startedAtMs }) => ({
          step,
          status,
          label,
          startedAtMs,
          detail: stepDetails.get(step),
        })),
    steps: steps.map(({ step, status, startedAtMs }) => ({
      step,
      status,
      startedAtMs,
      detail: stepDetails.get(updateRunStepOwner(step)),
    })),
    detailStep: detailStep?.step,
    detailRunning:
      detailStep?.status === "in_progress" ? { startedAtMs: detailStep.startedAtMs } : undefined,
    details,
    historicalVerificationLabel: historical ? t("updates.run.recordedVerification") : undefined,
    oracles: managedByOcm ? [] : oracles.filter((oracle) => !terminal || oracle.observed),
  };
}
