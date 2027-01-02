import { mountOpenClawApp } from "./app/app-root.tsx";
import type { prepareApplicationStartup } from "./app/bootstrap-connection.ts";
import { bootstrapApplication } from "./app/bootstrap.ts";
import type { EarlyApplicationGateway } from "./app/early-gateway.ts";
import { reportPendingForegroundActivity } from "./app/foreground-activity.ts";
import {
  isOwnedControlUiServiceWorkerRegistration,
  shouldRegisterControlUiServiceWorker,
} from "./app/native-web-chrome.ts";
import { inferControlUiPublicAssetPath } from "./app/public-assets.ts";
import { hasEmbedderTransport, isRemoteControlUiIngress } from "./app/remote-ingress.ts";
import {
  installMissingStylesheetRecovery,
  installStaleChunkReloadListener,
} from "./app/stale-chunk-reload.ts";
import { refreshControlUiServiceWorker } from "./app/sw-refresh.ts";
import { CONTROL_UI_BUILD_INFO, controlUiWorkerActivationRetires } from "./build-info.ts";
import { needsIpadKeyboardAccessoryClearance } from "./lib/browser-platform.ts";
import { installKeyboardHints } from "./lib/keyboard-hints.ts";
import { listen } from "./lib/reactive/listener.ts";
import { installRunAnimationSync } from "./lib/run-animation-sync.ts";
import kbdStyles from "./components/kbd.css?inline";

export async function startControlUi(
  initial: ReturnType<typeof prepareApplicationStartup>,
  earlyGateway?: EarlyApplicationGateway,
): Promise<void> {
  const waitForAsset = (asset: Element) =>
    new Promise<void>((resolve) => {
      const ready = () => {
        stopLoad();
        stopError();
        resolve();
      };
      const stopLoad = listen(asset, "load", ready);
      const stopError = listen(asset, "error", ready);
    });
  const bootStyles = document.getElementById("openclaw-boot-styles");
  if (bootStyles instanceof HTMLLinkElement && bootStyles.media === "print") {
    if (!bootStyles.sheet && document.readyState !== "complete") {
      await waitForAsset(bootStyles);
    }
    bootStyles.media = "all";
  }
  const palette = document.getElementById("openclaw-boot-theme");
  if (palette) {
    await waitForAsset(palette);
  }
  document.documentElement.toggleAttribute(
    "data-ipad-browser",
    needsIpadKeyboardAccessoryClearance(),
  );
  installKeyboardHints();
  installRunAnimationSync();
  const root = document.getElementsByTagName("openclaw-app").item(0);
  if (root instanceof HTMLElement) {
    mountOpenClawApp(root, bootstrapApplication(initial, earlyGateway));
  }
  const isProd = import.meta.env.PROD;
  const currentControlUiBuildId = CONTROL_UI_BUILD_INFO.buildId;

  const keyboardHintStyles = document.createElement("style");
  keyboardHintStyles.textContent = kbdStyles;
  document.head.append(keyboardHintStyles);

  installStaleChunkReloadListener();
  installMissingStylesheetRecovery();

  if (isRemoteControlUiIngress() && window.parent !== window) {
    void import("./app/native-gateways.runtime.ts")
      .then(({ nativeGatewaysCapability }) => nativeGatewaysCapability())
      .catch((error: unknown) => {
        console.warn("OpenClaw embedder Gateway switcher failed to load.", error);
      });
  }

  const ownsServiceWorker = !isRemoteControlUiIngress() && !hasEmbedderTransport();
  if (
    shouldRegisterControlUiServiceWorker(isProd) &&
    ownsServiceWorker &&
    "serviceWorker" in navigator
  ) {
    const swUrl = new URL(inferControlUiPublicAssetPath("sw.js"), window.location.origin);
    swUrl.searchParams.set("v", currentControlUiBuildId);
    if (document.documentElement.dataset.openclawProxySessionEntry === "true") {
      swUrl.searchParams.set("session-entry", "1");
    }
    const refresh = () =>
      refreshControlUiServiceWorker().catch((error: unknown) => {
        console.warn("OpenClaw service worker refresh failed.", error);
      });
    listen(navigator.serviceWorker, "message", (event) => {
      if (
        event.source === navigator.serviceWorker.controller &&
        controlUiWorkerActivationRetires(event.data)
      ) {
        void refresh();
      }
      if (event.data?.type === "sw-version-probe") {
        event.ports[0]?.postMessage({ version: currentControlUiBuildId });
      }
    });
    listen(navigator.serviceWorker, "controllerchange", () => void refresh());
    void navigator.serviceWorker
      .register(swUrl, { updateViaCache: "none" })
      .then((registration) => {
        reportPendingForegroundActivity(registration);
        return refresh();
      })
      .catch((error: unknown) => {
        console.warn("OpenClaw service worker registration failed.", error);
      });
  } else if (ownsServiceWorker && "serviceWorker" in navigator) {
    const controlUiWorkerUrl = new URL(
      inferControlUiPublicAssetPath("sw.js"),
      window.location.origin,
    );
    const pageUrl = new URL(window.location.href);
    void navigator.serviceWorker
      .getRegistrations()
      .then((registrations) => {
        for (const registration of registrations) {
          if (
            isOwnedControlUiServiceWorkerRegistration(registration, controlUiWorkerUrl, pageUrl)
          ) {
            void registration
              .unregister()
              .then((unregistered) => {
                if (!unregistered) {
                  console.warn("OpenClaw Control UI service worker cleanup was not completed.", {
                    scope: registration.scope,
                  });
                }
              })
              .catch((error: unknown) => {
                console.warn("OpenClaw Control UI service worker cleanup failed.", {
                  error,
                  scope: registration.scope,
                });
              });
          }
        }
      })
      .catch((error: unknown) => {
        console.warn("OpenClaw Control UI service worker cleanup lookup failed.", error);
      });
  }
}
