import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveGatewayPort,
  resolveLocalHostIdentityV1,
} from "openclaw/plugin-sdk/gateway-config-runtime";
import { callGatewayFromCli, type GatewayRpcOpts } from "openclaw/plugin-sdk/gateway-runtime";
import { z } from "zod";
import {
  isRelayListenerAudience,
  relayListenerAudience,
  type RelayListenerAudience,
} from "../../chrome-extension/modules/relay-listener.js";
import type { RelayAuthRelease } from "../../scripts/relay-auth-release.mjs";
import {
  resolveBrowserConfig,
  resolveFirstExtensionProfileName,
  resolveProfile,
} from "./config.js";
import { effectiveBrowserRelayAuthRelease } from "./extension-relay/auth-release.js";
import { BROWSER_RELAY_AUTH_LABEL, relayKeyIdFromHex } from "./extension-relay/auth-v3-crypto.js";
import {
  BROWSER_RELAY_AUTH_CHALLENGE_PATH,
  BROWSER_RELAY_AUTH_COMPLETE_PATH,
} from "./extension-relay/auth-v3.js";
import {
  ensureExtensionRelayToken,
  readExtensionRelayToken,
} from "./extension-relay/relay-auth.js";

export const BROWSER_RELAY_DESCRIPTOR_PATH = "/extension/relay-auth";
const gatewayRelayDescriptor = z.strictObject({
  schemaVersion: z.literal(1),
  authVersion: z.literal(3),
  owner: z.string().regex(/^[0-9a-f]{64}$/u),
  profile: z.string().min(1).max(128),
  relayPort: z.number().int().min(1).max(65535),
  keyId: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
  listener: z.custom<RelayListenerAudience>((value) => isRelayListenerAudience(value, "gateway")),
  minimumAuthVersion: z.union([z.literal(2), z.literal(3)]),
});

function resolveRelayProfile(cfg: OpenClawConfig, requestedProfile?: string) {
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  const profileName = requestedProfile || resolveFirstExtensionProfileName(resolved);
  const profile = profileName ? resolveProfile(resolved, profileName) : null;
  if (requestedProfile && profile?.driver !== "extension") {
    throw new Error("Browser relay pairing requires an existing extension profile");
  }
  return {
    resolved,
    profileName,
    profile,
    relayPort: profile?.cdpPort ?? resolved.extensionRelayDefaultPort,
  };
}

export async function readBrowserRelayAuthenticationStatus(
  cfg: OpenClawConfig,
  requestedProfile?: string,
): Promise<RelayAuthRelease & { source: "build" | "serving-owner" }> {
  const release = effectiveBrowserRelayAuthRelease();
  const { profile } = resolveRelayProfile(cfg, requestedProfile);
  const token = readExtensionRelayToken();
  if (!token || profile?.driver !== "extension") {
    return { ...release, source: "build" };
  }
  try {
    const { RelayOwnerClient } = await import("./extension-relay/owner-client.js");
    const owner = await RelayOwnerClient.inspect({
      port: profile.cdpPort,
      profile: profile.name,
      token,
      signal: AbortSignal.timeout(5_000),
    });
    const minimumAuthVersion =
      release.minimumAuthVersion === 3 || owner.minimumAuthVersion === 3 ? 3 : 2;
    const deadlines = [release.v2ExpiresAt, owner.v2ExpiresAt].filter(
      (value): value is string => value !== null,
    );
    const v2ExpiresAt =
      owner.minimumAuthVersion === 3 && owner.v2ExpiresAt === null
        ? null
        : (deadlines.toSorted((left, right) => Date.parse(left) - Date.parse(right))[0] ?? null);
    return {
      ...release,
      minimumAuthVersion,
      v2ExpiresAt,
      phase: minimumAuthVersion === 3 ? "strict" : "grace",
      source: "serving-owner",
    };
  } catch {
    return { ...release, source: "build" };
  }
}

export async function projectBrowserGatewayRelayDescriptor(
  cfg: OpenClawConfig,
  requestedProfile?: string,
) {
  const { profile } = resolveRelayProfile(cfg, requestedProfile);
  const token = readExtensionRelayToken();
  const owner = await resolveLocalHostIdentityV1(false);
  if (!token || !owner || profile?.driver !== "extension") {
    throw new Error("The selected browser relay has not been paired on this host");
  }
  return {
    schemaVersion: 1 as const,
    authVersion: 3 as const,
    owner,
    profile: profile.name,
    relayPort: profile.cdpPort,
    keyId: relayKeyIdFromHex(token),
    listener: relayListenerAudience("gateway", resolveGatewayPort(cfg)),
    minimumAuthVersion: effectiveBrowserRelayAuthRelease().minimumAuthVersion,
  };
}

export async function readAuthenticatedBrowserGatewayDescriptor(
  opts: GatewayRpcOpts,
  profile?: string,
) {
  return gatewayRelayDescriptor.parse(
    await callGatewayFromCli(
      "browser.request",
      { ...opts, json: true },
      {
        method: "GET",
        path: BROWSER_RELAY_DESCRIPTOR_PATH,
        target: "host",
        query: profile ? { profile } : {},
      },
      { scopes: ["operator.admin"], progress: false },
    ),
  );
}

function relayMetadata(token: string, relayPort: number, version: 2 | 3) {
  const browserUrl = "http://127.0.0.1:" + relayPort;
  return {
    browserUrl,
    wsEndpoint: "ws://127.0.0.1:" + relayPort + "/cdp",
    auth: {
      label: BROWSER_RELAY_AUTH_LABEL,
      version,
      keyId: relayKeyIdFromHex(token),
      challengeUrl: new URL(
        BROWSER_RELAY_AUTH_CHALLENGE_PATH.replace("/v3/", "/v" + version + "/"),
        browserUrl,
      ).toString(),
      completeUrl: new URL(
        BROWSER_RELAY_AUTH_COMPLETE_PATH.replace("/v3/", "/v" + version + "/"),
        browserUrl,
      ).toString(),
      role: "cdp" as const,
      transport: "connection" as const,
      method: "SEQUENCE" as const,
      resource: "/json/version -> /cdp" as const,
      flow: "cdp" as const,
    },
  };
}

export async function resolveBrowserRelayDescriptor(
  cfg: OpenClawConfig,
  requestedProfile?: string,
  authVersion: 2 | 3 = 3,
) {
  const { resolved, profileName, relayPort } = resolveRelayProfile(cfg, requestedProfile);
  const token = await ensureExtensionRelayToken();
  const base = relayMetadata(token, relayPort, authVersion);
  if (authVersion === 2) {
    return {
      resolved,
      token,
      relayPort,
      metadata: { ...base, auth: { ...base.auth, version: 2 as const } },
    };
  }
  const owner = await resolveLocalHostIdentityV1(true);
  if (!owner) {
    throw new Error("Browser relay host identity is unavailable");
  }
  return {
    resolved,
    token,
    relayPort,
    metadata: {
      schemaVersion: 1 as const,
      owner,
      profile: profileName ?? "default",
      minimumAuthVersion: effectiveBrowserRelayAuthRelease().minimumAuthVersion,
      ...base,
      auth: {
        ...base.auth,
        version: 3 as const,
        audience: relayListenerAudience("relay", relayPort),
      },
    },
  };
}
