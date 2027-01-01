import { Show } from "solid-js";
import type { CronJob } from "../../api/types.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { cronLostAccess, resolveCronTakeover } from "../../lib/cron/human-owner.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { CronProps } from "./view-types.ts";

registerCronEnglish();

function OwnerAction(props: {
  id: string;
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      class="btn btn--sm"
      data-test-id={props.id}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >
      {props.label}
    </button>
  );
}

export function OwnerDetails(props: CronProps & { job: CronJob }) {
  const owner = () => props.ownerOptions?.find(({ value }) => value === props.job.ownerProfileId);
  const name = () =>
    owner()?.label ??
    (cronLostAccess(props.job) !== "removed" && props.job.ownerProfileId
      ? props.job.ownerProfileId
      : t("cron.form.ownerUnassigned"));
  const pending = () => props.job.pendingOwnerProfileId;
  const lost = () => {
    const reason = cronLostAccess(props.job);
    if (reason) {
      return t(`cron.owner.${reason}`, { name: name() });
    }
    const error = props.job.enabled ? undefined : props.job.state.lastError;
    return error?.includes("take it over") ? formatUiExternalText(error) : undefined;
  };
  const takeover = () => props.gateway && resolveCronTakeover(props.gateway, props.job);
  const disabled = () => props.busy || !props.connected;
  return (
    <>
      <Show when={pending()}>
        {(id) => (
          <div class="cron-detail-description" data-test-id="cron-transfer-pending">
            {t(
              props.job.transferBlockedBySuspension
                ? "cron.form.transferSuspended"
                : "cron.form.transferOffered",
              { name: props.ownerOptions?.find(({ value }) => value === id())?.label ?? id() },
            )}{" "}
            {props.job.transferBlockedBySuspension ? (
              <OwnerAction
                id="cron-review-paused"
                label={t("cron.owner.reviewPaused")}
                onClick={() => props.onReviewPaused()}
              />
            ) : props.onAcceptTransfer ? (
              <OwnerAction
                id="cron-accept-transfer"
                label={t(
                  id() === props.gateway?.snapshot.selfUser?.id
                    ? "cron.form.acceptTransfer"
                    : "cron.form.cancelTransfer",
                )}
                disabled={disabled()}
                onClick={() => props.onAcceptTransfer?.(props.job)}
              />
            ) : undefined}
          </div>
        )}
      </Show>
      <Show when={lost()}>
        {(reason) => (
          <div class="cron-detail-description" role="status" data-test-id="cron-lost-access">
            {reason()}
          </div>
        )}
      </Show>
      <Show
        when={
          takeover() ||
          props.job.transferBlockedBySuspension ||
          (props.ownerOptions?.length ?? 0) > 1
        }
      >
        <div class="cron-detail-description" data-test-id="cron-owner">
          {t("cron.owner.line", { name: name() })}{" "}
          {takeover() === "ready" ? (
            <OwnerAction
              id="cron-take-over"
              label={t("cron.owner.takeOver")}
              disabled={disabled()}
              onClick={() => void props.onTakeOver(props.job)}
            />
          ) : props.job.transferBlockedBySuspension && !pending() ? (
            <OwnerAction
              id="cron-review-paused"
              label={t("cron.owner.reviewPaused")}
              onClick={() => props.onReviewPaused()}
            />
          ) : takeover() ? (
            `· ${t(`cron.owner.${takeover()}`)}`
          ) : !props.canManage && owner()?.email ? (
            <a class="btn btn--sm" href={`mailto:${owner()?.email}`}>
              {t("cron.owner.contact", { name: name() })}
            </a>
          ) : undefined}
        </div>
      </Show>
    </>
  );
}
