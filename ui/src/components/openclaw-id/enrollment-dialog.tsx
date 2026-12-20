import { createSignal, onSettled, Show } from "solid-js";
import "./owner-devices-dialog.css";
import "./reset-dialog.css";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { registerOpenClawIdDialogsEnglish } from "../../i18n/locales/en-openclaw-id-dialogs.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { openClawIdFeatureSignal } from "../../lib/openclaw-id/feature-lifetime.ts";
import { signedMembership } from "../../lib/openclaw-id/signed-membership.ts";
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
  | "openclawId.enrollmentApproved"
  | "openclawId.enrollmentDenied"
  | "openclawId.enrollmentReadError"
  | "openclawId.enrollmentApprovalError"
  | "openclawId.errorApprovalExpired";

export function showEnrollmentDialog({
  gateway,
  client,
  revision,
}: {
  gateway: ApplicationGateway;
  client: GatewayBrowserClient;
  revision: number;
}) {
  const current = () =>
    gateway.snapshot.phase === "connected" &&
    gateway.snapshot.client === client &&
    gateway.connectionRevision === revision;
  return withPromiseModalHost<void>(
    { signal: openClawIdFeatureSignal(), value: undefined },
    (modal) => {
      modal.render(() => {
        const [view, setView] = createSignal<EnrollmentView>("common.loading");
        const [confirmed, setConfirmed] = createSignal(false);
        const pending = () => {
          const state = view();
          return typeof state === "object" ? state : null;
        };
        const message = () => {
          const state = view();
          return typeof state === "string" ? t(state) : "";
        };
        const failed = () =>
          view() === "openclawId.enrollmentReadError" ||
          view() === "openclawId.enrollmentApprovalError";
        const close = () => modal.finish();
        const expire = () => setView("openclawId.errorApprovalExpired");
        const expiry = createTimeout(expire);
        let active = false;
        const update = async (device?: PendingDevice, deny = false) => {
          if (active || modal.settled || !current()) {
            return;
          }
          if (device && (device !== pending() || (!deny && !confirmed()))) {
            return;
          }
          expiry.cancel();
          if (device && device.expiresAtMs <= Date.now()) {
            expire();
            return;
          }
          active = true;
          setConfirmed(false);
          setView("common.loading");
          try {
            if (device) {
              const { ok } = await signedMembership<{ ok: boolean }>(
                client.request.bind(client),
                "openclawId.enrollment.approve",
                {
                  operationId: device.operationId,
                  code: device.code,
                  ...(deny ? { deny: true } : {}),
                },
              );
              if (!modal.settled && current()) {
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
            const { pending: next } = await client.request<{ pending: PendingDevice | null }>(
              "openclawId.enrollment.pending",
              {},
            );
            if (modal.settled || !current()) {
              return;
            }
            if (!next) {
              setView("openclawId.enrollmentEmpty");
            } else if (
              (next.role !== "owner" && (next.role !== "member" || !next.accountId?.trim())) ||
              !next.code ||
              !next.operationId ||
              !Number.isFinite(next.expiresAtMs)
            ) {
              setView("openclawId.enrollmentReadError");
            } else if (next.expiresAtMs <= Date.now()) {
              expire();
            } else {
              setView(next);
              expiry.schedule(next.expiresAtMs - Date.now());
            }
          } catch {
            if (!modal.settled && current()) {
              setView(
                device ? "openclawId.enrollmentApprovalError" : "openclawId.enrollmentReadError",
              );
            }
          } finally {
            active = false;
          }
        };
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
          void update();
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
                <button type="button" class="btn" onClick={close}>
                  {t("common.close")}
                </button>
                <Show when={view() !== "openclawId.enrollmentApproved"}>
                  <button
                    type="button"
                    class="btn"
                    disabled={view() === "common.loading"}
                    onClick={() => void update()}
                  >
                    {t("common.refresh")}
                  </button>
                </Show>
                <Show when={pending()} keyed>
                  {(device) => (
                    <>
                      <button
                        type="button"
                        class="btn danger"
                        onClick={() => void update(device, true)}
                      >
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
            </div>
          </openclaw-modal-dialog>
        );
      });
    },
  );
}
