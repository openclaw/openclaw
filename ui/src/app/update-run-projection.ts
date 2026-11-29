import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { UPDATE_RUN_PHASES } from "../../../packages/gateway-protocol/src/update-run-vocabulary.js";
import {
  formatDurationCompact,
  formatDurationPrecise,
} from "../../../src/infra/format-time/format-duration.ts";
import {
  projectUpdateRunHistory,
  projectHistoricalSucceededUpdateRun,
  type UpdateRunServingIdentity,
} from "../../../src/infra/update-run-history-projection.ts";
import { renderUpdateRunSummary } from "../../../src/infra/update-run-notice.ts";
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
import { updateRunWarningMessages } from "../../../src/infra/update-run-step.ts";
import { isReleaseUpdateRun } from "../../../src/infra/update-run-timing.ts";
import { t } from "../i18n/index.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";

registerUpdateActionsEnglish();

export function updateRunStepOwner(step: string): string {
  // Diagnostic suffixes identify ledger receipts, not additional installation work.
  return step.replace(/^(?:diagnostic|warning):(.+?)(?::\d+)?$/u, "$1");
}

/** Whole seconds read better than "1.23s" for update steps: "48s", "2m 10s". */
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
  // Rollback can rewrite `after` with the restored package, even at the same version.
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
  // Delivery and machine lint receipts stay in saved diagnostics, not user-facing output.
  const visibleSteps = run.steps.filter(
    ({ step }) => !step.startsWith("notice:") && !step.startsWith("finalize:doctor-lint:"),
  );
  const repairRun = isUpdateRepairRun(run);
  const managedByOcm = run.target.installationMethod === "ocm";
  // The release launcher commits the trial on the new Gateway's ready, which also ends the
  // restart: that check is its verification, so it has no separate verifying phase.
  const releaseRun = isReleaseUpdateRun(run);
  const historicalFailure = connected ? projectUpdateRunHistory(run, serving) : null;
<<<<<<< HEAD
  const historicalSuccess =
    connected && !repairRun ? projectHistoricalSucceededUpdateRun(run, serving) : null;
  const historical = historicalFailure ?? historicalSuccess;
  const targetNote =
    historicalFailure && serving && isServingUpdateTarget(run, serving)
      ? t("updates.run.servingTarget")
      : null;
  const renderedSummary = renderUpdateRunSummary(run);
  const [, ...renderedSummaryLines] = renderedSummary.split("\n");
  const summary = historicalFailure
    ? targetNote
      ? `${historicalFailure}\n\n${targetNote}`
      : historicalFailure
    : historicalSuccess
      ? [historicalSuccess, ...renderedSummaryLines].join("\n")
      : renderedSummary;
  const [headline = summary, ...summaryLines] = summary.split("\n");
  const report = {
    headline,
    lines: [
      ...summaryLines.filter(Boolean),
      ...(historicalFailure ? [] : updateRunWarningMessages(visibleSteps)),
      ...(historicalFailure ? [] : listUpdateOwedSteps(run).map(formatUpdateOwedStep)),
      ...(run.downtimeMs == null
        ? []
        : [`Gateway downtime: ${formatDurationPrecise(run.downtimeMs)}.`]),
    ],
    markdown: summary,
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
        // A phase absent from the durable timeline was not performed, even on success.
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
  // Supplemental receipts share the ledger but do not represent installation steps.
  const steps = visibleSteps.filter(
    (step) =>
      !step.step.startsWith("diagnostic:") &&
      !UPDATE_RUN_PHASES.some((phase) => phase === step.step),
  );
  // An active operation owns the panel even before it has emitted diagnostic text.
  const detailStep =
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
  const details = detailStep ? (stepDetails.get(updateRunStepOwner(detailStep.step)) ?? "") : "";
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
    reconciled: isAcknowledgedAbandonedUpdateRun(run),
    headline:
      !connected &&
      !terminal &&
      (run.phase === "activating" || run.phase === "restarting" || run.phase === "verifying")
        ? t("updates.run.restarting")
        : report.headline,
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
    details,
    historicalVerificationLabel: historical ? t("updates.run.recordedVerification") : undefined,
    oracles: managedByOcm ? [] : oracles.filter((oracle) => !terminal || oracle.observed),
  };
}
