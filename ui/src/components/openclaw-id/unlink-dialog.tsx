import "../../styles/exec-approval-card.css";
import { createSignal, onSettled, Show } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { registerOpenClawIdDialogsEnglish } from "../../i18n/locales/en-openclaw-id-dialogs.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { openClawIdFeatureSignal } from "../../lib/openclaw-id/feature-lifetime.ts";
import { openClawIdUiError, type OpenClawIdUiError } from "../../lib/openclaw-id/ui-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { showToast } from "../../lib/toast.ts";
import { withPromiseModalHost } from "../promise-modal-host.ts";
import { clawNameFromHostname } from "./claw-name.ts";
import { OpenClawIdErrorMessage } from "./error-message.tsx";

registerEnglishCatalog(registerOpenClawIdDialogsEnglish);
registerEnglishCatalog(registerOpenClawIdEnglish);

export type UnlinkPreview = {
  claw_id: string;
  hostname: string;
  people: number;
  devices: number;
  ownerDevices: number;
  memberDevices: number;
  nodes: number;
};

type UnlinkResult = {
  hostname: string;
  discovery: "confirmed" | "local_only" | "pending" | "refused" | "unconfigured";
  discoveryCode?: string;
  followUpError?: string;
};

export function unlinkLosesAccess(preview: Pick<UnlinkPreview, "people" | "devices">): string {
  return t("openclawId.unlinkLosesAccess", {
    people:
      preview.people === 1
        ? t("openclawId.unlinkPeopleOne")
        : t("openclawId.unlinkPeopleMany", { count: String(preview.people) }),
    devices:
      preview.devices === 1
        ? t("openclawId.unlinkDevicesOne")
        : t("openclawId.unlinkDevicesMany", { count: String(preview.devices) }),
  });
}

export function showUnlinkDialog(params: {
  client: GatewayBrowserClient;
  hostname: string;
}): Promise<boolean> {
  const feature = openClawIdFeatureSignal();
  if (feature.aborted) {
    return Promise.resolve(false);
  }
  return withPromiseModalHost<boolean>(undefined, (modal) => {
    modal.render(() => {
      const [preview, setPreview] = createSignal<UnlinkPreview | null>(null);
      const [busy, setBusy] = createSignal(true);
      const [error, setError] = createSignal<OpenClawIdUiError | null>(null);
      let unlinking = false;
      onSettled(() => {
        const stopFeature = listen(
          feature,
          "abort",
          () => {
            if (!unlinking) {
              modal.finish(false);
            }
          },
          { once: true },
        );
        params.client
          .request<UnlinkPreview>("openclawId.authority", { action: "unlink_preview" })
          .then(
            (result) => {
              if (!modal.settled) {
                setPreview(result);
              }
            },
            (cause: unknown) => {
              if (!modal.settled) {
                setError(openClawIdUiError(cause, "setup"));
              }
            },
          )
          .finally(() => setBusy(false));
        return stopFeature;
      });

      const unlink = async (clawId: string) => {
        unlinking = true;
        setBusy(true);
        setError(null);
        let result: UnlinkResult;
        try {
          result = await params.client.request<UnlinkResult>("openclawId.authority", {
            action: "unlink",
            clawId,
          });
        } catch (cause) {
          setError(openClawIdUiError(cause, "unlink"));
          return;
        } finally {
          unlinking = false;
          setBusy(false);
        }
        const done = t("openclawId.unlinkDone", { host: result.hostname });
        const description =
          result.followUpError !== undefined
            ? t("openclawId.unlinkFollowUpFailed")
            : result.discovery === "pending"
              ? t("openclawId.unlinkPending")
              : result.discovery === "refused"
                ? t("openclawId.unlinkRefused")
                : undefined;
        showToast(
          description === undefined
            ? {
                severity: "success",
                message: done,
                ...(result.discovery === "local_only"
                  ? { description: t("openclawId.unlinkLocalOnly") }
                  : {}),
              }
            : {
                severity: "warning",
                message: done,
                description,
                ...(result.followUpError === undefined ? {} : { detail: result.followUpError }),
              },
        );
        modal.finish(true);
      };

      const close = (event?: Event) => {
        if (unlinking) {
          event?.preventDefault();
          return;
        }
        modal.finish(false);
      };

      const host = () => preview()?.hostname ?? params.hostname;
      return (
        <openclaw-modal-dialog label={t("openclawId.unlinkFromOpenClawId")} onModal-cancel={close}>
          <div class="exec-approval-card openclaw-id-unlink">
            <h2>{t("openclawId.unlinkTitle", { host: host() })}</h2>
            <Show
              when={preview()}
              fallback={
                <Show when={!error()}>
                  <p class="muted" role="status">
                    {t("openclawId.unlinkLoading")}
                  </p>
                </Show>
              }
            >
              {(current) => (
                <ul class="openclaw-id-unlink__warning" data-testid="openclaw-id-unlink-warning">
                  <li>{unlinkLosesAccess(current())}</li>
                  <li>{t("openclawId.unlinkAddressStops", { host: current().hostname })}</li>
                  <li>
                    {t("openclawId.unlinkNameRetired", {
                      name: clawNameFromHostname(current().hostname),
                    })}
                  </li>
                  <li>{t("openclawId.unlinkLocalStays")}</li>
                </ul>
              )}
            </Show>
            <Show when={error()}>
              {(current) => (
                <div class="callout danger" role="alert">
                  <OpenClawIdErrorMessage error={current()} />
                </div>
              )}
            </Show>
            <openclaw-modal-actions class="exec-approval-actions">
              <button type="button" class="btn" disabled={busy() && unlinking} onClick={close}>
                {t("common.cancel")}
              </button>
              <button
                type="button"
                class="btn danger"
                disabled={busy() || !preview()}
                onClick={() => {
                  const current = preview();
                  if (current) {
                    void unlink(current.claw_id);
                  }
                }}
              >
                {t("openclawId.unlinkConfirm")}
              </button>
            </openclaw-modal-actions>
          </div>
        </openclaw-modal-dialog>
      );
    });
  });
}
