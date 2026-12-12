import { readBrowserHostConfig } from "./extension-host-config.js";
import { buildBrowserExtensionPairing } from "./extension-pairing.js";
import { ensureExtensionRelayDaemonProcess } from "./extension-relay-daemon-spawn.js";

export async function buildBrowserNativeHostPairing(profile?: string, authVersion?: 3) {
  const cfg = await readBrowserHostConfig();
  return buildBrowserExtensionPairing({
    cfg,
    authVersion,
    profile,
    localTransport: authVersion === 3 && cfg.gateway?.tls?.enabled ? "relay" : "gateway",
  });
}

export async function ensureBrowserNativeRelay(port: number, entryPath: string) {
  return ensureExtensionRelayDaemonProcess({ port, cfg: await readBrowserHostConfig(), entryPath });
}
