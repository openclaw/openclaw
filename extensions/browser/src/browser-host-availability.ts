import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getRuntimeConfigSourceSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { getBrowserControlState } from "./browser-control-state.js";
import { resolveBrowserExecutableForPlatform } from "./browser/chrome.executables.js";
import { isChromeReachable } from "./browser/chrome.js";
import {
  resolveBrowserConfig,
  resolveManagedBrowserHeadlessMode,
  resolveProfile,
} from "./browser/config.js";
import { getBrowserProfileCapabilities } from "./browser/profile-capabilities.js";

export async function isBrowserHostAvailable(
  config: OpenClawConfig,
  profileName?: string,
): Promise<boolean> {
  const source = getRuntimeConfigSourceSnapshot() ?? config;
  const resolved = resolveBrowserConfig(source.browser, source);
  if (!resolved.enabled) {
    return false;
  }
  const profile = resolveProfile(resolved, profileName ?? resolved.defaultProfile);
  if (!profile) {
    return false;
  }
  if (getBrowserProfileCapabilities(profile).mode !== "local-managed" || profile.attachOnly) {
    return true;
  }
  if (getBrowserControlState()?.profiles.get(profile.name)?.running) {
    return true;
  }
  try {
    if (
      resolveBrowserExecutableForPlatform(
        {
          ...resolved,
          executablePath: profile.executablePath,
          headless: resolveManagedBrowserHeadlessMode(resolved, profile).headless,
        },
        process.platform,
      )
    ) {
      return true;
    }
  } catch {
    return true;
  }
  return await isChromeReachable(profile.cdpUrl);
}
