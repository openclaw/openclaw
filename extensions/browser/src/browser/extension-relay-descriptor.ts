import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveLocalHostIdentityV1 } from "openclaw/plugin-sdk/gateway-runtime";
import { relayListenerAudience } from "../../chrome-extension/modules/relay-listener.js";
import {
  resolveBrowserConfig,
  resolveFirstExtensionProfileName,
  resolveProfile,
} from "./config.js";
import { browserRelayAcceptsV2 } from "./extension-relay/auth-release.js";
import { BROWSER_RELAY_AUTH_LABEL, relayKeyIdFromHex } from "./extension-relay/auth-v3-crypto.js";
import {
  BROWSER_RELAY_AUTH_CHALLENGE_PATH,
  BROWSER_RELAY_AUTH_COMPLETE_PATH,
} from "./extension-relay/auth-v3.js";
import { ensureExtensionRelayToken } from "./extension-relay/relay-auth.js";

/** One host-owned requirement, shared by native pairing and CDP discovery. */
export async function resolveBrowserRelayDescriptor(
  cfg: OpenClawConfig,
  requestedProfile?: string,
) {
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  const profileName = requestedProfile || resolveFirstExtensionProfileName(resolved);
  const profile = profileName ? resolveProfile(resolved, profileName) : null;
  if (requestedProfile && profile?.driver !== "extension") {
    throw new Error("Browser relay pairing requires an existing extension profile");
  }
  const relayPort = profile?.cdpPort ?? resolved.extensionRelayDefaultPort;
  const token = await ensureExtensionRelayToken();
  const owner = await resolveLocalHostIdentityV1();
  const browserUrl = `http://127.0.0.1:${relayPort}`;
  return {
    resolved,
    token,
    relayPort,
    metadata: {
      schemaVersion: 1 as const,
      owner,
      profile: profileName ?? "default",
      minimumAuthVersion: browserRelayAcceptsV2 ? (2 as const) : (3 as const),
      browserUrl,
      wsEndpoint: `ws://127.0.0.1:${relayPort}/cdp`,
      auth: {
        label: BROWSER_RELAY_AUTH_LABEL,
        version: 3 as const,
        keyId: relayKeyIdFromHex(token),
        audience: relayListenerAudience("relay", relayPort),
        challengeUrl: new URL(BROWSER_RELAY_AUTH_CHALLENGE_PATH, browserUrl).toString(),
        completeUrl: new URL(BROWSER_RELAY_AUTH_COMPLETE_PATH, browserUrl).toString(),
        role: "cdp" as const,
        transport: "connection" as const,
        method: "SEQUENCE" as const,
        resource: "/json/version -> /cdp" as const,
        flow: "cdp" as const,
      },
    },
  };
}
