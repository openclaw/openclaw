import { resolveAuthenticatedLocalGatewayTargetV1 } from "openclaw/plugin-sdk/gateway-config-runtime";
import { readBrowserHostConfig } from "./extension-host-config.js";
import { buildBrowserExtensionPairing } from "./extension-pairing.js";
import { ensureExtensionRelayDaemonProcess } from "./extension-relay-daemon-spawn.js";

export async function buildBrowserNativeHostPairing(profile?: string, authVersion?: 3) {
  const cfg = await readBrowserHostConfig();
  if (authVersion !== 3) {
    return buildBrowserExtensionPairing({ cfg, localTransport: "gateway", profile });
  }
  const target =
    cfg.gateway?.mode !== "remote" && cfg.gateway?.tls?.enabled !== true
      ? await resolveAuthenticatedLocalGatewayTargetV1()
      : null;
  return buildBrowserExtensionPairing({
    cfg,
    authVersion: 3,
    profile,
    localTransport: target ? "gateway" : "relay",
    ...(target
      ? { gatewayUrl: target.url, gatewayRpc: { port: String(target.port), expectUrl: target.url } }
      : {}),
  });
}

export async function ensureBrowserNativeRelay(port: number, entryPath: string) {
  return ensureExtensionRelayDaemonProcess({ port, cfg: await readBrowserHostConfig(), entryPath });
}
