import { createSignal, For, untrack } from "solid-js";
import type { CronJob, SessionsListResult } from "../api/types.ts";
import { t } from "../i18n/index.ts";
import { canExecuteCronJob, canManageCronJob } from "../lib/cron/human-owner.ts";
import { patchCronJobDefinition } from "../lib/cron/job-definition.ts";
import { automationCardSchedule } from "../lib/cron/session-automation-schedule.ts";
import { resolveUiConversationIdentity } from "../lib/sessions/session-key.ts";
import { showToast } from "../lib/toast.ts";
import { showConfirmDialog } from "./confirm-dialog.ts";
import { readSessionAutomations } from "./session-automation-read.ts";
import type { SessionAutomationScope, SessionAutomationTarget } from "./session-automation-read.ts";

export async function reviewPausedAutomations(
  scope: SessionAutomationScope,
  session: SessionAutomationTarget & { label: string },
  isCurrent: () => boolean,
) {
  if (!isCurrent() || !session.sessionId) {
    return;
  }
  const { sessionKey, agentId } = resolveUiConversationIdentity(
    scope.gateway.snapshot,
    session.key,
    session.agentId ?? scope.selectedAgentId,
  );
  const read = async () => {
    const jobs = await readSessionAutomations(scope, [session], isCurrent, "disabled");
    if (!jobs) {
      throw new Error(t("sessionsView.resumeFailed"));
    }
    return jobs.filter(
      (job) =>
        job.sessionRelation === "source" &&
        job.enabled === false &&
        job.configRevision &&
        !job.reauthorizationRequired &&
        !job.state.autoDisabled &&
        job.state.retiredAtMs == null &&
        !job.state.oneShotEnded &&
        !job.state.runningAtMs &&
        canManageCronJob(scope.gateway, job) &&
        canExecuteCronJob(scope.gateway, job),
    );
  };
  const jobs = await read();
  if (!isCurrent()) {
    return;
  }
  if (!jobs.length) {
    showToast({ severity: "info", message: t("sessionsView.resumeNone") });
    return;
  }
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  for (const job of jobs) {
    const label = job.displayName ?? job.name;
    if (labels.has(label)) {
      duplicates.add(label);
    }
    labels.add(label);
  }
  const [selected, setSelected] = createSignal<CronJob | undefined>(undefined);
  const confirmed = await showConfirmDialog({
    title: t("sessionsView.resumeTitle"),
    message: t("sessionsView.resumeMessage", { session: session.label }),
    details: () => (
      <For each={jobs}>
        {(job) => (
          <label class="row">
            <input type="radio" name="resume-automation" onChange={() => setSelected(job)} />
            {job.displayName ?? job.name}
            {duplicates.has(job.displayName ?? job.name) ? (
              <small>
                {automationCardSchedule(job.schedule)} · {job.id}
              </small>
            ) : undefined}
          </label>
        )}
      </For>
    ),
    confirmLabel: t("sessionsView.resumeAction"),
    cancelLabel: t("sessionsView.resumeCancel"),
    canConfirm: () => Boolean(selected()),
    signal: scope.signal,
    danger: false,
  });
  const job = untrack(selected);
  if (!confirmed || !job || !isCurrent()) {
    return;
  }
  const [current, sessions] = await Promise.all([
    read(),
    scope.client.request<SessionsListResult>(
      "sessions.list",
      { search: session.sessionId, agentId, archived: false, limit: 10 },
      { signal: scope.signal },
    ),
  ]);
  if (!isCurrent()) {
    return;
  }
  if (
    !sessions.sessions.some(
      (row) => row.key === sessionKey && row.sessionId === session.sessionId && !row.archived,
    ) ||
    !current.some(
      (candidate) =>
        candidate.id === job.id &&
        candidate.configRevision === job.configRevision &&
        candidate.ownerProfileId === job.ownerProfileId &&
        candidate.updatedAtMs === job.updatedAtMs,
    )
  ) {
    showToast({ severity: "warning", message: t("sessionsView.resumeChanged") });
    return;
  }
  const updated = await patchCronJobDefinition(scope.client, job, { enabled: true });
  if (isCurrent()) {
    showToast(
      updated.id === job.id && updated.enabled
        ? {
            severity: "success",
            message: t("sessionsView.resumeDone", { job: job.displayName ?? job.name }),
          }
        : { severity: "warning", message: t("sessionsView.resumeFailed") },
    );
  }
}
