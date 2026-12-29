import { createSignal } from "solid-js";
import { Icon } from "../components/solid/icon.tsx";
import { i18n, t } from "../i18n/index.ts";
import { registerUpdateProgressEnglish } from "../i18n/locales/en-update-progress.ts";
import { registerEnglishCatalog } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import { showToast, type ToastSeverity } from "../lib/toast.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { isMobileNavLayout, observeNavigationLayout } from "./mobile-nav-layout.ts";
import { setMobileUpdate } from "./mobile-update.tsx";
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
  const [label, setLabel] = createSignal("");
  const row = () => (
    <div class="mobile-header__notice mobile-update" role="status">
      <Icon name="loaderCircle" class="mobile-header__spinner" />
      <span class="text-ellipsis">{label()}</span>
    </div>
  );
  let current: { runId: string; controller: AbortController; copyKey: string } | undefined;
  function publish() {
    const { updateRun: run, updateRunAcknowledged } = overlays.snapshot;
    if (
      run?.origin.noticeSurface !== "app" ||
      updateRunAcknowledged ||
      run.status === "succeeded"
    ) {
      setMobileUpdate(undefined);
      current?.controller.abort();
      current = undefined;
      return;
    }
    registerEnglishCatalog(registerUpdateProgressEnglish);
    const running = run.status === "running";
    const waiting = running && run.phase === "requested";
    const mobile = running && hasShell && !isNativeEmbedHost() && isMobileNavLayout();
    const modal =
      mobile && document.openClawModalLayers?.size
        ? [...document.openClawModalLayers].at(-1)
        : undefined;
    const inline = mobile && (!modal || modal.classList.contains("palette"));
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
    if (inline) {
      setLabel([description, message].filter(Boolean).join(" · "));
      setMobileUpdate(() => row);
      current?.controller.abort();
      current = undefined;
      return;
    }
    setMobileUpdate(undefined);
    const severity: ToastSeverity = running
      ? "progress"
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
      durationMs: running ? null : 10_000,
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
    observeNavigationLayout(publish),
    listen(window, "openclaw:native-modal-state", publish),
    listen(document, "overlay-after-show", publish),
    listen(document, "overlay-after-hide", publish),
    overlays.subscribe(publish),
    gateway.subscribe(publish),
    i18n.subscribe(publish),
  ];
  publish();
  return () => {
    setMobileUpdate(undefined);
    release.forEach((stop) => stop());
    current?.controller.abort();
  };
}
