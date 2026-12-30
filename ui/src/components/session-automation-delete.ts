import type { CronJob } from "../api/types.ts";
import { readGatewayOperatorAccess } from "../app/operator-access.ts";
import { t } from "../i18n/index.ts";
import { registerSessionAutomationEnglish } from "../i18n/locales/en-session-automation.ts";
import { registerSessionOrganizationEnglish } from "../i18n/locales/en-session-organization.ts";
import { canManageCronJob } from "../lib/cron/human-owner.ts";
import { patchCronJobDefinition } from "../lib/cron/job-definition.ts";
import { recoveryPeriod } from "../lib/format-duration.ts";
import { canCallGatewayMethod, isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import {
  showConfirmChoiceDialog,
  showConfirmDialog,
  type ConfirmDialogOptions,
} from "./confirm-dialog.ts";
import { logBoundAutomationConfirm } from "./session-automation-confirm.tsx";
import {
  readSessionAutomations,
  type SessionAutomationScope as Scope,
  type SessionAutomationTarget as Target,
} from "./session-automation-read.ts";

registerSessionOrganizationEnglish();
registerSessionAutomationEnglish();

function confirmedPause(updated: { id?: string; enabled?: boolean } | null, id: string) {
  return updated?.id === id && updated.enabled === false;
}

export async function confirmAutomationDelete(
  scope: Scope,
  targets: readonly Target[],
  prompt: Pick<ConfirmDialogOptions, "title" | "message" | "skipPreference">,
  isCurrent: () => boolean,
  stillSelected?: () => boolean,
): Promise<boolean> {
  const current = () =>
    !scope.signal?.aborted && isCurrent() && scope.gateway.snapshot.client === scope.client;
  const manage = () => {
    if (current()) {
      scope.context.navigate("cron");
    }
    return false;
  };
  const stop = async (message: string) => {
    if (
      current() &&
      (await showConfirmDialog({
        title: t("sessionsView.deleteAutomationStopped"),
        message,
        confirmLabel: t("sessionsView.manageAutomations"),
        signal: scope.signal,
      }))
    ) {
      return manage();
    }
    return false;
  };
  const options = {
    ...prompt,
    danger: true,
    signal: scope.signal,
    confirmLabel: t("common.delete"),
  };
  if (
    scope.gateway.snapshot.phase !== "connected" ||
    isGatewayMethodAdvertised(scope.gateway.snapshot, "cron.list") === false
  ) {
    return targets.some((target) => target.hasAutomation)
      ? stop(t("sessionsView.deleteAutomationUnavailable"))
      : showConfirmDialog(options);
  }
  const read = async () =>
    canCallGatewayMethod(scope.gateway.snapshot, "cron.list", "operator.read", {
      requireAdvertisement: false,
    })
      ? readSessionAutomations(scope, targets, current, "all").catch(() => null)
      : null;
  const jobs = await read();
  if (!current()) {
    return false;
  }
  if (!jobs) {
    return stop(t("sessionsView.deleteAutomationUnavailable"));
  }
  const verifyReview = async () => {
    const latest = await read();
    if (!current()) {
      return false;
    }
    if (!latest) {
      return stop(t("sessionsView.deleteAutomationUnavailable"));
    }
    const byId = new Map(latest.map((job) => [job.id, job]));
    if (
      jobs.length !== byId.size ||
      jobs.some((job) => {
        const next = byId.get(job.id);
        return (
          !next ||
          next.configRevision !== job.configRevision ||
          next.ownerProfileId !== job.ownerProfileId ||
          next.updatedAtMs !== job.updatedAtMs ||
          next.enabled !== job.enabled ||
          next.state?.retiredAtMs !== job.state?.retiredAtMs ||
          next.retirementRetentionMs !== job.retirementRetentionMs ||
          next.lifetime !== job.lifetime ||
          next.sessionRelation !== job.sessionRelation ||
          next.canManage !== job.canManage
        );
      })
    ) {
      return stop(t("sessionsView.deleteAutomationChanged"));
    }
    return true;
  };
  if (!jobs.length) {
    return (await showConfirmDialog(options)) && current() && verifyReview();
  }
  const reviewCurrent = () => current() && (stillSelected?.() ?? true);
  if (!reviewCurrent()) {
    return false;
  }
  const canRetire = () => readGatewayOperatorAccess(scope.gateway.snapshot).canAdmin;
  const needsRetirement = jobs.find(
    (job) =>
      job.sessionRelation === "source" &&
      job.lifetime === "temporary" &&
      job.state?.retiredAtMs === undefined,
  );
  if (needsRetirement && !canRetire()) {
    return stop(t("sessionsView.deleteAutomationAdmin"));
  }
  const lasting = jobs.filter(
    (job) => job.sessionRelation === "source" && job.lifetime !== "temporary",
  );
  const pause = lasting.filter((job) => job.enabled);
  const canPause = (job: CronJob) =>
    job.configRevision &&
    canCallGatewayMethod(scope.gateway.snapshot, "cron.update", "operator.write", {
      requireAdvertisement: false,
    }) &&
    canManageCronJob(scope.gateway, job);
  const summary = jobs
    .map((job) => {
      const status =
        job.sessionRelation === "target"
          ? "sessionsView.deleteAutomationTarget"
          : job.sessionRelation !== "source"
            ? "sessionsView.deleteAutomationUnknown"
            : job.state?.retiredAtMs !== undefined
              ? "sessionsView.deleteAutomationRetired"
              : job.lifetime === "temporary"
                ? "sessionsView.deleteAutomationRetire"
                : job.enabled
                  ? "sessionsView.deleteAutomationPause"
                  : "sessionsView.deleteAutomationKeep";
      return t(status, { name: job.displayName ?? job.name });
    })
    .join("\n");
  if (!pause.every(canPause)) {
    return stop(t("sessionsView.deleteAutomationDenied") + "\n\n" + summary);
  }
  const notice = { action: "delete" as const, automationCount: jobs.length };
  logBoundAutomationConfirm(notice, "shown");
  const choice = await showConfirmChoiceDialog({
    ...options,
    skipPreference: undefined,
    message: [
      prompt.message,
      summary,
      ...(needsRetirement?.retirementRetentionMs
        ? [
            t("sessionsView.deleteAutomationRetention", {
              period: recoveryPeriod(needsRetirement.retirementRetentionMs),
            }),
          ]
        : []),
      t("sessionsView.deleteAutomationCopies"),
      ...(pause.length ? [t("sessionsView.deleteAutomationKeepPaused")] : []),
    ].join("\n\n"),
    confirmLabel: t(targets.length === 1 ? "sessionsView.deleteChat" : "sessionsView.deleteChats"),
    alternativeLabel: t("sessionsView.manageAutomations"),
    groupChoicesOnMobile: true,
  });
  logBoundAutomationConfirm(notice, choice === "confirm" ? "confirmed" : "cancelled");
  if (choice === "alternative") {
    return manage();
  }
  if (choice !== "confirm" || !reviewCurrent() || !(await verifyReview()) || !reviewCurrent()) {
    return false;
  }
  if (needsRetirement && !canRetire()) {
    return stop(t("sessionsView.deleteAutomationAdmin"));
  }
  let paused = 0;
  for (const job of pause) {
    if (!reviewCurrent()) {
      return false;
    }
    const updated = canPause(job)
      ? await patchCronJobDefinition(scope.client, job, { enabled: false }).catch(() => null)
      : null;
    if (confirmedPause(updated, job.id)) {
      paused++;
      continue;
    }
    return stop(
      t("sessionsView.deleteAutomationPartial", {
        count: String(paused),
        name: job.displayName ?? job.name,
      }),
    );
  }
  return reviewCurrent();
}
