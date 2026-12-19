import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { readNodeSecurityWarning } from "../../../node-version.mjs";
import { UPDATE_RUN_PHASES } from "../../../packages/gateway-protocol/src/update-run-vocabulary.js";
import {
  formatDurationCompact,
  formatDurationPrecise,
} from "../../../src/infra/format-time/format-duration.ts";
import { formatUpdateFailureFact } from "../../../src/infra/update-failure-facts-format.ts";
import {
  projectUpdateRunHistory,
  type UpdateRunServingIdentity,
} from "../../../src/infra/update-run-history-projection.ts";
import {
  renderUpdateRunSummary,
  UPDATE_RUN_HEADLINES,
  updateFailureReportSteps,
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
import { updateRunWarningMessages } from "../../../src/infra/update-run-step.ts";
import { isReleaseUpdateRun } from "../../../src/infra/update-run-timing.ts";
import { t } from "../i18n/index.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";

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

function projectStartupRollback(run: UpdateRunRecord) {
  const { rollbackOutcome, runningVersion, serviceRunning } = run.verification;
  if (
    run.status !== "failed" ||
    rollbackOutcome?.status !== "succeeded" ||
    !run.steps.some((step) => step.step === "restarting" && step.status === "failed")
  ) {
    return null;
  }
  const startup = run.steps.findLast((step) => step.step === "diagnostic:startup");
  if (!startup) {
    return null;
  }
  const output = startup.stderrTail || startup.detail || "";
  const node = readNodeSecurityWarning(output);
  const failures = updateFailureReportSteps(run.steps).flatMap((step) => step.failureFacts ?? []);
  const validated = run.steps.some(
    (step) => step.step === "validating" && step.status === "completed",
  );
  return {
    startup,
    message:
      serviceRunning && runningVersion
        ? t("updates.run.restartRolledBack", { version: runningVersion })
        : t("updates.run.restartRestored"),
    details: [
      run.reason || rollbackOutcome.reason,
      ...failures.map(formatUpdateFailureFact),
      output,
    ]
      .filter(Boolean)
      .join("\n"),
    advisory: node && {
      title: t("updates.run.nodeSecurityWarning"),
      message:
        node.version && validated && !failures.some((fact) => fact.check === "node-runtime")
          ? t("updates.run.nodeSecurityRecommendation", {
              version: node.version,
              recommended: node.recommended,
            })
          : t("updates.run.nodeSecurityDetails"),
    },
  };
}

export function projectUpdateRun(
  run: UpdateRunRecord,
  connected = true,
  serving?: UpdateRunServingIdentity,
) {
  const terminal = run.status !== "running";
  const visibleSteps = run.steps.filter(
    ({ step }) => !step.startsWith("notice:") && !step.startsWith("finalize:doctor-lint:"),
  );
  const repairRun = isUpdateRepairRun(run);
  const managedByOcm = run.target.installationMethod === "ocm";
  const releaseRun = isReleaseUpdateRun(run);
  const historical = connected ? projectUpdateRunHistory(run, serving) : null;
  const targetNote =
    historical && serving && isServingUpdateTarget(run, serving)
      ? t("updates.run.servingTarget")
      : null;
  const rollback = historical ? null : projectStartupRollback(run);
  const summary = historical
    ? targetNote
      ? `${historical}\n\n${targetNote}`
      : historical
    : rollback
      ? [UPDATE_RUN_HEADLINES.get(run.status), rollback.message, run.origin.nextAction]
          .filter(Boolean)
          .join("\n")
      : renderUpdateRunSummary(run);
  const [headline = summary, ...summaryLines] = summary.split("\n");
  const warnings = historical ? [] : updateRunWarningMessages(visibleSteps);
  const report = {
    startupRollback: Boolean(rollback),
    headline: rollback ? `× ${t("updates.run.restartFailed")}` : headline,
    lines: [
      ...summaryLines.filter(Boolean),
      ...(historical ? [] : listUpdateOwedSteps(run).map(formatUpdateOwedStep)),
      ...(run.downtimeMs == null
        ? []
        : [`Gateway downtime: ${formatDurationPrecise(run.downtimeMs)}.`]),
    ],
    advisories: [
      ...(rollback?.advisory ? [rollback.advisory] : []),
      ...warnings.map((message) => ({ title: t("updates.run.warning"), message })),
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
    rollback?.startup ??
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
    rollback?.details ??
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
    reconciled: isAcknowledgedAbandonedUpdateRun(run),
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
