import { t } from "../i18n/index.ts";
import { registerSettingsEnglish } from "../i18n/locales/en-settings.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";
import { formatUiError, formatUiExternalText } from "../lib/format-error.ts";
import { clampText } from "../lib/format.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { showToast } from "../lib/toast.ts";
import { askOpenClaw } from "./ask-openclaw.ts";
import type { ApplicationContext } from "./context.ts";
import type { UpdateFailureTriage, UpdateTriageAdmission } from "./update-overlay-helpers.ts";

registerSettingsEnglish();
registerUpdateActionsEnglish();

export function presentUpdateFailureTriage(
  context: ApplicationContext,
  failure: UpdateFailureTriage,
  admission: UpdateTriageAdmission,
): void {
  if (!admission.isCurrent()) {
    return;
  }
  if (!canCallGatewayMethod(context.gateway.snapshot, "sessions.create", "operator.write")) {
    context.navigate("updates");
    return;
  }
  const attempt = failure.attempt;
  const record = failure.reconciledRecord;
  const identity = (version: string | null, sha: string | null) =>
    [sha, version].filter(Boolean).join(" · ") || t("common.unknown");
  const details = [
    ...(record
      ? [
          `${t("updates.triage.observedRecord")}: ${record.id ?? t("common.unknown")} · ${record.timestampMs === null ? t("common.unknown") : new Date(record.timestampMs).toISOString()}`,
        ]
      : []),
    ...(attempt
      ? [
          `${t("updates.page.attemptedAt")}: ${new Date(attempt.timestampMs).toISOString()}`,
          `${t("updates.page.attemptReason")}: ${attempt.reason}`,
          `${t("updates.page.beforeUpdate")}: ${identity(attempt.beforeVersion, attempt.beforeSha)}`,
          `${t("updates.page.afterAttempt")}: ${identity(attempt.afterVersion, attempt.afterSha)}`,
          ...(attempt.failure ? [`${attempt.failure.step}: ${attempt.failure.detail}`] : []),
        ]
      : [failure.banner.text]),
  ];
  const title = t(
    failure.outcome === "unknown" ? "updates.triage.unknownTitle" : "updates.triage.failedTitle",
  );
  const facts = [...details, t("updates.triage.hostHint")].map((fact) =>
    clampText(formatUiExternalText(fact), 240),
  );
  const question = clampText(
    t("updates.triage.question", { outcome: title, facts: facts.join("\n") }),
    2_400,
  );
  // admit() succeeds once per failure, so a re-presented failure never opens a second session.
  if (!admission.admit()) {
    return;
  }
  void askOpenClaw(context, question, admission.isCurrent).catch((error: unknown) => {
    showToast({ message: formatUiError(error), severity: "error" });
  });
}
