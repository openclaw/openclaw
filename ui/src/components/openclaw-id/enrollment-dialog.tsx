import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal, onSettled, Show } from "solid-js";
import "./owner-devices-dialog.css";
import "./reset-dialog.css";
import type { GatewayBrowserClient, GatewayEventListener } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { registerOpenClawIdDialogsEnglish } from "../../i18n/locales/en-openclaw-id-dialogs.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { openClawIdFeatureSignal } from "../../lib/openclaw-id/feature-lifetime.ts";
import { signedMembership } from "../../lib/openclaw-id/signed-membership.ts";
import { openClawIdErrorCode } from "../../lib/openclaw-id/ui-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { withPromiseModalHost } from "../promise-modal-host.ts";

registerEnglishCatalog(registerOpenClawIdDialogsEnglish);
registerEnglishCatalog(registerOpenClawIdEnglish);

type PendingDevice = {
  operationId: string;
  code: string;
  expiresAtMs: number;
  role: "owner" | "member";
  accountId?: string;
};
type EnrollmentView =
  | PendingDevice
  | "common.loading"
  | "openclawId.enrollmentEmpty"
  | "openclawId.enrollmentChanged"
  | "openclawId.enrollmentApproved"
  | "openclawId.enrollmentDenied"
  | "openclawId.enrollmentReadError"
  | "openclawId.enrollmentApprovalError"
  | "openclawId.enrollmentWaitingForDevice"
  | "openclawId.errorApprovalExpired";

export function EnrollmentReview(props: {
  gateway: ApplicationGateway;
  client: GatewayBrowserClient;
  current: () => boolean;
  emptyMessage?: string;
  onRefresh?: () => void;
  onClose?: () => void;
  /** Shows only this request, never another one that is waiting. */
  operationId?: string;
}) {
  let disposed = false;
  /** The Gateway sent this request as live although this device's clock is past its deadline. */
  let clockAhead: string | undefined;
  let changed = false;
  const [view, setView] = createSignal<EnrollmentView>("common.loading");
  const [confirmed, setConfirmed] = createSignal(false);
  const [approveAgain, setApproveAgain] = createSignal<string | null>(null);
  const pending = () => {
    const state = view();
    return typeof state === "object" ? state : null;
  };
  const message = () => {
    const state = view();
    if (state === "openclawId.enrollmentEmpty" && props.emptyMessage) {
      return props.emptyMessage;
    }
    return typeof state === "string" ? t(state) : "";
  };
  const failed = () =>
    view() === "openclawId.enrollmentReadError" || view() === "openclawId.enrollmentApprovalError";

  const expire = () => setView("openclawId.errorApprovalExpired");
  const expiry = createTimeout(expire);
  let active = false;
  const update = async (device?: PendingDevice, deny = false, background = false) => {
    if (active || disposed || !props.current()) {
      return;
    }
    if (device && (device !== pending() || (!deny && !confirmed()))) {
      return;
    }
    const previous = background ? pending() : null;
    if (!previous) {
      expiry.cancel();
    }
    if (device && device.operationId !== clockAhead && device.expiresAtMs <= Date.now()) {
      expire();
      return;
    }
    active = true;
    if (!background) {
      setApproveAgain(null);
    }
    if (!previous) {
      setConfirmed(false);
      setView(device && !deny ? "openclawId.enrollmentWaitingForDevice" : "common.loading");
    }
    try {
      if (device) {
        const { ok } = await signedMembership<{ ok: boolean }>(
          props.client.request.bind(props.client),
          "openclawId.enrollment.approve",
          {
            operationId: device.operationId,
            code: device.code,
            ...(deny ? { deny: true } : {}),
          },
        );
        if (!disposed && props.current()) {
          setView(
            ok
              ? deny
                ? "openclawId.enrollmentDenied"
                : "openclawId.enrollmentApproved"
              : "openclawId.enrollmentApprovalError",
          );
        }
        return;
      }
      const { pending: next } = await props.client.request<{ pending: PendingDevice | null }>(
        "openclawId.enrollment.pending",
        {},
      );
      if (disposed || !props.current()) {
        return;
      }
      if (
        previous &&
        next &&
        previous === pending() &&
        previous.operationId === next.operationId &&
        previous.code === next.code &&
        previous.role === next.role &&
        previous.accountId === next.accountId &&
        previous.expiresAtMs === next.expiresAtMs &&
        (next.expiresAtMs > Date.now() || next.operationId === clockAhead)
      ) {
        return;
      }
      expiry.cancel();
      setConfirmed(false);
      if (!next) {
        setView("openclawId.enrollmentEmpty");
      } else if (props.operationId && next.operationId !== props.operationId) {
        setView("openclawId.enrollmentChanged");
      } else if (
        (next.role !== "owner" && (next.role !== "member" || !next.accountId?.trim())) ||
        !next.code ||
        !next.operationId ||
        !Number.isFinite(next.expiresAtMs)
      ) {
        setView("openclawId.enrollmentReadError");
      } else {
        const left = next.expiresAtMs - Date.now();
        clockAhead = left > 0 ? undefined : next.operationId;
        setView(next);
        if (left > 0) {
          expiry.schedule(left);
        }
      }
    } catch (error) {
      if (device && openClawIdErrorCode(error) === "approval_expired") {
        setApproveAgain(device.operationId);
        changed = true;
      } else if (!disposed && props.current()) {
        expiry.cancel();
        setConfirmed(false);
        setView(device ? "openclawId.enrollmentApprovalError" : "openclawId.enrollmentReadError");
      }
    } finally {
      active = false;
      if (changed && !disposed) {
        changed = false;
        void update(undefined, false, true);
      }
    }
  };
  onSettled(() => {
    const onEvent: GatewayEventListener = ({ event, payload }) => {
      if (asNullableRecord(payload)?.activityOnly === true) {
        return;
      }
      if (event !== "openclawId.people.changed") {
        return;
      }
      if (active) {
        changed = true;
      } else {
        void update(undefined, false, true);
      }
    };
    const stop = props.onClose ? undefined : props.gateway.subscribeEvents(onEvent);
    void update();
    return () => {
      disposed = true;
      stop?.();
    };
  });
  return (
    <>
      <div class="id-reset__body">
        <Show
          when={pending()}
          keyed
          fallback={
            <p
              role={failed() ? "alert" : "status"}
              class={{ "openclaw-id-devices__error": failed() }}
            >
              {message()}
            </p>
          }
        >
          {(device) => (
            <>
              <Show when={approveAgain() === device.operationId}>
                <p role="status">{t("openclawId.enrollmentApproveAgain")}</p>
              </Show>
              <strong>
                {device.role === "member"
                  ? t("openclawId.enrollmentMemberScope", {
                      account: device.accountId ?? "",
                    })
                  : t("openclawId.enrollmentScope")}
              </strong>
              <p>
                {t(
                  device.role === "member"
                    ? "openclawId.enrollmentMemberCompare"
                    : "openclawId.enrollmentCompare",
                )}
              </p>
              <div class="openclaw-id-approval__number" dir="ltr">
                <span class="mono">{device.code}</span>
              </div>
              <span class="muted">
                {t("openclawId.resetExpires", {
                  time: new Date(device.expiresAtMs).toLocaleTimeString(),
                })}
              </span>
              <label class="id-reset__confirm">
                <input
                  type="checkbox"
                  checked={confirmed()}
                  onChange={(event) => setConfirmed(event.currentTarget.checked)}
                />
                {t("openclawId.enrollmentConfirm")}
              </label>
            </>
          )}
        </Show>
      </div>
      <openclaw-modal-actions class="exec-approval-actions">
        <Show when={props.onClose}>
          <button type="button" class="btn" onClick={() => props.onClose?.()}>
            {t("common.close")}
          </button>
        </Show>
        <Show when={view() !== "openclawId.enrollmentApproved"}>
          <button
            type="button"
            class="btn"
            disabled={
              view() === "common.loading" || view() === "openclawId.enrollmentWaitingForDevice"
            }
            onClick={() => {
              props.onRefresh?.();
              void update();
            }}
          >
            {t("common.refresh")}
          </button>
        </Show>
        <Show when={pending()} keyed>
          {(device) => (
            <>
              <button type="button" class="btn danger" onClick={() => void update(device, true)}>
                {t("openclawId.enrollmentDeny")}
              </button>
              <button
                type="button"
                class="btn primary"
                disabled={!confirmed()}
                onClick={() => void update(device)}
              >
                {t("openclawId.enrollmentApprove")}
              </button>
            </>
          )}
        </Show>
      </openclaw-modal-actions>
    </>
  );
}

export function showEnrollmentDialog({
  gateway,
  client,
  revision,
  operationId,
}: {
  gateway: ApplicationGateway;
  client: GatewayBrowserClient;
  revision: number;
  operationId?: string;
}) {
  const current = () =>
    gateway.snapshot.phase === "connected" &&
    gateway.snapshot.client === client &&
    gateway.connectionRevision === revision;
  return withPromiseModalHost<void>(
    { signal: openClawIdFeatureSignal(), value: undefined },
    (modal) => {
      modal.render(() => {
        const close = () => modal.finish();
        onSettled(() => {
          if (!current()) {
            close();
            return undefined;
          }
          const stop = gateway.subscribe(() => {
            if (!current()) {
              close();
            }
          });
          return stop;
        });
        return (
          <openclaw-modal-dialog
            class="openclaw-id-owner-dialog"
            label={t("openclawId.approveAnotherDevice")}
            onModal-cancel={close}
          >
            <div class="exec-approval-card openclaw-id-devices">
              <h2 class="openclaw-id-devices__title">{t("openclawId.approveAnotherDevice")}</h2>
              <EnrollmentReview
                client={client}
                gateway={gateway}
                current={current}
                onClose={close}
                operationId={operationId}
              />
            </div>
          </openclaw-modal-dialog>
        );
      });
    },
  );
}
