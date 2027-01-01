import type { ControlUiPageTarget } from "../../../src/plugin-sdk/control-ui.js";
import type { ControlUiPluginCapability } from "./control-ui-capability.ts";

type NativeWindow = Window & {
  openclawIOSPluginPages?: boolean;
  webkit?: {
    messageHandlers?: {
      openclawDeviceSettings?: { postMessage(body: unknown): Promise<unknown> };
    };
  };
};

export function nativePluginPages(runtime: Pick<ControlUiPluginCapability, "registrations">) {
  const registered = new Set<string>(runtime.registrations("pages").map((entry) => entry.key));
  const pages = [];
  for (const { pluginId, value, host } of runtime.registrations("navigation")) {
    const target: ControlUiPageTarget = value.page;
    if (!registered.has(pluginId + "/" + target.id)) {
      continue;
    }
    const url = new URL(host.navigation.pageHref(target), window.location.href);
    if (
      url.origin !== window.location.origin ||
      !url.pathname.endsWith("/plugin") ||
      url.searchParams.get("plugin") !== pluginId ||
      url.searchParams.get("id") !== target.id
    ) {
      continue;
    }
    pages.push({
      pluginId,
      navigationId: value.id,
      pageId: target.id,
      label: value.label,
      params: target.params ?? {},
    });
    if (pages.length === 100) {
      break;
    }
  }
  return pages;
}

export function publishNativePluginPages(runtime: ControlUiPluginCapability) {
  const native = typeof window === "undefined" ? undefined : (window as NativeWindow);
  const handler = native?.webkit?.messageHandlers?.openclawDeviceSettings;
  if (!native?.openclawIOSPluginPages || !handler || runtime.registryStatus === "pending") {
    return;
  }
  const pages = runtime.registryStatus === "complete" ? nativePluginPages(runtime) : [];
  const send = handler.postMessage.bind(handler);
  void send({ kind: "pluginPages", pages }).catch(() => {});
}
