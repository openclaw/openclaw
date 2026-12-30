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
  const eligible = (job: Omit<CronJob, "enabled"> & { enabled?: boolean }) =>
    job.sessionRelation === "source" &&
    job.enabled === false &&
    job.configRevision &&
    !job.reauthorizationRequired &&
    !job.state.autoDisabled &&
    job.state.retiredAtMs == null &&
    !job.state.oneShotEnded &&
    !job.state.runningAtMs &&
    canManageCronJob(scope.gateway, job) &&
    canExecuteCronJob(scope.gateway, job);
  const read = async (enabled: "all" | "disabled") => {
    const jobs = await readSessionAutomations(scope, [session], isCurrent, enabled);
    if (!jobs) {
      throw new Error(t("sessionsView.resumeFailed"));
    }
    return jobs;
  };
  const jobs = (await read("disabled")).filter(eligible);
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
  const label = (job: CronJob) => {
    const name = job.displayName ?? job.name;
    return duplicates.has(name)
      ? `${name} · ${automationCardSchedule(job.schedule)} · ${job.id}`
      : name;
  };
  const [selected, setSelected] = createSignal(new Set<string>());
  const confirmed = await showConfirmDialog({
    title: t("sessionsView.resumeTitle"),
    message: t("sessionsView.resumeMessage", { session: session.label }),
    details: () => (
      <For each={jobs}>
        {(job) => (
          <label class="row">
            <input
              type="checkbox"
              checked={selected().has(job.id)}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setSelected((previous) => {
                  const next = new Set(previous);
                  if (checked) {
                    next.add(job.id);
                  } else {
                    next.delete(job.id);
                  }
                  return next;
                });
              }}
            />
            {label(job)}
          </label>
        )}
      </For>
    ),
    confirmLabel: t("sessionsView.resumeAction"),
    cancelLabel: t("sessionsView.resumeCancel"),
    canConfirm: () => selected().size > 0,
    signal: scope.signal,
    danger: false,
  });
  if (!confirmed || !isCurrent()) {
    return;
  }
  const selection = untrack(selected);
  const chosen = jobs.filter((job) => selection.has(job.id));
  const pending = new Set(chosen);
  type Outcome = "resumeSkipped" | "resumeEnabled" | "resumePaused" | "resumeSucceeded";
  const results = new Map<CronJob, Outcome>();
  const record = (job: CronJob, message: Outcome) => {
    results.set(job, message);
    pending.delete(job);
  };
  const stillRestored = async () => {
    const result = await scope.client.request<SessionsListResult>(
      "sessions.list",
      { search: session.sessionId, agentId, archived: false, limit: 10 },
      { signal: scope.signal },
    );
    return result.sessions.some(
      (row) => row.key === sessionKey && row.sessionId === session.sessionId && !row.archived,
    );
  };
  const inspect = async () => {
    const latest = await read("all").catch(() => null);
    if (!latest || !isCurrent()) {
      return false;
    }
    const byId = new Map(latest.map((job) => [job.id, job]));
    for (const job of pending) {
      const current = byId.get(job.id);
      if (
        !current ||
        current.sessionRelation !== "source" ||
        current.ownerProfileId !== job.ownerProfileId
      ) {
        record(job, "resumeSkipped");
      } else if (current.enabled) {
        record(job, "resumeEnabled");
      } else if (
        !eligible(current) ||
        current.configRevision !== job.configRevision ||
        current.updatedAtMs !== job.updatedAtMs ||
        current.state.lastRunAtMs !== job.state.lastRunAtMs
      ) {
        record(job, "resumeSkipped");
      } else {
        results.set(job, "resumePaused");
      }
    }
    return true;
  };
  while (pending.size && isCurrent()) {
    if (await inspect()) {
      for (const job of pending) {
        if (!isCurrent()) {
          return;
        }
        const restored = await stillRestored().catch(() => undefined);
        if (!isCurrent()) {
          return;
        }
        if (restored === undefined) {
          break;
        }
        if (!restored || !eligible(job)) {
          record(job, "resumeSkipped");
          continue;
        }
        results.delete(job);
        const updated = await patchCronJobDefinition(scope.client, job, { enabled: true }).catch(
          () => null,
        );
        if (updated?.id === job.id && updated.enabled) {
          record(job, "resumeSucceeded");
        }
      }
      if (pending.size && isCurrent()) {
        await inspect();
      }
    }
    if (!isCurrent()) {
      return;
    }
    const summary = chosen
      .map((job) => `${label(job)} — ${t(`sessionsView.${results.get(job) ?? "resumeUnknown"}`)}`)
      .join("\n");
    if (!pending.size) {
      const skipped = chosen.some((job) => results.get(job) === "resumeSkipped");
      showToast({
        severity: skipped ? "warning" : "success",
        message: chosen.length === 1 && skipped ? t("sessionsView.resumeChanged") : summary,
      });
      return;
    }
    if (
      !(await showConfirmDialog({
        title: t("sessionsView.resumeResults"),
        message: summary,
        confirmLabel: t("sessionsView.resumeRetry"),
        cancelLabel: t("common.close"),
        danger: false,
        signal: scope.signal,
      }))
    ) {
      return;
    }
  }
}
