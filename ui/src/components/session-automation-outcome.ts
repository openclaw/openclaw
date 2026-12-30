import type { SessionsPatchResult } from "../api/types.ts";
import { t } from "../i18n/index.ts";
import { registerSessionOrganizationSharedEnglish } from "../i18n/locales/en-session-organization-shared.ts";
import { showToast } from "../lib/toast.ts";

registerSessionOrganizationSharedEnglish();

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
