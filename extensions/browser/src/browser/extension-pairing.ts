import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveAuthenticatedLocalGatewayTargetV1,
  resolveGatewayPort,
} from "openclaw/plugin-sdk/gateway-config-runtime";
import type { GatewayRpcOpts } from "openclaw/plugin-sdk/gateway-runtime";
import { isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import { z } from "zod";
import { relayListenerAudience } from "../../chrome-extension/modules/relay-auth-v2-crypto.js";
import {
  resolveBrowserConfig,
  resolveFirstExtensionProfileName,
  resolveProfile,
} from "./config.js";
import { browserRelayMinimumAuthVersion } from "./extension-relay/auth-release.js";
import { relayKeyIdFromHex } from "./extension-relay/auth-v2-crypto.js";
import { readServingRelayStatus } from "./extension-relay/owner-client.js";
import {
  ensureExtensionRelayToken,
  readExtensionRelayToken,
} from "./extension-relay/relay-auth.js";

const GATEWAY_EXTENSION_RELAY_PATH = "/browser/extension";
export const BROWSER_RELAY_DESCRIPTOR_PATH = "/extension/relay-auth";
const port = z.number().int().min(1).max(65535);
const gatewayListener = z.object({
  gatewayPort: port,
  relayPort: port,
  profile: z.string(),
  keyId: z.string(),
});

export function browserPairingProfile(cfg: OpenClawConfig, requested?: string) {
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  const name = requested ?? resolveFirstExtensionProfileName(resolved);
  const profile = name ? resolveProfile(resolved, name) : null;
  if (requested && profile?.driver !== "extension") {
    throw new Error("Browser relay pairing requires an existing extension profile");
  }
  return { resolved, name, relayPort: profile?.cdpPort ?? resolved.extensionRelayDefaultPort };
}

export function describeBrowserGatewayListener(cfg: OpenClawConfig, requested?: string) {
  const { name, relayPort } = browserPairingProfile(cfg, requested);
  const key = readExtensionRelayToken();
  if (!name || !key) {
    throw new Error("The selected browser relay has not been paired on this host");
  }
  return {
    gatewayPort: resolveGatewayPort(cfg),
    relayPort,
    profile: name,
    keyId: relayKeyIdFromHex(key),
  };
}

type BrowserExtensionPairing = {
  pairingString: string;
  relayPort: number;
  topology: "local" | "browser-node" | "direct-remote";
};

/** Resolve a safe Gateway relay URL with the v3-bound route path. */
function buildGatewayExtensionRelayUrl(raw: string): URL {
  const url = URL.parse(raw.trim());
  if (!url) {
    throw new Error("--gateway-url must be a valid ws:// or wss:// URL");
  }
  const secure = url.protocol === "wss:";
  const localPlaintext = url.protocol === "ws:" && isLoopbackHost(url.hostname);
  if (!secure && !localPlaintext) {
    throw new Error("--gateway-url must use wss:// (ws:// is allowed only for loopback)");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("--gateway-url must not include credentials, a query, or a fragment");
  }
  if (url.pathname !== "/") {
    throw new Error(
      "--gateway-url must not include a path prefix; Browser Relay Authentication v3 binds the exact /browser/extension path",
    );
  }
  url.pathname = GATEWAY_EXTENSION_RELAY_PATH;
  return url;
}

/**
 * Build the canonical host-owned extension pairing used by both the CLI and
 * native bootstrap. A direct remote pairing is opt-in because its key belongs
 * to the remote Gateway rather than the browser host.
 */
export async function buildBrowserExtensionPairing(params: {
  cfg: OpenClawConfig;
  gatewayUrl?: string;
  localTransport?: "relay" | "gateway";
  profile?: string;
  authVersion?: 2 | 3;
  gatewayRpc?: GatewayRpcOpts;
}): Promise<BrowserExtensionPairing> {
  const authVersion = params.authVersion ?? 2;
  if (authVersion === 2 && browserRelayMinimumAuthVersion() === 3) {
    throw new Error(
      "Browser relay authentication v3 is required. Update the extension and request --auth-version 3.",
    );
  }
  let { name, relayPort } = browserPairingProfile(params.cfg, params.profile);
  const token = await ensureExtensionRelayToken();
  const gateway = params.gatewayUrl?.trim();
  const configuredRemote =
    !gateway && params.cfg.gateway?.mode === "remote" ? params.cfg.gateway.remote?.url?.trim() : "";
  if (
    !gateway &&
    !configuredRemote &&
    params.cfg.gateway?.tls?.enabled === true &&
    (authVersion === 2 || params.localTransport === "gateway")
  ) {
    throw new Error("Gateway TLS pairing requires --gateway-url wss://<certificate-host>[:port]");
  }
  const nativeGateway = !gateway && !configuredRemote && params.localTransport === "gateway";
  const rpcTarget = params.gatewayRpc?.port || params.gatewayRpc?.url;
  const local =
    authVersion === 3 && (nativeGateway || (gateway && !rpcTarget))
      ? await resolveAuthenticatedLocalGatewayTargetV1()
      : null;
  const gatewayPort = local?.port ?? resolveGatewayPort(params.cfg);
  const gatewayHint =
    gateway ||
    configuredRemote ||
    local?.url ||
    `${params.cfg.gateway?.tls?.enabled ? "wss" : "ws"}://127.0.0.1:${gatewayPort}`;
  // Native local bootstrap needs the Gateway to wake Browser control. Manual
  // local pairing and browser nodes target an already-running host relay.
  const relayUrl =
    gateway || nativeGateway
      ? buildGatewayExtensionRelayUrl(gatewayHint)
      : new URL(`ws://127.0.0.1:${relayPort}/extension`);
  if (authVersion === 2 && nativeGateway && params.profile) {
    relayUrl.searchParams.set("profile", params.profile);
  }
  relayUrl.searchParams.set("gateway", gatewayHint);
  if (authVersion === 3) {
    let listener = nativeGateway
      ? relayListenerAudience("gateway", gatewayPort)
      : relayListenerAudience("relay", relayPort);
    if (gateway) {
      const rpc = rpcTarget
        ? params.gatewayRpc
        : local
          ? { port: String(local.port), expectUrl: local.url }
          : relayUrl.protocol === "ws:"
            ? { port: relayUrl.port || "80" }
            : { url: gateway };
      const { callGatewayFromCli } = await import("openclaw/plugin-sdk/gateway-runtime");
      const running = gatewayListener.parse(
        await callGatewayFromCli(
          "browser.request",
          { ...rpc, json: true },
          {
            method: "GET",
            path: BROWSER_RELAY_DESCRIPTOR_PATH,
            target: "host",
            query: params.profile ? { profile: params.profile } : {},
          },
          { scopes: ["operator.admin"], progress: false },
        ),
      );
      if (running.keyId !== relayKeyIdFromHex(token)) {
        throw new Error("The selected Gateway does not own this browser relay pairing");
      }
      listener = relayListenerAudience("gateway", running.gatewayPort);
      relayPort = running.relayPort;
      name = running.profile;
    }
    if (name) {
      relayUrl.searchParams.set("profile", name);
    }
    relayUrl.searchParams.set("listener", listener);
    if (!gateway) {
      const owner = await readServingRelayStatus(relayPort, name ?? "default", token);
      const releasedOwner = owner && owner.v2Deadline === undefined;
      if (releasedOwner && !nativeGateway) {
        throw new Error("Update the running browser relay before requesting a v3 pairing.");
      }
      if (nativeGateway && !releasedOwner) {
        relayUrl.searchParams.set("relayPort", String(relayPort));
      }
    }
  }
  return {
    pairingString: `${relayUrl.toString()}#${token}`,
    relayPort,
    topology:
      gateway && params.localTransport !== "gateway"
        ? "direct-remote"
        : configuredRemote
          ? "browser-node"
          : "local",
  };
}
