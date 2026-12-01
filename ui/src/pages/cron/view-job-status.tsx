import type { CronCompactJob, CronJob } from "../../api/types.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { isCronJobRunning } from "../../lib/cron-status.ts";
import { hasUnchangedCronSchedule } from "../../lib/cron/form-schedule.ts";
import type { CronFormState } from "../../lib/cron/types.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { formatMs, formatRelativeTimestamp } from "../../lib/format.ts";
import { formatCronSchedule } from "../../lib/presenter.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { CronProps } from "./view-types.ts";
export function describeScriptCopy(
  job: CronJob | null | undefined,
  owners: CronProps["ownerOptions"],
): string | undefined {
  const source = job?.payloadSource;
  if (source?.kind !== "scriptCopy") {
    return undefined;
  }
  if (!source.runAsProfileId) {
    return t("cron.form.scriptCopyNeedsPermissions");
  }
  const name = owners?.find((owner) => owner.value === source.runAsProfileId)?.label;
  return name && name !== source.runAsProfileId
    ? t("cron.form.scriptCopyRunsAs", { name })
    : t("cron.form.scriptCopyRunsAsCreator");
}

export function describeJobSchedule(job: Pick<CronJob, "schedule">): string {
  if (job.schedule.kind !== "event") {
    return formatCronSchedule(job);
  }
  const { source, options } = job.schedule;
  return source === "mcp-events"
    ? t("cron.events.summary", {
        server: typeof options.server === "string" ? options.server : "",
        name: typeof options.name === "string" ? options.name : "",
      })
    : `${t("cron.events.label")}: ${source}`;
}

/** Runtime facts, not the authored occurrence, decide what happens next. */
export function describeJobNextRun(job: CronJob | CronCompactJob, absolute = false): string {
  const state = "state" in job ? job.state : job;
  if (isCronJobRunning({ state: { runningAtMs: state.runningAtMs } })) {
    return t("cron.runs.runStatusRunning");
  }
  if (state.autoDisabled) {
    return t("cron.attention.noNextRun");
  }
  if (!job.enabled) {
    return state.oneShotEnded === true ? t("cron.form.noNextRun") : t("cron.list.paused");
  }
  const waiting = state.admissionDeferred;
  if (waiting) {
    return t("cron.jobState.waiting", {
      reason: formatUiExternalText(waiting.reason),
      since: formatMs(waiting.sinceMs),
    });
  }
  const next = state.nextRunAtMs;
  return next == null
    ? t("cron.form.noNextRun")
    : absolute
      ? t("cron.form.nextRunAt", { at: formatMs(next) })
      : t("cron.jobState.nextRelative", { at: formatRelativeTimestamp(next) });
}

/** The saved one-shot’s runtime belongs in the header, never in the authored time field. */
export function describeEditedOneShotStatus(job: CronJob | undefined, form: CronFormState) {
  if (job?.schedule.kind !== "at" || !hasUnchangedCronSchedule(form, job)) {
    return undefined;
  }
  const status = describeJobNextRun(job, true);
  // If the displayed time agrees with the input, there is no new information to show.
  return status === t("cron.form.nextRunAt", { at: formatMs(Date.parse(job.schedule.at)) })
    ? undefined
    : status;
}

export function TriggerIndicator() {
  return (
    <span
      class="cron-trigger-icon"
      role="img"
      aria-label={t("cron.form.triggerConfigured")}
      title={t("cron.form.triggerConfigured")}
    >
      <Icon name="gitBranch" />
    </span>
  );
}
