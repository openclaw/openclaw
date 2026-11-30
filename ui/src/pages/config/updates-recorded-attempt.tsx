import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { action, createOptimistic, For, Show } from "solid-js";
import { sanitizeTerminalText } from "../../../../packages/terminal-core/src/safe-text.js";
import { projectUpdateRunHistory } from "../../../../src/infra/update-run-history-projection.ts";
import {
  isAcknowledgedAbandonedUpdateRun,
  isUpdateRepairRun,
} from "../../../../src/infra/update-run-record.ts";
import {
  classifyUpdateOutcome,
  isReportableUpdateRun,
} from "../../../../src/shared/update-outcome-classification.ts";
import type { UpdateFailureReportNotice } from "../../app/overlays-types.ts";
import { SettingsRow, SettingsSection } from "../../components/solid/settings-ui.tsx";
import { UpdateRunView } from "../../components/update-run-view.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { registerUpdateActionsEnglish } from "../../i18n/locales/en-update-actions.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import type { UpdatesCommandPresentation, UpdatesViewProps } from "./updates-types.ts";

registerEnglishCatalog(registerUpdateActionsEnglish);
registerEnglishCatalog(registerSettingsEnglish);

export function RecordedAttempt(
  props: UpdatesViewProps & { confirming: boolean; checking: boolean },
) {
  const [reporting, setReporting] = createOptimistic(false);
  const presentReport = action(function* (
    view: UpdatesCommandPresentation,
    pending: Promise<void>,
  ) {
    if (view.isCurrent()) {
      setReporting(true);
    }
    yield Promise.race([pending, view.retired]);
  });
  const reportFailure = async (attemptId: string) => {
    const view = props.captureCommandPresentation();
    const pending = props.onReportFailure(attemptId);
    await Promise.resolve();
    return presentReport(view, pending);
  };
  const run = () => props.update.updateRun;
  const serving = () =>
    props.connected ? { version: props.gatewayVersion, buildId: props.gatewayBuildId } : undefined;
  const earlierSuccessHeadline = () => {
    const currentRun = run();
    const live = serving();
    if (
      currentRun?.status !== "succeeded" ||
      currentRun.verification.serviceRunning !== true ||
      !live ||
      isUpdateRepairRun(currentRun)
    ) {
      return null;
    }
    // Compare the recorded serving process, independent of the package installed at the time.
    for (const [kind, recordedValue, liveValue] of [
      ["version", currentRun.verification.runningVersion, live.version],
      ["build", currentRun.verification.runningBuildId, live.buildId],
    ] as const) {
      const recorded = normalizeOptionalString(recordedValue);
      const current = normalizeOptionalString(liveValue);
      if (recorded && current && recorded !== current) {
        return t(`updates.page.earlierSuccess.${kind}`, {
          recorded: sanitizeTerminalText(recorded).slice(0, 240),
          current: sanitizeTerminalText(current).slice(0, 240),
        });
      }
    }
    return null;
  };
  const failed = () => {
    const currentRun = run();
    return currentRun
      ? !projectUpdateRunHistory(currentRun, serving()) &&
          !isAcknowledgedAbandonedUpdateRun(currentRun) &&
          isReportableUpdateRun(currentRun)
      : !props.update.recordedUpdateAttempt ||
          classifyUpdateOutcome(props.update.recordedUpdateAttempt) !== "noop";
  };
  const retryDisabledReason = () => {
    if (!props.connected || !props.canAdmin || !props.canUpdate) {
      return !props.canAdmin
        ? t("updates.adminRequiredTooltip")
        : t(props.connected ? "updates.page.statusUnavailable" : "updates.dialog.reconnecting");
    }
    if (props.confirming) {
      return t("updates.reviewUpdate");
    }
    if (props.updateBusy) {
      return t("updates.sidebar.updating");
    }
    return props.update.updateStatusRefreshing ? t("updates.page.checking") : null;
  };
  return (
    <Show when={run() || props.update.updateStatusBanner}>
      <SettingsSection title={t("updates.page.latestAttempt")}>
        <Show
          when={run()}
          fallback={
            <Show
              when={
                props.update.updateStatusBanner &&
                !props.updateBusy &&
                (props.update.updateStatusRefreshing || props.update.updateStatusCheckBanner)
              }
            >
              <SettingsRow
                info
                title={t("updates.page.failedStep")}
                description={props.update.updateStatusBanner?.text}
              />
            </Show>
          }
        >
          <div class="settings-row settings-row--stacked" data-settings-info>
            <UpdateRunView
              run={run()}
              connected={props.connected}
              serving={serving()}
              earlierSuccessHeadline={earlierSuccessHeadline()}
            />
          </div>
        </Show>
        <Show when={failed() || props.update.updateStatusBanner?.source === "read"}>
          <SettingsRow
            info
            title={t("updates.page.recoveryActions")}
            stackedOnNarrow
            control={
              <div class="updates-status-control updates-recovery-actions">
                <button
                  class="btn btn--sm"
                  type="button"
                  title={props.canCheckStatus ? "" : t("updates.adminRequiredTooltip")}
                  disabled={
                    !props.canCheckStatus ||
                    props.updateBusy ||
                    props.update.updateStatusRefreshing ||
                    props.checking
                  }
                  onClick={() => void props.onCheckStatus()}
                >
                  {t("updates.page.checkStatus")}
                </button>
                <Show when={props.update.diagnosableUpdateFailureId}>
                  <button
                    class="btn btn--sm"
                    type="button"
                    title={props.canDiagnose ? "" : t("updates.adminRequiredTooltip")}
                    disabled={
                      reporting() ||
                      !props.canDiagnose ||
                      props.updateBusy ||
                      props.update.updateStatusRefreshing ||
                      props.update.updateFailureReportBusy
                    }
                    onClick={() =>
                      props.onDiagnoseFailure(props.update.diagnosableUpdateFailureId!)
                    }
                  >
                    {t("updates.page.diagnoseFailure")}
                  </button>
                </Show>
                <Show when={failed()}>
                  <button
                    class="btn btn--sm primary"
                    type="button"
                    title={retryDisabledReason() ?? ""}
                    disabled={retryDisabledReason() !== null}
                    onClick={() => void props.onUpdateNow()}
                  >
                    {t("updates.page.retryUpdate")}
                  </button>
                </Show>
                <Show when={failed() && props.update.reportableUpdateFailureId}>
                  <button
                    class="btn btn--sm"
                    type="button"
                    title={props.canReport ? "" : t("updates.page.reportOwnerRequired")}
                    disabled={
                      reporting() ||
                      !props.canReport ||
                      props.updateBusy ||
                      props.update.updateStatusRefreshing ||
                      props.update.updateFailureReportBusy
                    }
                    onClick={() => void reportFailure(props.update.reportableUpdateFailureId!)}
                  >
                    {reporting() || props.update.updateFailureReportBusy
                      ? t("updates.page.reportSubmitting")
                      : t("updates.page.reportFailure")}
                  </button>
                </Show>
              </div>
            }
          />
          <Show
            when={
              failed() &&
              run()?.target.installationMethod !== "ocm" &&
              !(
                run()?.verification.rollbackOutcome?.status === "succeeded" &&
                run()?.verification.serviceRunning &&
                run()?.verification.coreReady
              )
            }
          >
            <SettingsRow
              info
              title={t("updates.page.cliFallback")}
              description={t("updates.triage.hostHint")}
              stacked
              control={
                <details class="updates-attempt-details">
                  <summary>{t("updates.page.showCliFallback")}</summary>
                  <pre>
                    <code>openclaw triage</code>
                  </pre>
                </details>
              }
            />
          </Show>
        </Show>
        <Show when={props.update.updateFailureReportNotice}>
          {(notice) => <UpdateFailureReportNoticeView notice={notice()} />}
        </Show>
      </SettingsSection>
    </Show>
  );
}

function UpdateFailureReportNoticeView(props: { notice: UpdateFailureReportNotice }) {
  const result = () => props.notice.result;
  const label = () =>
    t(
      {
        created: "updates.page.reportCreated",
        fallback: "updates.page.reportFallback",
        pending: "updates.page.reportPending",
        retryable: "updates.page.reportRetryable",
        duplicate: "updates.page.reportDuplicate",
        error: "updates.page.reportError",
      }[result().status],
    );
  const links = () => {
    const value = result();
    return [
      { href: "url" in value ? value.url : null, labelKey: "updates.page.openIssue" },
      {
        href: "fallbackUrl" in value ? value.fallbackUrl : null,
        labelKey: "updates.page.openPrefilledIssue",
      },
    ];
  };
  const message = () => {
    const value = result();
    return "message" in value ? value.message : null;
  };
  return (
    <SettingsRow
      info
      title={t("updates.page.reportResult")}
      stacked
      control={
        <div class="updates-attempt-details" role="status">
          <div>{label()}</div>
          <For each={links()} keyed={(link) => link.labelKey}>
            {(link) => (
              <Show when={link().href}>
                {(href) => (
                  <div>
                    <a href={href()} target="_blank" rel="noreferrer">
                      {t(link().labelKey)}
                    </a>
                  </div>
                )}
              </Show>
            )}
          </For>
          <Show when={message()}>{(text) => <div>{text()}</div>}</Show>
        </div>
      }
    />
  );
}
