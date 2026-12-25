import { formatCliCommand } from "openclaw/plugin-sdk/setup-tools";
import type { ResolvedBrowserProfile } from "./profile.types.js";

const EXTERNAL_BROWSER_PROFILE_HINT =
  "The browser profile is external to OpenClaw; make sure its browser/CDP endpoint " +
  "is running and reachable. Restarting the OpenClaw gateway will not launch it.";

export function resolveBrowserProfileOperatorHint(
  profile: ResolvedBrowserProfile | null | undefined,
): string {
  if (profile && (profile.driver !== "openclaw" || !profile.cdpIsLoopback || profile.attachOnly)) {
    return EXTERNAL_BROWSER_PROFILE_HINT;
  }
  return `Run \`${formatCliCommand("openclaw browser doctor")}\` and check the Gateway logs.`;
}
