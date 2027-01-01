import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { PluginsUiDescriptorsResult } from "../../../packages/gateway-protocol/src/schema/plugins.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { GatewayBrowserClient, GatewayEventFrame } from "../api/gateway.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";

export async function refreshPluginCapabilities(
  event: Pick<GatewayEventFrame, "event" | "payload">,
  client: GatewayBrowserClient,
  readCurrent: () => ApplicationGatewaySnapshot | null,
  publish: (snapshot: ApplicationGatewaySnapshot) => void,
  updateCanvas: (url: string | undefined) => void,
  reloadSelfProfile: () => void,
): Promise<void> {
  const current = readCurrent();
  if (
    !current ||
    !canCallGatewayMethod(current, "plugins.uiDescriptors", "operator.read", {
      requireAdvertisement: false,
    })
  ) {
    return;
  }
  const payload = isRecord(event.payload) ? event.payload : undefined;
  if (event.event === "plugins.controlUi.changed") {
    if (typeof payload?.revision !== "string" || !payload.revision) {
      return;
    }
  } else {
    const nextGeneration = payload?.generation;
    if (
      event.event !== "plugins.changed" ||
      typeof nextGeneration !== "number" ||
      !Number.isSafeInteger(nextGeneration) ||
      nextGeneration < 0
    ) {
      return;
    }
  }
  if (event.event === "plugins.changed" && current.selfUser?.id === GATEWAY_OWNER_PROFILE_ID) {
    reloadSelfProfile();
  }
  const capabilities = await client.request<Required<PluginsUiDescriptorsResult>>(
    "plugins.uiDescriptors",
    {},
  );
  const snapshot = readCurrent();
  if (!snapshot?.hello) {
    return;
  }
  const canvasPluginSurfaceUrl = capabilities.pluginSurfaceUrls.canvas?.trim() || null;
  if (canvasPluginSurfaceUrl !== snapshot.canvasPluginSurfaceUrl) {
    updateCanvas(canvasPluginSurfaceUrl ?? undefined);
  }
  Object.assign(snapshot.hello, {
    features: { ...snapshot.hello.features, methods: capabilities.methods },
    controlUiTabs: capabilities.controlUiTabs,
    controlUiWidgetKinds: capabilities.controlUiWidgetKinds,
    controlUiLinkReaders: capabilities.controlUiLinkReaders,
    pluginSurfaceUrls: capabilities.pluginSurfaceUrls,
  });
  publish({ ...snapshot, pluginCapabilities: capabilities, canvasPluginSurfaceUrl });
}
