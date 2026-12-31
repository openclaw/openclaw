import { readBrowserHostConfig } from "./extension-host-config.js";
import { buildBrowserExtensionPairing } from "./extension-pairing.js";
import { ensureExtensionRelayDaemonProcess } from "./extension-relay-daemon-spawn.js";

export async function buildBrowserNativeHostPairing(profile?: string, authVersion?: 3) {
  const cfg = await readBrowserHostConfig();
  const localTransport = authVersion === 3 && cfg.gateway?.tls?.enabled ? "relay" : "gateway";
  try {
    return await buildBrowserExtensionPairing({ cfg, authVersion, profile, localTransport });
  } catch (error) {
    if (authVersion !== 3 || localTransport !== "gateway" || cfg.gateway?.mode === "remote") {
      throw error;
    }
    const { isGatewayClientRequestError } = await import("openclaw/plugin-sdk/gateway-runtime");
    if (
      !isGatewayClientRequestError(error) ||
      error.gatewayCode !== "INVALID_REQUEST" ||
      error.message !== "Not Found" ||
      !error.details ||
      typeof error.details !== "object" ||
      !("error" in error.details) ||
      error.details.error !== "Not Found"
    ) {
      throw error;
    }
    return await buildBrowserExtensionPairing({ cfg, profile, localTransport });
  }
}

export async function ensureBrowserNativeRelay(port: number, entryPath: string) {
  return ensureExtensionRelayDaemonProcess({ port, cfg: await readBrowserHostConfig(), entryPath });
}
