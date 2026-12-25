import { createMemo, Show } from "solid-js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { CronJob } from "../../api/types.ts";
import { highlightCodeHtml } from "../../components/markdown-code-blocks.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SanitizedHtml } from "../../components/solid/sanitized-html.tsx";
import { SettingsPage } from "../../components/solid/settings-ui.tsx";
import { registerPreferencesEnglish } from "../../i18n/locales/en-preferences.ts";
import { isCronJobRunning, resolveCronJobAttention } from "../../lib/cron-status.ts";
import { jobToForm } from "../../lib/cron/form.ts";
import { canExecuteCronJob } from "../../lib/cron/human-owner.ts";
import { formatCronCadence } from "../../lib/presenter.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createMediaQuery } from "../../lib/reactive/platform.ts";
import { failedRunId } from "./route-model.ts";
import { AttentionDetails } from "./view-attention.tsx";
import {
  AdminRequired,
  BackRow,
  ErrorBanner,
  EnabledSwitch,
  JobMenu,
  NoticeBanner,
} from "./view-controls.tsx";
import { Editor, EditorActions } from "./view-editor.tsx";
import {
  describeEditedOneShotStatus,
  describeJobNextRun,
  describeJobSchedule,
  describeScriptCopy,
  TriggerIndicator,
} from "./view-job-status.tsx";
import { RunHistory } from "./view-runs.tsx";
import { CronSuggestionLists } from "./view-suggestions.tsx";
import type { CronProps, CronPanelMode } from "./view-types.ts";

registerEnglishCatalog(registerPreferencesEnglish);

export function DetailView(
  props: CronProps & {
    mode: CronPanelMode;
  },
) {
  const phoneLayout = createMediaQuery("(max-width: 640px)");
  const selectedJob = createMemo(
    () =>
      props.mode === "job" ? (props.transferConflict ?? props.editingJob ?? undefined) : undefined,
    { equals: false },
  );
  const editing = () => props.mode !== "job" || props.detailTab !== "history";
  const attentionJob = () => {
    const job = selectedJob();
    return job && resolveCronJobAttention(job) ? { job } : undefined;
  };
  const historyEmptyHint = () => {
    const job = selectedJob();
    return props.canManage &&
      job?.payloadSource?.kind === "scriptCopy" &&
      job.payloadSource.runAsProfileId &&
      !job.enabled &&
      job.state.lastRunAtMs === undefined
      ? t("cron.runs.turnOnCopy")
      : undefined;
  };
  const conditionActivity = () => {
    const job = selectedJob();
    return job?.trigger
      ? {
          checkCount: job.state?.triggerEvalCount ?? 0,
          lastCheckedAtMs: job.state?.lastTriggerEvalAtMs,
          lastFiredAtMs: job.state?.lastTriggerFireAtMs,
        }
      : undefined;
  };
  return (
    <section
      class={["cron-page cron-page--detail", { "cron-page--create": props.mode === "create" }]}
      data-panel-mode={props.mode}
      data-view={editing() ? "edit" : "detail"}
    >
      <SettingsPage>
        <BackRow {...props} />
        <DetailHeader
          {...props}
          mode={props.mode}
          editing={editing()}
          phoneLayout={phoneLayout()}
          selectedJob={selectedJob()}
        />
        <AdminRequired {...props} />
        <ErrorBanner
          error={props.error}
          statusError={props.statusError}
          reads={editing() ? props.reads : undefined}
        />
        <NoticeBanner notice={props.notice} />
        <Show
          when={
            selectedJob()?.reauthorizationRequired &&
            !selectedJob()?.transferBlockedBySuspension &&
            !selectedJob()?.pendingOwnerAuthorization
          }
        >
          <InlineAlert tone="warning">{t("cron.attention.reauthorizationNotice")}</InlineAlert>
        </Show>
        <div id="cron-detail-panel" class="cron-tab-panel">
          {editing() ? (
            <>
              <Editor
                {...props}
                mode={props.mode}
                phoneLayout={phoneLayout()}
                selectedJob={selectedJob()}
              />
              <CronSuggestionLists {...props} />
            </>
          ) : (
            <Show when={selectedJob()}>
              {(job) => (
                <>
                  <SavedPrompt {...props} job={job()} />
                  <Show when={attentionJob()}>
                    {(current) => (
                      <AttentionDetails
                        job={current().job}
                        onReviewRun={(() => {
                          const currentJob = current().job;
                          if (resolveCronJobAttention(currentJob) !== "error") {
                            return undefined;
                          }
                          const runId = failedRunId(currentJob);
                          return runId
                            ? () => props.onRunsFiltersChange({ cronRunsRunId: runId })
                            : undefined;
                        })()}
                      />
                    )}
                  </Show>
                  <RunHistory
                    {...props}
                    job={job()}
                    runsInProgress={
                      isCronJobRunning(job())
                        ? [{ ...job(), runningAtMs: job().state.runningAtMs }]
                        : []
                    }
                    title={t("cron.detail.historyTitle")}
                    emptyHint={historyEmptyHint()}
                    conditionActivity={conditionActivity()}
                  />
                </>
              )}
            </Show>
          )}
        </div>
      </SettingsPage>
    </section>
  );
}
function DetailHeader(
  props: CronProps & {
    mode: CronPanelMode;
    editing: boolean;
    phoneLayout: boolean;
    selectedJob?: CronJob;
  },
) {
  const title = () =>
    props.mode === "job"
      ? props.editing && props.canManage
        ? t("cron.detail.editTitle")
        : (props.selectedJob?.displayName ?? props.selectedJob?.name ?? props.form.name)
      : t("cron.detail.newTitle");
  const reading = () => props.mode === "job" && !props.editing;
  const description = () => (reading() ? props.selectedJob?.description?.trim() : undefined);
  const editStatus = () =>
    props.editing ? describeEditedOneShotStatus(props.selectedJob, props.form) : undefined;
  const subtitle = () => {
    const job = props.selectedJob;
    return reading() && job
      ? `${
          job.schedule.kind === "event" ? describeJobSchedule(job) : formatCronCadence(job)
        } · ${describeJobNextRun(job)}`
      : undefined;
  };
  return (
    <div class="cron-detail-header">
      <div class="cron-detail-header__copy">
        <h1 class="cron-detail-title">{title()}</h1>
        {subtitle() ? (
          <div class="cron-detail-meta">
            <span class="cron-detail-sub">{subtitle()}</span>
            {props.selectedJob?.trigger ? <TriggerIndicator /> : undefined}
          </div>
        ) : undefined}
        {editStatus() ? (
          <div class="cron-detail-runtime" data-test-id="cron-schedule-runtime" role="status">
            {editStatus()}
          </div>
        ) : undefined}
        <Show when={props.selectedJob?.pendingOwnerProfileId}>
          {(pending) => (
            <div class="cron-detail-description" data-test-id="cron-transfer-pending">
              {t(
                props.selectedJob?.transferBlockedBySuspension
                  ? "cron.form.transferSuspended"
                  : pending() !== GATEWAY_OWNER_PROFILE_ID
                    ? "cron.form.transferOffered"
                    : props.sharedOwnerVerificationUnavailable
                      ? "cron.form.sharedTransferUnavailable"
                      : "cron.form.sharedTransferOffered",
                {
                  name: props.ownerOptions?.find((p) => p.value === pending())?.label ?? pending(),
                },
              )}
              <Show when={props.gateway && props.selectedJob && props.onAcceptTransfer}>
                <button
                  type="button"
                  class="btn btn--sm"
                  data-test-id="cron-accept-transfer"
                  disabled={props.busy || !props.connected}
                  onClick={() => props.selectedJob && props.onAcceptTransfer?.(props.selectedJob)}
                >
                  {t(
                    pending() === props.gateway?.snapshot.selfUser?.id
                      ? "cron.form.acceptTransfer"
                      : "cron.form.cancelTransfer",
                  )}
                </button>
              </Show>
            </div>
          )}
        </Show>
        <Show when={props.selectedJob?.pendingOwnerAuthorization}>
          <div class="cron-detail-description" data-test-id="cron-owner-authorization-pending">
            {t(
              props.selectedJob?.pendingOwnerAuthorization?.canAuthorize
                ? "cron.form.pendingOwnerAuthorization"
                : props.selectedJob && !canExecuteCronJob(props.gateway, props.selectedJob)
                  ? "cron.form.pendingOwnerHostAuthorization"
                  : "cron.form.pendingOwnerSignIn",
            )}
            <Show when={props.onAuthorizeOwnerExecution}>
              <button
                type="button"
                class="btn btn--sm"
                data-test-id="cron-authorize-owner-execution"
                disabled={props.busy || !props.connected}
                onClick={() =>
                  props.selectedJob && props.onAuthorizeOwnerExecution?.(props.selectedJob)
                }
              >
                {t("cron.form.authorizeOwnerExecution")}
              </button>
            </Show>
          </div>
        </Show>
        {description() ? (
          <div class="cron-detail-description" data-test-id="cron-detail-description">
            {description()}
          </div>
        ) : undefined}
      </div>
      <Show
        when={
          props.mode === "job" && !(props.editing && props.phoneLayout)
            ? props.selectedJob
            : undefined
        }
        keyed
      >
        {(job) => (
          <div class="cron-detail-actions">
            {props.canManage ? <EnabledSwitch {...props} job={job} /> : undefined}
            {props.editing ? (
              <EditorActions {...props} mode="job" onCancel={() => props.onCancelEdit()} />
            ) : props.canManage && !props.transferConflict ? (
              <>
                <Show
                  when={
                    canExecuteCronJob(props.gateway, job, "run") &&
                    (job.enabled || job.payloadSource?.kind !== "scriptCopy")
                  }
                >
                  <button
                    type="button"
                    class="btn btn--sm cron-run-now"
                    data-test-id="cron-run-now"
                    disabled={props.busy || !props.connected}
                    onClick={() => props.onRun(job)}
                  >
                    <Icon name="play" /> {t("cron.actions.runNow")}
                  </button>
                </Show>
                <JobMenu {...props} job={job} />
              </>
            ) : undefined}
          </div>
        )}
      </Show>
    </div>
  );
}
function SavedPrompt(props: CronProps & { job: CronJob }) {
  const saved = createMemo(() => jobToForm(props.job, props.form));
  const delivery = () => {
    const mode = saved().deliveryMode;
    return mode === "announce"
      ? t("cron.form.announceDefault")
      : mode === "webhook"
        ? t("cron.form.webhookPost")
        : mode === "none"
          ? t("cron.form.noneInternal")
          : undefined;
  };
  const facts = () =>
    [
      describeJobSchedule(props.job),
      saved().payloadKind === "agentTurn"
        ? saved().payloadModel || t("quickSettings.model.default")
        : undefined,
      delivery(),
    ].filter(Boolean);
  return (
    <div class="cron-prompt" data-test-id="cron-saved-prompt">
      <div class="cron-prompt__sheet">
        {saved().payloadLocked ? (
          <pre class="code-block cron-payload-code cron-payload-code--saved" tabindex="0">
            <SanitizedHtml
              tag="code"
              class="hljs"
              html={highlightCodeHtml(
                saved().payloadText,
                saved().payloadKind === "script" ? "javascript" : "bash",
              )}
            />
          </pre>
        ) : (
          <div
            class="cron-prompt__saved-text"
            tabindex="0"
            role="region"
            aria-label={t("cron.form.promptPreview")}
          >
            {saved().payloadText}
          </div>
        )}
        <Show when={describeScriptCopy(props.job, props.ownerOptions)}>
          {(note) => <div class="cron-help cron-prompt__note">{note()}</div>}
        </Show>
      </div>
      <div class="cron-prompt__tray">
        <div class="cron-prompt__controls">
          <span class="cron-prompt__clock" aria-hidden="true">
            <Icon name="clock" />
          </span>
          <span class="cron-prompt__facts">{facts().join(" · ")}</span>
          <button
            type="button"
            class="btn btn--sm cron-prompt__edit"
            data-test-id="cron-edit"
            onClick={() => props.onOpenJobSettings(props.job)}
          >
            <Icon name={props.canManage ? "pencil" : "settings"} />{" "}
            {t(props.canManage ? "cron.detail.edit" : "cron.detail.settingsTab")}
          </button>
        </div>
      </div>
    </div>
  );
}
