import type { SessionsPatchResult } from "../api/types.ts";
import { t } from "../i18n/index.ts";
import { registerSessionAutomationEnglish } from "../i18n/locales/en-session-automation.ts";
import { showToast } from "../lib/toast.ts";
import type { SidebarSessionMutationScope } from "./app-sidebar-session-types.ts";
import type { SessionAutomationScope, SessionAutomationTarget } from "./session-automation-read.ts";
import type { SessionActionHost, SessionActionRow } from "./session-organizer-batch-mutations.ts";

registerSessionAutomationEnglish();

export function notifyArchiveOutcome(
  result: SessionsPatchResult["automationPause"],
  hasAutomation?: boolean,
) {
  if (result?.status === "completed" || (!result && !hasAutomation)) {
    return;
  }
  const parts: string[] = [];
  if (result?.reason === "requires-admin") {
    parts.push(t("sessionsView.archiveAutomationSkipped"));
  } else if (result?.reason === "update" || result?.reason === "changed") {
    const { paused, skipped } = result;
    const failures = result.reason === "update" ? result.failures : undefined;
    if (failures?.enabled) {
      parts.push(
        failures.enabled === 1
          ? t("sessionsView.archiveAutomationEnabledOne")
          : t("sessionsView.archiveAutomationEnabledMany", { count: String(failures.enabled) }),
      );
    }
    if (failures?.unknown) {
      parts.push(
        failures.unknown === 1
          ? t("sessionsView.archiveAutomationUnknownOne")
          : t("sessionsView.archiveAutomationUnknownMany", { count: String(failures.unknown) }),
      );
    }
    if (skipped) {
      parts.push(
        skipped === 1
          ? t("sessionsView.archiveAutomationChangedOne")
          : t("sessionsView.archiveAutomationChangedMany", { count: String(skipped) }),
      );
    }
    if (failures?.disabled) {
      parts.push(
        failures.disabled === 1
          ? t("sessionsView.archiveAutomationDisabledOne")
          : t("sessionsView.archiveAutomationDisabledMany", { count: String(failures.disabled) }),
      );
    }
    if (result.retired) {
      parts.push(t("sessionsView.archiveAutomationRetired", { count: String(result.retired) }));
    }
    if (paused) {
      parts.push(t("sessionsView.archiveAutomationPaused", { count: String(paused) }));
    }
    parts.push(t("sessionsView.archiveAutomationCheck"));
  } else {
    parts.push(t("sessionsView.archiveAutomationUnknown"));
  }
  const message = parts.join(" ");
  showToast({ severity: "warning", message, durationMs: null });
}
export function notifySessionAutomationChange(
  host: SessionActionHost,
  scope: SidebarSessionMutationScope,
  session: SessionActionRow,
  archived: boolean,
  result: SessionsPatchResult,
) {
  if (archived) {
    if (result.automationPause || session.hasAutomation) {
      notifyArchiveOutcome(result.automationPause, session.hasAutomation);
    }
    return;
  }
  notifyConfirmedRestore(scope, session, result, () =>
    host.sessionData.isSessionMutationScopeCurrent(scope),
  );
}

type RestoreTarget = SessionAutomationTarget & { label: string };
export function notifyConfirmedRestore(
  scope: SessionAutomationScope,
  session: RestoreTarget,
  result: SessionsPatchResult,
  current: () => boolean,
) {
  if (
    !current() ||
    !session.sessionId ||
    result.entry?.sessionId !== session.sessionId ||
    result.entry.archivedAt ||
    result.key !== session.key
  ) {
    return;
  }
  offerAutomationReview(scope, session, current);
}

export function offerAutomationReview(
  scope: SessionAutomationScope,
  session: RestoreTarget,
  current: () => boolean,
) {
  const isCurrent = () =>
    !scope.signal?.aborted && current() && scope.gateway.snapshot.client === scope.client;
  showToast({
    severity: "success",
    message: t("sessionsView.restoredReview", { session: session.label }),
    signal: scope.signal,
    actionLabel: t("sessionsView.restoredReviewAction"),
    onAction: () => {
      if (isCurrent()) {
        void import("./session-automation-resume.runtime.tsx")
          .then(({ reviewPausedAutomations }) => reviewPausedAutomations(scope, session, isCurrent))
          .catch(() => {
            if (isCurrent()) {
              showToast({ severity: "warning", message: t("sessionsView.resumeFailed") });
            }
          });
      }
    },
  });
}
