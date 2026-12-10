import { spawn } from "node:child_process";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveBrowserConfig, resolveProfile } from "./config.js";
import type { BrowserNativeRelayEnsureStatus } from "./extension-native-protocol.js";
import {
  isRelayPortServed,
  reconcileExtensionRelayOwner,
} from "./extension-relay/owner-reconcile.js";
import { readExtensionRelayToken } from "./extension-relay/relay-auth.js";

/**
 * Ensure the standalone relay daemon serves the extension relay port. The
 * daemon is spawned detached so it outlives this one-shot native host; binding
 * the port is the single-instance lock, so concurrent spawns are harmless.
 */
export async function ensureExtensionRelayDaemonProcess(params: {
  port: number;
  cfg: OpenClawConfig;
  entryPath: string;
}): Promise<BrowserNativeRelayEnsureStatus> {
  // Resolve current config only after native caller validation. A pairing may
  // outlive its profile; never wake a removed target or substitute another port.
  const resolved = resolveBrowserConfig(params.cfg.browser, params.cfg);
  const profiles = Object.keys(resolved.profiles).filter((name) => {
    const profile = resolved.profiles[name];
    return (
      profile?.driver === "extension" && resolveProfile(resolved, name)?.cdpPort === params.port
    );
  });
  if (!resolved.enabled || profiles.length !== 1) {
    throw new Error("Relay port is not configured for an extension profile");
  }
  const token = readExtensionRelayToken();
  if (!token) {
    return "skipped";
  }
  if (await isRelayPortServed(params.port)) {
    const signal = AbortSignal.timeout(15_000);
    const owner = await reconcileExtensionRelayOwner({
      port: params.port,
      profile: profiles[0]!,
      token,
      allowLegacyAuth: params.cfg.browser?.extensionRelay?.allowLegacyAuth === true,
      signal,
    });
    if (owner) {
      await owner.close();
      return "running";
    }
  }
  const child = spawn(process.execPath, [params.entryPath, "--port", String(params.port)], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return "spawned";
}
