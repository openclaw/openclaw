import { i18n, t } from "../i18n/index.ts";
import { registerUpdateToastEnglish } from "../i18n/locales/en-update-toast.ts";
import { registerEnglishCatalog } from "../lib/reactive/i18n.ts";
import { showToast, type ToastSeverity } from "../lib/toast.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { isMobileNavLayout, observeNavigationLayout } from "./mobile-nav-layout.ts";
import { createMobileUpdate } from "./mobile-update.tsx";
import { isNativeEmbedHost, isNativeMobileHost } from "./native-web-chrome.ts";
import type { ApplicationOverlays } from "./overlays-types.ts";
import { resolveKnownUpdateGuidance } from "./update-guidance.ts";

export function bindUpdateToast(
  gateway: ApplicationGateway,
  overlays: ApplicationOverlays,
  hasShell: boolean,
): () => void {
  if (isNativeMobileHost()) {
    return () => {};
  }
  const mobile = createMobileUpdate(overlays.acknowledgeUpdateRun);
  let current:
    | { runId: string; controller: AbortController; copyKey: string; expired?: boolean }
    | undefined;
  function publish() {
    const { updateRun: run, updateRunAcknowledged } = overlays.snapshot;
    if (
      run?.origin.noticeSurface !== "app" ||
      updateRunAcknowledged ||
      run.status === "succeeded"
    ) {
      mobile.clear();
      current?.controller.abort();
      current = undefined;
      return;
    }
    registerEnglishCatalog(registerUpdateToastEnglish);
    const running = run.status === "running";
    const waiting = running && run.phase === "requested";
    const inline = hasShell && !isNativeEmbedHost() && isMobileNavLayout();
    const reconnecting = running && gateway.snapshot.phase !== "connected";
    const key = running ? (waiting ? "preparing" : "processing") : run.status;
    const message = reconnecting ? t("updates.dialog.reconnecting") : t(`updates.run.toast.${key}`);
    const description =
      reconnecting && !inline
        ? t("updates.run.reconnecting")
        : running
          ? waiting
            ? undefined
            : t(`updates.run.phase.${run.phase}`)
          : (resolveKnownUpdateGuidance(run.reason) ?? t("updates.run.toast.reviewOutcome"));
    const severity: ToastSeverity = running
      ? "progress"
      : run.status === "failed"
        ? "error"
        : "warning";
    const copyKey = JSON.stringify([message, description, severity, inline]);
    if (current?.runId !== run.runId) {
      current?.controller.abort();
      current = { runId: run.runId, controller: new AbortController(), copyKey: "" };
    }
    const receipt = current;
    if (receipt.expired || receipt.copyKey === copyKey) {
      return;
    }
    receipt.copyKey = copyKey;
    if (!inline) {
      mobile.clear();
    }
    showToast({
      inline: inline ? mobile.show({ message, description, severity }) : undefined,
      message,
      description,
      severity,
      placement: "top-right",
      durationMs: running ? null : 10_000,
      dismissible: !running,
      dedupeKey: run.runId,
      signal: receipt.controller.signal,
      onDismiss: (reason) => {
        if (running || receipt.controller.signal.aborted || current !== receipt) {
          return;
        }
        if (reason === "timeout") {
          receipt.expired = true;
          mobile.clear();
        } else if (reason === "dismiss") {
          overlays.acknowledgeUpdateRun();
        }
      },
    });
  }
  const release = [
    observeNavigationLayout(publish),
    overlays.subscribe(publish),
    gateway.subscribe(publish),
    i18n.subscribe(publish),
  ];
  publish();
  return () => {
    mobile.dispose();
    release.forEach((stop) => stop());
    current?.controller.abort();
  };
}
