import { spawn } from "node:child_process";
import net from "node:net";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { resolveBrowserConfig, resolveProfile } from "./config.js";
import type { BrowserNativeRelayEnsureStatus } from "./extension-native-protocol.js";
import { readExtensionRelayToken } from "./extension-relay/relay-auth.js";

const PORT_PROBE_TIMEOUT_MS = 750;

async function isRelayPortServed(port: number, cfg: OpenClawConfig): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (served: boolean): void => {
      socket.destroy();
      resolve(served);
    };
    socket.setTimeout(
      resolveTimeoutMs("plugin.browser.relay.port-probe", PORT_PROBE_TIMEOUT_MS, cfg),
      () => finish(false),
    );
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function ensureExtensionRelayDaemonProcess(params: {
  port: number;
  cfg: OpenClawConfig;
  entryPath: string;
}): Promise<BrowserNativeRelayEnsureStatus> {
  const resolved = resolveBrowserConfig(params.cfg.browser, params.cfg);
  const configured = Object.keys(resolved.profiles).some((name) => {
    const profile = resolved.profiles[name];
    return (
      profile?.driver === "extension" && resolveProfile(resolved, name)?.cdpPort === params.port
    );
  });
  if (!resolved.enabled || !configured) {
    throw new Error("Relay port is not configured for an extension profile");
  }
  if (!readExtensionRelayToken()) {
    return "skipped";
  }
  if (await isRelayPortServed(params.port, params.cfg)) {
    return "running";
  }
  const child = spawn(process.execPath, [params.entryPath, "--port", String(params.port)], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return "spawned";
}
