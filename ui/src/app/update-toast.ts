import { i18n, t } from "../i18n/index.ts";
import { registerUpdateToastEnglish } from "../i18n/locales/en-update-toast.ts";
import { registerEnglishCatalog } from "../lib/reactive/i18n.ts";
import { showToast, type ToastSeverity } from "../lib/toast.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { isNativeMobileHost } from "./native-web-chrome.ts";
import type { ApplicationOverlays } from "./overlays-types.ts";
import { resolveKnownUpdateGuidance } from "./update-overlay-helpers.ts";

/** The overlay owner reconciles the ledger on reconnect; the toast only presents its receipt. */
export function bindUpdateToast(
  gateway: ApplicationGateway,
  overlays: ApplicationOverlays,
): () => void {
  if (isNativeMobileHost()) {
    return () => {};
  }
  let current: { runId: string; controller: AbortController; copyKey: string } | undefined;
  function publish() {
    const { updateRun: run, updateRunAcknowledged } = overlays.snapshot;
    if (run?.origin.noticeSurface !== "app" || updateRunAcknowledged) {
      current?.controller.abort();
      current = undefined;
      return;
    }
    registerEnglishCatalog(registerUpdateToastEnglish);
    const running = run.status === "running";
    const waiting = running && run.phase === "requested";
    const reconnecting = running && gateway.snapshot.phase !== "connected";
    const key = running ? (waiting ? "preparing" : "processing") : run.status;
    const message = reconnecting ? t("updates.dialog.reconnecting") : t(`updates.run.toast.${key}`);
    const description = reconnecting
      ? t("updates.run.reconnecting")
      : running
        ? waiting
          ? undefined
          : t(`updates.run.phase.${run.phase}`)
        : run.status === "succeeded"
          ? undefined
          : (resolveKnownUpdateGuidance(run.reason) ?? t("updates.run.toast.reviewOutcome"));
    const severity: ToastSeverity = running
      ? "progress"
      : run.status === "succeeded"
        ? "success"
        : run.status === "failed"
          ? "error"
          : "warning";
    const copyKey = JSON.stringify([message, description, severity]);
    if (current?.runId !== run.runId) {
      current?.controller.abort();
      current = { runId: run.runId, controller: new AbortController(), copyKey: "" };
    }
    const receipt = current;
    if (receipt.copyKey === copyKey) {
      return;
    }
    receipt.copyKey = copyKey;
    showToast({
      message,
      description,
      severity,
      placement: "top-right",
      durationMs: running || run.status === "succeeded" ? null : 10_000,
      dismissible: !running,
      dedupeKey: run.runId,
      signal: receipt.controller.signal,
      onDismiss: (reason) => {
        if (
          !running &&
          !receipt.controller.signal.aborted &&
          current === receipt &&
          reason === "dismiss"
        ) {
          overlays.acknowledgeUpdateRun();
        }
      },
    });
  }
  const release = [
    overlays.subscribe(publish),
    gateway.subscribe(publish),
    i18n.subscribe(publish),
  ];
  publish();
  return () => {
    release.forEach((stop) => stop());
    current?.controller.abort();
  };
}
