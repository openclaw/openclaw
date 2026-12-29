import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { registerOpenClawIdEnglish } from "../../i18n/locales/en-openclaw-id.ts";
import { registerEnglishCatalog, t } from "../reactive/i18n.ts";
import { showToast } from "../toast.ts";
import { openClawIdUiError } from "./ui-error.ts";

const pauses = new WeakMap<ApplicationGateway, () => () => void>();
export function pauseOwnerApprovalNotifications(gateway: ApplicationGateway) {
  return pauses.get(gateway)?.();
}

export function bindOwnerApprovalNotifications(gateway: ApplicationGateway) {
  let notices = new AbortController();
  let upgrade = false;
  let previews = 0;
  const sync = () => {
    if (disposed || upgrade || previews) {
      notices.abort();
    } else if (notices.signal.aborted) {
      notices = new AbortController();
    }
  };
  pauses.set(gateway, () => {
    previews++;
    sync();
    return () => {
      previews--;
      sync();
    };
  });
  registerEnglishCatalog(registerOpenClawIdEnglish);
  let disposed = false;
  let stop = () => {};
  const failed = (error: unknown) =>
    showToast({ severity: "error", message: openClawIdUiError(error, "open").message });
  const openDevices = (client: GatewayBrowserClient) => {
    if (disposed) {
      return;
    }
    void retryControlUiImport(() => import("../../components/openclaw-id/owner-devices-dialog.tsx"))
      .then(({ showOwnerDevicesDialog }) =>
        disposed ? undefined : showOwnerDevicesDialog({ client }),
      )
      .catch(failed);
  };
  const openApproval = (client: GatewayBrowserClient) => {
    if (disposed) {
      return;
    }
    void retryControlUiImport(
      () => import("../../components/openclaw-id/owner-approval-dialog.tsx"),
    )
      .then(({ showOwnerApprovalDialog }) => {
        if (!disposed) {
          void showOwnerApprovalDialog({ client, onDevices: () => openDevices(client) });
        }
      })
      .catch(failed);
  };
  void import("./owner-approval-lifetime.ts")
    .then(({ bindOwnerApproval }) => {
      if (disposed) {
        return;
      }
      stop = bindOwnerApproval(
        gateway,
        (client, request) =>
          showToast({
            signal: notices.signal,
            severity: "info",
            message: request.member
              ? t("openclawId.approvalMemberClaim", { member: request.member.name })
              : t("openclawId.approvalNotice"),
            actionLabel: t("openclawId.approveNewDevice"),
            durationMs: 30_000,
            onAction: () => openApproval(client),
          }),
        (client, device) =>
          showToast({
            signal: notices.signal,
            severity: "warning",
            message: device
              ? t("openclawId.kitUsedNotice", { device })
              : t("openclawId.kitUsedNoticeUnknown"),
            description: t("openclawId.kitUsedNoticeBody"),
            actionLabel: t("openclawId.yourDevices"),
            durationMs: 30_000,
            onAction: () => openDevices(client),
          }),
        (use) =>
          showToast({
            signal: notices.signal,
            severity: "info",
            message: use
              ? t("openclawId.memberKitUsedNotice", { name: use.memberName })
              : t("openclawId.memberDeviceAddedNotice"),
            description: use
              ? t("openclawId.memberKitUsedNoticeBody", { device: use.deviceLabel })
              : t("openclawId.memberDeviceAddedNoticeBody"),
            durationMs: 30_000,
          }),
        (paused) => {
          upgrade = paused;
          sync();
        },
      );
    })
    .catch((error: unknown) => {
      if (!disposed) {
        failed(error);
      }
    });
  return () => {
    disposed = true;
    pauses.delete(gateway);
    notices.abort();
    stop();
  };
}
