import { createMemo, createUniqueId, Errored, Loading, Show } from "solid-js";
import type { CronJob } from "../../api/types.ts";
import { iconButtonClass, ROW_GLYPH_STROKE } from "../../components/solid/icon-button.tsx";
import { Icon, sessionIcon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { Menu } from "../../components/solid/menu.tsx";
import { Switch } from "../../components/solid/switch.tsx";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { canExecuteCronJob } from "../../lib/cron/human-owner.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { CronJobActionProps, CronProps } from "./view-types.ts";

registerCronEnglish();
export function ErrorBanner(props: Pick<CronProps, "error" | "statusError" | "reads">) {
  const modelRequest = createMemo(() => props.reads?.modelRequest());
  return (
    <>
      <Show when={props.statusError}>
        {(message) => <InlineAlert tone="danger">{message()}</InlineAlert>}
      </Show>
      {props.error ? (
        <InlineAlert tone="danger">{props.error}</InlineAlert>
      ) : props.reads ? (
        <Loading on={modelRequest()}>
          <Errored
            fallback={(error) => <InlineAlert tone="danger">{formatUiError(error())}</InlineAlert>}
          >
            {props.reads.models()}
          </Errored>
        </Loading>
      ) : undefined}
    </>
  );
}
export function NoticeBanner(props: { notice: string | null }) {
  return (
    <>
      {props.notice ? (
        <div class="callout" role="status">
          {props.notice}
        </div>
      ) : undefined}
    </>
  );
}
export function BackRow(
  props: Pick<CronProps, "listsJobs" | "busy" | "toggleSavingJobId" | "onClosePanel">,
) {
  return (
    <Show when={props.listsJobs}>
      <div class="cron-back-row">
        <button
          type="button"
          class="cron-back"
          data-test-id="cron-back"
          disabled={props.busy && !props.toggleSavingJobId}
          onClick={() => props.onClosePanel()}
        >
          <Icon name="arrowLeft" /> {t("cron.detail.back")}
        </button>
      </div>
    </Show>
  );
}
export function AdminRequired(props: CronProps) {
  return (
    <>
      {props.canManage ? undefined : (
        <div class="cron-admin-note" role="note">
          <span aria-hidden="true">
            <Icon name="lock" />
          </span>
          <span>{t("cron.adminRequired")}</span>
        </div>
      )}
    </>
  );
}
export function JobMenu(props: CronJobActionProps & { job: CronJob }) {
  const id = createUniqueId();
  const displayName = () => props.job.displayName ?? props.job.name;
  return (
    <Menu
      lazy
      id={id}
      label={t("cron.actions.moreJob", { name: displayName() })}
      class="cron-job-menu"
      triggerClass={[iconButtonClass({ size: 28, glyph: "row" }), "cron-job-menu__trigger"]}
      triggerAttributes={{ title: t("cron.actions.moreJob", { name: displayName() }) }}
      trigger={sessionIcon("moreHorizontal", 12, ROW_GLYPH_STROKE)}
      placement="bottom-end"
      items={[
        {
          id: "clone",
          label: t("cron.actions.clone"),
          class: "cron-job-menu__item",
          disabled: props.busy || !(props.canCreate ?? props.canManage),
        },
        ...(props.job.canMakeStandalone && props.job.configRevision && props.onMakeStandalone
          ? [
              {
                id: "standalone",
                label: t("cron.actions.makeStandalone"),
                class: "cron-job-menu__item",
                disabled: props.busy || !props.connected || !props.canManage,
              },
            ]
          : []),
        {
          id: "remove",
          label: t("cron.actions.remove"),
          class: "cron-job-menu__item danger",
          variant: "danger",
          disabled: props.busy || !props.connected || !props.canManage,
        },
      ]}
      onSelect={(item) => {
        if (!props.canManage || (!props.connected && item.id !== "clone")) {
          return;
        }
        switch (item.id) {
          case "clone":
            if (!(props.canCreate ?? props.canManage)) {
              return;
            }
            props.onClone(props.job);
            break;
          case "standalone":
            void props.onMakeStandalone?.(props.job);
            break;
          case "remove":
            void props.onRemove(props.job);
            break;
        }
      }}
    />
  );
}
export function EnabledSwitch(
  props: CronJobActionProps &
    Pick<CronProps, "gateway" | "transferConflict"> & {
      job: CronJob;
      compact?: boolean;
    },
) {
  const canToggle = () =>
    props.canManage &&
    !props.transferConflict &&
    (props.job.enabled || canExecuteCronJob(props.gateway, props.job));
  const stateLabel = () =>
    props.job.state?.autoDisabled
      ? t("cron.detail.autoDisabled")
      : props.job.enabled
        ? t("cron.detail.active")
        : t("cron.detail.paused");
  const actionLabel = () =>
    t(props.job.enabled ? "cron.actions.pauseJob" : "cron.actions.resumeJob", {
      name: props.job.displayName ?? props.job.name,
    });
  return (
    <span
      class="cron-enabled-toggle"
      data-test-id={props.compact ? `cron-row-toggle-${props.job.id}` : "cron-toggle-enabled"}
      title={props.compact ? actionLabel() : undefined}
    >
      <Switch
        checked={props.job.enabled}
        saving={props.toggleSavingJobId === props.job.id}
        disabled={
          !props.connected ||
          !canToggle() ||
          (props.busy && props.toggleSavingJobId !== props.job.id)
        }
        ariaLabel={props.compact ? actionLabel() : stateLabel()}
        onChange={(checked) => {
          if (canToggle()) {
            props.onToggle(props.job, checked);
          }
          return false;
        }}
      />
      {props.compact ? undefined : <span class="cron-detail-sub">{stateLabel()}</span>}
    </span>
  );
}
