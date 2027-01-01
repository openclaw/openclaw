import type { CronJob } from "../api/types.ts";
import { readGatewayOperatorAccess } from "../app/operator-access.ts";
import { t } from "../i18n/index.ts";
import { registerSessionAutomationEnglish } from "../i18n/locales/en-session-automation.ts";
import { registerSessionOrganizationEnglish } from "../i18n/locales/en-session-organization.ts";
import { canManageCronJob } from "../lib/cron/human-owner.ts";
import { canCallGatewayMethod, isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import { listen } from "../lib/reactive/listener.ts";
import { showToast } from "../lib/toast.ts";
import {
  showConfirmChoiceDialog,
  showConfirmDialog,
  type ConfirmDialogOptions,
} from "./confirm-dialog.ts";
import {
  deleteAutomationDetails,
  logBoundAutomationConfirm,
} from "./session-automation-confirm.tsx";
import { pauseAutomation } from "./session-automation-outcome.ts";
import {
  readSessionAutomations,
  type SessionAutomationScope as Scope,
  type SessionAutomationTarget as Target,
} from "./session-automation-read.ts";

registerSessionOrganizationEnglish();
registerSessionAutomationEnglish();

export async function confirmAutomationDelete(
  scope: Scope,
  targets: readonly Target[],
  prompt: Pick<ConfirmDialogOptions, "title" | "message" | "skipPreference">,
  isCurrent: () => boolean,
  stillSelected?: () => boolean,
): Promise<boolean | undefined> {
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
  if (!pause.every(canPause)) {
    const names = jobs.map((job) => job.displayName ?? job.name).join("\n");
    return stop(t("sessionsView.deleteAutomationDenied") + "\n\n" + names);
  }
  const notice = { action: "delete" as const, automationCount: jobs.length };
  logBoundAutomationConfirm(notice, "shown");
  const choice = await showConfirmChoiceDialog({
    ...options,
    skipPreference: undefined,
    details: deleteAutomationDetails(jobs, needsRetirement?.retirementRetentionMs),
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
  let lost = false;
  const unwatch =
    scope.signal &&
    listen(scope.signal, "abort", () => {
      const { client, phase } = scope.gateway.snapshot;
      lost = client === scope.client && phase !== "connected";
    });
  const pauseReviewed = async () => {
    const done: string[] = [];
    for (const job of pause) {
      const name = job.displayName ?? job.name;
      if (canPause(job) && (await pauseAutomation(scope.client, job, reviewCurrent))) {
        done.push(`“${name}”`);
        continue;
      }
      const unpaused = t("sessionsView.deleteAutomationUnpaused", { name });
      return (
        reviewCurrent() &&
        (await showConfirmDialog({
          title: t("sessionsView.deleteAutomationStopped"),
          message: done.length
            ? `${unpaused} ${t("sessionsView.deleteAutomationPaused", { names: done.join(", ") })}`
            : unpaused,
          confirmLabel: t("sessionsView.automationsTryAgain"),
          signal: scope.signal,
        })) &&
        reviewCurrent() &&
        confirmAutomationDelete(scope, targets, prompt, isCurrent, stillSelected)
      );
    }
    return reviewCurrent();
  };
  const paused = await pauseReviewed().finally(unwatch);
  if (lost) {
    const message = targets.length === 1 ? "deleteAutomationLost" : "deleteAutomationsLost";
    showToast({ severity: "warning", message: t(`sessionsView.${message}`), durationMs: null });
  }
  return lost ? undefined : paused;
}
